# Plan

## AWS-Based RNA-seq Pipeline for the Human Transcriptomics Atlas

This plan describes a scalable, maintainable AWS architecture for uniformly processing ~7,250 RNA-seq samples from the NCBI SRA into normalized gene expression matrices across 20 human tissue types. The design prioritizes stage independence, version-pinned reproducibility, per-sample reprocessing, and cost efficiency informed by benchmarks from Kica et al. (IEEE Cluster 2024, ICCS 2025, CCGrid 2025).

---

## 1. Pipeline Architecture Overview

The pipeline is decomposed into three independently deployable and testable stages, each encapsulated in its own versioned container image and coordinated through a shared metadata layer (DynamoDB) and job queue (SQS).

```
                          ┌─────────────────────┐
                          │  Metadata Query      │
                          │  (SRA ID selection)  │
                          └────────┬────────────┘
                                   │ SRA IDs
                                   ▼
                          ┌─────────────────────┐
                          │  SQS Queue:          │
                          │  stage1-download     │
                          └────────┬────────────┘
                                   │
                    ┌──────────────▼──────────────┐
                    │  Stage 1: Download/Convert  │
                    │  (prefetch + fasterq-dump)  │
                    │  EC2 Spot workers            │
                    └──────────────┬──────────────┘
                                   │ FASTQ on EBS → S3
                                   ▼
                          ┌─────────────────────┐
                          │  SQS Queue:          │
                          │  stage2-alignment    │
                          └────────┬────────────┘
                                   │
                    ┌──────────────▼──────────────┐
                    │  Stage 2: STAR Alignment    │
                    │  (--quantMode GeneCounts)   │
                    │  EC2 Spot r7a.2xlarge        │
                    └──────────────┬──────────────┘
                                   │ ReadsPerGene.out.tab → S3
                                   ▼
                    ┌──────────────────────────────┐
                    │  Stage 3: DESeq2 Normalization│
                    │  (per tissue, batch job)      │
                    │  Single EC2 or Fargate task   │
                    └──────────────────────────────┘
                                   │
                                   ▼
                          Normalized TSV matrices → S3
```

### Key design principles

- **Stage independence**: Each stage reads from and writes to S3, with DynamoDB tracking per-sample status. Any stage can be rerun, updated, or debugged without re-executing prior stages.
- **Per-sample granularity**: Every SRA ID is tracked individually. Failed samples can be resubmitted to the appropriate SQS queue without resubmitting tissue batches.
- **Version pinning**: Container images and AMIs lock exact tool versions and reference data versions; changes require explicit image rebuild and validation.
- **Idempotent processing**: Workers check DynamoDB before processing and mark completion atomically, preventing duplicate work after retries or spot interruptions.

---

## 2. Stage Decomposition

### 2.1 Stage 1: SRA Download and FASTQ Conversion

**Purpose**: Retrieve compressed SRA files from NCBI (hosted on S3 in us-east-1) and convert to paired-end FASTQ.

**Tool invocations** (derived from existing SLURM scripts):
```bash
# Download SRA file
prefetch --max-size 35G "$SRA_ID"

# Convert to paired-end FASTQ
fasterq-dump --split-files --threads 4 "$SRA_ID"

# Compress FASTQ for storage efficiency
pigz -p 4 "${SRA_ID}_1.fastq" "${SRA_ID}_2.fastq"
```

**Container image**: `star-pipeline/stage1-download:v1.0.0`
- Base: Amazon Linux 2023
- Tools: SRA Toolkit 3.1.1 (pinned), pigz
- No genome index dependency

**Compute**: c6a.xlarge or m6a.xlarge (4 vCPU, 8–16 GiB RAM)
- Download is I/O-bound, not memory-intensive
- EBS: 200 GiB gp3, 500 MiB/s throughput — sufficient for FASTQ expansion (SRA files expand ~7.5x on average, up to 17x for outliers; 30 GB SRA max → ~550 GiB worst case, but 97% of files are under 10 GB)

**Outputs uploaded to S3**:
- `s3://atlas-pipeline/fastq/{tissue}/{SRA_ID}/{SRA_ID}_1.fastq.gz`
- `s3://atlas-pipeline/fastq/{tissue}/{SRA_ID}/{SRA_ID}_2.fastq.gz`

**DynamoDB update**: Set `stage1_status = COMPLETED`, record file sizes, duration, and the SRA Toolkit version used.

**Error handling**:
- Network failures during `prefetch`: Retry up to 3 times with exponential backoff. SRA Toolkit supports resumable downloads.
- Corrupt SRA file: `fasterq-dump` will fail; mark sample as `STAGE1_FAILED` in DynamoDB with error details. Do not enqueue for Stage 2.
- Disk space exceeded: Monitor disk usage before processing; skip files whose SRA compressed size exceeds EBS capacity minus safety margin.
- SQS visibility timeout: 30 minutes (most downloads complete within 10–15 minutes; large files may take longer).

### 2.2 Stage 2: STAR Alignment with Gene Counting

**Purpose**: Align paired-end FASTQ reads to the GRCh38 reference genome and produce per-gene read counts.

**Tool invocation** (adapted from `star/star.slurm`):
```bash
STAR \
  --runThreadN 8 \
  --genomeDir /mnt/nfs/star_index \
  --readFilesIn "${SRA_ID}_1.fastq.gz" "${SRA_ID}_2.fastq.gz" \
  --readFilesCommand zcat \
  --quantMode GeneCounts \
  --outSAMtype BAM SortedByCoordinate \
  --outFileNamePrefix "STAR_${SRA_ID}_" \
  --limitBAMsortRAM 20000000000
```

**Key difference from original SLURM scripts**: The existing `star.slurm` uses `--soloType CB_UMI_Simple` (single-cell mode). For the Transcriptomics Atlas bulk RNA-seq pipeline, this is replaced with `--quantMode GeneCounts` as specified in the pipeline description and confirmed by Kica et al. The original SLURM script also uses `fastq-dump` (slow, single-threaded); this plan uses `fasterq-dump` (multi-threaded) in Stage 1.

**Early stopping optimization** (from Kica et al., Cluster 2024 & ICCS 2025):
A monitoring process watches `Log.progress.out` during alignment. After 10% of reads are processed, if the mapping rate is below 30%, the STAR process is killed. This saves ~23% of total STAR execution time across the full dataset by avoiding wasted computation on non-human or single-cell data that passed metadata filters.

```bash
# Early stopping monitor (runs in background)
while true; do
  if [ -f "STAR_${SRA_ID}_Log.progress.out" ]; then
    pct_mapped=$(parse_mapping_rate "STAR_${SRA_ID}_Log.progress.out")
    pct_reads=$(parse_pct_processed "STAR_${SRA_ID}_Log.progress.out")
    if (( pct_reads >= 10 )) && (( pct_mapped < MAPPING_THRESHOLD )); then
      kill $STAR_PID
      mark_early_stopped "$SRA_ID" "$pct_mapped"
      break
    fi
  fi
  sleep 10
done
```

**Container image**: `star-pipeline/stage2-alignment:v1.0.0`
- Base: Amazon Linux 2023
- Tools: STAR 2.7.10b (pinned), samtools
- The STAR binary version is baked into the image

**Compute**: **r7a.2xlarge** (8 vCPU, 64 GiB RAM) — identified as the most cost-efficient instance type by Kica et al. (ICCS 2025, Table 1):
- 8 physical cores (no SMT), optimal for STAR's threading model (efficiency drops above 8 threads with SMT)
- 64 GiB RAM: 29.5 GiB for the STAR index (Ensembl Release 111) + ~20 GiB for BAM sorting + OS overhead
- AMD EPYC (7th gen) provides fastest processing and lowest total cost ($3.33 for 50 files vs $4.05 for r6i/r7i)
- EBS: 550 GiB gp3, 500 MiB/s throughput, 3000 IOPS

**STAR index distribution**: NFS server on a dedicated c6in.xlarge instance in the same AZ:
- The 29.5 GiB index (Ensembl Release 111) is served via NFS
- Workers mount NFS at boot and load the index into shared memory (`--genomeLoad LoadAndKeep`)
- A single c6in.xlarge can distribute the index to 50 workers in ~14 minutes (validated by Kica et al.)
- NFS initialization cost: ~$0.30 per worker (cross-AZ data transfer at $0.01/GB)
- Alternative for future work: Amazon EFS or S3 Express One Zone to eliminate cross-AZ transfer costs

**Outputs uploaded to S3**:
- `s3://atlas-pipeline/counts/{tissue}/{SRA_ID}/ReadsPerGene.out.tab`
- `s3://atlas-pipeline/logs/{tissue}/{SRA_ID}/Log.final.out`
- BAM files are NOT uploaded to S3 (they are large and not needed for the atlas; gene counts are the deliverable)

**DynamoDB update**: Set `stage2_status = COMPLETED` or `STAGE2_FAILED` or `EARLY_STOPPED`, record mapping rate, number of uniquely mapped reads, multi-mapped reads, STAR version, index version.

**Quality filtering after alignment**:
- Mapping rate < 30% (final): Sample is marked `LOW_QUALITY` and excluded from Stage 3 normalization
- This threshold is configurable per tissue type in DynamoDB (see Section 7 on per-sample parameter overrides)
- Samples terminated by early stopping are also marked `EARLY_STOPPED` with their partial mapping rate

**Error handling**:
- Out-of-memory during BAM sorting: ~1% of samples (from large-scale experiment). Mark as `STAGE2_FAILED`, can be retried on a larger instance (r7a.4xlarge) with increased `--limitBAMsortRAM`.
- Spot interruption: 2-minute warning allows graceful cleanup. The sample is returned to the SQS queue (visibility timeout expiry) and reprocessed by another worker. From the large-scale experiment: 138 interruptions across 50 instances processing 7,216 files, wasting only 2.9% of total instance run time.
- STAR crash: Mark `STAGE2_FAILED`, log stderr, alert via CloudWatch alarm if failure rate exceeds 5% of batch.

### 2.3 Stage 3: DESeq2 Normalization

**Purpose**: Import per-gene read counts from all successfully aligned samples within a tissue type, normalize across samples using DESeq2 size factor estimation, and export normalized count matrices.

**R script** (adapted from `DESeq2/salmon_deseq_tximport_export_atlas.R`):
```r
library(DESeq2)
library(dplyr)

# For each tissue type:
tissue <- commandArgs(trailingOnly = TRUE)[1]

# Read count files from S3 (downloaded locally)
count_files <- list.files(
  file.path("counts", tissue),
  pattern = "ReadsPerGene.out.tab",
  recursive = TRUE, full.names = TRUE
)

# Build count matrix from STAR GeneCounts (column 2 = unstranded)
count_matrix <- build_count_matrix(count_files)  # custom function

# Create DESeq2 dataset (no design formula needed for normalization only)
sample_info <- data.frame(
  condition = rep("baseline", ncol(count_matrix)),
  row.names = colnames(count_matrix)
)
dds <- DESeqDataSetFromMatrix(
  countData = count_matrix,
  colData = sample_info,
  design = ~ 1
)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(
  normalized_counts,
  file = paste0(tissue, "_normalized_counts.tsv"),
  sep = "\t", quote = FALSE, col.names = NA
)
```

**Key difference from original R script**: The original script uses `tximport` with Salmon `quant.sf` files. Since this pipeline uses STAR `--quantMode GeneCounts`, we import `ReadsPerGene.out.tab` files directly into a count matrix via `DESeqDataSetFromMatrix` instead of `DESeqDataSetFromTximport`.

**Container image**: `star-pipeline/stage3-deseq2:v1.0.0`
- Base: rocker/r-ver:4.3.2
- R packages: DESeq2 (pinned via renv lockfile), dplyr, aws.s3
- No STAR or SRA Toolkit dependency

**Compute**: Single r6a.xlarge (4 vCPU, 32 GiB RAM) or Fargate task
- DESeq2 normalization for 100–200 samples per tissue is not computationally intensive
- Runs once per tissue after all samples in that tissue pass Stage 2
- 20 tissue types → 20 independent normalization jobs

**Trigger**: A Lambda function or Python controller queries DynamoDB to check if a tissue has reached its target of 100–200 successfully aligned samples (with mapping rate ≥ 30%). When the threshold is met, it launches the Stage 3 job for that tissue.

**Outputs uploaded to S3**:
- `s3://atlas-pipeline/atlas/{tissue}_normalized_counts.tsv`
- `s3://atlas-pipeline/atlas/{tissue}_sample_metadata.tsv` (SRA IDs, mapping rates, size factors)

**Error handling**:
- Insufficient samples: If a tissue has fewer than 100 good-quality samples after processing all 400 candidates, flag for manual review and additional SRA ID selection.
- DESeq2 errors: Typically caused by samples with zero counts across all genes (non-human contamination). These are filtered out before matrix construction.

---

## 3. Pipeline Orchestration

### 3.1 Orchestration architecture

The pipeline uses a **Python controller script** coordinating AWS services, consistent with the architecture described in Kica et al. The controller is not a workflow engine like Nextflow or Airflow — it is a lightweight script that manages SQS queues, DynamoDB state, and AutoScaling Groups.

```
┌──────────────────────────────────────────────────────┐
│                  Python Controller                    │
│                                                       │
│  1. Query NCBI SRA metadata → select SRA IDs          │
│  2. Populate SQS queues (stage1-download)             │
│  3. Launch AutoScaling Groups (Stage 1 workers)       │
│  4. Monitor DynamoDB for Stage 1 completions          │
│  5. Enqueue completed samples to stage2-alignment     │
│  6. Launch AutoScaling Groups (Stage 2 workers)       │
│  7. Monitor DynamoDB for Stage 2 completions          │
│  8. Trigger Stage 3 normalization per tissue          │
│  9. Collect results, generate summary report          │
└──────────────────────────────────────────────────────┘
```

### 3.2 SQS queue design

| Queue | Message content | Visibility timeout | Max receives |
|---|---|---|---|
| `stage1-download` | `{sra_id, tissue, sra_size_bytes}` | 30 min | 3 |
| `stage2-alignment` | `{sra_id, tissue, fastq_s3_path}` | 120 min | 2 |
| `stage1-dlq` | Dead-letter queue for Stage 1 | — | — |
| `stage2-dlq` | Dead-letter queue for Stage 2 | — | — |

Messages that exceed max receives go to the dead-letter queue (DLQ) for manual inspection.

### 3.3 Worker lifecycle

Each EC2 Spot worker instance runs a **polling loop**:

```
Boot → Mount NFS (Stage 2 only) → Load STAR index to memory (Stage 2 only)
  → Poll SQS → Process sample → Update DynamoDB → Upload to S3
  → Delete SQS message → Poll SQS → ... → No messages → Self-terminate
```

Workers self-terminate after a configurable idle timeout (e.g., 5 minutes with no messages), allowing the AutoScaling Group to scale down naturally.

### 3.4 Why not Nextflow/Airflow?

- Nextflow and Airflow add operational complexity (Nextflow Tower, Airflow scheduler, metadata DB) that is unnecessary for this pipeline's simple linear topology.
- The SQS + DynamoDB + AutoScaling Group pattern provides per-sample parallelism, automatic retries, and idempotent processing with minimal infrastructure.
- The Python controller is ~500 lines of code and is easier to understand, modify, and debug than a DSL-based workflow definition.
- This architecture was validated at scale (7,216 files, 50 instances, ~$477 total cost) by the research team.

---

## 4. DynamoDB Schema and Idempotent Reprocessing

### 4.1 Table design

**Table**: `transcriptomics_atlas_samples`

| Attribute | Type | Description |
|---|---|---|
| `sra_id` (PK) | String | SRA accession (e.g., SRR13696760) |
| `tissue` | String | Tissue type (e.g., "liver tissues") |
| `sra_size_bytes` | Number | Compressed SRA file size |
| `stage1_status` | String | `PENDING` / `IN_PROGRESS` / `COMPLETED` / `FAILED` |
| `stage1_timestamp` | String | ISO 8601 completion time |
| `stage1_worker_id` | String | EC2 instance ID that processed Stage 1 |
| `stage1_duration_s` | Number | Processing time in seconds |
| `stage1_tool_version` | String | SRA Toolkit version used |
| `fastq_s3_path` | String | S3 path to FASTQ files |
| `stage2_status` | String | `PENDING` / `IN_PROGRESS` / `COMPLETED` / `EARLY_STOPPED` / `FAILED` |
| `stage2_timestamp` | String | ISO 8601 completion time |
| `stage2_worker_id` | String | EC2 instance ID |
| `stage2_duration_s` | Number | STAR alignment time |
| `mapping_rate` | Number | Final uniquely mapped read percentage |
| `uniquely_mapped_reads` | Number | From Log.final.out |
| `star_version` | String | STAR version used |
| `index_version` | String | Ensembl release + STAR index version |
| `stage2_tool_version` | String | Full STAR version string |
| `counts_s3_path` | String | S3 path to ReadsPerGene.out.tab |
| `stage3_status` | String | `PENDING` / `COMPLETED` / `EXCLUDED` |
| `quality_flag` | String | `GOOD` / `LOW_MAPPING` / `EARLY_STOPPED` / `ERROR` |
| `mapping_threshold` | Number | Per-sample override for mapping rate threshold (optional) |
| `strandedness` | String | Per-sample strandedness override (optional) |
| `error_message` | String | Error details if any stage failed |
| `retry_count` | Number | Number of processing attempts |

**GSI (Global Secondary Index)**:
- `tissue-stage2_status-index`: Partition key = `tissue`, Sort key = `stage2_status`. Enables efficient queries like "get all completed samples for liver tissues" for Stage 3 triggering.
- `quality_flag-index`: Partition key = `quality_flag`. Enables filtering for quality audits.

### 4.2 Idempotent reprocessing

Workers use DynamoDB conditional writes to prevent duplicate processing:

```python
# Before processing: claim the sample
dynamodb.update_item(
    Key={'sra_id': sra_id},
    UpdateExpression='SET stage2_status = :in_progress, stage2_worker_id = :worker',
    ConditionExpression='stage2_status <> :in_progress AND stage2_status <> :completed',
    ExpressionAttributeValues={
        ':in_progress': 'IN_PROGRESS',
        ':completed': 'COMPLETED',
        ':worker': instance_id
    }
)
```

If the conditional write fails (another worker already claimed this sample), the worker skips the message and moves to the next one.

### 4.3 Reprocessing individual failed samples

To reprocess a single failed sample:
```bash
# Reset sample status and re-enqueue
python controller.py reprocess --sra-id SRR13696760 --stage 2
```

This sets the sample's status back to `PENDING` and sends a new message to the appropriate SQS queue. No need to resubmit entire tissue batches.

To reprocess all failed samples in a tissue:
```bash
python controller.py reprocess --tissue "liver tissues" --status FAILED --stage 2
```

---

## 5. Version Pinning and Reproducibility

### 5.1 Container image versioning

Each stage has its own Docker image, tagged with a semantic version and stored in Amazon ECR:

| Image | Current tag | Key pinned versions |
|---|---|---|
| `stage1-download` | `v1.0.0` | SRA Toolkit 3.1.1 |
| `stage2-alignment` | `v1.0.0` | STAR 2.7.10b |
| `stage3-deseq2` | `v1.0.0` | R 4.3.2, DESeq2 1.42.0 (renv lockfile) |

Images are built from Dockerfiles with explicit version pins:
```dockerfile
# stage2-alignment/Dockerfile
FROM amazonlinux:2023
RUN yum install -y gcc gcc-c++ make zlib-devel
RUN curl -L https://github.com/alexdobin/STAR/archive/refs/tags/2.7.10b.tar.gz | tar xz \
    && cd STAR-2.7.10b/source && make STAR && cp STAR /usr/local/bin/
```

### 5.2 STAR version upgrade process (2.7.10b → 2.8.x)

STAR major version changes may alter alignment output, index format, or GeneCounts behavior. The upgrade process:

1. **Build new image**: Create `stage2-alignment:v2.0.0` with STAR 2.8.x
2. **Regenerate STAR index**: STAR index format may change between major versions. Build a new index from the same reference genome and GTF annotation using the new STAR version. Store alongside (not replacing) the existing index.
3. **Validation run**: Process 50 samples per tissue (1,000 total) with the new image and compare:
   - Gene count correlation (Pearson r ≥ 0.99 expected for minor version changes)
   - Mapping rate distribution (should not shift more than ±2%)
   - Number of detected genes per sample
4. **Parallel deployment**: Run new version alongside old version for a subset of samples. Both versions' results are stored with their `star_version` and `index_version` in DynamoDB.
5. **Cutover**: Once validated, update the AutoScaling Group launch template to use the new image. Update the NFS server with the new index.
6. **Documentation**: Record the version change, validation results, and any gene count differences in a changelog.

### 5.3 Ensembl annotation upgrade process (Release 111 → 112+)

The transition from Release 108 to 111 dramatically reduced the STAR index from 85 GiB to 29.5 GiB (due to unlocalized scaffolds being assigned to chromosomes), enabling the use of smaller, cheaper instances. Future releases may have similar impacts.

**Upgrade process**:

1. **Download new annotation**: Obtain `Homo_sapiens.GRCh38.dna.toplevel.fa` and the corresponding GTF from the new Ensembl release.
2. **Build new STAR index**:
   ```bash
   STAR --runMode genomeGenerate \
     --runThreadN 8 \
     --genomeDir /new_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.{RELEASE}.gtf \
     --limitGenomeGenerateRAM 168632691637
   ```
   (Parameters from `star/star_index.slurm`, adding `--sjdbGTFfile` for gene counting)
3. **Measure index size**: If index size changes significantly, re-evaluate instance sizing (e.g., if it shrinks further, r6a.xlarge with 32 GiB might suffice).
4. **Validation**: Align the same 50 samples with old and new annotations. Compare:
   - Gene count correlation per sample
   - Total gene set overlap (new releases may add/remove gene IDs)
   - Index load time and memory footprint
5. **Deploy new NFS index**: Upload to NFS server alongside old index in a versioned directory (`/mnt/nfs/star_index_r111/`, `/mnt/nfs/star_index_r112/`). Update worker scripts to point to the new path.
6. **Update DynamoDB**: Workers record `index_version` for every sample, enabling provenance tracking.

### 5.4 Infrastructure as Code

All AWS infrastructure is defined in **Terraform** modules:
- VPC, subnets, security groups
- SQS queues and DLQs
- DynamoDB table and GSIs
- AutoScaling Group launch templates (referencing ECR image tags)
- NFS server instance
- S3 buckets and lifecycle policies
- IAM roles and policies
- CloudWatch alarms and dashboards

Terraform state is stored in S3 with DynamoDB locking. Changes to infrastructure require a pull request and `terraform plan` review.

---

## 6. Per-Sample Parameter Overrides

### 6.1 Override mechanism

The DynamoDB table supports optional per-sample fields that override global defaults:

| Field | Default | Override example |
|---|---|---|
| `mapping_threshold` | 30 | Immunological tissues may use 40; novel RNA studies may use 20 |
| `strandedness` | `unstranded` (STAR GeneCounts column 2) | Some libraries are `forward` (column 3) or `reverse` (column 4) |
| `star_extra_params` | `""` | Additional STAR flags for specific samples |
| `max_retries` | 3 | Increase for samples with intermittent download failures |

### 6.2 Tissue-level defaults

A configuration file (`tissue_config.json`) defines per-tissue defaults:
```json
{
  "liver tissues": {
    "mapping_threshold": 30,
    "strandedness": "unstranded",
    "target_samples": 150
  },
  "lymphocytes": {
    "mapping_threshold": 40,
    "strandedness": "reverse",
    "target_samples": 200
  }
}
```

The Python controller loads this configuration when populating DynamoDB. Workers read the sample's `mapping_threshold` and `strandedness` from DynamoDB before processing.

### 6.3 Strandedness handling in STAR GeneCounts

STAR's `ReadsPerGene.out.tab` produces four columns: gene ID, unstranded count, forward-stranded count, reverse-stranded count. The worker selects the appropriate column based on the `strandedness` field:

| Strandedness | STAR column |
|---|---|
| `unstranded` | Column 2 |
| `forward` | Column 3 |
| `reverse` | Column 4 |

This is handled at Stage 3 (DESeq2 normalization) when building the count matrix. All samples within a tissue must use the same strandedness column for valid normalization.

---

## 7. Data Flow and Storage Lifecycle

### 7.1 Storage tiers

| Data | Storage | Lifecycle |
|---|---|---|
| SRA files (downloaded) | EBS (worker-local) | Deleted after FASTQ conversion |
| FASTQ files | EBS (worker-local) | Deleted after STAR alignment completes |
| FASTQ files (compressed) | S3 Standard (optional) | Retained for 30 days, then deleted or moved to Glacier |
| STAR gene counts | S3 Standard | Retained permanently |
| STAR Log.final.out | S3 Standard | Retained permanently |
| BAM files | NOT stored | Discarded after gene count extraction |
| Normalized matrices | S3 Standard | Retained permanently |

### 7.2 Why skip FASTQ persistence to S3?

In the baseline architecture, FASTQ files are generated on the worker's local EBS, used for alignment, and then deleted. This avoids:
- ~130 TB of FASTQ storage costs ($3,000/month on S3 Standard)
- S3 upload time (which would add latency between stages)

The trade-off is that if Stage 2 fails and needs to be retried, Stage 1 must also be rerun for that sample. Since Stage 1 is fast (~5 minutes median) and failures are rare (~1%), this is acceptable.

**Optional**: For debugging or development, enable FASTQ upload to S3 with a 30-day lifecycle policy.

### 7.3 Combined Stage 1 + Stage 2 workers

For production, Stages 1 and 2 run on the **same worker instance** sequentially per sample (as in the original architecture from Kica et al.). This eliminates inter-stage data transfer:

```
Worker loop:
  1. Poll SQS (single combined queue)
  2. prefetch → fasterq-dump → STAR alignment → extract gene counts
  3. Upload gene counts to S3
  4. Update DynamoDB
  5. Delete local FASTQ, SRA, BAM files
  6. Poll next message
```

This is the primary execution mode. The stage separation is a **logical** decomposition for maintainability — the stages can be split into separate physical workers if needed (e.g., for debugging, for running only Stage 1 to pre-download data, or for reprocessing only Stage 2 with a new STAR version against persisted FASTQ files).

### 7.4 Local disk management

On each r7a.2xlarge worker (550 GiB EBS gp3):
- STAR index: loaded from NFS into RAM, not stored on local disk
- SRA file: up to 30 GiB
- FASTQ files: up to 550 GiB (17x expansion worst case, but 97% of files produce < 170 GiB FASTQ)
- BAM file: up to ~20 GiB
- Total local disk usage per sample: typically < 200 GiB, worst case ~550 GiB

After each sample, all local files are deleted before the next sample is processed.

---

## 8. Resource Management Summary

### 8.1 Instance sizing

| Component | Instance type | vCPU | RAM | EBS | Count | Mode |
|---|---|---|---|---|---|---|
| Stage 1+2 workers | r7a.2xlarge | 8 | 64 GiB | 550 GiB gp3 | 50 | EC2 Spot |
| NFS index server | c6in.xlarge | 4 | 8 GiB | 50 GiB gp3 | 1 | On-Demand |
| Stage 3 normalization | r6a.xlarge | 4 | 32 GiB | 100 GiB gp3 | 1 | On-Demand |
| Python controller | t3.medium | 2 | 4 GiB | 20 GiB gp3 | 1 | On-Demand |

### 8.2 AutoScaling Group configuration

```
Min instances: 0
Desired instances: 50
Max instances: 60
Instance type: r7a.2xlarge (primary), r6a.2xlarge (fallback)
Allocation strategy: capacity-optimized (for spot availability)
Spot instance interruption behavior: terminate
Health check: EC2 status checks
```

The ASG uses a **mixed instances policy** with r7a.2xlarge as primary and r6a.2xlarge / r7i.2xlarge as fallbacks to improve spot availability (r7a had some unavailability at experiment start per Kica et al. Fig. 9).

### 8.3 Networking

- All resources in a single VPC in **us-east-1** (co-located with NCBI SRA data on S3)
- Workers in a single AZ (to minimize NFS cross-AZ transfer costs) or same AZ as NFS server
- NAT Gateway for outbound internet access (NCBI prefetch)
- VPC endpoint for S3 (free, avoids NAT Gateway charges for S3 uploads)
- VPC endpoint for DynamoDB
- VPC endpoint for SQS

---

## 9. Quality Filtering

### 9.1 Multi-level quality gates

| Gate | Stage | Criterion | Action |
|---|---|---|---|
| Metadata pre-filter | Before Stage 1 | Human origin, Illumina, paired-end, 200 MB–30 GB | Exclude from input set |
| Download validation | Stage 1 | `fasterq-dump` exit code ≠ 0 | Mark FAILED, do not proceed |
| Early stopping | Stage 2 | Mapping rate < 30% after 10% of reads | Kill STAR, mark EARLY_STOPPED |
| Final mapping rate | Stage 2 | Mapping rate < 30% (from Log.final.out) | Mark LOW_QUALITY, exclude from Stage 3 |
| Gene count validation | Stage 3 | Zero counts across all genes | Exclude sample from normalization matrix |
| Per-tissue sample count | Stage 3 | Fewer than 100 good samples | Flag tissue for manual review |

### 9.2 Expected attrition

Based on the large-scale experiment (Kica et al., ICCS 2025):
- Input: ~7,250 SRA files (400 per tissue × 20 tissues, minus some tissues with fewer candidates)
- ~3.8% early-stopped (low mapping rate detected early)
- ~1% processing errors (OOM, corrupt files)
- ~10–15% final mapping rate < 30% (varies by tissue, 57–87% average mapping rate)
- Expected yield: 100–200 good samples per tissue (target met)

---

## 10. Monitoring and Observability

### 10.1 CloudWatch metrics and alarms

| Metric | Source | Alarm threshold |
|---|---|---|
| SQS queue depth | SQS | > 7,500 (messages accumulating) |
| SQS DLQ depth | SQS | > 0 (any failed message) |
| Worker count | ASG | < 40 (spot capacity insufficient) |
| Processing rate | Custom (DynamoDB) | < 5 samples/min across fleet |
| Stage 2 failure rate | Custom (DynamoDB) | > 5% of last 100 samples |
| EBS disk usage | CloudWatch Agent | > 90% on any worker |

### 10.2 Per-sample logging

Each worker emits structured logs to CloudWatch Logs:
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "stage": "alignment",
  "event": "completed",
  "mapping_rate": 0.82,
  "duration_s": 487,
  "star_version": "2.7.10b",
  "index_version": "ensembl_111",
  "instance_id": "i-0abcdef1234567890"
}
```

### 10.3 Dashboard

A CloudWatch dashboard shows:
- Real-time processing progress (samples completed vs. total per tissue)
- Instance count and spot interruption events
- Cost accumulation (from Cost Explorer API)
- Mapping rate distribution histogram

---

## 11. Cost Estimation

### 11.1 Compute costs

Based on validated large-scale experiment results (Kica et al., ICCS 2025):

| Component | Calculation | Cost |
|---|---|---|
| EC2 Spot (r7a.2xlarge) | 1,102 node-hours × ~$0.18/hr (Spot, ~70% discount) | ~$198 |
| EC2 Spot (on-demand equivalent) | 1,102 × $0.6086/hr | $671 (avoided) |
| NFS server (c6in.xlarge) | 24 hours × $0.254/hr | ~$6 |
| Stage 3 (r6a.xlarge) | 20 tissues × 0.5 hr × $0.2268/hr | ~$2 |
| Controller (t3.medium) | 24 hr × $0.0416/hr | ~$1 |
| **Compute subtotal** | | **~$207** |

### 11.2 Storage costs

| Component | Calculation | Cost |
|---|---|---|
| EBS (50 workers × 550 GiB gp3) | 50 × 550 × $0.08/GiB-month × (24hr/720hr) | ~$73 |
| S3 (gene counts, ~50 GiB) | $0.023/GiB-month | < $2 |
| S3 (logs, ~10 GiB) | negligible | < $1 |
| NFS EBS (50 GiB) | $0.08 × 50 × (24/720) | < $1 |
| **Storage subtotal** | | **~$77** |

### 11.3 Data transfer and other costs

| Component | Calculation | Cost |
|---|---|---|
| NFS → workers (cross-AZ) | 50 workers × 29.5 GiB × $0.01/GiB | ~$15 |
| DynamoDB (on-demand) | ~7,250 × 10 writes × $1.25/million | < $1 |
| SQS | ~15,000 messages | < $1 |
| NAT Gateway (NCBI downloads) | 17 TB × $0.045/GiB | ~$783 |
| **Transfer subtotal** | | **~$800** |

### 11.4 NAT Gateway cost mitigation

The NAT Gateway cost for downloading 17 TB of SRA data is the dominant cost. Mitigation strategies:
- **Use NCBI SRA data on S3**: SRA files are hosted in `s3://sra-pub-run-src/` (us-east-1). Using `prefetch` with the `--type sra` flag and configuring SRA Toolkit to use the AWS S3 source avoids NAT Gateway charges entirely if accessed via VPC endpoint for S3. This requires configuring `~/.ncbi/user-settings.mkfg` to prefer the S3 source.
- **VPC Endpoint for S3**: Free, eliminates NAT Gateway for S3 traffic.
- With S3-based SRA access: **NAT Gateway cost drops to near zero**.

### 11.5 Total estimated cost

| Scenario | Estimated cost |
|---|---|
| With NAT Gateway (internet downloads) | ~$1,084 |
| With S3 VPC Endpoint (SRA from S3) | ~$285 |
| Published benchmark (Kica et al., Spot) | ~$477 (includes all overheads) |

The ~$477 figure from the published experiment is the most reliable estimate, as it includes all real-world overheads. The difference from our $285 estimate reflects NFS data transfer, CloudWatch costs, and other minor charges.

**Per-sample cost**: ~$0.066 per FASTQ file processed (from published results).

---

## 12. Testing Approach

### 12.1 Unit testing (per-stage validation)

**Stage 1 test**: Download and convert 5 known SRA files of varying sizes.
```bash
# Test files: 1 small (~200 MB), 2 medium (~2 GB), 1 large (~10 GB), 1 edge case (~30 GB)
python controller.py test-stage1 --sra-ids SRR6192356,SRR20688788,SRR11858779,...
```
Validate:
- FASTQ files are valid (correct format, paired reads have matching counts)
- DynamoDB records are created with correct metadata
- S3 upload succeeds (if enabled)

**Stage 2 test**: Align 5 FASTQ files with known mapping rates.
```bash
python controller.py test-stage2 --sra-ids SRR6192356,SRR20688788,SRR11858779,...
```
Validate:
- `ReadsPerGene.out.tab` is produced
- Mapping rate matches expected range (from published results)
- Early stopping triggers correctly for a known low-quality sample
- DynamoDB records include mapping rate, STAR version, index version

**Stage 3 test**: Normalize a small count matrix (5 samples from one tissue).
```bash
python controller.py test-stage3 --tissue "liver tissues" --max-samples 5
```
Validate:
- Normalized counts are non-negative
- Size factors are reasonable (0.5–2.0 range for balanced libraries)
- Output TSV is well-formed

### 12.2 Integration testing (10-sample end-to-end)

Process 10 SRA files from 2 tissue types (5 per tissue) through all three stages:
```bash
python controller.py run --config test_config.json --max-workers 2
```

Validate:
- All 10 samples complete successfully or are correctly flagged
- Two normalized count matrices are produced
- DynamoDB contains complete metadata for all samples
- No orphaned EBS volumes or running instances after completion
- Total cost < $5

### 12.3 Tissue-scale test (100 samples, 1 tissue)

Process one full tissue type (e.g., "liver tissues") with 100 SRA files to validate:
- AutoScaling Group behavior with 10 workers
- Spot interruption handling (may or may not occur)
- Early stopping across a realistic sample mix
- DESeq2 normalization at target scale
- End-to-end duration estimate extrapolation

### 12.4 Full-scale execution

After all validation passes, run the full pipeline:
```bash
python controller.py run --config production_config.json --max-workers 50
```

Monitor via CloudWatch dashboard. Expected completion time: ~22 hours (from published results: 80,000 seconds total wall-clock time with 50 workers).

### 12.5 Regression testing for version upgrades

When upgrading STAR, SRA Toolkit, Ensembl annotations, or DESeq2:
1. Process the same 50 reference samples (maintained as a "golden set") with old and new versions
2. Compare outputs quantitatively (correlation ≥ 0.99 for gene counts)
3. Document any differences in a version upgrade report
4. Store both old and new outputs in S3 under versioned paths

---

## 13. Deployment Procedure

### 13.1 One-time setup

1. **Build and push Docker images** to ECR:
   ```bash
   docker build -t stage1-download:v1.0.0 ./containers/stage1/
   docker build -t stage2-alignment:v1.0.0 ./containers/stage2/
   docker build -t stage3-deseq2:v1.0.0 ./containers/stage3/
   # Tag and push to ECR
   ```

2. **Generate STAR index** on a high-memory instance (r7a.4xlarge):
   ```bash
   STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir ./star_index_ensembl111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 168632691637
   ```
   Upload to NFS server.

3. **Deploy infrastructure** with Terraform:
   ```bash
   cd terraform/
   terraform init
   terraform plan
   terraform apply
   ```

4. **Populate SRA ID list**: Run metadata queries against NCBI to select SRA IDs per tissue type.
   ```bash
   python controller.py query-sra --tissues-file tissues_list.txt --output sra_ids.json
   ```

### 13.2 Production run

```bash
# Load SRA IDs into DynamoDB and enqueue to SQS
python controller.py load --sra-ids sra_ids.json

# Launch workers
python controller.py start --config production_config.json

# Monitor (or watch CloudWatch dashboard)
python controller.py monitor --interval 60
```

### 13.3 Teardown

```bash
# After all queues are empty and processing is complete
python controller.py stop  # terminates ASG, NFS server
terraform destroy  # removes all infrastructure (optional)
```

---

## 14. Summary of Maintainability Features

| Concern | Solution |
|---|---|
| Stage independence | Each stage has its own container, queue, and S3 prefix; can be rerun independently |
| STAR version upgrades | New container image + new index; validated via golden-set regression test; old/new results coexist |
| Ensembl annotation upgrades | New index in versioned NFS directory; validation against reference samples; DynamoDB records index version |
| Per-sample parameter overrides | DynamoDB fields for `mapping_threshold`, `strandedness`, `star_extra_params` |
| Tissue-specific defaults | `tissue_config.json` loaded by controller at enqueue time |
| Individual sample reprocessing | `controller.py reprocess --sra-id X --stage N` resets DynamoDB and re-enqueues |
| Idempotent reprocessing | DynamoDB conditional writes prevent duplicate processing |
| Batch reprocessing | `controller.py reprocess --tissue X --status FAILED --stage N` for all failures in a tissue |
| Provenance tracking | Every sample records tool versions, index version, worker ID, timestamps |
| Infrastructure reproducibility | Terraform modules, version-pinned container images, renv lockfile for R packages |
| Cost control | Spot instances (50–70% savings), early stopping (23% STAR time savings), VPC endpoints (eliminate NAT) |
