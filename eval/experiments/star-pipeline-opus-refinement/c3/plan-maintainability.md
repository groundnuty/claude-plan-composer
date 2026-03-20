# Plan

## AWS-Based RNA-seq Transcriptomics Atlas Pipeline — Maintainability-Focused Implementation Plan

This plan describes how to migrate the existing SLURM-based STAR RNA-seq pipeline to AWS, processing ~7,250 SRA samples across 20 human tissue types into normalized gene expression matrices. The plan emphasizes modularity, reusability, analyzability, and testability throughout.

---

## 1. Architecture Overview

### 1.1 High-Level Design

The pipeline consists of four decoupled stages, each independently deployable and testable:

```
┌─────────────┐    ┌──────────────┐    ┌───────────────┐    ┌──────────────┐
│  Stage 0    │    │  Stage 1     │    │  Stage 2      │    │  Stage 3     │
│  Index      │───>│  Download &  │───>│  STAR         │───>│  DESeq2      │
│  Build      │    │  Convert     │    │  Alignment    │    │  Normalize   │
└─────────────┘    └──────────────┘    └───────────────┘    └──────────────┘
    (once)           (per sample)        (per sample)        (per tissue)
```

**Key architectural decision**: Each stage is a self-contained container image with a well-defined contract (input paths, output paths, exit codes, log format). Stages communicate exclusively through S3 paths and a shared metadata store (DynamoDB), never through direct coupling.

### 1.2 AWS Services

| Service | Role | Justification |
|---|---|---|
| **AWS Batch** | Job scheduling, dependency management, per-sample parallelism | Native support for job dependencies, spot instances, retry policies, and container-based workloads. Simpler than Step Functions for embarrassingly parallel jobs. |
| **Amazon S3** | Persistent storage for inputs, outputs, genome index, intermediates | Durability, cost-effective for 17 TB+, co-located with SRA data in us-east-1 |
| **Amazon ECR** | Container image registry | Tight integration with Batch; versioned images per stage |
| **Amazon DynamoDB** | Sample tracking and metadata store | Low-latency key-value lookups for per-sample status; survives job restarts |
| **Amazon CloudWatch** | Logging and metrics | Centralized log aggregation, alerting on failure rates |
| **AWS Lambda** | Lightweight orchestration triggers (Stage 3 trigger, quality gate checks) | Event-driven, no idle cost |

### 1.3 Region

All resources deploy in **us-east-1** to co-locate with the NCBI SRA S3 bucket, minimizing data transfer costs and latency.

---

## 2. Modularity and Component Design

### 2.1 Component Boundaries

Each pipeline stage is encapsulated as:

1. **A Docker image** (stored in ECR) containing the tool and a wrapper script
2. **A job definition** in AWS Batch specifying resource requirements
3. **An interface contract** defined by environment variables and S3 path conventions

This separation means any stage can be:
- Tested independently with mock inputs
- Replaced (e.g., swapping STAR for HISAT2) without touching other stages
- Versioned independently (image tag = tool version + wrapper version)

### 2.2 Interface Contracts

Each stage reads from and writes to well-defined S3 paths:

```
s3://atlas-pipeline-{env}/
├── config/
│   └── tissues_list.txt
├── reference/
│   ├── genome/                          # Reference FASTA + GTF
│   └── star-index/                      # Prebuilt STAR index (~30 GB)
├── samples/{tissue}/{sample_id}/
│   ├── sra/                             # Downloaded .sra file
│   ├── fastq/                           # Converted FASTQ files
│   ├── star-output/                     # STAR BAM + gene counts
│   │   └── ReadsPerGene.out.tab
│   └── logs/
│       ├── download.log
│       ├── alignment.log
│       └── alignment_metrics.json       # Structured metrics
├── results/{tissue}/
│   └── normalized_counts.tsv
└── manifests/
    └── {tissue}_sample_list.csv         # SRR IDs + metadata per tissue
```

**Why this matters for maintainability**: New developers can understand data flow by inspecting S3 paths alone. Debugging a failed sample requires looking at exactly one path (`samples/{tissue}/{sample_id}/logs/`). Re-running a single stage for a single sample is trivial.

### 2.3 Container Images

**Stage 0 — Index Builder** (`atlas-star-index:1.0`)
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y star=2.7.11b awscli
COPY scripts/build_index.sh /opt/
ENTRYPOINT ["/opt/build_index.sh"]
```

**Stage 1 — Download & Convert** (`atlas-sra-download:1.0`)
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y sra-toolkit awscli
COPY scripts/download_and_convert.sh /opt/
ENTRYPOINT ["/opt/download_and_convert.sh"]
```

**Stage 2 — STAR Alignment** (`atlas-star-align:1.0`)
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y star=2.7.11b awscli jq
COPY scripts/align.sh /opt/
ENTRYPOINT ["/opt/align.sh"]
```

**Stage 3 — DESeq2 Normalization** (`atlas-deseq2:1.0`)
```dockerfile
FROM rocker/r-ver:4.3
RUN R -e "BiocManager::install(c('DESeq2', 'tximport', 'readr', 'dplyr'))"
COPY scripts/normalize.R /opt/
COPY scripts/normalize_wrapper.sh /opt/
ENTRYPOINT ["/opt/normalize_wrapper.sh"]
```

**Maintainability note**: Each image pins tool versions explicitly. The `rocker/r-ver` base image is the standard for reproducible R environments. All images use wrapper shell scripts that handle S3 I/O, keeping the core bioinformatics logic separable from cloud plumbing.

### 2.4 Metadata Tracking (DynamoDB)

A single DynamoDB table `atlas-sample-status` tracks every sample through the pipeline:

| Attribute | Type | Description |
|---|---|---|
| `sample_id` (PK) | String | SRR accession |
| `tissue` (GSI PK) | String | Tissue type |
| `stage` | String | `pending`, `downloading`, `downloaded`, `aligning`, `aligned`, `failed`, `filtered` |
| `download_size_mb` | Number | Compressed SRA file size |
| `mapping_rate` | Number | STAR uniquely-mapped read percentage |
| `error_message` | String | Failure reason if applicable |
| `last_updated` | String | ISO 8601 timestamp |
| `attempts` | Number | Retry count |

**Why DynamoDB over a simple CSV/S3 manifest**: Concurrent workers can atomically update status without race conditions. A GSI on `tissue` + `stage` enables queries like "how many liver samples have passed alignment?" — essential for knowing when Stage 3 can launch.

---

## 3. Pipeline Orchestration

### 3.1 Job Submission Strategy

A Python orchestrator script (`orchestrate.py`) handles job submission and dependency management. This script is the **only** component that knows about AWS Batch APIs; all other components are cloud-agnostic.

```python
# Pseudocode for orchestrate.py
def run_pipeline(tissue: str, sample_ids: list[str]):
    # Stage 1: Submit download jobs (array job)
    download_job = batch.submit_job(
        jobName=f"download-{tissue}",
        jobDefinition="atlas-sra-download",
        arrayProperties={"size": len(sample_ids)},
        parameters={"tissue": tissue, "sample_ids": json.dumps(sample_ids)},
        containerOverrides={"environment": [
            {"name": "TISSUE", "value": tissue},
            {"name": "S3_BUCKET", "value": BUCKET},
        ]},
    )

    # Stage 2: Submit alignment jobs with dependency on download
    align_job = batch.submit_job(
        jobName=f"align-{tissue}",
        jobDefinition="atlas-star-align",
        arrayProperties={"size": len(sample_ids)},
        dependsOn=[{"jobId": download_job["jobId"], "type": "N_TO_N"}],
        parameters={"tissue": tissue, "sample_ids": json.dumps(sample_ids)},
    )

    # Stage 3: Submit normalization with dependency on all alignments
    batch.submit_job(
        jobName=f"normalize-{tissue}",
        jobDefinition="atlas-deseq2",
        dependsOn=[{"jobId": align_job["jobId"], "type": "SEQUENTIAL"}],
        parameters={"tissue": tissue},
    )
```

**Why AWS Batch array jobs with N_TO_N dependencies**: Each download job at array index `i` feeds exactly into alignment job at array index `i`. This avoids submitting 7,250 individual jobs and keeps the dependency graph manageable.

### 3.2 Per-Tissue Independence

Each tissue type is an independent pipeline run. This means:
- Tissues can be processed in any order or concurrently
- A failure in "liver tissues" does not block "kidney cells"
- Re-processing a single tissue is a self-contained operation

### 3.3 Concurrency Control

AWS Batch compute environments set a maximum vCPU limit. For Stage 2 (alignment), which requires 32 GB RAM per job, the limit is sized to allow ~50 concurrent alignment jobs (50 x 32 GB = 1.6 TB RAM across r6i.xlarge instances). Stage 1 (download) can run at higher concurrency (~200 concurrent jobs) since it is I/O-bound and uses smaller instances.

---

## 4. Resource Management

### 4.1 Compute Environments

| Stage | Instance Type | vCPUs | RAM | Storage | Justification |
|---|---|---|---|---|---|
| Stage 0 (Index) | `r6i.4xlarge` | 16 | 128 GB | 200 GB gp3 | Index generation needs ~160 GB RAM per SLURM script; 128 GB sufficient with STAR's `--limitGenomeGenerateRAM` |
| Stage 1 (Download) | `m6i.large` | 2 | 8 GB | 100 GB gp3 | I/O-bound; small instances, high concurrency |
| Stage 2 (Alignment) | `r6i.xlarge` | 4 | 32 GB | 200 GB gp3 | STAR genome index ~27 GB in RAM; 32 GB provides headroom. 4 vCPUs for `--runThreadN 4` |
| Stage 3 (Normalize) | `r6i.xlarge` | 4 | 32 GB | 50 GB gp3 | DESeq2 loads all count matrices for a tissue (~200 samples) |

**Why `r6i` family**: Memory-optimized instances, required by STAR's large in-memory index. Intel-based `r6i` offers better price/performance than `r5` and is widely available on spot.

### 4.2 Spot Instance Strategy

- **Stage 1 (Download)**: 100% Spot. Downloads are idempotent and restartable. Bid at on-demand price.
- **Stage 2 (Alignment)**: 80% Spot / 20% On-Demand. Alignment is the most expensive stage; spot savings are substantial (~60-70% discount). On-demand fallback ensures progress even during spot shortages.
- **Stage 3 (Normalize)**: On-Demand. Runs once per tissue (20 jobs total); cost is negligible.

**Spot interruption handling**: AWS Batch automatically retries interrupted spot jobs on new instances. Each container script checks for existing partial output on S3 and resumes or restarts accordingly (see Section 6).

### 4.3 Storage Provisioning

| Data | Size | Storage Tier | Lifecycle |
|---|---|---|---|
| STAR genome index | ~30 GB | S3 Standard | Permanent |
| Downloaded SRA files | ~17 TB total | Local EBS (ephemeral) | Deleted after FASTQ conversion |
| FASTQ files | ~50 TB total (uncompressed) | Local EBS (ephemeral) | Deleted after alignment |
| STAR output (BAM + counts) | ~15 TB total | S3 Standard → IA after 30 days | BAM files optional; ReadsPerGene.out.tab is small |
| Gene count files only | ~500 MB total | S3 Standard | Permanent |
| Normalized matrices | ~100 MB total | S3 Standard | Permanent — final output |

**Key insight**: Intermediate files (SRA, FASTQ, BAM) are enormous but transient. They should live only on local EBS attached to the processing instance and be deleted immediately after the next stage extracts what it needs. Only gene count tables and normalized matrices persist to S3.

To minimize storage costs, the download-and-convert stage and the alignment stage can be **chained within a single container** for each sample, so FASTQ files never touch S3. This is the recommended approach (see Section 5.2 for the trade-off analysis).

### 4.4 EBS Volume Sizing

Each alignment job needs local scratch space for:
- STAR genome index download from S3: ~30 GB
- Input FASTQ files: up to 60 GB (for a 30 GB compressed SRA file)
- STAR output (BAM): up to 60 GB
- Total: ~150 GB worst case

Provision **200 GB gp3** EBS per alignment instance. AWS Batch launch templates configure this automatically.

---

## 5. Data Flow

### 5.1 Stage-by-Stage Data Flow

```
Stage 0: Reference FASTA + GTF → STAR genomeGenerate → s3://…/reference/star-index/
         (one-time, ~45 min on r6i.4xlarge)

Stage 1: SRA accession → prefetch (download .sra) → fasterq-dump (convert to FASTQ)
         → Upload FASTQ to s3://…/samples/{tissue}/{id}/fastq/
         (per sample, ~10-30 min depending on file size)

Stage 2: Download STAR index from S3 to local NVMe/EBS
         → Download FASTQ from S3
         → STAR alignment with --quantMode GeneCounts
         → Upload ReadsPerGene.out.tab to s3://…/samples/{tissue}/{id}/star-output/
         → Upload alignment_metrics.json to s3://…/samples/{tissue}/{id}/logs/
         → Delete local intermediates
         (per sample, ~15-60 min depending on read count)

Stage 3: Download all ReadsPerGene.out.tab for tissue from S3
         → R script: DESeq2 size factor normalization
         → Upload normalized_counts.tsv to s3://…/results/{tissue}/
         (per tissue, ~5-15 min)
```

### 5.2 Chained vs. Separate Download+Alignment

**Option A — Separate stages (recommended for maintainability)**:
- Stage 1 uploads FASTQ to S3; Stage 2 downloads it
- Pro: Each stage is independently testable and retriable
- Pro: A failed alignment doesn't require re-downloading
- Con: FASTQ files transit through S3 (~50 TB of writes + reads = ~$500 transfer cost)

**Option B — Chained single container**:
- One container runs download → convert → align → upload counts
- Pro: No FASTQ S3 transfer; less storage cost
- Con: A STAR failure requires re-downloading the SRA file
- Con: Harder to debug which sub-step failed
- Con: Container has mixed resource requirements (I/O-heavy download + RAM-heavy alignment)

**Recommendation**: Use **Option A** (separate stages) for the initial implementation. The $500 S3 transfer cost is small relative to total pipeline cost (~$3,000-5,000). The maintainability benefits — independent retries, clearer debugging, simpler containers — outweigh the marginal cost. If cost becomes a concern at scale, Option B can be adopted later by combining the two Docker images, without changing the orchestrator (just remove the dependency and delete the download job definition).

### 5.3 STAR Index Distribution

The STAR genome index (~30 GB) must be available to every alignment job. Three options:

| Approach | Latency | Cost | Complexity |
|---|---|---|---|
| Download from S3 per job | ~3-5 min per job | S3 GET costs × 7,250 | Low |
| Pre-baked into AMI | 0 (already on disk) | AMI storage cost | Medium — requires custom AMI |
| Shared EFS mount | ~1 min (cached after first access) | EFS throughput charges | Medium |

**Recommendation**: **Download from S3 per job**. At 30 GB × 7,250 jobs = ~218 TB of S3 GET requests, this costs approximately $20 (S3 GET pricing). The 3-5 minute overhead per job is acceptable given alignment takes 15-60 minutes. This approach has the lowest operational complexity — no custom AMIs to maintain, no EFS to provision.

To optimize: use **S3 Transfer Acceleration** or simply rely on the high bandwidth within us-east-1 (~10 Gbps on r6i instances = ~30 GB in ~25 seconds).

**Correction**: At 10 Gbps, 30 GB downloads in ~25 seconds, so the overhead is negligible. S3-per-job is clearly the right choice.

---

## 6. Error Handling

### 6.1 Error Taxonomy

| Error Type | Detection | Response | Retry? |
|---|---|---|---|
| **Download failure** (network timeout, SRA unavailable) | Non-zero exit from `prefetch` | Log error, mark `failed` in DynamoDB | Yes, up to 3 retries with exponential backoff |
| **Conversion failure** (`fasterq-dump` error) | Non-zero exit | Log error, mark `failed` | Yes, up to 2 retries |
| **STAR crash** (OOM, segfault) | Non-zero exit, no output files | Log error, mark `failed` | Yes, up to 2 retries; on second failure, escalate to on-demand instance |
| **Low mapping rate** | Parse STAR `Log.final.out`, check uniquely mapped % | If < 50% uniquely mapped, mark `filtered` in DynamoDB | No — this indicates bad input data, not a transient error |
| **Non-human sample** | Extremely low mapping rate (< 10%) or STAR log shows contamination | Mark `filtered` with reason `non_human_suspected` | No |
| **Spot interruption** | AWS Batch detects termination | Automatic requeue by Batch | Yes, automatic |
| **S3 upload failure** | Non-zero exit from `aws s3 cp` | Retry with exponential backoff | Yes, up to 5 retries |
| **DESeq2 failure** | R script non-zero exit | Log error; likely insufficient samples passing QC | No auto-retry; requires investigation |

### 6.2 Wrapper Script Pattern

Every container uses a common wrapper pattern for consistent error handling and logging:

```bash
#!/bin/bash
set -euo pipefail

SAMPLE_ID="${SAMPLE_ID:?'SAMPLE_ID required'}"
TISSUE="${TISSUE:?'TISSUE required'}"
S3_BUCKET="${S3_BUCKET:?'S3_BUCKET required'}"

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] [$SAMPLE_ID] $*"; }

update_status() {
    aws dynamodb update-item \
        --table-name atlas-sample-status \
        --key "{\"sample_id\": {\"S\": \"$SAMPLE_ID\"}}" \
        --update-expression "SET stage = :s, last_updated = :t" \
        --expression-attribute-values "{\":s\": {\"S\": \"$1\"}, \":t\": {\"S\": \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}}"
}

cleanup() {
    log "Cleaning up local files"
    rm -rf /scratch/*
}
trap cleanup EXIT

# Stage-specific logic here...
```

**Maintainability benefit**: This pattern is factored into a shared `common.sh` sourced by all wrapper scripts. Changes to logging format, DynamoDB schema, or cleanup logic happen in one place.

### 6.3 Quality Gate: Mapping Rate Filter

After STAR alignment, the wrapper script parses `Log.final.out` to extract the uniquely mapped read percentage:

```bash
MAPPING_RATE=$(grep "Uniquely mapped reads %" "${STAR_OUTPUT}/Log.final.out" | awk '{print $NF}' | tr -d '%')

if (( $(echo "$MAPPING_RATE < 50" | bc -l) )); then
    log "WARN: Low mapping rate ${MAPPING_RATE}% — marking as filtered"
    update_status "filtered"
    # Still upload the count file — it may be useful for investigation
    aws s3 cp "${STAR_OUTPUT}/ReadsPerGene.out.tab" \
        "s3://${S3_BUCKET}/samples/${TISSUE}/${SAMPLE_ID}/star-output/"
    exit 0  # Not an error — intentional filtering
fi
```

**Threshold justification**: Human RNA-seq samples typically achieve 70-90% unique mapping. A threshold of 50% catches contaminated or degraded samples while being lenient enough for unusual tissue types. The threshold is a configurable environment variable (`MIN_MAPPING_RATE`), not hardcoded.

### 6.4 Retry Configuration in AWS Batch

```json
{
    "jobDefinition": "atlas-star-align",
    "retryStrategy": {
        "attempts": 3,
        "evaluateOnExit": [
            {"onStatusReason": "Host EC2*", "action": "RETRY"},
            {"onExitCode": "137", "action": "RETRY"},
            {"onExitCode": "1", "action": "EXIT"}
        ]
    }
}
```

Exit code 137 (OOM kill) triggers a retry, which Batch can route to a larger instance if configured with multiple compute environments. Exit code 1 (application error) does not retry — it indicates a logic failure that retrying won't fix.

---

## 7. Quality Filtering Strategy

### 7.1 Pre-Alignment Filtering

Before submitting jobs, the orchestrator applies metadata-based filters:

1. **File size check**: SRA files outside 200 MB–30 GB range are excluded (per input spec)
2. **Metadata validation**: Verify organism is "Homo sapiens", platform is "ILLUMINA", library layout is "PAIRED" using NCBI Entrez API or SRA Run Selector metadata
3. **Duplicate detection**: Skip samples already successfully processed (check DynamoDB status)

### 7.2 Post-Alignment Filtering

After alignment, before normalization:

1. **Mapping rate gate**: Samples with < 50% uniquely mapped reads are marked `filtered` (configurable via `MIN_MAPPING_RATE`)
2. **Total read count check**: Samples with fewer than 1 million mapped reads are marked `filtered` (insufficient depth)
3. **Tissue-level sufficiency**: Stage 3 only runs when at least 100 samples for a tissue pass quality filtering. If fewer than 100 pass from the initial 400, alert for manual review

### 7.3 Sample Accounting

The DynamoDB table enables real-time dashboards:

```
Tissue: liver tissues
  Total submitted: 400
  Downloaded:      395 (5 failed — SRA unavailable)
  Aligned:         380 (15 failed — STAR errors)
  Passed QC:       320 (60 filtered — low mapping rate)
  Status: READY for normalization (320 >= 100 threshold)
```

A CloudWatch dashboard visualizes this per tissue, enabling operators to identify problematic tissues early.

---

## 8. Stage 0: Genome Index Generation

### 8.1 Procedure

This is a one-time operation:

```bash
STAR --runThreadN 16 \
     --runMode genomeGenerate \
     --genomeDir /scratch/star-index \
     --genomeFastaFiles /scratch/Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile /scratch/Homo_sapiens.GRCh38.110.gtf \
     --limitGenomeGenerateRAM 120000000000
```

Parameters derived from the existing `star_index.slurm` (which allocates 180 GB RAM, 12 cores, 12-hour time limit). On a modern `r6i.4xlarge` (128 GB RAM, 16 vCPUs), this completes in approximately 30-45 minutes.

### 8.2 Index Versioning

The index is uploaded to S3 with a version tag:

```
s3://atlas-pipeline-prod/reference/star-index/v2.7.11b-GRCh38.110/
```

This allows future STAR version upgrades without overwriting the existing index. The alignment job definition references the index version via an environment variable.

---

## 9. Stage 1: Download and Convert

### 9.1 Container Logic

```bash
# download_and_convert.sh
source /opt/common.sh

update_status "downloading"
log "Downloading SRA file: $SAMPLE_ID"

# prefetch downloads to /scratch/sra/
prefetch "$SAMPLE_ID" --output-directory /scratch/sra/ --max-size 35G

if [ $? -ne 0 ]; then
    log "ERROR: prefetch failed"
    update_status "failed"
    exit 1
fi

update_status "converting"
log "Converting to FASTQ"

# fasterq-dump is faster than fastq-dump (used in original scripts)
fasterq-dump /scratch/sra/"$SAMPLE_ID"/"$SAMPLE_ID".sra \
    --outdir /scratch/fastq/ \
    --split-files \
    --threads 2 \
    --temp /scratch/tmp/

# Upload FASTQ files to S3
aws s3 cp /scratch/fastq/ "s3://${S3_BUCKET}/samples/${TISSUE}/${SAMPLE_ID}/fastq/" --recursive

update_status "downloaded"
log "Download and conversion complete"
```

**Note on tool choice**: The original SLURM script uses `fastq-dump`; this plan uses `fasterq-dump`, which is the modern, multi-threaded replacement (same toolkit, 3-10x faster).

### 9.2 Resource Requirements

- **Instance**: `m6i.large` (2 vCPUs, 8 GB RAM)
- **EBS**: 100 GB gp3 (handles up to 30 GB SRA → ~60 GB FASTQ)
- **Network**: Standard (SRA download is bandwidth-bound but not latency-sensitive)
- **Timeout**: 60 minutes (large files may take 30+ minutes to download and convert)

---

## 10. Stage 2: STAR Alignment

### 10.1 Container Logic

```bash
# align.sh
source /opt/common.sh

update_status "aligning"

# Download STAR index from S3
log "Downloading STAR genome index"
aws s3 cp "s3://${S3_BUCKET}/reference/star-index/${INDEX_VERSION}/" /scratch/star-index/ --recursive

# Download FASTQ files
log "Downloading FASTQ files"
aws s3 cp "s3://${S3_BUCKET}/samples/${TISSUE}/${SAMPLE_ID}/fastq/" /scratch/fastq/ --recursive

# Identify paired-end files
R1=$(ls /scratch/fastq/*_1.fastq 2>/dev/null || ls /scratch/fastq/*_1.fastq.gz 2>/dev/null)
R2=$(ls /scratch/fastq/*_2.fastq 2>/dev/null || ls /scratch/fastq/*_2.fastq.gz 2>/dev/null)

# Run STAR alignment with gene counting
log "Starting STAR alignment"
STAR --genomeDir /scratch/star-index \
     --readFilesIn "$R1" "$R2" \
     --runThreadN 4 \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /scratch/star-output/ \
     --outTmpDir /scratch/star-tmp/

# Note: the original star.slurm uses --soloCBwhitelist and --soloType for
# single-cell parameters. For bulk RNA-seq (this atlas), we use --quantMode
# GeneCounts instead, which produces ReadsPerGene.out.tab directly.

# Extract mapping rate for quality gate
MAPPING_RATE=$(grep "Uniquely mapped reads %" /scratch/star-output/Log.final.out \
    | awk '{print $NF}' | tr -d '%')

# Create structured metrics JSON
cat > /scratch/star-output/alignment_metrics.json <<METRICS
{
    "sample_id": "$SAMPLE_ID",
    "tissue": "$TISSUE",
    "uniquely_mapped_pct": $MAPPING_RATE,
    "total_reads": $(grep "Number of input reads" /scratch/star-output/Log.final.out | awk '{print $NF}'),
    "star_version": "$(STAR --version 2>&1)",
    "timestamp": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
METRICS

# Upload results
aws s3 cp /scratch/star-output/ReadsPerGene.out.tab \
    "s3://${S3_BUCKET}/samples/${TISSUE}/${SAMPLE_ID}/star-output/"
aws s3 cp /scratch/star-output/alignment_metrics.json \
    "s3://${S3_BUCKET}/samples/${TISSUE}/${SAMPLE_ID}/logs/"
aws s3 cp /scratch/star-output/Log.final.out \
    "s3://${S3_BUCKET}/samples/${TISSUE}/${SAMPLE_ID}/logs/"

# Quality gate
if (( $(echo "$MAPPING_RATE < ${MIN_MAPPING_RATE:-50}" | bc -l) )); then
    log "WARN: Low mapping rate ${MAPPING_RATE}% — filtered"
    update_status "filtered"
else
    update_status "aligned"
    log "Alignment complete: ${MAPPING_RATE}% uniquely mapped"
fi
```

### 10.2 Key Parameter Decisions

| Parameter | Value | Rationale |
|---|---|---|
| `--runThreadN` | 4 | Matches r6i.xlarge vCPU count. STAR scales well to 4 threads but shows diminishing returns beyond 8 |
| `--quantMode GeneCounts` | Enabled | Produces per-gene read counts directly, eliminating the need for a separate counting tool (featureCounts/HTSeq) |
| `--outSAMtype BAM SortedByCoordinate` | Sorted BAM | Standard output; can be omitted to save disk if only counts are needed |
| `--outTmpDir` | Local scratch | Avoid STAR's default temp in output directory |

**Deviation from original scripts**: The SLURM `star.slurm` includes `--soloCBwhitelist None --soloType CB_UMI_Simple`, which are single-cell RNA-seq parameters. For bulk RNA-seq (which this atlas processes), these are replaced with `--quantMode GeneCounts`. This is a critical correction — the original script appears to be configured for a different experiment type.

### 10.3 Optimization: Skip BAM Output

If BAM files are not needed downstream (only gene counts matter for the atlas), add `--outSAMtype None` to skip BAM generation entirely. This reduces:
- Disk usage per sample: ~30-60 GB → ~1 MB (just count tables and logs)
- EBS volume size: 200 GB → 50 GB
- S3 storage: ~15 TB → ~500 MB total

**Recommendation**: Use `--outSAMtype None` for production runs. Keep BAM output available as a configurable flag (`KEEP_BAM=true|false`) for debugging or when BAM files are needed for downstream analyses.

---

## 11. Stage 3: DESeq2 Normalization

### 11.1 R Script

```r
# normalize.R
library(DESeq2)
library(dplyr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
input_dir <- args[2]    # Directory containing ReadsPerGene.out.tab files
output_file <- args[3]  # Output TSV path

# List all count files for this tissue
count_files <- list.files(input_dir, pattern = "ReadsPerGene.out.tab",
                          recursive = TRUE, full.names = TRUE)

if (length(count_files) < 100) {
    stop(paste("Insufficient samples for tissue", tissue,
               "- found", length(count_files), ", need >= 100"))
}

cat(paste("Processing", length(count_files), "samples for tissue:", tissue, "\n"))

# Read STAR gene count files
# Column 2 = unstranded counts (most common for bulk RNA-seq)
read_star_counts <- function(filepath) {
    df <- read.table(filepath, header = FALSE, skip = 4,
                     col.names = c("gene_id", "unstranded", "sense", "antisense"))
    counts <- df$unstranded
    names(counts) <- df$gene_id
    return(counts)
}

# Build count matrix
sample_ids <- basename(dirname(count_files))
count_list <- lapply(count_files, read_star_counts)
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- sample_ids

# DESeq2 normalization (size factor estimation only — no differential expression)
col_data <- data.frame(
    sample = sample_ids,
    condition = rep("baseline", length(sample_ids)),
    row.names = sample_ids
)

dds <- DESeqDataSetFromMatrix(
    countData = count_matrix,
    colData = col_data,
    design = ~ 1  # No experimental design — just normalization
)

dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(normalized_counts, file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)

cat(paste("Normalized counts written to:", output_file, "\n"))
cat(paste("Dimensions:", nrow(normalized_counts), "genes x",
          ncol(normalized_counts), "samples\n"))
```

**Key difference from original DESeq2 script**: The original R script uses `tximport` with Salmon quant.sf files. Since this pipeline uses STAR `--quantMode GeneCounts` (not Salmon), we read STAR's `ReadsPerGene.out.tab` directly with `DESeqDataSetFromMatrix`. The `design = ~ 1` formula reflects that this is a reference atlas, not a differential expression experiment.

### 11.2 Wrapper Script

```bash
# normalize_wrapper.sh
TISSUE="${TISSUE:?}"
S3_BUCKET="${S3_BUCKET:?}"

# Download all count files for this tissue
mkdir -p /scratch/counts
aws s3 cp "s3://${S3_BUCKET}/samples/${TISSUE}/" /scratch/counts/ \
    --recursive --exclude "*" --include "*/star-output/ReadsPerGene.out.tab"

# Run DESeq2
Rscript /opt/normalize.R "$TISSUE" /scratch/counts /scratch/normalized_counts.tsv

# Upload results
aws s3 cp /scratch/normalized_counts.tsv \
    "s3://${S3_BUCKET}/results/${TISSUE}/normalized_counts.tsv"
```

---

## 12. Observability and Analyzability

### 12.1 Structured Logging

All wrapper scripts emit structured JSON logs to stdout, which CloudWatch Logs captures automatically from AWS Batch containers:

```json
{"timestamp": "2026-03-20T19:30:00Z", "sample_id": "SRR13696760", "stage": "alignment", "event": "started"}
{"timestamp": "2026-03-20T19:45:00Z", "sample_id": "SRR13696760", "stage": "alignment", "event": "completed", "mapping_rate": 82.3, "duration_sec": 900}
```

### 12.2 CloudWatch Dashboard

A CloudWatch dashboard displays:

- **Job status by tissue**: Stacked bar chart (pending/running/succeeded/failed/filtered)
- **Mapping rate distribution**: Histogram across all completed samples
- **Cost accumulator**: Running total of compute costs
- **Error rate**: Percentage of failed jobs per tissue
- **Throughput**: Samples processed per hour

### 12.3 Alerting

| Alert | Condition | Action |
|---|---|---|
| High failure rate | > 20% of samples in a tissue fail | SNS notification → investigate |
| Spot interruption spike | > 10 spot interruptions in 1 hour | Consider switching to on-demand |
| Low QC pass rate | < 60% of samples for a tissue pass QC | Review metadata selection criteria |
| Stage 3 ready | All alignment jobs for a tissue complete | Optional: auto-trigger normalization |

---

## 13. Cost Estimation

### 13.1 Compute Costs

**Stage 1 — Download & Convert** (7,250 jobs × m6i.large):
- Average runtime: 20 min/sample
- Spot price: ~$0.03/hr
- Total: 7,250 × (20/60) × $0.03 = **~$73**

**Stage 2 — STAR Alignment** (7,250 jobs × r6i.xlarge):
- Average runtime: 30 min/sample
- Spot price: ~$0.065/hr (r6i.xlarge spot in us-east-1)
- Total: 7,250 × (30/60) × $0.065 = **~$236**
- With 20% on-demand fallback: 5,800 × 0.5 × $0.065 + 1,450 × 0.5 × $0.252 = ~$371

**Stage 3 — DESeq2 Normalization** (20 jobs × r6i.xlarge):
- Average runtime: 10 min/tissue
- On-demand price: $0.252/hr
- Total: 20 × (10/60) × $0.252 = **~$0.84**

**Stage 0 — Index Build** (1 job × r6i.4xlarge):
- Runtime: 45 min
- On-demand price: $1.008/hr
- Total: **~$0.76**

### 13.2 Storage Costs

| Item | Size | Duration | Monthly Cost |
|---|---|---|---|
| STAR index on S3 | 30 GB | Permanent | $0.69 |
| Intermediate FASTQ on S3 | 50 TB peak | ~1 week | ~$28 (prorated) |
| Gene count files on S3 | 500 MB | Permanent | $0.01 |
| Normalized matrices on S3 | 100 MB | Permanent | $0.002 |
| EBS volumes (ephemeral) | 200 GB × 50 concurrent | ~2 weeks | ~$20 |

### 13.3 Data Transfer Costs

- S3 to EC2 within us-east-1: **Free**
- SRA (on S3 in us-east-1) to EC2 in us-east-1: **Free**
- S3 PUT/GET requests: ~$10-20 for 7,250 × multiple files

### 13.4 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (spot + on-demand) | ~$450 |
| Storage (S3 + EBS) | ~$50 |
| Data transfer | ~$15 |
| DynamoDB | ~$5 |
| CloudWatch | ~$10 |
| **Total** | **~$530** |

**Note**: This assumes `--outSAMtype None` (no BAM files). With BAM output and S3 storage, add ~$350/month for S3 storage.

**Cost sensitivity**: The largest cost driver is Stage 2 compute. If spot availability drops (forcing more on-demand), total could reach ~$800. If alignment takes longer than estimated (45 min average instead of 30), total could reach ~$700.

---

## 14. Testing Approach

### 14.1 Testing Pyramid

```
                    ┌─────────────────┐
                    │  Full-Scale Run  │  20 tissues × 400 samples
                    │    (7,250 jobs)  │
                   ┌┴─────────────────┴┐
                   │  Tissue-Scale Test │  1 tissue × 20 samples
                   │    (20 jobs)       │
                  ┌┴───────────────────┴┐
                  │  Integration Test    │  3 samples end-to-end
                  │    (3 jobs per stage) │
                 ┌┴─────────────────────┴┐
                 │  Unit/Container Test   │  1 sample, local Docker
                 │    (no AWS needed)     │
                └┴───────────────────────┴┘
```

### 14.2 Level 1 — Unit/Container Tests (Local)

Run each container image locally with a known test SRA sample:

```bash
# Test Stage 1 with a small SRA file
docker run -v /tmp/test:/scratch \
    -e SAMPLE_ID=SRR13696760 \
    -e TISSUE=test \
    atlas-sra-download:1.0

# Verify output
ls /tmp/test/fastq/SRR13696760_1.fastq
ls /tmp/test/fastq/SRR13696760_2.fastq
```

```bash
# Test Stage 2 with prebuilt index and the FASTQ from Stage 1
docker run -v /tmp/test:/scratch \
    -e SAMPLE_ID=SRR13696760 \
    -e TISSUE=test \
    -e INDEX_VERSION=v2.7.11b-GRCh38.110 \
    atlas-star-align:1.0

# Verify output
cat /tmp/test/star-output/ReadsPerGene.out.tab | head
cat /tmp/test/star-output/alignment_metrics.json
```

These tests validate: correct tool invocations, file path conventions, error handling for missing inputs, and output format.

### 14.3 Level 2 — Integration Test (3 Samples on AWS)

Submit 3 known-good samples from a single tissue through the full pipeline on AWS:

```bash
python orchestrate.py --tissue "liver tissues" \
    --samples SRR13696760,SRR13696761,SRR13696762 \
    --env test
```

Validate:
- All 3 samples reach `aligned` status in DynamoDB
- `ReadsPerGene.out.tab` files exist on S3 for each sample
- Mapping rates are > 50%
- Stage 3 produces a normalized count matrix with 3 columns
- Total cost is < $5

### 14.4 Level 3 — Tissue-Scale Test (20 Samples)

Process 20 samples from one tissue to validate:
- Spot instance handling (at least some jobs should run on spot)
- Retry logic (intentionally submit 1-2 known-bad SRR IDs)
- Quality filtering (verify samples with low mapping rates are marked `filtered`)
- DESeq2 normalization with realistic sample count
- Concurrency (20 alignment jobs running in parallel)

### 14.5 Level 4 — Full-Scale Run

Process all 20 tissues × 400 samples. Monitor via CloudWatch dashboard. Expected runtime: 24-48 hours with 50 concurrent alignment jobs.

### 14.6 Validation Checks

After full-scale run, verify:

1. **Completeness**: Each tissue has ≥ 100 QC-passed samples
2. **Consistency**: Mapping rate distributions are consistent within tissues
3. **Reproducibility**: Re-run 10 random samples; verify identical count files
4. **Biological plausibility**: Spot-check known tissue-specific genes (e.g., albumin high in liver, insulin in pancreas) in normalized matrices

---

## 15. Implementation Sequence

### Phase 1: Foundation (Week 1)
1. Create S3 bucket, DynamoDB table, IAM roles
2. Build and push all 4 Docker images to ECR
3. Configure AWS Batch compute environments (download and alignment)
4. Create Batch job definitions with resource requirements
5. Run Stage 0 (genome index build) — one-time

### Phase 2: Validation (Week 2)
1. Run Level 1 container tests locally
2. Run Level 2 integration test (3 samples)
3. Fix issues, iterate on container scripts
4. Run Level 3 tissue-scale test (20 samples from 1 tissue)
5. Set up CloudWatch dashboard and alerts

### Phase 3: Production (Weeks 3-4)
1. Prepare sample manifests for all 20 tissues (query SRA metadata)
2. Run full pipeline for 2-3 tissues in parallel (burn-in)
3. Monitor, adjust concurrency limits and spot allocation
4. Run remaining tissues in batches of 5
5. Validate final outputs

### Phase 4: Delivery (Week 5)
1. Final validation checks (completeness, plausibility)
2. Archive intermediate files; apply S3 lifecycle policies
3. Document pipeline for future re-runs
4. Export normalized matrices as final deliverables

---

## 16. Maintainability Assessment

### 16.1 Strengths

| Property | How Achieved |
|---|---|
| **Modularity** | Each stage is an independent Docker container with a clear contract. Stages communicate only through S3 and DynamoDB. |
| **Reusability** | Container images can be reused for other RNA-seq projects by changing the reference genome index and tissue list. The orchestrator is parameterized by tissue and sample list. |
| **Testability** | Four-level testing pyramid enables validation at every granularity. Each container can be tested locally without AWS. |
| **Analyzability** | Structured JSON logs, per-sample metrics in DynamoDB, and CloudWatch dashboards make it easy to diagnose failures and understand pipeline state. |
| **Replaceability** | Swapping STAR for HISAT2 requires only a new Stage 2 container image and job definition — no changes to other stages. |

### 16.2 Identified Risks and Tight Couplings

| Risk | Severity | Mitigation |
|---|---|---|
| **DynamoDB schema is implicit** | Medium | The schema is defined only in wrapper scripts. A schema change requires updating all wrappers. **Mitigation**: Define the schema in a shared configuration file or use a lightweight ORM in the orchestrator. |
| **S3 path conventions are hardcoded** | Medium | Path patterns (`samples/{tissue}/{id}/star-output/`) appear in multiple scripts. A change to path structure breaks multiple components. **Mitigation**: Define path templates as environment variables in the job definitions, not in wrapper scripts. |
| **Orchestrator knows tissue-level logic** | Low | The orchestrator decides when to launch Stage 3 based on tissue completeness. This mixes orchestration with business logic. **Mitigation**: Acceptable for this scale. For a more complex pipeline, use a Lambda trigger on DynamoDB stream to detect tissue completion. |
| **STAR version upgrade** | Medium | A STAR upgrade requires rebuilding the genome index and all alignment container images. **Mitigation**: Version tag on index S3 path and image tag in ECR. Both old and new versions can coexist. |
| **Original scripts use single-cell parameters** | High (correctness) | The existing `star.slurm` uses `--soloType CB_UMI_Simple` which is for single-cell data. This plan corrects to `--quantMode GeneCounts` for bulk RNA-seq. **Verification**: Must validate with domain expert that bulk RNA-seq is the correct modality for this atlas. |
| **DESeq2 `design = ~ 1`** | Medium (correctness) | The original R script uses `design = ~ condition` with stimulus/control groups. This atlas has no experimental design (all samples are baseline), so `~ 1` is correct. But if future work adds disease/treatment comparisons, the R script needs modification. **Mitigation**: The design formula is a parameter, not hardcoded. |

### 16.3 Decisions That Would Make Future Changes Expensive

1. **Choosing AWS Batch over a workflow engine (e.g., Nextflow, Snakemake, or Step Functions)**: AWS Batch provides direct control but the `orchestrate.py` script reinvents dependency management. If the pipeline grows beyond 4 stages, consider migrating to Nextflow (which has native AWS Batch integration) for more robust DAG management. For the current 4-stage linear pipeline, AWS Batch is simpler and sufficient.

2. **Per-sample S3 paths**: The path convention `samples/{tissue}/{sample_id}/...` creates millions of S3 objects. S3 handles this well, but listing operations become slow. If the pipeline needs to enumerate all samples for a tissue frequently, consider maintaining an explicit manifest file rather than relying on S3 listing.

3. **Single DynamoDB table**: All 7,250 samples in one table is fine now, but if the atlas grows to hundreds of thousands of samples or adds multi-version tracking, the table design may need partitioning.

4. **No workflow versioning**: The current design doesn't track which version of each container image processed each sample. If reproducibility audits are required, add `image_tag` as a DynamoDB attribute on each sample record.

---

## 17. Configuration Management

All tunable parameters are externalized as environment variables with sensible defaults:

```bash
# Pipeline configuration (set in AWS Batch job definitions or orchestrator)
S3_BUCKET=atlas-pipeline-prod
INDEX_VERSION=v2.7.11b-GRCh38.110
MIN_MAPPING_RATE=50          # Percent; samples below this are filtered
MIN_READ_COUNT=1000000       # Minimum mapped reads for QC pass
MIN_SAMPLES_PER_TISSUE=100   # Minimum QC-passed samples to run normalization
MAX_CONCURRENT_ALIGN=50      # Max concurrent alignment jobs
KEEP_BAM=false               # Whether to upload BAM files to S3
STAR_THREADS=4               # --runThreadN for STAR
```

This ensures the pipeline can be re-parameterized (e.g., different QC thresholds, different reference genome) without modifying any code.

---

## 18. Cleanup and Lifecycle Policies

### 18.1 Automatic Cleanup

After a sample completes Stage 2 successfully:
- Delete FASTQ files from S3 (`samples/{tissue}/{id}/fastq/`)
- Delete SRA files from S3 (if uploaded)
- Retain only `star-output/ReadsPerGene.out.tab` and `logs/`

After Stage 3 completes for a tissue:
- Count files can be archived to S3 Glacier if long-term retention is needed
- Normalized matrices remain in S3 Standard

### 18.2 S3 Lifecycle Rules

```json
{
    "Rules": [
        {
            "ID": "delete-fastq-after-7-days",
            "Filter": {"Prefix": "samples/"},
            "Status": "Enabled",
            "Expiration": {"Days": 30},
            "NoncurrentVersionExpiration": {"NoncurrentDays": 7}
        },
        {
            "ID": "archive-counts-after-90-days",
            "Filter": {"Prefix": "samples/"},
            "Status": "Enabled",
            "Transitions": [{"Days": 90, "StorageClass": "GLACIER_IR"}]
        }
    ]
}
```

**Note**: Active cleanup in wrapper scripts is preferred over lifecycle rules for FASTQ files, since lifecycle rules operate on a daily schedule and won't free space fast enough during active processing. Lifecycle rules serve as a safety net for files that escape active cleanup.
