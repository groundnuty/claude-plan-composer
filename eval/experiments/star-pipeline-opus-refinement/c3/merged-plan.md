# Merged Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Implementation Plan

---

## 1. Architecture Overview

### 1.1 High-Level Design

The pipeline processes ~7,250 publicly available SRA samples across 20 human tissue types through four stages, each independently deployable and testable:

```
┌─────────────┐    ┌──────────────┐    ┌───────────────┐    ┌──────────────┐
│  Stage 0    │    │  Stage 1     │    │  Stage 2      │    │  Stage 3     │
│  Index      │───▶│  Download &  │───▶│  STAR         │───▶│  DESeq2      │
│  Build      │    │  Convert     │    │  Alignment    │    │  Normalize   │
└─────────────┘    └──────────────┘    └───────────────┘    └──────────────┘
    (once)           (per sample)        (per sample)        (per tissue)
```

**Key architectural principle**: Each stage is a self-contained Docker container with a well-defined contract (input paths, output paths, exit codes, log format). Stages communicate exclusively through S3 paths and a shared DynamoDB metadata store, never through direct coupling. This means any stage can be tested independently, replaced (e.g., swapping STAR for HISAT2), or versioned independently. [Source: maintainability]

### 1.2 AWS Services

| Service | Role | Justification |
|---|---|---|
| **AWS Batch** | Job scheduling, dependency management, per-sample parallelism | Native support for job dependencies, spot instances, retry policies, and container-based workloads. Array jobs handle per-tissue fan-out efficiently. |
| **Amazon S3** | Persistent storage for inputs, outputs, genome index, intermediates | Durability, cost-effective for multi-TB datasets, co-located with SRA data in us-east-1 |
| **Amazon ECR** | Container image registry | Tight integration with Batch; versioned images per stage with digest pinning |
| **Amazon DynamoDB** | Sample tracking and metadata store | Low-latency key-value lookups for per-sample status; atomic updates prevent race conditions; GSI on tissue+stage enables queries like "how many liver samples passed alignment?" |
| **Amazon CloudWatch** | Logging, metrics, alerting | Centralized log aggregation from all containers |
| **AWS Lambda** | Quality gate checks, FASTQ cleanup triggers | Event-driven, no idle cost |
| **AWS KMS** | Encryption key management | Customer-managed keys for S3 and EBS encryption [Source: security] |
| **VPC** | Network isolation | Private subnets, VPC endpoints for S3/ECR/STS [Source: security] |

### 1.3 Region

All resources deploy in **us-east-1** to co-locate with the NCBI SRA S3 bucket (`sra-pub-run-odp`), eliminating cross-region data transfer costs. Running in any other region would incur ~$340 for 17 TB of data transfer — this is non-negotiable.

### 1.4 Infrastructure as Code

Deploy all resources using AWS CDK (TypeScript) or Terraform, organized as: [Source: security]

1. **VPC stack**: VPC, private subnets, NAT Gateway, S3 gateway endpoint, ECR/STS/CloudWatch VPC endpoints
2. **Storage stack**: S3 bucket with encryption, lifecycle rules, versioning, access logging
3. **IAM stack**: Three job roles (download, align, normalize), execution role, permission boundaries
4. **Batch stack**: Three compute environments, three job queues, three job definitions
5. **Monitoring stack**: CloudWatch dashboard, alarms, SNS topic for notifications

Store all IaC in Git with code review requirements. Use OIDC federation for CI/CD deployments.

---

## 2. Pipeline Orchestration

### 2.1 Orchestration Strategy

A Python orchestrator script (`orchestrate.py`) handles job submission and dependency management. This script is the **only** component that knows about AWS Batch APIs; all other components are cloud-agnostic. [Source: maintainability]

**Rationale for Python orchestrator over Step Functions**: Step Functions add a state management layer that complicates debugging at scale (7,250 samples). When a Step Function execution fails at sample 4,312, diagnosing whether the issue is in Batch, the container, or the state machine itself is painful. The Python orchestrator keeps logic transparent and debuggable. [Source: critical-review]

```python
# Pseudocode for orchestrate.py
def run_pipeline(tissue: str, sample_ids: list[str]):
    # Stage 1: Submit download jobs (array job)
    download_job = batch.submit_job(
        jobName=f"download-{tissue}",
        jobDefinition="atlas-sra-download",
        arrayProperties={"size": len(sample_ids)},
        containerOverrides={"environment": [
            {"name": "TISSUE", "value": tissue},
            {"name": "S3_BUCKET", "value": BUCKET},
        ]},
    )

    # Stage 2: Submit alignment jobs with N_TO_N dependency on download
    align_job = batch.submit_job(
        jobName=f"align-{tissue}",
        jobDefinition="atlas-star-align",
        arrayProperties={"size": len(sample_ids)},
        dependsOn=[{"jobId": download_job["jobId"], "type": "N_TO_N"}],
    )

    # Stage 3: Submit normalization with SEQUENTIAL dependency on all alignments
    batch.submit_job(
        jobName=f"normalize-{tissue}",
        jobDefinition="atlas-deseq2",
        dependsOn=[{"jobId": align_job["jobId"], "type": "SEQUENTIAL"}],
        parameters={"tissue": tissue},
    )
```

**Why AWS Batch array jobs with N_TO_N dependencies**: Each download job at array index `i` feeds exactly into alignment job at array index `i`. This avoids submitting 7,250 individual jobs and keeps the dependency graph manageable. [Source: performance]

### 2.2 Per-Tissue Independence

Each tissue type is an independent pipeline run. This means:
- Tissues can be processed in any order or concurrently
- A failure in "liver tissues" does not block "kidney cells"
- Re-processing a single tissue is a self-contained operation

### 2.3 Concurrency Control

- **Stage 1**: Limit to 50–100 concurrent downloads to avoid NCBI SRA rate limiting. Anecdotal evidence suggests >50 concurrent `prefetch` calls from a single IP can trigger throttling. [Source: critical-review]
- **Stage 2**: Limit to ~100 concurrent alignment jobs via Batch compute environment `maxvCpus`. At 16 vCPUs per r6i.4xlarge, this means ~100 concurrent STAR instances.
- **Alternative SRA source**: Use SRA data hosted on AWS Open Data (`s3://sra-pub-run-odp/`) to avoid NCBI API rate limits. [Source: performance]

### 2.4 AWS Service Quotas and Limits

Before production, verify and request increases for these default limits: [Source: performance]

| Resource | Default Limit | Required | Action |
|---|---|---|---|
| **EC2 Spot vCPU quota** (us-east-1) | 1,600 for all Spot instances | ~1,600 (100 × 16 vCPU for Stage 2) | Verify sufficient; request 3,200+ if higher concurrency needed |
| **AWS Batch array job size** | 10,000 per array job | 400 (per tissue) | Sufficient; use per-tissue array jobs |
| **S3 request rate** | 5,500 GET/s per prefix, 3,500 PUT/s per prefix | Well under limits | No action; partitioned prefixes distribute load |

### 2.5 Sample Manifest

Maintain per-tissue manifest files (TSV) in S3 with columns: `tissue`, `srr_accession`, `expected_size_mb`. Generate from SRA metadata via Entrez API. Store at:
```
s3://atlas-pipeline-{env}/manifests/{tissue_name}.tsv
```

During manifest generation, explicitly filter for `consent: public` / `access: open` in SRA metadata. Cross-reference accessions against the dbGaP controlled-access list to prevent inadvertent inclusion of protected samples. [Source: security]

---

## 3. Container Images and Interface Contracts

### 3.1 Interface Contracts

Each stage reads from and writes to well-defined S3 paths: [Source: maintainability]

```
s3://atlas-pipeline-{env}/
├── config/
│   └── tissues_list.txt
├── reference/
│   ├── genome/                          # Reference FASTA + GTF
│   └── star-index/{version}/            # Prebuilt STAR index (~30 GB), versioned
├── samples/{tissue}/{sample_id}/
│   ├── fastq/                           # Converted FASTQ files
│   ├── star-output/
│   │   └── ReadsPerGene.out.tab         # STAR gene counts
│   └── logs/
│       ├── download.log
│       ├── alignment.log
│       └── alignment_metrics.json       # Structured metrics
├── results/{tissue}/
│   └── normalized_counts.tsv
├── manifests/
│   └── {tissue}_sample_list.tsv
└── qc/
    └── {tissue}/                        # Per-sample QC summaries
```

**Why this matters**: New developers can understand data flow by inspecting S3 paths alone. Debugging a failed sample requires looking at exactly one path. S3 path templates are defined as environment variables in job definitions, not hardcoded in wrapper scripts, to prevent tight coupling. [Source: maintainability]

### 3.2 Container Images

All images pin tool versions explicitly and base image versions by SHA256 digest. Never use `:latest` tag. Run containers as non-root users. Enable ECR image scanning for CVE detection. [Source: security]

**Stage 0 — Index Builder** (`atlas-star-index:v2.7.11b`)
```dockerfile
FROM ubuntu:22.04@sha256:<pinned-digest>
RUN apt-get update && apt-get install -y star=2.7.11b awscli
COPY scripts/build_index.sh /opt/
COPY scripts/common.sh /opt/
USER 1000
ENTRYPOINT ["/opt/build_index.sh"]
```

**Stage 1 — Download & Convert** (`atlas-sra-download:v3.1.0`)
```dockerfile
FROM ubuntu:22.04@sha256:<pinned-digest>
RUN apt-get update && apt-get install -y sra-toolkit=3.1.0 pigz awscli
COPY scripts/download_and_convert.sh /opt/
COPY scripts/common.sh /opt/
USER 1000
ENTRYPOINT ["/opt/download_and_convert.sh"]
```

**Stage 2 — STAR Alignment** (`atlas-star-align:v2.7.11b`)
```dockerfile
FROM ubuntu:22.04@sha256:<pinned-digest>
RUN apt-get update && apt-get install -y star=2.7.11b awscli jq
COPY scripts/align.sh /opt/
COPY scripts/common.sh /opt/
USER 1000
ENTRYPOINT ["/opt/align.sh"]
```

**Stage 3 — DESeq2 Normalization** (`atlas-deseq2:v4.3`)
```dockerfile
FROM rocker/r-ver:4.3@sha256:<pinned-digest>
RUN R -e "BiocManager::install(c('DESeq2', 'readr', 'dplyr'))"
COPY scripts/normalize.R /opt/
COPY scripts/normalize_wrapper.sh /opt/
USER 1000
ENTRYPOINT ["/opt/normalize_wrapper.sh"]
```

### 3.3 Common Wrapper Script Pattern

Every container uses a shared `common.sh` for consistent error handling, logging, and DynamoDB interaction: [Source: maintainability]

```bash
#!/bin/bash
set -euo pipefail

SAMPLE_ID="${SAMPLE_ID:?'SAMPLE_ID required'}"
TISSUE="${TISSUE:?'TISSUE required'}"
S3_BUCKET="${S3_BUCKET:?'S3_BUCKET required'}"

log() { echo "{\"timestamp\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"sample_id\":\"$SAMPLE_ID\",\"stage\":\"$STAGE\",\"message\":\"$*\"}"; }

update_status() {
    aws dynamodb update-item \
        --table-name atlas-sample-status \
        --key "{\"sample_id\": {\"S\": \"$SAMPLE_ID\"}}" \
        --update-expression "SET stage = :s, last_updated = :t, image_tag = :v" \
        --expression-attribute-values "{\":s\": {\"S\": \"$1\"}, \":t\": {\"S\": \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}, \":v\": {\"S\": \"$IMAGE_TAG\"}}"
}

cleanup() {
    log "Cleaning up local files"
    rm -rf /scratch/*
}
trap cleanup EXIT
```

Changes to logging format, DynamoDB schema, or cleanup logic happen in one place.

---

## 4. Resource Management

### 4.1 Compute Environments

| Stage | Instance Type | vCPUs | RAM | EBS Storage | Spot/OD | Justification |
|---|---|---|---|---|---|---|
| Stage 0 (Index) | `r6i.8xlarge` | 32 | 256 GB | 500 GB gp3 | On-Demand | Index generation needs ~170 GB RAM for GRCh38 with all scaffolds |
| Stage 1 (Download) | `c6i.2xlarge` | 8 | 16 GB | 200 GB gp3 | 100% Spot | I/O-bound; `fasterq-dump` benefits from 8 threads for parallel extraction |
| Stage 2 (Alignment) | `r6i.4xlarge` | 16 | 128 GB | 200 GB gp3 | Spot with OD fallback | STAR genome index ~32 GB in RAM; 128 GB provides headroom for alignment buffers (~1.5 GB/thread × 12 threads) + OS overhead |
| Stage 3 (Normalize) | `r6i.xlarge` | 4 | 32 GB | 50 GB gp3 | On-Demand | DESeq2 loads count matrices for ~200 samples; trivial cost (20 jobs) |

**Why r6i.4xlarge (128 GB) for STAR, not r6i.xlarge (32 GB)**: The original SLURM scripts request 180 GB. While STAR's documented index size is ~32 GB, actual peak memory during alignment can be higher with many multi-mapping reads or deeply sequenced samples (200M+ reads). The 128 GB provides necessary headroom. **This must be empirically validated during Phase 1 testing** by monitoring peak RSS. If all jobs consistently use <60 GB, downsize to r6i.2xlarge (64 GB) to save ~50% on compute.

**Expected resource utilization for Stage 2**: STAR genome index occupies ~32 GB in RAM. With alignment working memory, peak RSS is typically ~60-80 GB for standard human RNA-seq samples. On 128 GB, this is ~50-60% memory utilization. The headroom is intentional: OOM kills are the most expensive failure mode (wasted compute + retry on larger instance), so over-provisioning memory is cost-effective insurance. CPU utilization during alignment is ~85-95% on 12 threads; the genome loading phase (~30 seconds) is single-threaded. [Source: performance]

**Why r6i over r5**: r6i is the current generation with better price/performance. Multi-family fleet diversification for Spot includes: `r6i.4xlarge`, `r5.4xlarge`, `r6a.4xlarge`, `r7i.4xlarge`. [Source: performance]

**Why `--runThreadN 12` on 16-vCPU instance**: STAR uses 12 of 16 available vCPUs, leaving 4 vCPUs free for S3 data transfers (index download, FASTQ download, results upload), gzip decompression (`zcat`), and OS overhead. STAR shows diminishing returns beyond 12 threads for typical RNA-seq samples. [Source: performance]

### 4.2 Spot Instance Strategy

- **Stage 1 (Download)**: 100% Spot. Downloads are idempotent and restartable. Cost savings ~70%.
- **Stage 2 (Alignment)**: Spot with On-Demand fallback. Use `SPOT_CAPACITY_OPTIMIZED` allocation strategy and diversify across r6i, r5, r6a, r7i instance families. For jobs that have already failed once on Spot, retry on On-Demand. [Source: critical-review]
- **Stage 3 (Normalize)**: 100% On-Demand. Only 20 jobs; cost is negligible.

**Spot interruption handling**: AWS Batch automatically retries interrupted jobs. Memory-optimized instances have ~15-21% Spot interruption rates. A Spot interruption mid-alignment wastes 20-60 minutes of compute. Multi-family fleet diversification reduces this risk. [Source: critical-review]

**Batch retry configuration** with intelligent exit code handling: [Source: maintainability]
```json
{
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
Exit code 137 (OOM kill) triggers a retry on potentially larger instance. Exit code 1 (application error) does not retry — it indicates a logic failure.

### 4.3 Container Security Settings

In AWS Batch job definitions, enforce container hardening: [Source: security]

```json
{
    "containerProperties": {
        "privileged": false,
        "readonlyRootFilesystem": true,
        "linuxParameters": {
            "capabilities": {
                "drop": ["ALL"]
            }
        },
        "mountPoints": [
            {"sourceVolume": "scratch", "containerPath": "/scratch", "readOnly": false}
        ]
    }
}
```

Containers run as non-root (USER 1000 in Dockerfile), with no privileged mode, all Linux capabilities dropped, and read-only root filesystem. Only the `/scratch` mount is writable.

### 4.4 EBS Provisioning

- **gp3 default**: 3,000 IOPS / 125 MB/s throughput.
- **Stage 2 optimization**: If using `--outSAMtype None` (recommended), BAM write I/O is eliminated and default gp3 throughput is sufficient. If BAMs are generated, provision 250 MB/s throughput (additional ~$5/month across all workers).
- **Note**: `r6i` instances do NOT have instance store NVMe. If local NVMe is needed, use `r6id.4xlarge` ($1.134/hr vs $1.008/hr). [Source: critical-review]

---

## 5. STAR Genome Index Distribution

### 5.1 Index Build (One-Time)

Run on a single `r6i.8xlarge` (256 GB RAM, 32 vCPUs):

```bash
STAR --runThreadN 24 \
     --runMode genomeGenerate \
     --genomeDir /scratch/star-index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --sjdbOverhang 100 \
     --limitGenomeGenerateRAM 200000000000
```

**Critical correction from original scripts**: The original `star_index.slurm` does NOT include `--sjdbGTFfile` or `--sjdbOverhang`, which means splice junctions are not incorporated at index time. For `--quantMode GeneCounts` to work correctly, the GTF annotation MUST be provided. Including it at index time is more efficient than at alignment time. [Source: critical-review]

Upload with version tag:
```
s3://atlas-pipeline-{env}/reference/star-index/v2.7.11b-GRCh38.110/
```

Build time: ~45-60 minutes. Cost: ~$2.50.

### 5.2 Index Distribution: S3 Direct Download Per Job (Recommended)

Each alignment container downloads the index from S3 at job start.

**Performance analysis**: At S3 throughput of ~10 Gbps to r6i.4xlarge in us-east-1, the 32 GB index downloads in ~25-30 seconds. This is negligible overhead vs 15-60 minute alignment time. [Source: performance]

**Cost**: 32 GB × 7,250 jobs = ~218 TB of S3 GET requests ≈ $20 total. Negligible.

**Optimization**: Process 5-10 samples per worker using a wrapper script that downloads the index once, then iterates over a batch of samples. This reduces total index downloads from 7,250 to ~725-1,450. [Source: security]

**Alternatives considered and rejected**:
| Strategy | Rejected Because |
|---|---|
| Pre-baked AMI | AMI management overhead; must rebuild when index changes |
| Amazon FSx for Lustre | Minimum 1.2 TB provisioning ($140/month); overkill for 30-second download |
| EFS | Higher latency than local disk; throughput may bottleneck with 50+ concurrent readers |
| EBS snapshot | Limits AZ flexibility; lazy loading doesn't help since STAR accesses entire index |

### 5.3 Index Versioning and Validation

Store STAR version, reference genome version, and GTF version in the index path. At container startup, validate the index by checking `genomeParameters.txt` against expected STAR version. [Source: critical-review]

---

## 6. Stage-by-Stage Data Flow

### 6.1 Stage 1: Download and Convert

```bash
#!/bin/bash
source /opt/common.sh
STAGE="download"

update_status "downloading"

# Check idempotency: skip if output already exists on S3
if aws s3 ls "s3://${S3_BUCKET}/samples/${TISSUE}/${SAMPLE_ID}/fastq/${SAMPLE_ID}_1.fastq.gz" > /dev/null 2>&1; then
    log "FASTQ already exists, skipping download"
    update_status "downloaded"
    exit 0
fi

# Validate SRA file after download
prefetch "$SAMPLE_ID" --output-directory /scratch/sra/ --max-size 35G
vdb-validate /scratch/sra/"$SAMPLE_ID"/"$SAMPLE_ID".sra  # [Source: security]

# fasterq-dump is 5-10x faster than fastq-dump (used in original scripts)
fasterq-dump /scratch/sra/"$SAMPLE_ID"/"$SAMPLE_ID".sra \
    --outdir /scratch/fastq/ \
    --split-files \
    --threads 8 \
    --temp /scratch/tmp/

# Compress: fasterq-dump does not support gzip output natively
pigz -p 8 /scratch/fastq/${SAMPLE_ID}_1.fastq
pigz -p 8 /scratch/fastq/${SAMPLE_ID}_2.fastq

# Compute checksums for data integrity tracking
sha256sum /scratch/fastq/${SAMPLE_ID}_1.fastq.gz > /scratch/fastq/checksums.sha256
sha256sum /scratch/fastq/${SAMPLE_ID}_2.fastq.gz >> /scratch/fastq/checksums.sha256

# Upload to S3
aws s3 cp /scratch/fastq/ "s3://${S3_BUCKET}/samples/${TISSUE}/${SAMPLE_ID}/fastq/" --recursive

update_status "downloaded"
```

**Resource**: `c6i.2xlarge` (8 vCPU, 16 GB RAM), 200 GB gp3 EBS. Estimated time: 10-30 minutes per sample.

### 6.2 Stage 2: STAR Alignment

```bash
#!/bin/bash
source /opt/common.sh
STAGE="alignment"

update_status "aligning"

# Download STAR index from S3 (~25-30 seconds at 10 Gbps)
aws s3 sync "s3://${S3_BUCKET}/reference/star-index/${INDEX_VERSION}/" /scratch/star-index/

# Download FASTQ files
aws s3 cp "s3://${S3_BUCKET}/samples/${TISSUE}/${SAMPLE_ID}/fastq/" /scratch/fastq/ --recursive

R1=$(ls /scratch/fastq/*_1.fastq.gz)
R2=$(ls /scratch/fastq/*_2.fastq.gz)

# STAR alignment with gene counting
# --runThreadN 12: leaves 4 vCPUs for I/O and OS on 16-vCPU instance
STAR \
  --runThreadN ${STAR_THREADS:-12} \
  --genomeDir /scratch/star-index \
  --readFilesIn "$R1" "$R2" \
  --readFilesCommand zcat \
  --outSAMtype None \
  --quantMode GeneCounts \
  --outFileNamePrefix /scratch/star-output/${SAMPLE_ID}_ \
  --outTmpDir /scratch/star-tmp/
```

**Critical correction from original scripts**: The original `star.slurm` uses `--soloCBwhitelist None --soloType CB_UMI_Simple`, which are single-cell RNA-seq parameters. For bulk RNA-seq (this atlas), these are replaced with `--quantMode GeneCounts`, which produces `ReadsPerGene.out.tab` directly. [Source: all plans agree]

**Why `--outSAMtype None`**: BAM files are not needed for DESeq2 normalization (only `ReadsPerGene.out.tab`). Skipping BAM output eliminates the most expensive I/O operation in STAR, reducing alignment time by ~30-40% and EBS needs by ~50%. Storing BAMs for 7,250 samples at ~5 GB each = ~36 TB — prohibitively expensive. [Source: performance]

**Configurable BAM output**: Set via `KEEP_BAM=true|false` environment variable for debugging or when BAMs are needed. [Source: maintainability]

```bash
# Extract QC metrics
MAPPING_RATE=$(grep "Uniquely mapped reads %" /scratch/star-output/${SAMPLE_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')
TOTAL_READS=$(grep "Number of input reads" /scratch/star-output/${SAMPLE_ID}_Log.final.out | awk '{print $NF}')
MULTI_MAP=$(grep "% of reads mapped to multiple loci" /scratch/star-output/${SAMPLE_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')
MISMATCH_PCT=$(grep "% of reads unmapped: too many mismatches" /scratch/star-output/${SAMPLE_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')
TOO_SHORT_PCT=$(grep "% of reads unmapped: too short" /scratch/star-output/${SAMPLE_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')

# Structured metrics JSON
cat > /scratch/star-output/alignment_metrics.json <<METRICS
{
    "sample_id": "$SAMPLE_ID",
    "tissue": "$TISSUE",
    "uniquely_mapped_pct": $MAPPING_RATE,
    "multi_mapped_pct": $MULTI_MAP,
    "mismatch_unmapped_pct": $MISMATCH_PCT,
    "too_short_unmapped_pct": $TOO_SHORT_PCT,
    "total_reads": $TOTAL_READS,
    "star_version": "$(STAR --version 2>&1)",
    "index_version": "$INDEX_VERSION",
    "image_tag": "$IMAGE_TAG",
    "timestamp": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
METRICS

# Upload results
aws s3 cp /scratch/star-output/${SAMPLE_ID}_ReadsPerGene.out.tab \
    "s3://${S3_BUCKET}/samples/${TISSUE}/${SAMPLE_ID}/star-output/"
aws s3 cp /scratch/star-output/alignment_metrics.json \
    "s3://${S3_BUCKET}/samples/${TISSUE}/${SAMPLE_ID}/logs/"
aws s3 cp /scratch/star-output/${SAMPLE_ID}_Log.final.out \
    "s3://${S3_BUCKET}/samples/${TISSUE}/${SAMPLE_ID}/logs/"

# Multi-metric quality gate
FILTER_REASON=""
if (( $(echo "$MAPPING_RATE < ${MIN_MAPPING_RATE:-50}" | bc -l) )); then
    FILTER_REASON="low_mapping_rate_${MAPPING_RATE}pct"
elif (( $(echo "$MISMATCH_PCT > 10" | bc -l) )); then
    FILTER_REASON="high_mismatch_${MISMATCH_PCT}pct_likely_non_human"
elif (( TOTAL_READS < ${MIN_READ_COUNT:-1000000} )); then
    FILTER_REASON="insufficient_depth_${TOTAL_READS}_reads"
elif (( $(echo "$MULTI_MAP > 50" | bc -l) )); then
    FILTER_REASON="high_multi_mapping_${MULTI_MAP}pct"
fi

if [ -n "$FILTER_REASON" ]; then
    log "WARN: Sample filtered — reason: $FILTER_REASON"
    update_status "filtered"
    # Update DynamoDB with filter reason
    aws dynamodb update-item \
        --table-name atlas-sample-status \
        --key "{\"sample_id\": {\"S\": \"$SAMPLE_ID\"}}" \
        --update-expression "SET error_message = :r" \
        --expression-attribute-values "{\":r\": {\"S\": \"$FILTER_REASON\"}}"
else
    update_status "aligned"
    log "Alignment complete: ${MAPPING_RATE}% uniquely mapped, ${TOTAL_READS} reads"
fi
```

**Resource**: `r6i.4xlarge` (16 vCPU, 128 GB RAM), 200 GB gp3 EBS. Estimated time: 15-45 minutes per sample.

### 6.3 Stage 3: DESeq2 Normalization

**Critical adaptation from original scripts**: The original R script uses `tximport` with Salmon `quant.sf` files. Since this pipeline uses STAR `--quantMode GeneCounts`, we read `ReadsPerGene.out.tab` directly with `DESeqDataSetFromMatrix` instead of `DESeqDataSetFromTximport`. The original script also has a syntax error on line 37-38 (`estimate\nSizeFactors` split across lines). This script cannot be used as-is. [Source: critical-review]

```r
library(DESeq2)

tissue <- commandArgs(trailingOnly = TRUE)[1]
counts_dir <- commandArgs(trailingOnly = TRUE)[2]
output_file <- commandArgs(trailingOnly = TRUE)[3]

# List all count files for this tissue
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab$",
                          recursive = TRUE, full.names = TRUE)

if (length(count_files) < as.numeric(Sys.getenv("MIN_SAMPLES_PER_TISSUE", "100"))) {
    stop(paste("Insufficient samples for tissue", tissue,
               "- found", length(count_files), ", need >=",
               Sys.getenv("MIN_SAMPLES_PER_TISSUE", "100")))
}

# Read STAR gene count files
# Column 2 = unstranded counts (most common for bulk RNA-seq)
# NOTE: Strandedness varies across SRA studies. An automated detection step
# (e.g., RSeQC infer_experiment.py) should be added to select the correct
# column (2=unstranded, 3=sense, 4=antisense). [Source: critical-review]
read_star_counts <- function(filepath) {
    df <- read.table(filepath, header = FALSE, skip = 4,
                     col.names = c("gene_id", "unstranded", "sense", "antisense"))
    counts <- df$unstranded
    names(counts) <- df$gene_id
    return(counts)
}

sample_ids <- basename(dirname(dirname(count_files)))
count_list <- lapply(count_files, read_star_counts)
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- sample_ids

# Filter low-count genes
keep <- rowSums(count_matrix >= 10) >= ncol(count_matrix) * 0.5
count_matrix <- count_matrix[keep, ]

# DESeq2 size factor normalization (no differential design — atlas only)
col_data <- data.frame(
    sample = sample_ids,
    row.names = sample_ids
)
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = col_data,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts, file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)
```

**On `design = ~ 1`**: This reflects that the atlas has no experimental design — all samples are baseline. If batch effects across BioProjects are evident (check via PCA), consider `design = ~ BioProject` or post-hoc correction with ComBat-seq. [Source: critical-review]

**Resource**: `r6i.xlarge` (4 vCPU, 32 GB RAM), 50 GB gp3 EBS. Estimated time: 5-15 minutes per tissue.

---

## 7. Error Handling

### 7.1 Error Taxonomy and Response

**Stage 1: Download Failures**

| Failure Mode | Detection | Response |
|---|---|---|
| SRA file not found | `prefetch` exit code ≠ 0 | Mark `status: not_found` in DynamoDB; skip sample |
| Network timeout | `prefetch` hangs >30 min | Kill and retry up to 3 times with jittered exponential backoff |
| Corrupt SRA file | `vdb-validate` fails | Delete partial files; retry download from scratch (up to 2 retries) |
| Disk full (ENOSPC) | `fasterq-dump` fails | Log error; re-submit to large-EBS queue (500 GB) |
| NCBI rate limiting | HTTP 429 or connection refused | Back off 5 minutes; if >50% of recent downloads fail, trigger circuit breaker pausing all downloads for 10 minutes [Source: critical-review] |

**Stage 2: Alignment Failures**

| Failure Mode | Detection | Response |
|---|---|---|
| OOM kill | Exit code 137 | Retry once on `r6i.8xlarge` (256 GB) via fallback compute environment |
| STAR segfault | Exit code 139 | Log and skip; investigate if recurring |
| Spot interruption | Batch status "Host EC2 instance terminated" | Automatic retry by Batch (up to 3 attempts) |
| Low mapping rate (<30%) | Parse `Log.final.out` | Flag `status: filtered`, reason: `low_mapping`; exclude from normalization |
| Very low mapping rate (<10%) | Parse `Log.final.out` | Flag `status: filtered`, reason: `likely_non_human` |
| High mismatch rate (>10%) | Parse `Log.final.out` | Flag `status: filtered`, reason: `high_mismatch_likely_non_human` |
| Corrupt FASTQ input | STAR error in log | Re-download and re-convert from SRA; retry alignment |

**Stage 3: Normalization Failures**

| Failure Mode | Detection | Response |
|---|---|---|
| Too few samples after QC | < 100 samples pass QC for tissue | Alert via SNS; review QC thresholds or source more accessions |
| DESeq2 convergence failure | R error | Remove samples with size factors > 5× median; retry |
| Malformed count files | R parsing error | Identify and exclude corrupt count files; retry |

### 7.2 Global Error Handling

- **Dead letter queue**: Failed jobs (after all retries) post to an SQS dead-letter queue for manual review. [Source: critical-review]
- **Circuit breaker**: If >50% of recent download attempts fail within a 15-minute window, pause all downloads for 10 minutes. This prevents thundering herd during SRA outages. [Source: critical-review]
- **Idempotency**: Each stage checks if its output already exists on S3 before starting. This makes the pipeline safely re-runnable after crashes. [Source: critical-review]
- **Progress tracking via DynamoDB**: [Source: maintainability]

```
Tissue: liver tissues
  Total submitted: 400
  Downloaded:      395 (5 failed — SRA unavailable)
  Aligned:         380 (15 failed — STAR errors)
  Passed QC:       320 (60 filtered — low mapping rate)
  Status: READY for normalization (320 >= 100 threshold)
```

### 7.3 DynamoDB Tracking Table

| Attribute | Type | Description |
|---|---|---|
| `sample_id` (PK) | String | SRR accession |
| `tissue` (GSI PK) | String | Tissue type |
| `stage` (GSI SK) | String | pending/downloading/downloaded/aligning/aligned/filtered/failed |
| `mapping_rate` | Number | STAR uniquely-mapped read percentage |
| `total_reads` | Number | Number of input reads |
| `error_message` | String | Failure reason if applicable |
| `image_tag` | String | Container image digest for reproducibility |
| `last_updated` | String | ISO 8601 timestamp |
| `attempts` | Number | Retry count |

Cost: 7,250 items × ~10 updates each = 72,500 writes. At on-demand pricing: ~$0.09.

---

## 8. Quality Filtering

### 8.1 Pre-Alignment Filtering (Metadata-Based)

Applied during manifest generation:
- **Organism**: Homo sapiens (Taxonomy ID 9606)
- **Platform**: Illumina
- **Layout**: Paired-end
- **Library strategy**: RNA-Seq
- **Source**: TRANSCRIPTOMIC
- **Size filter**: 200 MB – 30 GB compressed SRA
- **Access**: Open/public (exclude dbGaP controlled-access) [Source: security]

### 8.2 Post-Alignment Filtering (Quality-Based)

Parse STAR `Log.final.out` for each sample. Thresholds are configurable via environment variables:

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | ≥ 60% | PASS |
| Uniquely mapped reads % | 30-60% | WARN — include with flag |
| Uniquely mapped reads % | < 30% | FAIL — exclude (likely contamination) |
| % reads unmapped: too many mismatches | > 10% | FAIL — likely non-human |
| Number of input reads | < 1,000,000 | FAIL — insufficient depth |
| % reads mapped to multiple loci | > 50% | FAIL — ambiguous mapping [Source: performance] |
| % reads unmapped: too short | > 40% | FLAG for review — adapter contamination [Source: performance] |

**Tiered atlas approach**: Produce both a "stringent" atlas (≥60% mapping) and a "permissive" atlas (≥30% mapping). Let downstream users choose based on their quality requirements. [Source: critical-review]

### 8.3 Per-Tissue QC Aggregation

After all samples for a tissue are aligned:
1. Collect QC metrics for all PASS/WARN samples
2. Compute median and MAD of mapping rates within the tissue
3. Flag samples > 3 MAD below the tissue median as outliers
4. Perform PCA on raw counts per tissue; remove samples >3 SD from centroid (catches mislabeled tissue) [Source: performance]
5. Require ≥ 100 PASS samples per tissue to proceed to normalization
6. If < 100 PASS samples: alert via SNS, expand SRA query

### 8.4 Post-Normalization Biological Validation

Cross-check expression of tissue-specific marker genes (e.g., ALB for liver, SLC12A1 for kidney, INS for pancreas) to catch metadata misannotation that mapping rate alone cannot detect. [Source: critical-review]

---

## 9. Data Management and Storage

### 9.1 Intermediate File Lifecycle

| Data | Created | Deleted | Location |
|---|---|---|---|
| SRA files (.sra) | Stage 1 start | Stage 1 end (within container) | Local EBS |
| FASTQ files (compressed) | Stage 1 end | After Stage 2 succeeds (active cleanup) | S3 |
| BAM files | Not generated (`--outSAMtype None`) | N/A | N/A |
| Gene count files | Stage 2 end | Retained permanently | S3 Standard |
| Normalized matrices | Stage 3 end | Retained permanently | S3 Standard |

**Active cleanup**: After Stage 2 succeeds, a Lambda function (triggered by DynamoDB stream on status change to `aligned`) deletes the corresponding FASTQ files from S3. [Source: maintainability]

**Safety net**: S3 lifecycle rule deletes objects under `samples/*/fastq/` after 14 days, catching any files missed by active cleanup. [Source: critical-review]

### 9.2 S3 Security Configuration [Source: security]

- **Block all public access** at the account level
- **Server-side encryption** with AWS KMS (SSE-KMS) using a customer-managed key
- **S3 bucket versioning** enabled to protect against accidental overwrites
- **S3 Object Lock** (governance mode) on final atlas outputs in `results/` prefix
- **S3 access logging** to a separate logging bucket
- **Least-privilege bucket policies**: download workers can only write to `samples/*/fastq/`; STAR workers can read `fastq/` and `star-index/`, write to `star-output/` and `logs/`; DESeq2 workers can read `star-output/` and write to `results/`

**Example IAM policy for STAR alignment job role**: [Source: security]
```json
{
    "Version": "2012-10-17",
    "Statement": [
        {
            "Effect": "Allow",
            "Action": ["s3:GetObject"],
            "Resource": [
                "arn:aws:s3:::atlas-pipeline-*/reference/star-index/*",
                "arn:aws:s3:::atlas-pipeline-*/samples/*/fastq/*"
            ]
        },
        {
            "Effect": "Allow",
            "Action": ["s3:PutObject"],
            "Resource": [
                "arn:aws:s3:::atlas-pipeline-*/samples/*/star-output/*",
                "arn:aws:s3:::atlas-pipeline-*/samples/*/logs/*"
            ]
        },
        {
            "Effect": "Allow",
            "Action": ["logs:PutLogEvents", "logs:CreateLogStream"],
            "Resource": "arn:aws:logs:us-east-1:*:log-group:/atlas-pipeline/star:*"
        }
    ]
}
```

### 9.3 Data Integrity [Source: security]

- Record for every sample in DynamoDB: SRA Toolkit version, STAR version, reference genome checksum, GTF annotation checksum, container image digest, all tool parameters
- Validate output file checksums at each stage transition
- Use `vdb-validate` to verify SRA file integrity after download
- The pipeline is deterministic: same inputs + same tool versions = same outputs

### 9.4 Storage Cost During Processing

| Item | Size | Duration | Cost |
|---|---|---|---|
| FASTQ on S3 (transient) | ~3 TB peak (200 concurrent samples) | ~1-2 weeks | ~$17-34 |
| Gene counts on S3 (permanent) | ~14 GB | Indefinite | ~$0.33/month |
| STAR index on S3 | ~32 GB | Indefinite | ~$0.74/month |
| Normalized matrices | ~200 MB | Indefinite | ~$0.005/month |
| Logs on S3 | ~1 GB | Indefinite | ~$0.023/month |
| EBS volumes (ephemeral) | 200 GB × ~100 concurrent | ~1-2 weeks | ~$80 |

---

## 10. Network Security [Source: security]

- Run all Batch compute in **private VPC subnets** with no public IPs
- **VPC Gateway Endpoint** for S3 (free — no NAT Gateway costs for S3 traffic)
- **VPC Interface Endpoints** for ECR, STS, CloudWatch Logs (keeps traffic off public internet)
- **NAT Gateway** required only for SRA downloads from NCBI (if not using `sra-pub-run-odp` S3 bucket)
- **Security groups**: No inbound traffic; outbound restricted to HTTPS (443) only
- **IAM roles per stage**: Separate execution roles with least privilege and permission boundaries
- Never embed credentials in containers or environment variables; use IAM Roles for Batch
- Enable **CloudTrail** for all management events + S3 data events on the pipeline bucket

---

## 11. Cost Estimation

### 11.1 Compute Costs

| Stage | Instance | Spot Price | Time/Sample | Total |
|---|---|---|---|---|
| Stage 0 (Index, one-time) | r6i.8xlarge OD | $2.02/hr | 1 hr | **$2** |
| Stage 1 (Download) | c6i.2xlarge Spot | ~$0.10/hr | ~20 min avg | **$242** |
| Stage 2 (Alignment, --outSAMtype None) | r6i.4xlarge Spot | ~$0.30/hr | ~20 min avg | **$725** |
| Stage 2 (with 20% Spot interruption overhead) | | | | **$870** |
| Stage 3 (Normalize) | r6i.xlarge OD | $0.252/hr | ~10 min/tissue × 20 | **$0.84** |

**Stage 2 note**: With `--outSAMtype None`, alignment time drops to ~15-20 min average (vs 30-45 min with BAM). This is the single largest cost optimization.

### 11.2 Storage Costs

| Item | Cost |
|---|---|
| S3 FASTQ (transient, ~2 weeks) | ~$30 |
| S3 permanent (counts + matrices + index) | ~$1/month |
| EBS ephemeral | ~$80 |
| **Storage subtotal** | **~$110** |

### 11.3 Other Costs

| Service | Cost |
|---|---|
| S3 requests (~50K PUTs + GETs) | ~$1 |
| DynamoDB (on-demand) | ~$0.10 |
| NAT Gateway (SRA downloads) | ~$30 |
| CloudWatch Logs (~50 GB) | ~$25 |
| ECR storage | ~$1 |
| VPC Endpoints (interface) | ~$20 |
| **Other subtotal** | **~$77** |

### 11.4 Total Estimated Cost

| Scenario | Total |
|---|---|
| **Optimistic** (all Spot, no retries, --outSAMtype None) | **~$1,160** |
| **Expected** (Spot with 20% interruption overhead) | **~$1,330** |
| **Conservative** (50% On-Demand fallback for Stage 2) | **~$2,200** |
| **Budget ceiling** | **$2,500** |

**Cost sensitivity**: The largest cost driver is Stage 2 compute. If Spot availability drops or alignment takes longer than estimated (samples with 200M+ reads taking 3-4 hours), costs increase. Set a 4-hour timeout on Stage 2 jobs to cap waste from abnormally large samples.

**Data egress risk**: Zero if running in us-east-1. Running in any other region adds ~$340 for 17 TB transfer.

### 11.5 Wall-Clock Time Estimate

With 100 concurrent workers per stage:
- Stage 1: 7,250 samples / 100 workers × 20 min = ~24 hours
- Stage 2: 7,250 samples / 100 workers × 20 min = ~24 hours
- Stage 3: 20 tissues × 10 min = ~3 hours

Stages 1 and 2 overlap (Stage 2 starts as Stage 1 samples complete). **Total wall-clock: ~30-48 hours** with 100 workers.

---

## 12. Testing Approach

### 12.1 Testing Pyramid [Source: maintainability]

```
                    ┌─────────────────┐
                    │  Full-Scale Run  │  20 tissues × ~400 samples
                    │    (7,250 jobs)  │
                   ┌┴─────────────────┴┐
                   │  Tissue-Scale Test │  1 tissue × 20 samples
                   │    (20 jobs)       │
                  ┌┴───────────────────┴┐
                  │  Integration Test    │  3 samples end-to-end on AWS
                  │    (3 jobs per stage) │
                 ┌┴─────────────────────┴┐
                 │  Unit/Container Test   │  1 sample, local Docker
                 │    (no AWS needed)     │
                └┴───────────────────────┘
```

### 12.2 Level 1 — Unit/Container Tests (Local Docker, ~2 hours, ~$0)

Run each container image locally with a known test SRA sample:

```bash
# Test Stage 1 locally
docker run -v /tmp/test:/scratch \
    -e SAMPLE_ID=SRR13696760 -e TISSUE=test -e STAGE=download \
    atlas-sra-download:v3.1.0

# Verify
ls /tmp/test/fastq/SRR13696760_1.fastq.gz
ls /tmp/test/fastq/SRR13696760_2.fastq.gz

# Test Stage 2 locally (requires pre-built index on local disk)
docker run -v /tmp/test:/scratch \
    -e SAMPLE_ID=SRR13696760 -e TISSUE=test -e STAGE=alignment \
    atlas-star-align:v2.7.11b
```

**Purpose**: Validate tool installations, file path conventions, error handling for missing inputs, and output format. No AWS costs.

### 12.3 Level 2 — Integration Test (3 Samples on AWS, ~3 hours, ~$5)

Submit 3 known-good samples from a single tissue through the full pipeline:

```bash
python orchestrate.py --tissue "liver tissues" \
    --samples SRR13696760,SRR13696761,SRR13696762 --env test
```

Validate:
- All 3 samples reach `aligned` in DynamoDB
- `ReadsPerGene.out.tab` files exist on S3
- Mapping rates are parseable and reasonable
- DESeq2 produces normalized counts with 3 columns
- Include 1 known-bad SRR ID to test failure paths

### 12.4 Level 3 — Tissue-Scale Test (20 Samples, ~6 hours, ~$30)

Process 20 samples from one tissue. Validate:
- Spot instance handling (some jobs should run on Spot)
- Retry logic (include known-bad accessions)
- Quality filtering (verify filtered samples are excluded from normalization)
- DESeq2 normalization with realistic sample count
- Concurrency (20 alignment jobs in parallel)

**Collect missing benchmarks during this phase**: [Source: performance]
1. SRA download throughput at 10-20 concurrent connections
2. STAR alignment time distribution by file size
3. STAR peak memory (via cgroup v2 memory accounting)
4. `fasterq-dump` compression ratio (SRA → FASTQ expansion factor)
5. Spot interruption frequency for r6i.4xlarge in us-east-1

### 12.5 Level 4 — Full-Scale Run (~30-48 hours, ~$1,300-2,500)

Submit all 20 tissues. Monitor via CloudWatch dashboard. Ramp concurrency gradually: start at 50 workers, increase to 100, then 200, monitoring download latency and Spot interruptions at each level. [Source: critical-review]

**Post-run validation**:
1. Each tissue has ≥ 100 QC-passed samples
2. Mapping rate distributions are consistent within tissues
3. Re-run 10 random samples to verify reproducibility (identical count files)
4. Spot-check normalized matrices against GTEx expression values for biological plausibility
5. Verify tissue-specific marker gene expression (ALB in liver, INS in pancreas, etc.)

---

## 13. Monitoring and Observability

### 13.1 CloudWatch Dashboard

- **Pipeline progress**: Samples completed vs. total, by tissue type (stacked bar)
- **Batch metrics**: Jobs in RUNNABLE/RUNNING/FAILED states, compute environment utilization
- **Spot metrics**: Interruption count, fallback to On-Demand rate
- **Mapping rate distribution**: Histogram across all completed samples
- **Cost tracker**: Running total vs. budget ($2,500 ceiling)
- **Throughput**: Samples processed per hour

### 13.2 Alerts

| Alert | Condition | Action |
|---|---|---|
| High failure rate | >10% of samples in any 1-hour window | SNS → investigate (possible SRA outage) |
| Low QC pass rate | <60% of samples for a tissue pass QC | Review metadata selection criteria |
| Spot interruption spike | >30% interruption rate | Switch to On-Demand |
| Cost overrun | Running cost >80% of $2,500 budget | SNS → review and decide continue/halt |
| Tissue ready | All alignment jobs for a tissue complete | Trigger Stage 3 normalization |

### 13.3 Structured Logging

All containers emit JSON to stdout, captured by CloudWatch Logs:
```json
{"timestamp":"2026-03-20T19:30:00Z","sample_id":"SRR13696760","stage":"alignment","message":"completed","mapping_rate":82.3,"duration_sec":900}
```

---

## 14. Configuration Management

All tunable parameters are externalized as environment variables with sensible defaults: [Source: maintainability]

```bash
S3_BUCKET=atlas-pipeline-prod
INDEX_VERSION=v2.7.11b-GRCh38.110
MIN_MAPPING_RATE=50              # Percent; samples below this are filtered
MIN_READ_COUNT=1000000           # Minimum mapped reads for QC pass
MIN_SAMPLES_PER_TISSUE=100       # Minimum QC-passed samples for normalization
MAX_CONCURRENT_DOWNLOADS=100     # Stage 1 concurrency cap
MAX_CONCURRENT_ALIGN=100         # Stage 2 concurrency cap
KEEP_BAM=false                   # Whether to produce BAM files
STAR_THREADS=12                  # --runThreadN for STAR
IMAGE_TAG=v2.7.11b-20260320      # Container image version for tracking
```

This ensures the pipeline can be re-parameterized without modifying any code.

---

## 15. Implementation Timeline

| Week | Activity |
|---|---|
| 1 | Deploy IaC (VPC, S3, IAM, Batch, DynamoDB). Build and push Docker images to ECR. Build STAR index (Stage 0). Verify AWS service quotas (Spot vCPU limit). |
| 2 | Level 1 + Level 2 testing. Iterate on container scripts, error handling. Set up CloudWatch dashboard. |
| 3 | Level 3 testing (20 samples). Collect benchmarks. Tune Batch concurrency, Spot configuration, EBS sizing. |
| 4 | Full-scale run (all 20 tissues). Monitoring and incident response. |
| 5 | Post-processing: QC review, outlier removal, re-normalization if needed. Archive intermediates, apply lifecycle policies. Document pipeline. |

---

## 16. Alternatives Considered

### Nextflow + nf-core/rnaseq
nf-core/rnaseq is battle-tested and includes QC steps (FastQC, Trim Galore, MultiQC) that this minimal pipeline skips. The ~15% additional compute cost may be worth the quality assurance. **Recommendation**: If adapter contamination or quality issues emerge during testing, adopt nf-core/rnaseq or at minimum add a FastQC/trimming step. [Source: critical-review]

### Salmon Instead of STAR
Salmon is 10-100× faster, requires only ~8 GB RAM, and the original pipeline already used Salmon with tximport. For gene-level quantification only (no BAM output), Salmon is strictly superior. However, the task specification mandates STAR. **Note for future consideration**: If the only output needed is normalized gene counts, switching to Salmon would reduce Stage 2 cost by ~80%. [Source: critical-review]

### AWS HealthOmics
Managed genomics service that eliminates infrastructure management. More expensive per-sample but zero operational overhead. Run a 20-sample pilot to compare. [Source: critical-review]

### Combined Stage 1+2
Downloading FASTQ and immediately aligning on the same instance eliminates S3 round-trips, saving ~$200-480 and 10 minutes per sample. Rejected for initial implementation because separate stages allow independent retries and clearer debugging. Can be adopted later if cost becomes a concern. [Source: critical-review vs maintainability — GENUINE TRADE-OFF resolved in favor of maintainability for initial implementation]

---

## 17. Key Differences from Original HPC Pipeline

| Aspect | Original (SLURM) | AWS Migration |
|---|---|---|
| Job scheduler | SLURM `sbatch` | AWS Batch + Python orchestrator |
| FASTQ conversion | `fastq-dump` (single-threaded) | `fasterq-dump` (multi-threaded, 5-10× faster) + `pigz` compression |
| STAR mode | `--soloType CB_UMI_Simple` (single-cell) | `--quantMode GeneCounts` (bulk RNA-seq) |
| STAR index | Shared filesystem, missing GTF annotation | S3 download per job, includes `--sjdbGTFfile` for splice-aware alignment |
| BAM output | `BAM SortedByCoordinate` | `--outSAMtype None` (counts only, configurable) |
| Memory allocation | 180 GB (overprovisioned) | 128 GB (r6i.4xlarge), validated empirically |
| DESeq2 input | Salmon quant.sf via tximport | STAR ReadsPerGene.out.tab via DESeqDataSetFromMatrix |
| Quality filtering | Manual/ad-hoc | Automated: multi-metric thresholds + tissue-level outlier detection |
| Notifications | Hardcoded personal email in scripts | SNS topic with team subscription [Source: security] |
| Security | Shared HPC cluster | VPC isolation, IAM least privilege, encryption at rest, audit logging |
| Cost model | Grant-allocated HPC time | Pay-per-use Spot instances (~$1,300-2,500 total) |

---

## 18. Open Questions

1. **Strandedness detection**: STAR GeneCounts outputs counts for unstranded, sense, and antisense. The correct column must be selected based on library preparation protocol, which varies across SRA studies. An automated strandedness detection step (e.g., RSeQC `infer_experiment.py`) should be added before Stage 3. [Source: critical-review]

2. **STAR peak memory validation**: The 128 GB allocation must be empirically validated in Level 3 testing. If peak RSS consistently stays below 60 GB, downsize to r6i.2xlarge for ~50% compute savings.

3. **Tissue metadata curation**: Mapping SRA sample attributes to the 20 target tissue types requires either manual curation or a validated ontology mapping pipeline. This is a pre-pipeline step not fully specified.

4. **Batch effects**: Samples from different BioProjects may have systematic biases. DESeq2 size factor normalization corrects for library size but not batch effects. Monitor via PCA during Level 3 testing; add ComBat-seq if needed.

5. **Adapter trimming**: The minimal pipeline skips adapter trimming and FastQC. If >5% of samples show high "% reads unmapped: too short" in STAR logs, add a Trim Galore step before alignment.
