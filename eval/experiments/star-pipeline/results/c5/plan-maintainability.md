# Plan

## AWS RNA-seq Pipeline for Human Transcriptomics Atlas — Maintainability-Focused Implementation Plan

---

## 1. Overview and Guiding Principles

This plan describes an AWS-based pipeline to process approximately 7,250 SRA files (~17 TB compressed) from NCBI across 20 human tissue types (see `tissues_list.txt`), producing uniformly normalized gene expression matrices via STAR 2.7.10b and DESeq2.

The pipeline is grounded in the architecture published in Kica et al. (IEEE Cluster 2024; ICCS 2025; CCGrid 2025), which validated this workload on AWS at 1,000-file scale. The present plan extends that baseline to full 7,250-file scale while applying a **maintainability lens**: explicit module boundaries, externalized configuration, stable inter-stage interfaces, versioned dependencies, and observable state.

**Guiding principles:**

1. **Stage isolation**: Each of the three pipeline stages (Download/Convert, Align, Normalize) is an independently deployable, independently testable unit. Changing STAR parameters must not require touching the download container or the normalization script.
2. **Explicit contracts**: Every stage publishes its outputs to a stable, versioned S3 path. Downstream stages depend on S3 paths, not on runtime state or shared filesystems.
3. **Externalized configuration**: All tuneable values (mapping rate thresholds, instance types, genome release, STAR parameters, thread counts) live in AWS Systems Manager Parameter Store. Scripts consume configuration from the environment; they do not hard-code it.
4. **Tracked state**: Every sample has a lifecycle record in DynamoDB. The record is the source of truth for where the sample is and why it was discarded. This enables resumption after failure and audit of filter decisions.
5. **Versioned dependencies**: The STAR genome index path encodes the genome release and STAR version. Container images are tagged by commit hash. Updating either requires a deliberate versioned release, not an in-place overwrite.

---

## 2. System Architecture Overview

```
┌────────────────────────────────────────────────────────────────────┐
│                        Control Plane                               │
│  Step Functions State Machine  │  DynamoDB (sample registry)      │
│  SQS queues (per stage)        │  Parameter Store (config)         │
│  CloudWatch (metrics + logs)   │  ECR (versioned container images) │
└────────────────────────────────────────────────────────────────────┘
         │                    │                   │
    ┌────▼────┐         ┌─────▼─────┐      ┌──────▼──────┐
    │ Stage 1 │         │  Stage 2  │      │   Stage 3   │
    │Download │ ──S3──► │  STAR     │─S3──►│  DESeq2     │
    │/Convert │         │ Alignment │      │ Normalization│
    │ EC2/Batch│        │ EC2/Batch │      │  EC2/Batch  │
    └─────────┘         └───────────┘      └─────────────┘
         │                    │                   │
         └────────────────────┴───────────────────┘
                              │
                    S3 (persistent outputs)
                    EFS (STAR index, read-only)
```

**AWS services used:**
- **Amazon S3**: All persistent inputs and outputs; inter-stage data exchange
- **AWS Batch**: Managed compute for all three stages; decouples scheduling from instance management
- **Amazon SQS**: Per-stage work queues; decouples producers from consumers
- **AWS Step Functions**: Orchestration of stage dependencies and sample fan-out
- **Amazon DynamoDB**: Sample state registry; lifecycle tracking
- **Amazon EFS**: Read-only STAR genome index shared across alignment workers
- **Amazon ECR**: Versioned container images
- **AWS SSM Parameter Store**: Externalized configuration
- **Amazon CloudWatch**: Logs, metrics, and alarms

---

## 3. Module Boundaries and Interface Contracts

The three stages communicate **exclusively through S3**. No shared filesystem, no shared database records written by one stage and read by another, no in-memory handoff. This makes each stage independently re-runnable, independently testable, and safe to update in isolation.

### 3.1 Stage 1: Download and Convert

**Inputs consumed:**
- SRR accession ID (from SQS message)
- SRA files from NCBI S3 bucket (us-east-1, public, no egress cost within-region)

**Invocation:**
```bash
prefetch ${SRR_ID} -O /scratch/${SRR_ID}/
fasterq-dump --split-files -O /scratch/${SRR_ID}/fastq/ /scratch/${SRR_ID}/${SRR_ID}.sra
gzip /scratch/${SRR_ID}/fastq/*.fastq
aws s3 cp /scratch/${SRR_ID}/fastq/ s3://${BUCKET}/samples/${SRR_ID}/fastq/ --recursive
```

**Outputs written to S3:**
```
s3://${BUCKET}/samples/${SRR_ID}/fastq/${SRR_ID}_1.fastq.gz
s3://${BUCKET}/samples/${SRR_ID}/fastq/${SRR_ID}_2.fastq.gz
s3://${BUCKET}/samples/${SRR_ID}/logs/download.log
```

**Completion signal:** DynamoDB record for `${SRR_ID}` updated to `status=DOWNLOADED`.

**Failure signal:** DynamoDB record updated to `status=DOWNLOAD_FAILED`, `error_msg=<reason>`.

**Idempotency:** Before starting, check whether `s3://${BUCKET}/samples/${SRR_ID}/fastq/${SRR_ID}_1.fastq.gz` already exists and DynamoDB status is `DOWNLOADED`. If so, skip and exit 0. This makes re-queuing safe.

### 3.2 Stage 2: STAR Alignment

**Inputs consumed:**
- SRR accession ID (from SQS message); derived S3 paths for FASTQ
- STAR index: EFS mount at `/mnt/efs/star-index/GRCh38/ensembl-r111/`
- STAR version and parameters: from SSM Parameter Store

**Invocation:**
```bash
# Mount EFS index (handled at container startup via EFS mount point)
aws s3 cp s3://${BUCKET}/samples/${SRR_ID}/fastq/ /scratch/${SRR_ID}/ --recursive

STAR \
  --runThreadN ${STAR_THREADS} \
  --genomeDir /mnt/efs/star-index/GRCh38/ensembl-r111/ \
  --readFilesIn /scratch/${SRR_ID}/${SRR_ID}_1.fastq.gz /scratch/${SRR_ID}/${SRR_ID}_2.fastq.gz \
  --readFilesCommand zcat \
  --outSAMtype BAM SortedByCoordinate \
  --quantMode GeneCounts \
  --outFileNamePrefix /scratch/${SRR_ID}/star/ \
  --outSAMattributes NH HI AS NM

aws s3 cp /scratch/${SRR_ID}/star/ s3://${BUCKET}/samples/${SRR_ID}/star/ --recursive
```

**Outputs written to S3:**
```
s3://${BUCKET}/samples/${SRR_ID}/star/ReadsPerGene.out.tab     ← primary output for DESeq2
s3://${BUCKET}/samples/${SRR_ID}/star/Log.final.out            ← mapping rate
s3://${BUCKET}/samples/${SRR_ID}/star/Log.progress.out         ← early-stopping monitor
s3://${BUCKET}/samples/${SRR_ID}/star/Log.out
```

**BAM files**: BAM files are large (~2–20 GB). For an atlas use-case (gene counts only), BAMs are **not uploaded to S3**; they are discarded after `ReadsPerGene.out.tab` is verified. If BAM retention is required for future use, write to a separate `s3://${BUCKET}/bam/` prefix with a lifecycle policy to S3 Glacier Instant Retrieval.

**Completion signal:** DynamoDB `status=ALIGNED` or `status=LOW_QUALITY` or `status=ALIGN_FAILED`.

**Idempotency:** Check for `ReadsPerGene.out.tab` in S3 and `status=ALIGNED` in DynamoDB before processing.

### 3.3 Stage 3: DESeq2 Normalization

**Inputs consumed:**
- Tissue name (from SQS message)
- S3 prefix `s3://${BUCKET}/samples/` scanned for all SRR IDs with `tissue=${TISSUE}` and `status=ALIGNED` in DynamoDB
- `ReadsPerGene.out.tab` files for all qualifying samples

**Invocation (R script):**
```r
library(DESeq2)

# Read sample manifest from DynamoDB-exported CSV
samples <- read.csv(snakemake@input[["manifest"]])
count_files <- file.path(s3_base, samples$srr_id, "star", "ReadsPerGene.out.tab")

# Load counts (unstranded column from STAR GeneCounts output)
count_matrix <- read_star_counts(count_files)

# DESeq2 normalization
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                              colData = samples,
                              design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized <- counts(dds, normalized = TRUE)

write.table(normalized,
            file = output_path,
            sep = "\t", quote = FALSE, col.names = NA)
```

**Outputs written to S3:**
```
s3://${BUCKET}/atlas/${TISSUE}/normalized_counts.tsv
s3://${BUCKET}/atlas/${TISSUE}/sample_manifest.tsv      ← which SRR IDs contributed
s3://${BUCKET}/atlas/${TISSUE}/run_metadata.json        ← genome release, STAR version, DESeq2 version, date
```

**Completion signal:** DynamoDB tissue-level record `status=NORMALIZED`.

---

## 4. Containerization and Versioning Strategy

Three container images, one per stage, each with a single clear responsibility:

| Image | Tools included | Base image |
|---|---|---|
| `sra-downloader:${GIT_SHA}` | SRA Toolkit 3.x, awscli, jq | `ubuntu:22.04` |
| `star-aligner:${GIT_SHA}` | STAR 2.7.10b, samtools, awscli, Python (early-stop monitor) | `ubuntu:22.04` |
| `deseq2-normalizer:${GIT_SHA}` | R 4.x, DESeq2, BiocManager, awscli | `bioconductor/bioconductor_docker` |

**Tagging policy:**
- Every image is built and pushed on every merge to `main`, tagged with both `${GIT_SHA}` and a semantic version (e.g., `1.2.0`).
- A `latest` tag exists but is **never used in production job definitions**. Production Batch job definitions pin to a specific `${GIT_SHA}` tag.
- AWS Batch job definitions are versioned separately from container images. Updating a container image requires updating the Batch job definition revision, which is a deliberate, auditable action.

**Dependency pinning:**
```dockerfile
# star-aligner Dockerfile (excerpt)
ARG STAR_VERSION=2.7.10b
ARG ENSEMBL_RELEASE=111
LABEL genome.release="${ENSEMBL_RELEASE}" star.version="${STAR_VERSION}"
RUN wget https://github.com/alexdobin/STAR/releases/download/${STAR_VERSION}/STAR_${STAR_VERSION}.tar.gz
```

The genome release and STAR version are **build args**, encoded into image labels. Querying a running container's labels reveals exactly which genome it was built against.

**Container registry lifecycle:**
- ECR lifecycle rules: keep last 10 tagged images; delete untagged images after 7 days.
- Production-used images are tagged with `prod-${DATE}` to prevent lifecycle deletion.

---

## 5. Pipeline Orchestration

### 5.1 Pre-run: Sample Manifest Generation

Before the pipeline begins, a metadata query step creates the sample manifest:

1. Query NCBI SRA metadata API for each tissue in `tissues_list.txt`: filter for human, Illumina, paired-end, compressed size 200 MB–30 GB.
2. Write manifest to `s3://${BUCKET}/manifests/${RUN_ID}/manifest.tsv` (columns: `srr_id`, `tissue`, `compressed_size_mb`, `spots`, `selected`).
3. Initialize DynamoDB records for all selected SRR IDs with `status=PENDING`.

This step runs once before the pipeline and is a separate, testable script (`generate_manifest.py`). The manifest is the single source of truth for which samples are in scope.

### 5.2 Step Functions State Machine

The top-level orchestrator is an AWS Step Functions Express Workflow:

```
ManifestGenerate
    │
    ▼
For each tissue (parallel, Map state):
    │
    ├── For each SRR_ID in tissue (parallel, Map state, concurrency limit 500):
    │       ├── SubmitDownloadJob (Batch)
    │       ├── Wait (EventBridge / Batch completion callback)
    │       ├── SubmitAlignmentJob (Batch)
    │       ├── Wait
    │       └── RecordAlignmentResult (Lambda → DynamoDB)
    │
    ├── WaitAllTissueSamplesComplete
    ├── QualityFilter (Lambda: reads DynamoDB, selects ALIGNED samples above threshold)
    ├── SubmitNormalizationJob (Batch)
    └── RecordTissueComplete
```

**Why Step Functions over raw SQS polling:**
- Stage dependencies (alignment must follow download) are explicit in the state machine graph, not implicit in worker polling logic.
- Failures are visible in the Step Functions console without parsing CloudWatch logs.
- Adding a new stage (e.g., MultiQC quality report) means adding one state to the definition, not modifying worker code.
- Each sample's execution history is independently queryable.

**Concurrency control:** The Map state for sample-level parallelism uses `MaxConcurrency: 500` to avoid flooding SQS/Batch and to stay within AWS Batch compute environment capacity. This is an SSM Parameter: `/pipeline/star/max_concurrency`.

### 5.3 AWS Batch Job Queues

Three separate Batch job queues, one per stage, each backed by a dedicated compute environment:

| Queue | Compute environment | Instance family | vCPU | RAM |
|---|---|---|---|---|
| `download-queue` | Spot, c6i.2xlarge | c6i | 8 | 16 GB |
| `alignment-queue` | Spot, r7a.2xlarge | r7a | 8 | 64 GB |
| `normalization-queue` | On-demand, r7a.2xlarge | r7a | 8 | 64 GB |

Separate queues ensure that a surge in download jobs does not starve alignment jobs, and that the queue for each stage can be tuned (priority, capacity, instance type) independently.

---

## 6. State Tracking: DynamoDB Sample Registry

Every sample has one DynamoDB record throughout its lifecycle. The table is the single source of truth for pipeline state.

**Table: `rna-pipeline-samples`**

| Attribute | Type | Description |
|---|---|---|
| `srr_id` (PK) | String | SRA accession ID |
| `tissue` | String | Tissue type (GSI) |
| `status` | String | Current lifecycle state (GSI) |
| `compressed_size_mb` | Number | From SRA metadata |
| `download_attempt` | Number | Retry counter |
| `align_attempt` | Number | Retry counter |
| `mapping_rate_pct` | Number | From `Log.final.out` |
| `early_stopped` | Boolean | True if alignment was terminated early |
| `filter_reason` | String | Why the sample was excluded (if applicable) |
| `fastq_s3_prefix` | String | S3 path written after Stage 1 |
| `star_s3_prefix` | String | S3 path written after Stage 2 |
| `updated_at` | String | ISO 8601 timestamp |
| `run_id` | String | Pipeline run identifier |

**Lifecycle states:**
```
PENDING → DOWNLOADING → DOWNLOADED → ALIGNING → ALIGNED
                │                        │
          DOWNLOAD_FAILED           ALIGN_FAILED
                                         │
                                   LOW_QUALITY (filtered out)
```

**Global Secondary Indexes:**
- `tissue-status-index` (GSI on `tissue` + `status`): enables querying "all ALIGNED samples for liver tissue" in O(1) for the normalization stage. This is the critical query pattern: before DESeq2 runs, it queries this index to assemble its input manifest.

**Idempotent writes:** All DynamoDB writes use conditional expressions (`condition_expression="attribute_not_exists(srr_id) OR #status = :expected_prev_status"`) to prevent concurrent workers from overwriting a later status with an earlier one.

---

## 7. Data Flow and S3 Bucket Layout

**Single bucket** with prefix-based namespacing (simpler than multi-bucket for cross-prefix operations):

```
s3://rna-atlas-ACCOUNT-REGION/
├── manifests/
│   └── {run_id}/
│       └── manifest.tsv                  # Input: SRR IDs × tissues
├── reference/
│   └── GRCh38/
│       └── ensembl-r111/
│           ├── Homo_sapiens.GRCh38.dna.toplevel.fa
│           ├── Homo_sapiens.GRCh38.111.gtf
│           └── star-2.7.10b-index/       # Index tarball for bootstrap
│               └── star-index.tar.gz
├── samples/
│   └── {srr_id}/
│       ├── fastq/                        # Stage 1 outputs (temporary)
│       │   ├── {srr_id}_1.fastq.gz
│       │   └── {srr_id}_2.fastq.gz
│       ├── star/                         # Stage 2 outputs (permanent)
│       │   ├── ReadsPerGene.out.tab
│       │   ├── Log.final.out
│       │   └── Log.out
│       └── logs/
│           └── download.log
├── atlas/
│   └── {tissue}/
│       ├── normalized_counts.tsv         # Stage 3 outputs
│       ├── sample_manifest.tsv
│       └── run_metadata.json
└── qc/
    └── {run_id}/
        └── multiqc_report.html           # Optional aggregate QC
```

**S3 lifecycle policies:**
- `samples/*/fastq/` prefix: transition to S3 Intelligent-Tiering after 7 days, expire after 30 days. FASTQ files are only needed during alignment; they should not be retained at S3 Standard cost indefinitely.
- `samples/*/star/` prefix: retain permanently (tiny files, ~1 MB each).
- `atlas/` prefix: retain permanently.
- `reference/` prefix: no expiry.

**Inter-stage coupling via S3 paths:** The alignment stage derives its input path from the SRR ID following a fixed convention (`s3://${BUCKET}/samples/${SRR_ID}/fastq/`). This convention is documented once in a shared configuration constant (`FASTQ_S3_PREFIX_TEMPLATE`), used by both Stage 1 (writes) and Stage 2 (reads). If the path convention ever changes, only this constant needs updating.

---

## 8. STAR Genome Index Management

The STAR genome index (Ensembl Release 111, 29.5 GiB) is the pipeline's most important shared resource. Its management is a key maintainability concern: the index version is tightly coupled to alignment results, and rebuilding it requires ~170 GB RAM and several hours.

**Recommended approach: EFS as primary, S3 as authoritative source**

1. **Build the index once** on a dedicated `r6i.8xlarge` (256 GB RAM) instance:
   ```bash
   STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir /mnt/index/GRCh38/ensembl-r111/star-2.7.10b/ \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 240000000000
   ```
   Note: Using Ensembl Release 111 (29.5 GiB) rather than Release 108 (85 GiB). This 12× smaller index loads faster and produces <1% difference in mapping rates, as validated in Kica et al. 2024.

2. **Archive to S3** as the canonical version:
   ```
   s3://rna-atlas/reference/GRCh38/ensembl-r111/star-2.7.10b-index/star-index.tar.gz
   ```

3. **Provision EFS** (`rna-atlas-index` filesystem, Provisioned Throughput: 512 MiB/s) mounted at `/mnt/efs/star-index/`. Populate by untarring the S3 archive onto the EFS volume at pipeline setup time.

4. **Alignment containers** mount the EFS volume at startup. STAR loads the index from `/mnt/efs/star-index/GRCh38/ensembl-r111/star-2.7.10b/` — the path encodes the version explicitly. Workers never write to the EFS mount; it is read-only (`ro` mount option).

**Why not bake the index into the AMI:** An index-in-AMI approach couples genome version to the machine image, requiring a new AMI every time the genome assembly or GTF annotations are updated. This makes tracking "which genome version produced these results" harder and requires AMI lifecycle management in addition to container lifecycle management.

**Why not download from S3 on every alignment job:** Downloading 29.5 GiB per job would add 3–5 minutes startup overhead and potentially create S3 request cost at high parallelism. EFS amortizes this cost across concurrent workers and eliminates per-job download latency.

**Index versioning:** If the genome release changes (e.g., to Ensembl 112), a new subdirectory is created on EFS: `/mnt/efs/star-index/GRCh38/ensembl-r112/star-2.7.10b/`. The old index remains accessible. The active index path is an SSM Parameter (`/pipeline/star/index_path`), updated as a deliberate configuration change, not by mutating the filesystem.

---

## 9. Quality Filtering and Early Stopping

### 9.1 Early Stopping

STAR writes real-time progress to `Log.progress.out` during alignment. A sidecar process monitors this file and terminates STAR if the mapping rate is below the minimum threshold after 10% of reads have been processed. This approach, validated in Kica et al. 2024, saves ~23% of total STAR execution time by short-circuiting alignment of single-cell data (misidentified as bulk RNA-seq) and other low-quality inputs.

**Implementation:**
```python
# early_stop_monitor.py (runs as background thread alongside STAR)
import time, subprocess, re, sys

PROGRESS_FILE = sys.argv[1]
STAR_PID      = int(sys.argv[2])
MIN_MAP_RATE  = float(os.environ.get("MIN_MAPPING_RATE_EARLY_STOP", "30.0"))
CHECK_AFTER_PCT = float(os.environ.get("EARLY_STOP_AFTER_READ_PCT", "10.0"))

while True:
    time.sleep(30)
    stats = parse_progress(PROGRESS_FILE)
    if stats["pct_reads_processed"] >= CHECK_AFTER_PCT:
        if stats["pct_uniquely_mapped"] < MIN_MAP_RATE:
            os.kill(STAR_PID, signal.SIGTERM)
            write_dynamo(srr_id, status="LOW_QUALITY",
                         filter_reason=f"early_stop: {stats['pct_uniquely_mapped']:.1f}% < {MIN_MAP_RATE}%")
            sys.exit(0)
        break  # Passes threshold; stop monitoring
```

The thresholds `MIN_MAPPING_RATE_EARLY_STOP` and `EARLY_STOP_AFTER_READ_PCT` come from SSM Parameter Store and are not hard-coded.

### 9.2 Post-alignment Quality Filter

After STAR completes, the worker reads `Log.final.out` and extracts `% of reads uniquely mapped`. If the final mapping rate is below the **post-alignment threshold** (default: 60%), the sample is marked `LOW_QUALITY` in DynamoDB and excluded from normalization.

```python
FINAL_MIN_MAP_RATE = float(ssm.get_parameter("/pipeline/star/min_mapping_rate_final"))

with open("Log.final.out") as f:
    mapping_rate = extract_mapping_rate(f.read())  # parse "% of reads uniquely mapped"

if mapping_rate < FINAL_MIN_MAP_RATE:
    update_dynamo(srr_id, status="LOW_QUALITY",
                  mapping_rate_pct=mapping_rate,
                  filter_reason=f"final_map_rate {mapping_rate:.1f}% < {FINAL_MIN_MAP_RATE}%")
else:
    update_dynamo(srr_id, status="ALIGNED", mapping_rate_pct=mapping_rate)
```

**Rationale for two thresholds:**
- The early-stop threshold (30%) is aggressive — it exits fast for obviously bad samples without finishing alignment.
- The post-alignment threshold (60%) is the biological quality gate — it uses the full alignment result.
Both are configurable independently.

### 9.3 Minimum Sample Count Gate

Before invoking DESeq2 normalization, the orchestrator queries DynamoDB for `status=ALIGNED AND tissue=<TISSUE>`. If fewer than 20 samples pass quality filtering for a tissue, normalization is skipped and a `INSUFFICIENT_SAMPLES` status is written to the tissue-level DynamoDB record. DESeq2's size factor estimation becomes unreliable below this threshold.

This threshold is also an SSM Parameter (`/pipeline/deseq2/min_samples_per_tissue`), defaulting to 20.

---

## 10. Resource Management and Instance Sizing

### Download & Convert (Stage 1)
- **Instance**: `c6i.2xlarge` (8 vCPU, 16 GB RAM) Spot
- **EBS**: 200 GB gp3, deleted after job completes
- **Rationale**: This stage is I/O and network-bound, not memory-intensive. The 80 GB in the HPC SLURM script is grossly oversized for download; `c6i.2xlarge` is cost-optimal.
- **Max concurrency**: 200 simultaneous download jobs (controlled by Step Functions Map state)

### STAR Alignment (Stage 2)
- **Instance**: `r7a.2xlarge` (8 vCPU, 64 GB RAM) Spot — validated as optimal in Kica et al. 2025
- **EBS**: 550 GB gp3, 500 IOPS (as validated in serverless paper — sufficient throughput without bottleneck)
- **Memory allocation**: STAR index (~30 GB) + FASTQ buffers + alignment intermediates ≈ 48–55 GB; 64 GB provides headroom. Note: The HPC scripts allocated 180 GB — a significant overallocation driven by the older, larger Ensembl 108 index (~85 GB). With Ensembl 111 (29.5 GB), 64 GB is sufficient.
- **STAR threads**: `--runThreadN 8` (matching vCPU count)
- **Max concurrency**: 500 simultaneous alignment jobs

### DESeq2 Normalization (Stage 3)
- **Instance**: `r7a.2xlarge` (8 vCPU, 64 GB RAM) On-demand (not Spot — job is short, interruption recovery overhead is disproportionate)
- **EBS**: 50 GB gp3 (count matrices are small)
- **Parallelism**: 20 jobs (one per tissue), run concurrently after all samples for each tissue complete

### Index Build (one-time)
- **Instance**: `r6i.8xlarge` (32 vCPU, 256 GB RAM) On-demand
- **Rationale**: `--limitGenomeGenerateRAM 168632691637` from the HPC scripts requires ~157 GB RAM. `r6i.8xlarge` at 256 GB provides adequate headroom.

### Spot Interruption Handling
AWS Batch re-queues interrupted Spot jobs automatically if configured with `JobRetryStrategy`. The DynamoDB idempotency check in each worker ensures re-queued jobs that find completed outputs exit cleanly without re-doing work.

---

## 11. Error Handling

| Failure type | Detection mechanism | Response |
|---|---|---|
| Download fails (network error) | Non-zero exit code, missing S3 output | Retry up to 3 times (exponential backoff via Batch retry strategy); after 3 retries, status=`DOWNLOAD_FAILED` |
| `fasterq-dump` OOM / corrupt SRA | Non-zero exit code | Mark `DOWNLOAD_FAILED`, log specific error; do not retry (likely bad SRA file) |
| Non-human data (false positive) | Low mapping rate detected by early stop | Status=`LOW_QUALITY`, filter_reason=`early_stop` |
| STAR OOM (file > 60 GB FASTQ) | OOM kill signal | Re-submit on `r7a.4xlarge` (128 GB) Batch queue (fallback queue); if OOM again, mark `ALIGN_FAILED` |
| Spot interruption | AWS `InstanceTerminating` event via Batch | Batch automatically retries; DynamoDB idempotency prevents double processing |
| DESeq2 normalization fails | Non-zero R exit code | Alert via CloudWatch alarm; human intervention required (rare event) |
| Insufficient samples for tissue | Sample count below threshold | Skip normalization, record `INSUFFICIENT_SAMPLES`; alert SNS topic |

**Dead Letter Queue:** Each SQS queue has a DLQ. Messages that fail processing after all retries are routed to the DLQ for manual inspection. A CloudWatch alarm fires when DLQ depth exceeds 10 messages.

**Blast radius containment:** A single sample failure never blocks other samples. A tissue with widespread failures (e.g., all samples are single-cell mis-classified) is flagged via `INSUFFICIENT_SAMPLES` and does not block other tissues.

---

## 12. Configuration Management

All pipeline parameters are stored in AWS SSM Parameter Store under the `/pipeline/` prefix. Scripts read parameters at startup using the AWS SDK. No parameter is hard-coded in scripts or container images.

| Parameter path | Example value | Description |
|---|---|---|
| `/pipeline/star/version` | `2.7.10b` | STAR version (informational) |
| `/pipeline/star/index_path` | `/mnt/efs/star-index/GRCh38/ensembl-r111/star-2.7.10b/` | EFS index path |
| `/pipeline/star/threads` | `8` | `--runThreadN` value |
| `/pipeline/star/min_mapping_rate_final` | `60.0` | Post-alignment quality threshold (%) |
| `/pipeline/star/min_mapping_rate_early_stop` | `30.0` | Early-stop threshold (%) |
| `/pipeline/star/early_stop_after_read_pct` | `10.0` | When to evaluate early stop (% reads) |
| `/pipeline/deseq2/min_samples_per_tissue` | `20` | Minimum qualifying samples for normalization |
| `/pipeline/batch/alignment_max_concurrency` | `500` | Step Functions Map MaxConcurrency |
| `/pipeline/s3/bucket` | `rna-atlas-123456789-us-east-1` | Output bucket |
| `/pipeline/ensembl/genome_release` | `111` | Ensembl release used (audit trail) |

**Change management:** Updating a threshold (e.g., raising the minimum mapping rate from 60% to 70%) is a single SSM parameter update, not a code change. The update is auditable in SSM Parameter Store's history. If a parameter change causes unexpected behavior, it can be rolled back with a single SSM CLI call.

---

## 13. Testing Approach

### 13.1 Unit Tests

Each stage script is unit-tested in isolation:

- **`test_download_worker.py`**: Mock `prefetch` and `fasterq-dump` binaries (exit 0 / exit 1); verify DynamoDB status transitions; verify S3 upload calls; verify idempotency (script exits 0 when output already exists).
- **`test_align_worker.py`**: Mock STAR binary; verify early-stop monitor triggers correctly at given progress-file contents; verify mapping rate parsing from `Log.final.out`; verify threshold decisions.
- **`test_deseq2_normalizer.R`**: Unit-test `read_star_counts()` function with fixture `ReadsPerGene.out.tab` files; verify column selection (unstranded, column 2); verify output format.
- **`test_early_stop_monitor.py`**: Feed synthetic `Log.progress.out` content; verify SIGTERM is sent at the correct threshold.

### 13.2 Integration Test: Micro Subset

A "smoke test" run processes **5 SRR IDs** (one per 5 selected tissues), using a known-good curated list with expected mapping rates. This run:
- Deploys to a `dev` AWS environment (separate account or separate S3 prefix)
- Runs the full Step Functions state machine end-to-end
- Validates outputs: `ReadsPerGene.out.tab` has expected gene count (≥20,000 genes), `Log.final.out` mapping rate ≥ 70%, `normalized_counts.tsv` shape matches expected gene × sample dimensions
- Takes approximately 2–3 hours (limited by STAR alignment of 5 samples serially)

### 13.3 Integration Test: Tissue-level Subset

Before full-scale execution, run **1 tissue** (e.g., liver tissue) at full scale (~400 candidate samples). This validates:
- Spot interruption handling (at realistic scale)
- SQS throughput at hundreds of concurrent jobs
- DESeq2 normalization with realistic sample count
- Cost estimator accuracy (compare projected vs actual)
- EFS throughput under concurrent read load

### 13.4 Known-Bad Sample Test

Include 3 deliberately bad samples in the test run:
1. A non-human SRR ID (should trigger early stop and `LOW_QUALITY`)
2. A single-cell library (should trigger early stop)
3. A corrupt/empty SRA file (should trigger `DOWNLOAD_FAILED`)

Verify that these samples are correctly isolated and do not block other samples or the normalization step.

### 13.5 Regression Test for Output Format

The DESeq2 output TSV schema (column order, row names, value precision) is validated by a schema test that runs after every normalization job:
```python
def test_normalized_counts_schema(tsv_path):
    df = pd.read_csv(tsv_path, sep='\t', index_col=0)
    assert df.index.dtype == object         # Gene IDs are strings
    assert df.shape[0] >= 20000            # At least 20k genes
    assert (df.values >= 0).all()          # No negative counts
    assert not df.isnull().any().any()     # No NaN values
```

---

## 14. Cost Estimation

Based on Kica et al. (ICCS 2025): 1,000 SRA files (2.35 TB) processed in 138.6 hours on 20 EC2 `r7a.2xlarge` instances at ~$96 total. Extrapolating to 7,250 files with similar size distribution (97% < 10 GB):

### Compute Costs

| Stage | Unit | Quantity | Rate | Subtotal |
|---|---|---|---|---|
| Download (c6i.2xlarge Spot) | sample | 7,250 | ~$0.04/sample | ~$290 |
| STAR alignment (r7a.2xlarge Spot) | instance-hour | ~21,000 | ~$0.032/hr (Spot) | ~$672 |
| DESeq2 normalization (r7a.2xlarge On-Demand) | instance-hour | ~40 | ~$0.50/hr | ~$20 |
| Index build (r6i.8xlarge, one-time) | instance-hour | 12 | ~$2.50/hr | ~$30 |
| **Compute total** | | | | **~$1,012** |

### Storage Costs

| Resource | Size | Rate | Monthly cost |
|---|---|---|---|
| EFS (STAR index, provisioned 512 MiB/s) | 30 GB | $0.30/GB + $0.08/MiB/s | ~$50/month during run |
| EBS volumes (alignment, ephemeral) | 550 GB × 7,250 × avg 2 hr | $0.08/GB-month | ~$440 |
| S3 (FASTQ, temporary, auto-deleted after 30d) | ~50 TB peak | $0.023/GB | ~$150 during month |
| S3 (count files, logs, outputs) | ~50 GB | $0.023/GB | ~$1.15/month ongoing |
| **Storage total (run period)** | | | **~$640** |

### Auxiliary Services

| Service | Estimated cost |
|---|---|
| SQS | ~$2 |
| DynamoDB (7,250 items, write-heavy) | ~$5 |
| Step Functions (Express, millions of state transitions) | ~$10 |
| CloudWatch Logs (7,250 log groups) | ~$20 |
| ECR image storage | ~$5 |
| **Auxiliary total** | **~$42** |

**Total estimated cost: ~$1,694** (on-demand/partial-Spot mix)

With aggressive Spot usage (70% discount on all compute): **~$800–900**.

With Fargate Spot (for alignment): the 2025 serverless paper reports ~$50 for 1,000 files on Fargate Spot, implying ~$360 for 7,250 files — though this excludes EFS and EBS costs.

**Recommended budget**: allocate **$1,500–2,000** for the full run, covering spot interruption-driven retries and storage overlap during processing.

---

## 15. Coupling Analysis and Maintainability Risks

### 15.1 Tightly Coupled Components

| Coupling | Risk | Mitigation |
|---|---|---|
| STAR version ↔ index | Upgrading STAR requires rebuilding index (hours, ~$30) | Encode both in S3/EFS path; keep old index until new one validated |
| STAR `ReadsPerGene.out.tab` column format ↔ DESeq2 reader | STAR output format change breaks normalization silently | Schema test on every DESeq2 run; pin STAR version in container |
| Tissue name strings ↔ S3 paths and DynamoDB keys | Renaming a tissue (e.g., "nervous cells" → "neuron") requires data migration | Treat tissue names as immutable IDs; use a separate display-name mapping |
| SRA accession list ↔ genome version | Re-running old SRR IDs against a new genome produces incomparable results without versioning | `run_metadata.json` per tissue records genome release; DynamoDB records `genome_release` per sample |
| FASTQ gzip encoding ↔ STAR `--readFilesCommand` | If FASTQ is not gzipped, `zcat` command breaks | Document and test this contract; fail fast in alignment worker if `readFilesCommand` doesn't match file type |

### 15.2 Unclear Boundaries in the HPC Reference Scripts

The original SLURM scripts reveal several decisions that would become costly at AWS scale:

- **`star.slurm` uses `--soloType CB_UMI_Simple`**: This flag is for single-cell data. The task specification requires `--quantMode GeneCounts` for bulk RNA-seq. These parameters are mutually incompatible. The AWS pipeline must use `--quantMode GeneCounts` and must not inherit the CB_UMI flags from the HPC scripts verbatim.
- **`fastq-dump` vs `fasterq-dump`**: The SRA script uses the older `fastq-dump`; the published papers use `fasterq-dump` (parallel, faster). The AWS pipeline must use `fasterq-dump`.
- **No idempotency**: HPC scripts use `mkdir -p` and overwrite outputs. AWS scripts must implement explicit skip-if-done logic.
- **Hardcoded email for SLURM notifications**: Replace with SNS topic for failure alerting.

### 15.3 Future Change Scenarios and Their Cost

| Change | Impact without this plan | Impact with this plan |
|---|---|---|
| Update genome to Ensembl 112 | Rebuild index, update all scripts with new path, test | Update one SSM parameter; rebuild index to new EFS path; new S3 prefix; all existing samples remain valid |
| Raise mapping rate threshold from 60% to 70% | Edit scripts, rebuild containers, re-deploy | Update one SSM parameter; re-queue ALIGNED samples for re-evaluation via DynamoDB scan |
| Add a MultiQC QC reporting stage | Modify existing alignment worker | Add new Step Functions state; new container; no changes to existing stages |
| Re-run only a specific tissue | No tracking; manual grep through logs | DynamoDB query: `tissue=liver AND status=ALIGNED`; re-submit manifest for that tissue |
| Upgrade STAR to 2.8.x | Unclear which files were produced with which version | New container tag; new EFS index path; DynamoDB records `star_version` per sample |

---

## 16. Deployment Checklist

Before the production run:

1. [ ] STAR index built and uploaded to S3, then to EFS — verified by test alignment
2. [ ] All three container images built, tested, pushed to ECR with version tags
3. [ ] AWS Batch compute environments and job queues created (via Terraform/CloudFormation)
4. [ ] Step Functions state machine deployed
5. [ ] DynamoDB table created with correct GSIs
6. [ ] SSM Parameter Store populated
7. [ ] S3 bucket created with lifecycle policies
8. [ ] EFS mount targets provisioned in each AZ
9. [ ] Smoke test (5 samples) passed
10. [ ] Tissue-level integration test (1 tissue, ~400 candidates) passed
11. [ ] CloudWatch alarms set: DLQ depth, alignment failure rate > 5%, normalization failure

---

## Self-Assessment

### 1. Blind Spots

**a) Genomics domain nuances:** The plan focuses on architecture and maintainability patterns, but de-emphasizes biology-specific decisions: specifically, the choice of "unstranded" vs strand-aware column from STAR's `ReadsPerGene.out.tab` (columns 2, 3, or 4 correspond to unstranded, forward-stranded, and reverse-stranded). The HPC DESeq2 script does not address this selection. The wrong column choice produces biologically incorrect expression values — a correctness issue that no amount of clean architecture prevents. This requires domain expert sign-off.

**b) NCBI SRA egress and rate limits:** The plan treats SRA download as simple S3 copy. In practice, NCBI may impose rate limits on `prefetch` or AWS may charge egress fees if SRA data is accessed from outside us-east-1. The plan assumes in-region access is free, but this should be verified against current NCBI SRA AWS hosting agreements.

**c) DESeq2 normalization assumptions:** DESeq2's `estimateSizeFactors()` assumes a majority of genes are not differentially expressed across samples. When normalizing across diverse samples from public databases (mixed protocols, labs, conditions), this assumption may be violated, producing biologically questionable size factors. The plan does not address normalization robustness or alternative approaches (e.g., TMM normalization, SCnorm for single-cell contamination).

### 2. Low Confidence Areas

**a) Cost estimates:** The $1,500–2,000 estimate is extrapolated from a 1,000-file experiment in 2024. AWS pricing changes, Spot market variability (especially for memory-optimized instances which have higher interruption rates), and the variance in FASTQ sizes within the 7,250-file dataset all create significant uncertainty. The actual cost could be 50% higher or lower.

**b) EFS throughput under 500 concurrent STAR readers:** The plan recommends EFS with 512 MiB/s provisioned throughput for 500 concurrent alignment workers all reading the same STAR index. Whether 512 MiB/s is sufficient for 500 simultaneous `mmap()` reads of a 30 GB index is not validated by the referenced papers (which tested at most 20 concurrent instances). Under-provisioning EFS throughput could cause STAR index load times to explode from 5–10 minutes to much longer, dramatically increasing cost. An EFS throughput load test with 50–100 concurrent readers is recommended before full-scale deployment.

**c) Step Functions cost at 7,250 samples:** AWS Step Functions Express Workflows charge per state transition. A 7,250-sample run with ~20 state transitions per sample = ~145,000 state transitions at $1 per million = ~$0.15. Standard Workflows are more expensive ($0.025 per 1,000 state transitions = $3.625). This is negligible, but if the state machine has more states than estimated, the cost could be higher.

### 3. Suggestions for Other Analytical Perspectives

**For the performance reviewer:** Examine the EFS vs AMI-baked index tradeoff more carefully. The EFS approach trades startup time for manageability, but at 500 concurrent STAR jobs all doing random reads of a 30 GB index, EFS I/O patterns need profiling. Also examine STAR's `--genomeCacheSize` flag and shared-memory mode (`--genomeLoad LoadAndKeep`) which can let multiple STAR processes on the same EC2 instance share a single in-memory index copy — relevant if instance-level parallelism (multiple STAR jobs per instance) is considered.

**For the security reviewer:** The plan uses a single S3 bucket with prefix-based isolation. Examine whether the SRA download containers need broad S3 write permissions, and whether IAM roles are scoped tightly enough. The DynamoDB table contains sample-level provenance data — consider whether any of the SRA metadata (sample donor information, disease state) requires data governance controls.

**For the critical reviewer:** Challenge the choice of Step Functions over the simpler SQS+polling architecture validated in the papers. The published approach (SQS + AutoScaling EC2) is battle-tested at scale; Step Functions adds complexity (state machine definition, execution history limits, Express vs Standard cost tradeoffs). For a pipeline that runs once or twice a year, the operational overhead of Step Functions may not be justified. Also challenge the decision to not retain BAM files — if future analyses (e.g., splice junction detection, variant calling) need BAMs, reprocessing 17 TB of SRA would cost more than storing BAMs in Glacier.
