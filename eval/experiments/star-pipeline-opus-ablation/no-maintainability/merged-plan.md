# Merged Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Implementation Plan

---

## 1. Architecture Overview

The pipeline migrates a SLURM-based HPC workflow to AWS, processing ~7,250 paired-end RNA-seq samples across 20 human tissue types from the NCBI SRA into a uniformly normalized Transcriptomics Atlas. All infrastructure is deployed in **us-east-1** to colocate with the NCBI SRA archive, eliminating data transfer costs.

### Core Architecture: Fused Download+Alignment on NVMe Instances

The key architectural decision is **fusing Stages 1 and 2** (SRA download/conversion and STAR alignment) onto the same instance, communicating via local NVMe storage. This eliminates a ~40–100 TB S3 round-trip for intermediate FASTQ files, saving both time (~5 min/sample in S3 transfers) and cost (~$1,000+ in S3 storage and requests).

```
┌─────────────────────────────────────────────────────────────────────────┐
│                        AWS Step Functions                               │
│  (Parent SM dispatches 20 child SMs, one per tissue)                   │
│                                                                         │
│  Stage 0 (one-time)    Stages 1+2 (per sample)     Stage 3 (per tissue)│
│  ┌────────────────┐    ┌──────────────────────┐    ┌─────────────────┐ │
│  │ STAR Index      │───▶│ Download + Convert   │───▶│ DESeq2          │ │
│  │ genomeGenerate  │    │ + STAR Alignment     │    │ Normalization   │ │
│  └────────────────┘    │ (fused on one node)  │    └─────────────────┘ │
│                         └──────────────────────┘                        │
└─────────────────────────────────────────────────────────────────────────┘
        │                        │                           │
        ▼                        ▼                           ▼
   ┌─────────┐         ┌──────────────────┐          ┌──────────────┐
   │ r5.4xl  │         │ r5d.4xlarge      │          │ r5.xlarge    │
   │ 128 GB  │         │ 128 GB + NVMe    │          │ 32 GB        │
   └─────────┘         │ (Spot-optimized) │          └──────────────┘
                        └──────────────────┘
                                │
                                ▼
                   ┌──────────────────────────┐
                   │       Amazon S3           │
                   │  counts/ logs/ atlas/     │
                   └──────────────────────────┘
```

### AWS Services

| Service | Role | Rationale |
|---|---|---|
| **AWS Batch** | Job scheduling, per-sample parallelism, retry logic | Cloud-native alternative to SLURM; elastic scaling; Spot integration |
| **Amazon S3** | Durable storage for index, gene counts, and final outputs | Central data store; lifecycle policies for cleanup |
| **Amazon ECR** | Container registry for pipeline Docker images | Immutable image digests for reproducibility |
| **EC2 (Spot + On-Demand)** via Batch | Compute for all stages | r5d instances provide free NVMe local storage |
| **AWS Step Functions** | Top-level workflow orchestration | Built-in retry logic, visual debugging, audit trails |
| **Amazon DynamoDB** | Per-sample status tracking, QC metadata | Enables resume-from-failure and dashboarding |
| **Amazon CloudWatch** | Logging, metrics, alarms | Operational visibility |
| **AWS IAM** | Least-privilege access control | Per-stage task roles with minimal permissions |
| **AWS KMS** | Encryption key management | SSE-KMS for S3, default encryption for EBS |

### Why Fused Architecture Over Separate Stages

[Source: critical-review] The decision to fuse Stages 1+2 was validated through devil's advocate analysis:

- **Pro**: Eliminates S3 upload/download of FASTQs (~50 TB of data transfer), FASTQ S3 storage costs, and orchestration complexity between stages.
- **Con**: If the fused job fails at Stage 2, Stage 1 (download) work is lost and must be repeated. For a 30 GB SRA file, that's 20–30 minutes of re-download.
- **Verdict**: The re-download cost is bounded and acceptable. The combined job is simpler, cheaper, and more reliable.

### Alternatives Considered but Rejected

[Source: critical-review]

| Alternative | Pros | Cons | Verdict |
|---|---|---|---|
| **Nextflow/nf-core rnaseq** | Battle-tested; handles STAR, QC, counting | Does much more than needed; customization harder than focused pipeline; adds Nextflow dependency | Reasonable if team has Nextflow experience; rejected for simplicity |
| **AWS ParallelCluster (SLURM on AWS)** | Closest to existing workflow; minimal script changes | Requires managing cluster head node; less elastic than Batch | Good for lift-and-shift; rejected for cloud-native approach |
| **AWS Lambda + Step Functions** | No instance management | 15-min timeout and 10 GB memory limit — inadequate for STAR | Not feasible |
| **Pre-built Atlases (GTEx, ARCHS4)** | GTEx provides normalized data for 54 tissues | Doesn't cover custom sample selection or normalization | Strongest counter-argument to entire project; evaluate as baseline |

---

## 2. Pipeline Orchestration

### 2.1 Step Functions Workflow Design

A two-level state machine hierarchy avoids the 25,000 event history limit:

- **Parent state machine**: Iterates over 20 tissues, launching one child execution per tissue. Controls inter-tissue concurrency (e.g., 5 tissues at a time) to manage Spot instance pressure.
- **Child state machine** (per tissue): Iterates over ~400 samples for that tissue. At 400 samples × ~6 state transitions = 2,400 events — well within the 25,000 limit.

**Per-tissue child workflow:**

```
Per-tissue State Machine (~400 samples):
  ├── Map State (maxConcurrency: 100): for each SRA accession
  │   ├── Fused Stage 1+2: Submit AWS Batch Job (download + convert + align)
  │   │   ├── On success → Record in DynamoDB (COUNTED)
  │   │   ├── On failure → Retry (3x) → Mark FAILED in DynamoDB
  │   └── Quality gate: Check mapping rate from Log.final.out
  │       ├── ≥ 60% uniquely mapped → QC_PASS
  │       ├── 40–60% → Flag for review; include tentatively
  │       └── < 40% → QC_FAIL, exclude from normalization
  ├── Wait for all Map iterations to complete
  ├── Check: ≥ 100 passed samples?
  │   ├── Yes → Stage 3: Submit DESeq2 normalization job
  │   └── No → Alert via SNS: insufficient samples
  └── Output: s3://atlas-pipeline/atlas/{tissue}/normalized_counts.tsv
```

### 2.2 Dependency Model

```
Stage 0: STAR genomeGenerate (one-time, ~45 min on r5.4xlarge)
    │
    ▼
Stages 1+2 per sample (7,250× parallel, up to concurrency cap):
    prefetch → fasterq-dump → STAR → upload counts to S3
    (all on same instance, local NVMe)
    │
    ▼
Stage 3 per tissue (20× parallel, after all tissue samples complete):
    DESeq2 normalization → upload matrix to S3
```

- Stages 1+2 are embarrassingly parallel across samples — no cross-sample dependencies.
- Stage 3 depends on all Stage 1+2 jobs for a given tissue reaching terminal state.
- No cross-tissue dependencies.

### 2.3 Concurrency Control

| Parameter | Value | Rationale |
|---|---|---|
| Max concurrent fused jobs | 80–100 | Each uses r5d.4xlarge (16 vCPU); 100 instances = 1,600 vCPUs — within Spot quota after increase |
| Multi-sample batching | 7–10 samples/instance | Amortizes STAR index load (~5–8 min) across multiple samples [Source: performance] |
| Step Functions Map concurrency | `maxConcurrency: 100` | Prevents overwhelming Batch queue; adjustable after testing |
| Normalization concurrency | 20 | One per tissue type, runs in parallel |
| SRA download concurrency | Ramp from 50 → 80 | Avoid NCBI rate limiting; monitor throughput during ramp [Source: performance] |

### 2.4 Sample Tracking (DynamoDB)

**Table: `atlas-sample-tracking`**

| Key | Attributes |
|---|---|
| `tissue` (PK), `sample_id` (SK) | `status`, `mapping_rate`, `total_reads`, `multi_mapped_pct`, `download_time_sec`, `alignment_time_sec`, `error_message`, `retry_count`, `instance_type`, `spot_interrupted`, `timestamp` |

GSI: `status-index` on `status` for querying all failed/pending samples across tissues.

Status values: `PENDING → PROCESSING → COUNTED → QC_PASS/QC_FAIL | FAILED_DOWNLOAD | FAILED_ALIGNMENT`

All jobs are idempotent: re-running a sample overwrites the same S3 key and DynamoDB record. This enables resume-from-failure by querying for `status != QC_PASS` and resubmitting.

---

## 3. Resource Management

### 3.1 Compute Environment Sizing

| Stage | Instance Type | vCPUs | RAM | Local Storage | Justification |
|---|---|---|---|---|---|
| Stage 0: Index build | r5.4xlarge | 16 | 128 GB | EBS gp3 500 GB | `STAR --runMode genomeGenerate` needs ~100 GB RAM peak; one-time job |
| Stages 1+2: Download + Align | **r5d.4xlarge** | 16 | 128 GB | 2×300 GB NVMe | STAR needs ~32 GB for index + ~10–20 GB working; NVMe avoids EBS I/O cost |
| Stage 3: DESeq2 | r5.xlarge | 4 | 32 GB | EBS gp3 50 GB | 200 samples × 60K genes needs ~8–16 GB |

**Why r5d.4xlarge for alignment?** [Source: performance]
- The `d` suffix provides local NVMe instance storage (2×300 GB = 600 GB RAID-0). FASTQ intermediates stay on local disk — free, ephemeral, and ~1.5 GB/s sequential throughput.
- STAR genome index for GRCh38 primary assembly requires ~32 GB RAM. With `--outSAMtype None`, working memory adds ~10–20 GB. Total: ~42–52 GB. The 128 GB instance provides headroom for outlier samples.
- STAR scales well to 12 threads but shows diminishing returns beyond that. 12 of 16 vCPUs allocated to STAR, leaving headroom for system processes and `aws s3 cp`.

**Why not r5d.2xlarge (64 GB)?** Technically feasible for most samples (peak ~52 GB), but leaves only ~12 GB headroom. A 1% OOM rate means 72 failed-then-retried jobs. **Recommendation**: Benchmark r5d.2xlarge during Phase 2 testing with 10 diverse samples. If OOM on <1%, use r5d.2xlarge as primary with r5d.4xlarge fallback queue — this could halve compute cost from ~$1,321 to ~$660.

### 3.2 Spot Instance Strategy

| Configuration | Detail | Rationale |
|---|---|---|
| Allocation strategy | `SPOT_CAPACITY_OPTIMIZED` | Selects from deepest capacity pools |
| Instance diversification | r5d.4xlarge, r5dn.4xlarge, r5ad.4xlarge, r6id.4xlarge, i3.4xlarge | Maximizes Spot pool depth |
| Spot/On-Demand ratio | 80% Spot / 20% On-Demand | On-Demand baseline guarantees forward progress during Spot capacity crunches |
| Retry on interruption | AWS Batch `attempts: 3` | Spot interruption triggers automatic retry on new instance |
| On-Demand fallback queue | Lower-priority queue with On-Demand instances | Catches jobs that fail Spot 3× |
| Max Spot price | 70% of On-Demand ($0.81/hr) | Prevents overpaying during price spikes; accepts slower processing |

**Expected Spot pricing**: r5d.4xlarge On-Demand = $1.152/hr; Spot ≈ $0.35–0.50/hr (57–70% savings).

**Spot capacity risk at scale** [Source: performance]:

| Concurrency | Expected Availability | Interruption Rate | Risk Level |
|---|---|---|---|
| 50 instances | >99% | <5% | Low |
| 80 instances | ~95–98% | 5–10% | Low–Medium |
| 100 instances | ~90–95% | 8–15% | Medium |

### 3.3 AWS Service Limits (Must Request Before Production)

[Source: performance]

| Service | Default Limit | Pipeline Requirement | Action |
|---|---|---|---|
| EC2 Spot vCPU limit (r-family) | Often 640 | 1,280 (80 × 16 vCPU) | **Request increase 5–7 days before production** |
| AWS Batch max vCPUs per compute env | 256 (default) | 1,600 | **Request increase** |
| Step Functions Map concurrency | 40 default | 100 per tissue | **Increase from default** |
| S3 request rate per prefix | 5,500 GET/s | ~100 concurrent PUTs | OK |
| DynamoDB on-demand write throughput | 40,000 WCU burst | ~200 writes/sec peak | OK |

---

## 4. Detailed Stage Implementations

### 4.1 Stage 0: STAR Genome Index Build (One-Time)

```bash
STAR --runThreadN 16 \
     --runMode genomeGenerate \
     --genomeDir /index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.primary_assembly.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --sjdbOverhang 100 \
     --limitGenomeGenerateRAM 120000000000
```

- **Runtime**: ~30–45 minutes on r5.4xlarge with 16 threads.
- **Output**: ~27 GB index directory uploaded to `s3://atlas-pipeline/index/`.
- **Use `primary_assembly.fa` instead of `toplevel.fa`**: The toplevel FASTA includes unlocalized scaffolds that generate a ~35 GB index requiring 180+ GB RAM. The primary assembly produces a ~27 GB index fitting in 128 GB instances. Unlocalized scaffolds contribute minimally to RNA-seq mapping. [Source: critical-review]
- **`--sjdbGTFfile` is essential**: The existing `star_index.slurm` does **not** provide this parameter. Without the GTF, STAR cannot perform splice-aware alignment and `--quantMode GeneCounts` will fail. This is a critical bug in the original scripts. [Source: critical-review]
- **Pin versions**: Use the same Ensembl release for both FASTA and GTF (e.g., Ensembl 110). Document exact versions in pipeline metadata. Store SHA-256 checksums at `s3://atlas-pipeline/reference/checksums.sha256`. [Source: security]

### 4.2 STAR Genome Index Distribution

**Chosen approach: S3 download per instance + multi-sample batching** [Source: performance]

| Strategy | Latency | Cost | Complexity | Why chosen/rejected |
|---|---|---|---|---|
| **S3 sync per instance** ✓ | ~3–5 min | $0.03 GET | Low | Simplest; with batching, amortized to <1 min/sample |
| Custom AMI with baked index | ~0 | $1.50/mo | Medium | Good for frequent reruns; unnecessary for one-time atlas build |
| EBS snapshot | ~1–2 min | $2.40/mo | Medium | Locks to single AZ; snapshot management overhead |
| FSx for Lustre | ~0 | ~$4.20/mo | High | Overkill for batch workload |

At r5d.4xlarge network bandwidth (~12.5 Gbps), a 27 GB index downloads in ~50 seconds practical. With 7 samples/instance, this is amortized to ~7 seconds/sample.

S3 data transfer math: ~1,000 instance launches × 30 GB = ~30 TB of S3 GET traffic (free within region). GET request cost: ~1,000 × ~300 files = ~300K requests = $0.12. Negligible.

### 4.3 Container Definitions

**Fused Stage 1+2 Container (star-aligner):**

```dockerfile
FROM ubuntu:22.04

# Pin all package versions for reproducibility
RUN apt-get update && apt-get install -y --no-install-recommends \
    wget=1.21.2-* curl ca-certificates pigz mdadm xfsprogs python3 python3-pip \
    && rm -rf /var/lib/apt/lists/*

# SRA Toolkit 3.0.7
RUN wget -q https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.7/sratoolkit.3.0.7-ubuntu64.tar.gz \
    && tar xzf sratoolkit.3.0.7-ubuntu64.tar.gz \
    && mv sratoolkit.3.0.7-ubuntu64/bin/* /usr/local/bin/ \
    && rm -rf sratoolkit.3.0.7-ubuntu64*

# Configure SRA Toolkit for AWS cloud-native access (critical for us-east-1 performance)
RUN mkdir -p /root/.ncbi && \
    printf '/LIBS/GUID = "%s"\n/repository/user/main/public/root = "/scratch/sra"\n/libs/cloud/report_instance_identity = "true"\n/libs/cloud/accept_aws_charges = "true"\n' \
    "$(uuidgen 2>/dev/null || echo atlas-pipeline)" > /root/.ncbi/user-settings.mkfg

# STAR 2.7.11b
RUN wget -q https://github.com/alexdobin/STAR/archive/2.7.11b.tar.gz \
    && tar xzf 2.7.11b.tar.gz \
    && cd STAR-2.7.11b/source && make STAR && mv STAR /usr/local/bin/ \
    && cd / && rm -rf STAR-2.7.11b 2.7.11b.tar.gz

# AWS CLI
RUN pip3 install --no-cache-dir awscli

# Create non-root user for container security
RUN useradd -m -s /bin/bash pipeline
COPY scripts/process_sample.sh scripts/batch_wrapper.sh /opt/pipeline/
RUN chmod +x /opt/pipeline/*.sh

ENTRYPOINT ["/opt/pipeline/batch_wrapper.sh"]
```

**DESeq2 Normalization Container (deseq2-normalizer):**

```dockerfile
FROM rocker/r-ver:4.3.2
RUN R -e 'install.packages("BiocManager"); BiocManager::install(c("DESeq2"), ask=FALSE)'
RUN apt-get update && apt-get install -y python3-pip && pip3 install awscli \
    && rm -rf /var/lib/apt/lists/*
COPY scripts/deseq2_normalize.R scripts/run_deseq2.sh /opt/pipeline/
RUN chmod +x /opt/pipeline/*.sh
ENTRYPOINT ["/opt/pipeline/run_deseq2.sh"]
```

### 4.4 Stages 1+2: Fused Download + Alignment (Per Sample)

**process_sample.sh** — processes a single sample, designed to be called from batch_wrapper.sh:

```bash
#!/bin/bash
set -euo pipefail

SRA_ID=$1
TISSUE=$2
WORK_DIR=/local/nvme
INDEX_DIR=/local/nvme/star_index

# Setup NVMe RAID-0 (if not already configured by launch template)
if [ ! -d "$WORK_DIR" ]; then
    mdadm --create /dev/md0 --level=0 --raid-devices=2 /dev/nvme1n1 /dev/nvme2n1
    mkfs.xfs /dev/md0
    mount /dev/md0 $WORK_DIR
fi

# Download STAR index from S3 (once per instance, cached for batched runs)
if [ ! -f "$INDEX_DIR/SA" ]; then
    aws s3 sync s3://atlas-pipeline/index/ $INDEX_DIR/
fi

# Stage 1: Download SRA file
prefetch --max-size 40G -O $WORK_DIR $SRA_ID

# Stage 1: Convert to FASTQ (paired-end)
fasterq-dump --split-files --threads 12 --temp $WORK_DIR/tmp \
    -O $WORK_DIR/fastq $WORK_DIR/$SRA_ID/$SRA_ID.sra

# Validate FASTQ output — check both files exist and have matching read counts
if [ ! -f "$WORK_DIR/fastq/${SRA_ID}_1.fastq" ] || \
   [ ! -f "$WORK_DIR/fastq/${SRA_ID}_2.fastq" ]; then
    echo "ERROR: FASTQ conversion failed for $SRA_ID"
    aws dynamodb update-item --table-name atlas-sample-tracking \
        --key "{\"tissue\": {\"S\": \"$TISSUE\"}, \"sample_id\": {\"S\": \"$SRA_ID\"}}" \
        --update-expression "SET #s = :s" \
        --expression-attribute-names '{"#s": "status"}' \
        --expression-attribute-values '{":s": {"S": "FAILED_DOWNLOAD"}}'
    exit 1
fi

# Validate FASTQ integrity: R1 and R2 must have same number of reads
R1_LINES=$(wc -l < "$WORK_DIR/fastq/${SRA_ID}_1.fastq")
R2_LINES=$(wc -l < "$WORK_DIR/fastq/${SRA_ID}_2.fastq")
if [ "$R1_LINES" -ne "$R2_LINES" ] || [ $((R1_LINES % 4)) -ne 0 ]; then
    echo "ERROR: FASTQ integrity check failed for $SRA_ID (R1=$R1_LINES, R2=$R2_LINES lines)"
    exit 1
fi

# Free disk space — SRA file no longer needed
rm -rf $WORK_DIR/$SRA_ID $WORK_DIR/tmp

# Stage 2: STAR alignment with gene counting — NO BAM output
STAR --runThreadN 12 \
     --genomeDir $INDEX_DIR \
     --readFilesIn $WORK_DIR/fastq/${SRA_ID}_1.fastq \
                   $WORK_DIR/fastq/${SRA_ID}_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix $WORK_DIR/star_out/${SRA_ID}_

# Extract mapping rate
MAPPING_RATE=$(grep "Uniquely mapped reads %" \
    $WORK_DIR/star_out/${SRA_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')

# Upload gene counts and alignment log to S3
aws s3 cp $WORK_DIR/star_out/${SRA_ID}_ReadsPerGene.out.tab \
    s3://atlas-pipeline/counts/$TISSUE/${SRA_ID}_ReadsPerGene.out.tab
aws s3 cp $WORK_DIR/star_out/${SRA_ID}_Log.final.out \
    s3://atlas-pipeline/logs/$TISSUE/${SRA_ID}_Log.final.out

# Update tracking table with mapping rate
aws dynamodb update-item --table-name atlas-sample-tracking \
    --key "{\"tissue\": {\"S\": \"$TISSUE\"}, \"sample_id\": {\"S\": \"$SRA_ID\"}}" \
    --update-expression "SET #s = :s, mapping_rate = :m" \
    --expression-attribute-names '{"#s": "status"}' \
    --expression-attribute-values "{\":s\": {\"S\": \"COUNTED\"}, \":m\": {\"N\": \"$MAPPING_RATE\"}}"

# Emit structured log for CloudWatch
echo "{\"sample_id\": \"$SRA_ID\", \"tissue\": \"$TISSUE\", \"mapping_rate\": $MAPPING_RATE, \"stage\": \"completed\"}"

# Cleanup local disk for next sample in batch
rm -rf $WORK_DIR/fastq $WORK_DIR/star_out
```

**Critical corrections from existing SLURM scripts** [Source: critical-review]:

| Issue | Original Script | Impact | Correction |
|---|---|---|---|
| Uses `fastq-dump` instead of `fasterq-dump` | `sra.slurm` | ~10x slower conversion | Use `fasterq-dump --split-files --threads 12` |
| Requests 80 GB RAM for SRA download | `sra.slurm` | Wasted resources; needs <1 GB | Use 8 GB (via fused job on STAR instance) |
| Single-cell STAR params (`--soloType CB_UMI_Simple`) | `star.slurm` | Incorrect for bulk RNA-seq | Use `--quantMode GeneCounts` |
| Missing `--quantMode GeneCounts` | `star.slurm` | No gene counts produced | Added |
| Missing `--sjdbGTFfile` in index generation | `star_index.slurm` | Splice-unaware alignment | Added with `--sjdbOverhang 100` |
| Missing `--readFilesCommand zcat` | `star.slurm` | Cannot read gzipped FASTQs | Not needed — FASTQs stay uncompressed on NVMe |
| DESeq2 uses tximport/Salmon workflow | `salmon_deseq_tximport_export_atlas.R` | Incompatible with STAR counts | Use `DESeqDataSetFromMatrix()` |
| Uses `toplevel.fa` (~35 GB index) | `star_index.slurm` | Requires 180+ GB RAM | Use `primary_assembly.fa` (~27 GB index) |

**Why `--outSAMtype None`**: The pipeline only needs `ReadsPerGene.out.tab` for DESeq2. Producing a sorted BAM wastes CPU (sorting), disk (10–50 GB per sample), and time (~30% of alignment runtime). BAM files can be regenerated for selected samples if downstream QC (IGV visualization, duplicate analysis) is needed later.

### 4.5 Multi-Sample Batching (Index Load Amortization)

[Source: performance]

The STAR genome index (~27 GB) takes 5–8 minutes to load into RAM — a significant per-sample overhead. To amortize this, each instance processes 7–10 samples sequentially with `--genomeLoad LoadAndKeep`:

```bash
#!/bin/bash
# batch_wrapper.sh — processes multiple samples on one instance
# Entrypoint for the star-aligner container
set -uo pipefail  # Note: -e omitted intentionally to allow per-sample error handling

SAMPLE_LIST=$1  # TSV: SRA_ID\tTISSUE

# Setup NVMe RAID-0 and download index (once per instance)
WORK_DIR=/local/nvme
INDEX_DIR=/local/nvme/star_index

if [ ! -d "$WORK_DIR" ]; then
    mdadm --create /dev/md0 --level=0 --raid-devices=2 /dev/nvme1n1 /dev/nvme2n1
    mkfs.xfs /dev/md0
    mount /dev/md0 $WORK_DIR
fi

if [ ! -f "$INDEX_DIR/SA" ]; then
    aws s3 sync s3://atlas-pipeline/index/ $INDEX_DIR/
fi

# Load STAR index into shared memory (once)
STAR --genomeDir $INDEX_DIR --genomeLoad LoadAndExit

# Process each sample sequentially — continue on failure
FAILED=0
TOTAL=0
while IFS=$'\t' read -r SRA_ID TISSUE; do
    TOTAL=$((TOTAL + 1))
    echo "Processing sample $TOTAL: $SRA_ID ($TISSUE)"
    if ! /opt/pipeline/process_sample.sh "$SRA_ID" "$TISSUE"; then
        echo "WARNING: Sample $SRA_ID failed, continuing with next sample"
        FAILED=$((FAILED + 1))
        # Cleanup any partial data from failed sample
        rm -rf $WORK_DIR/fastq $WORK_DIR/star_out $WORK_DIR/$SRA_ID $WORK_DIR/tmp
    fi
done < "$SAMPLE_LIST"

# Remove index from shared memory
STAR --genomeDir $INDEX_DIR --genomeLoad Remove

echo "Batch complete: $((TOTAL - FAILED))/$TOTAL samples succeeded"

# Exit with failure only if ALL samples failed
if [ "$FAILED" -eq "$TOTAL" ]; then
    exit 1
fi
```

| Samples per instance | Index overhead per sample | Effective throughput improvement |
|---|---|---|
| 1 | 5–8 min (100%) | Baseline |
| 5 | 1.0–1.6 min (20%) | ~25% faster |
| 7 | 0.7–1.1 min (14%) | ~28% faster |
| 10 | 0.5–0.8 min (10%) | ~30% faster |

**Impact without batching**: 5–8 min × 7,250 samples = 604–967 instance-hours wasted on index loading alone, at ~$0.50/hr = **$300–$484 in pure waste**.

**With batching (7 samples/instance)**: ~1,036 instance launches, amortized to <1 min/sample.

**Spot interruption interaction**: With batch mode, interruption loses only the in-progress sample — completed samples already have counts in S3.

### 4.6 Stage 3: DESeq2 Normalization (Per Tissue)

Triggered once all samples in a tissue reach terminal state. The job queries DynamoDB for passing samples, downloads their gene count files from S3, and runs DESeq2.

```r
library(DESeq2)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]
output_file <- args[3]

# Read all STAR gene count files
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab",
                          recursive = TRUE, full.names = TRUE)

# STAR ReadsPerGene.out.tab has 4 columns:
# col1=geneID, col2=unstranded, col3=sense, col4=antisense
# Auto-detect strandedness per sample from column ratios
read_star_counts <- function(filepath) {
  df <- read.table(filepath, header = FALSE, sep = "\t", skip = 4)
  # Detect strandedness: if col3 ≈ col4 ≈ 0.5*col2, library is unstranded → use col2
  # If col3 >> col4, forward-stranded → use col3
  # If col4 >> col3, reverse-stranded → use col4
  total_sense <- sum(df$V3)
  total_antisense <- sum(df$V4)
  ratio <- total_sense / (total_sense + total_antisense)
  if (ratio > 0.8) {
    counts <- setNames(df$V3, df$V1)  # Forward-stranded
    attr(counts, "strandedness") <- "forward"
  } else if (ratio < 0.2) {
    counts <- setNames(df$V4, df$V1)  # Reverse-stranded
    attr(counts, "strandedness") <- "reverse"
  } else {
    counts <- setNames(df$V2, df$V1)  # Unstranded
    attr(counts, "strandedness") <- "unstranded"
  }
  counts
}

count_list <- lapply(count_files, read_star_counts)

# Log strandedness detection results
strandedness <- sapply(count_list, function(x) attr(x, "strandedness"))
message(sprintf("Strandedness detection: %d unstranded, %d forward, %d reverse",
                sum(strandedness == "unstranded"),
                sum(strandedness == "forward"),
                sum(strandedness == "reverse")))

# Flag if mixed strandedness detected (potential issue)
if (length(unique(strandedness)) > 1) {
  warning("Mixed strandedness detected across samples — review QC report")
}

count_matrix <- do.call(cbind, lapply(count_list, function(x) {
  x[!names(x) %in% c("strandedness")]
}))
colnames(count_matrix) <- gsub("_ReadsPerGene.out.tab", "", basename(count_files))

# DESeq2 normalization (size factor estimation only, no DE testing)
coldata <- data.frame(
  row.names = colnames(count_matrix),
  tissue = rep(tissue, ncol(count_matrix))
)
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = coldata,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Validate output
stopifnot(!any(is.nan(normalized_counts)), !any(is.infinite(normalized_counts)))

write.table(normalized_counts, file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)
```

**Strandedness auto-detection rationale** [Source: critical-review]: Using the wrong count column gives counts that are ~50% of true values or entirely wrong. Different SRA samples may use different library preparation protocols. Automating detection from the STAR output column ratios avoids this systematic error that QC metrics (mapping rates) would not catch.

**DESeq2 normalization considerations** [Source: critical-review]:
- DESeq2's median-of-ratios normalization assumes most genes are not differentially expressed. This holds for within-tissue normalization (which this plan does) better than cross-tissue comparison.
- Even within a tissue, samples come from different labs and experiments. Batch effects may be severe. Consider ComBat or SVA as post-normalization correction.
- Pre-filter samples with <60% uniquely mapped reads before normalization to avoid distorting size factors.
- Check size factors: reject samples with size factors <0.1 or >10 (indicating extreme library size differences).

**Resource sizing**: r5.xlarge (4 vCPU, 32 GB RAM). Runtime: 2–5 min per tissue. 200 samples × 60K genes × 8 bytes = ~96 MB — fits easily with headroom.

---

## 5. Error Handling and Resilience

### 5.1 Error Classification and Response

| Error | Detection | Response | Max Retries |
|---|---|---|---|
| `prefetch` timeout / SRA error | Non-zero exit code | Exponential backoff retry via Batch (60/120/240 sec waits) | 3 |
| SRA file not found | `prefetch` specific error | Mark `FAILED_DOWNLOAD` in DynamoDB, skip | 0 |
| FASTQ conversion failure | Missing output files or R1/R2 line count mismatch | Retry with `fasterq-dump --force` | 2 |
| `fasterq-dump` disk space exhaustion | Exit code / stderr | Log, skip sample, flag for review | 0 |
| STAR OOM | Exit code 137 | Retry on r5d.8xlarge (escalation queue) [Source: performance] | 1 |
| STAR alignment error (other) | Non-zero exit | Retry once; mark `FAILED_ALIGNMENT` on second failure | 1 |
| Low mapping rate (<40%) | Parse `Log.final.out` | Mark `QC_FAIL`; exclude from DESeq2 | 0 |
| Very low mapping rate (<10%) | Parse `Log.final.out` | Flag as likely non-human; log for manual review | 0 |
| Spot interruption | 2-min warning / Batch event | Automatic retry on new instance | 3 |
| S3 upload failure | AWS CLI non-zero exit | Retry with `--retry-mode adaptive` | 3 |
| NVMe disk full | STAR/fasterq-dump exit | Alert; potentially need larger instance for extreme samples | 1 |
| DESeq2 R error | R non-zero exit | Log and alert; manual investigation | 0 |
| Too few passing samples (<100 per tissue) | Pre-normalization check | SNS alert; consider relaxing threshold or sampling more | N/A |

### 5.2 Circuit Breaker Logic

[Source: critical-review]

If >10 jobs fail within 5 minutes with the same error class (e.g., SRA connection timeout), pause all download submissions for 15 minutes. This prevents retry storms where, e.g., 50 concurrent downloads all fail because SRA is down, creating 150 retries that all fail again.

Implementation: A CloudWatch metric filter on job failure events triggers an alarm that pauses the Step Functions execution.

### 5.3 SRA Download Throttling Protection

[Source: performance]

NCBI SRA is a shared public resource with no bandwidth SLA. Observed throttling threshold: anecdotally >200 concurrent connections may trigger rate limiting.

**Mitigations:**
- Start with 50 concurrent downloads, ramp to 80 over 30 minutes while monitoring per-job throughput
- Configure SRA Toolkit for AWS cloud-native access in the Dockerfile (see §4.3) — this uses the AWS Open Data SRA mirror in us-east-1 instead of NCBI servers, reducing throttling risk and improving download speed [Source: critical-review]
- Monitor: if average download speed drops below 20 MB/s for >5 minutes, reduce concurrency
- Per-job timeout: if `prefetch` takes >30 min for files <10 GB, kill and retry

### 5.4 Silent Data Corruption Prevention

[Source: critical-review]

- **FASTQ integrity**: Validate R1 and R2 have the same number of reads; check that files end with complete 4-line records. `fasterq-dump` can produce truncated files without a non-zero exit code in edge cases.
- **SRA checksum validation**: `prefetch` validates against NCBI checksums automatically. [Source: security]
- **Reference genome integrity**: SHA-256 checksums for FASTA and GTF stored in `s3://atlas-pipeline/reference/checksums.sha256`; validated before index build. [Source: security]
- **STAR output atomicity**: STAR writes outputs at the end of alignment. If interrupted mid-write, the file won't exist in S3, and the Batch retry will re-run. No corruption risk.

### 5.5 Idempotency

All jobs are idempotent: re-running a sample overwrites the same S3 key and DynamoDB record. This enables:
- **Resume from failure**: Query DynamoDB for `status != QC_PASS` and resubmit only pending/failed samples.
- **Incremental updates**: Add new SRA accessions and process only those not yet in the tracking table.

---

## 6. Quality Filtering

### 6.1 Pre-Alignment Filtering (Manifest Stage)

Applied during SRA metadata querying to build the sample manifest:
- Organism: Homo sapiens (taxon ID 9606)
- Platform: Illumina
- Library layout: PAIRED
- Source: TRANSCRIPTOMIC
- File size: 200 MB – 30 GB compressed
- Exclude known problematic BioProjects (maintained exclusion list)

**Limitation**: Metadata is user-submitted and unreliable. Non-human samples, single-cell data mislabeled as bulk, or non-RNA-seq data may pass these filters. Rely on post-alignment QC.

Sample up to 400 accessions per tissue type to account for ~50% quality attrition.

### 6.2 Post-Alignment Quality Gates

Parse `Log.final.out` for each sample:

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | ≥ 60% | QC_PASS |
| Uniquely mapped reads % | 40–60% | Flag for review; include tentatively |
| Uniquely mapped reads % | < 40% | QC_FAIL; exclude from normalization |
| Uniquely mapped reads % | < 10% | Flag as likely non-human; log for review |
| % reads mapped to multiple loci | > 40% | Flag (possible contamination) |
| Number of input reads | < 1,000,000 | Exclude (insufficient sequencing depth) |
| Mismatch rate per base | > 2% | Flag for review [Source: security] |

**Note on threshold**: 60% is more conservative than the 30% used in the security plan. The higher threshold is justified because samples between 30–60% are often contaminated, have high rRNA content, or adapter issues. A 60% cutoff with a review band (40–60%) provides both quality and flexibility. [Source: critical-review]

### 6.3 Post-Normalization QC

[Source: critical-review]

After DESeq2 normalization, perform:
- PCA on normalized counts; flag samples >3 SD from cluster center as outliers
- Check size factors: reject samples with size factors <0.1 or >10
- Correlation analysis: ensure pairwise Spearman correlation >0.7 within tissue

### 6.4 Expected Attrition

[Source: performance]

| Stage | Samples | Cumulative |
|---|---|---|
| Initial candidates (per tissue) | 400 | 400 |
| Download failures (~5%) | -20 | 380 |
| Alignment failures (~3%) | -11 | 369 |
| Low mapping rate (<60%) (~40%) | -148 | 221 |
| Insufficient depth (<1M reads) (~5%) | -11 | 210 |
| **Passing samples per tissue** | | **~210** |

This exceeds the target of 100–200 high-quality samples per tissue.

---

## 7. Data Flow and Storage

### 7.1 Per-Sample Data Flow

```
SRA Archive (us-east-1)
      │ prefetch (1–30 GB compressed)
      ▼
NVMe: /{SRA_ID}/{SRA_ID}.sra
      │ fasterq-dump (3–10× expansion)
      ▼
NVMe: /fastq/{SRA_ID}_1.fastq, _2.fastq (0.6–300 GB)
      │ [delete .sra to reclaim space]
      │ STAR --quantMode GeneCounts --outSAMtype None
      ▼
NVMe: /star_out/{SRA_ID}_ReadsPerGene.out.tab (~7 KB)
NVMe: /star_out/{SRA_ID}_Log.final.out (~2 KB)
      │ aws s3 cp (tiny uploads)
      ▼
S3:   counts/{tissue}/{SRA_ID}_ReadsPerGene.out.tab
S3:   logs/{tissue}/{SRA_ID}_Log.final.out
      │ [NVMe cleaned for next sample in batch]
      │ [instance terminated after batch completes]
```

**Key**: No FASTQ data ever touches S3. The fused architecture eliminates the ~40–100 TB transient storage requirement entirely.

### 7.2 S3 Bucket Structure

```
s3://atlas-pipeline/
├── reference/
│   ├── checksums.sha256              # Integrity verification
│   ├── Homo_sapiens.GRCh38.dna.primary_assembly.fa
│   └── Homo_sapiens.GRCh38.110.gtf
├── index/                            # Pre-built STAR genome index (~27 GB)
│   └── [STAR index files]
├── manifests/                        # Per-tissue accession lists
│   └── {tissue}_accessions.txt
├── counts/{tissue}/                  # STAR gene counts (persistent)
│   └── {SRA_ID}_ReadsPerGene.out.tab
├── logs/{tissue}/                    # STAR alignment logs (90-day lifecycle)
│   └── {SRA_ID}_Log.final.out
├── qc/{tissue}/                      # QC reports (persistent)
│   └── {tissue}_qc_report.tsv
└── atlas/{tissue}/                   # Final normalized matrices (persistent)
    ├── normalized_counts.tsv
    └── manifest.json                 # Provenance: versions, parameters, samples
```

### 7.3 Peak Storage Analysis

[Source: performance]

**Per-instance worst case**: 30 GB SRA file expanding ~10× = 300 GB FASTQ + 27 GB index:
- Peak: 30 + 300 + 27 = 357 GB
- After SRA deletion: 300 + 27 = 327 GB
- Available NVMe (r5d.4xlarge RAID-0): 600 GB ✅

**S3 persistent storage**:
- STAR index: ~27 GB
- Gene counts: 7,250 × 7 KB ≈ 50 MB
- Logs: 7,250 × 2 KB ≈ 15 MB
- Normalized matrices: 20 × ~10 MB ≈ 200 MB
- **Total persistent**: ~27.3 GB

### 7.4 Storage Lifecycle

| Data | Size | Retention | Storage Class | Lifecycle |
|---|---|---|---|---|
| STAR index on S3 | 27 GB | Permanent | S3 Standard | None |
| Gene count files | 50 MB | Permanent | S3 Standard-IA | None |
| STAR log files | 15 MB | 90 days | S3 Standard | Expire after 90 days |
| Normalized matrices | 200 MB | Permanent | S3 Standard | None |
| QC reports | ~10 MB | Permanent | S3 Standard-IA | None |
| Local NVMe data | Up to 600 GB | Ephemeral | Instance storage | Automatic on termination |

---

## 8. Security and Access Control

### 8.1 IAM Roles (Least-Privilege)

[Source: security]

| Role | Permissions | Scope |
|---|---|---|
| `atlas-batch-execution-role` | Batch:SubmitJob, Batch:DescribeJobs | Only pipeline job queues |
| `atlas-fused-task-role` | S3:GetObject on `index/*`, `reference/*`; S3:PutObject on `counts/*`, `logs/*`; DynamoDB read/write on `atlas-sample-tracking` | Fused Stage 1+2 jobs |
| `atlas-deseq2-task-role` | S3:GetObject on `counts/*`; S3:PutObject on `atlas/*`, `qc/*`; DynamoDB read on tracking table | Stage 3 jobs |
| `atlas-stepfunctions-role` | Batch:SubmitJob, Lambda:InvokeFunction, DynamoDB read/write | Orchestration only |

**Key restrictions:**
- No role has `s3:*` or wildcard resource permissions
- No role has `iam:*` or `sts:AssumeRole` for other roles
- Batch compute environments use instance profiles with no direct S3 access; only task roles grant S3 access

### 8.2 Encryption

[Source: security]

| Layer | Implementation |
|---|---|
| S3 at rest | SSE-KMS with dedicated CMK; bucket policy denies PutObject without encryption |
| EBS at rest | Default EBS encryption enabled at account level |
| DynamoDB at rest | AWS-managed key (default) |
| In transit | All S3 over HTTPS (enforce via bucket policy: `aws:SecureTransport`); SRA Toolkit uses HTTPS |

### 8.3 Network Security

[Source: security]

| Control | Implementation | Rationale |
|---|---|---|
| VPC isolation | Batch compute in dedicated VPC with private subnets | Isolate pipeline from other workloads |
| S3 VPC Endpoint | Gateway endpoint; route table ensures S3 traffic stays on AWS backbone | No NAT Gateway cost for S3 |
| NAT Gateway | Required for `prefetch` to reach NCBI SRA (external HTTPS) | Outbound-only internet access |
| Security Groups | Batch instances: outbound HTTPS (443) only; no inbound | Minimal network exposure |

### 8.4 Accountability and Audit

[Source: security]

- **CloudTrail**: Enabled for all S3, Batch, IAM, Lambda API calls; logs to separate audit bucket with Object Lock
- **S3 access logging**: Enabled on `atlas-pipeline` bucket
- **Pipeline provenance**: Each tissue output includes `manifest.json` recording: input sample list, tool versions, container image digests, execution timestamps, QC summary

### 8.5 Container Security

[Source: security]

- Pin all package versions in Dockerfiles
- Use ECR image scanning on push
- Pin image digests (not tags) in Batch job definitions
- Enable ECR image immutability
- Run containers as non-root user
- Generate SBOMs using Syft or Trivy during build

---

## 9. Performance Analysis

### 9.1 Per-Sample Timing Breakdown

[Source: performance]

| Sub-step | Typical Duration | Large Sample (30 GB SRA) |
|---|---|---|
| `prefetch` (SRA download) | 1–3 min | 5–10 min |
| `fasterq-dump` (12 threads) | 2–5 min | 15–25 min |
| STAR index load | 5–8 min (first); 0 (batched) | Same |
| STAR alignment (12 threads, `--outSAMtype None`) | 5–20 min | 30–60 min |
| S3 upload (counts + logs) | < 5 sec | < 5 sec |
| **Total (first sample in batch)** | **13–36 min** | **55–103 min** |
| **Total (subsequent batched)** | **8–28 min** | **50–95 min** |

### 9.2 End-to-End Throughput Model

With batching (7 samples/instance, ~20 min average per sample after amortization):

| Concurrent Instances | Samples/Hour | Total Wall Time (Stages 1+2) | Notes |
|---|---|---|---|
| 50 | ~1,050 | ~7 hours | Conservative; within default Spot quota |
| **80** | **~1,680** | **~4.3 hours** | **Recommended; reliable Spot availability** |
| 100 | ~2,100 | ~3.5 hours | Needs vCPU quota increase |

Adding Stage 3 (DESeq2): ~5 min parallel across all 20 tissues.

**Total pipeline wall time (80 instances)**: ~4.5–6 hours including ramp-up, Spot provisioning, and Stage 3.

### 9.3 Resource Utilization Analysis

[Source: performance]

| Resource | During Download | During fasterq-dump | During STAR | Weighted Average |
|---|---|---|---|---|
| CPU | 5–10% | 50–70% | 70–85% | ~55% |
| Memory | 2–4 GB (3%) | 4–8 GB (5%) | 42–52 GB (35–40%) | ~25% |
| NVMe I/O | Write: 200–500 MB/s | R+W: 500–1000 MB/s | Read: 300–800 MB/s | ~40% |
| Network | 500–2000 Mbps | 0 | 0 | ~15% |

**Memory under-utilization**: 128 GB instance averages ~25% utilization. The ~32 GB STAR index is mandatory; the remaining ~76 GB is insurance. Primary candidate for right-sizing (see §9.4).

### 9.4 Resource Waste and Optimization Opportunities

[Source: performance]

| Source of Waste | Magnitude | Cost Impact | Mitigation |
|---|---|---|---|
| Memory over-provisioning (128 GB, using ~52 GB) | ~60% idle | ~$660 potential savings | Benchmark r5d.2xlarge (64 GB) during Phase 2 |
| CPU idle during download | ~90% CPU idle × ~30% of time | ~$130 | Inherent to download-bound phase |
| Instance idle during index load | 5–8 min × 1,036 instances | ~$50 | Already mitigated by batching |
| 4 vCPUs unused by STAR | 25% CPU waste during alignment | ~$60 | Could run 2 jobs on r5d.8xlarge |

### 9.5 Bottleneck Ranking

[Source: performance]

| # | Bottleneck | Severity | Mitigation |
|---|---|---|---|
| 1 | EC2 Spot vCPU service quota | Critical | Request increase 5–7 days before production |
| 2 | STAR index load time (5–8 min) | High | Multi-sample batching with `--genomeLoad LoadAndKeep` |
| 3 | SRA download throttling | High | Gradual ramp-up; monitor throughput; configurable cap |
| 4 | Memory over-provisioning | Medium | Benchmark r5d.2xlarge during testing |
| 5 | Spot interruption on long-running samples | Medium | Retry policy; wastes compute on rare large samples |

---

## 10. Cost Estimation

### 10.1 Compute Costs

**Stage 0 — Index Generation (one-time):**
- r5.4xlarge On-Demand × 1 hour: **$1.07**

**Stages 1+2 — Download + Alignment (7,250 samples, batched 7/instance):**

| Scenario | Instances | Hrs/Instance | Total Hrs | Avg $/hr | Cost |
|---|---|---|---|---|---|
| **Recommended (80% Spot / 20% OD)** | 1,036 | 2.5 | 2,590 | ~$0.51 | **$1,321** |
| 100% On-Demand | 1,036 | 2.5 | 2,590 | $1.152 | $2,984 |
| Optimistic (Spot, r5d.2xlarge) | 1,036 | 2.5 | 2,590 | ~$0.25 | $648 |

**Stage 3 — DESeq2 Normalization:**
- r5.xlarge × 20 tissues × 0.1 hr: **$1.26**

### 10.2 Storage Costs

| Resource | Size | Duration | Cost |
|---|---|---|---|
| S3: STAR index | 27 GB | Ongoing | $0.62/mo |
| S3: counts + logs + atlas | ~1 GB | Ongoing | $0.02/mo |
| Local NVMe | Included in instance | Ephemeral | $0 |

**No FASTQ S3 storage** — fused architecture eliminates this entirely.

### 10.3 Other AWS Costs

| Service | Cost | Notes |
|---|---|---|
| NAT Gateway (hourly) | ~$16 | $0.045/hr × ~350 hrs (pipeline duration including testing) |
| NAT Gateway (data processing) | ~$50–$765 | $0.045/GB × SRA data; depends on whether SRA cloud-native access uses S3 (free via VPC endpoint) or HTTPS (through NAT). With proper `vdb-config` for AWS cloud access, most SRA downloads use S3 paths → ~$50. Without cloud config, all ~17 TB goes through NAT → ~$765. |
| Step Functions (state transitions) | ~$10 | |
| DynamoDB (on-demand) | <$5 | |
| CloudWatch Logs | ~$15 | |
| ECR image storage | <$5 | |
| S3 ↔ EC2 data transfer (in-region) | $0 | |
| **Total other** | **~$100** | Conservative estimate with cloud-native SRA access |

**Important**: The NAT Gateway cost is significant and depends on SRA Toolkit cloud configuration. The Dockerfile in §4.3 configures `vdb-config` for AWS cloud-native access, which routes SRA downloads through S3 Open Data paths (free via the S3 VPC Gateway Endpoint) rather than through the NAT Gateway. This reduces NAT data processing charges from ~$765 to ~$50. Verify this behavior during Phase 1 testing by monitoring NAT Gateway CloudWatch metrics.

### 10.4 Total Cost Summary

| Configuration | Compute | Other | **Total** |
|---|---|---|---|
| **Recommended (80% Spot, r5d.4xlarge, batched)** | $1,322 | ~$100 | **~$1,422** |
| On-Demand only | $2,986 | ~$100 | **~$3,086** |
| Optimistic (Spot, r5d.2xlarge if feasible) | $649 | ~$100 | **~$749** |

### 10.5 Cost Sensitivity Analysis

| Variable | Impact on Total |
|---|---|
| Spot price spike (+50%) | +~$400 → $1,820 |
| No multi-sample batching | +~40% compute → $1,950 |
| Average sample size doubles (longer runtime) | +~30% → $1,820 |
| 20% retry rate | +~$260 → $1,680 |
| SRA downloads through NAT (no cloud config) | +~$715 → $2,140 |
| r5d.2xlarge works for 99%+ samples | -~51% compute → $749 |

**Realistic budget**: $1,500–$2,500 including retries, Spot variability, NAT costs, and ramp-up testing. Set billing alerts at 80% ($2,000) and 100% ($2,500).

### 10.6 Comparison with Critical-Review Estimate

The critical-review plan estimated $4,650–$8,000 primarily because its initial (pre-revision) architecture stored FASTQs on S3 ($1,150/month for 50 TB) and used EBS gp3 volumes (~$300 for 100 concurrent × 500 GB). The fused NVMe architecture eliminates both costs.

---

## 11. Testing Approach

### 11.1 Phase 1: Single-Sample Smoke Test (~1 hour, ~$1)

**Goal**: End-to-end data flow validation with one known-good sample.

1. Select one well-characterized SRA accession (e.g., ENCODE liver RNA-seq).
2. Build STAR index (Stage 0) on r5.4xlarge — verify upload to S3.
3. Run fused Stage 1+2 manually on r5d.4xlarge — verify:
   - `prefetch` downloads successfully
   - `fasterq-dump` produces paired FASTQ files with matching R1/R2 line counts
   - STAR produces `ReadsPerGene.out.tab` with ~60,000 gene rows and non-zero counts for housekeeping genes (GAPDH, ACTB) [Source: critical-review]
   - Mapping rate > 70%
   - Counts upload to S3 successfully
   - **Verify NAT Gateway vs S3 path**: Check CloudWatch NAT Gateway metrics to confirm SRA downloads use S3 cloud-native paths (minimal NAT data processing)
4. Run Stage 3 with this single sample — verify R script executes without error.
5. **Record baselines**: timing per sub-step, peak RSS, disk usage, network throughput.

### 11.2 Phase 2: Instance Right-Sizing + Batching Validation (~4 hours, ~$15)

[Source: performance]

**Goal**: Establish minimum viable instance types and validate multi-sample batching.

1. Select 20 samples: 10 known-good (diverse tissues) + 5 known-problematic + 5 large (>10 GB SRA).
2. Run on both r5d.2xlarge (64 GB) and r5d.4xlarge (128 GB) — monitor peak RSS per sample.
3. Validate `--genomeLoad LoadAndKeep` batching with 7 sequential samples — compare total time vs. 7 individual launches.
4. **Collect benchmarks**:

| Benchmark | Why It Matters | Impact on Plan |
|---|---|---|
| STAR peak memory on r5d.2xlarge | Could halve compute cost | Instance type selection |
| STAR index load time from NVMe | Validates batching benefit | Batch size calculation |
| fasterq-dump expansion ratio distribution | Affects NVMe sizing | Storage validation |
| STAR alignment time P50/P95/P99 | Timeout tuning | Cost model accuracy |
| `--genomeLoad LoadAndKeep` shared memory overhead | Validates no extra RAM | Memory sizing |

### 11.3 Phase 3: Single-Tissue Pilot (~6 hours, ~$50)

**Goal**: Validate orchestration, error handling, and quality filtering at tissue scale.

1. Select one tissue type with ~400 candidate accessions.
2. Deploy full Step Functions + Batch infrastructure.
3. Run with concurrency cap of 20 instances.
4. Verify:
   - Step Functions handles failures and retries correctly
   - DynamoDB tracking updates accurately
   - Quality filtering correctly flags/excludes low-quality samples
   - DESeq2 produces valid normalized matrix with ≥100 columns
   - NVMe cleanup works; no disk accumulation
   - Deliberately include 2–3 known-bad accessions to test error handling [Source: critical-review]
5. **Measure**: SRA download throughput at 20 concurrent, Spot interruption rate, failure rate breakdown.

### 11.4 Phase 4: Concurrency Ramp Test (3 tissues, ~8 hours, ~$150)

[Source: performance]

**Goal**: Establish SRA throttling inflection point and Spot capacity behavior.

1. Select 3 tissue types (300 × 3 = 900 accessions).
2. Ramp concurrency: 20 → 40 → 60 → 80 instances over the run.
3. **Critical measurements**:
   - Per-job download throughput vs. concurrency (SRA throttling inflection)
   - Spot availability and interruption rate at each concurrency level
   - End-to-end per-sample time at each level
   - Actual cost vs. estimate

### 11.5 Phase 5: Full Production Run (20 tissues, ~7,250 samples)

1. Submit all 20 tissues using optimal concurrency from Phase 4.
2. Monitor via CloudWatch dashboard.
3. Expected wall-clock: ~4–8 hours.
4. Expected cost: ~$1,300–$1,500 (Spot).

### 11.6 Validation Criteria

- [ ] Gene count files are non-empty with ~60,000 gene rows
- [ ] All passing samples have ≥60% uniquely mapped reads (or 40–60% with review flag)
- [ ] Each tissue's normalized matrix has 100–200+ sample columns
- [ ] DESeq2 size factors are within 0.3–3.0 for >95% of samples
- [ ] Results for overlapping samples match original HPC output within floating-point tolerance
- [ ] Total cost within 20% of estimate
- [ ] No orphaned resources (EBS volumes, running instances) after completion [Source: security]

---

## 12. Monitoring and Observability

### 12.1 CloudWatch Dashboard

[Source: performance]

| Widget | Metric Source | Alert Threshold |
|---|---|---|
| Jobs active / completed / failed | AWS Batch | Failure rate > 15% |
| Spot interruption count | EC2 Spot events | > 20% in 1-hour window |
| Per-tissue completion % | DynamoDB query | Stalled > 2 hours |
| Average per-sample wall time | Custom CloudWatch metric | P95 > 2 hours |
| SRA download throughput (avg MB/s) | Custom metric from job logs | Drops below 20 MB/s for >10 min |
| Estimated spend | Cost Explorer API | > 80% of budget ($2,000) |
| Instance count by type | Batch compute env | Drops to 0 unexpectedly |
| NAT Gateway data processed | NAT Gateway metrics | > 1 TB (indicates cloud-native SRA not working) |

### 12.2 Structured Job Logging

Each job emits JSON to CloudWatch Logs:

```json
{
  "sample_id": "SRR13696760",
  "tissue": "liver",
  "stage": "completed",
  "star_version": "2.7.11b",
  "uniquely_mapped_pct": 82.3,
  "multi_mapped_pct": 8.1,
  "total_reads": 45000000,
  "wall_time_seconds": 720,
  "index_load_seconds": 45,
  "instance_type": "r5d.4xlarge",
  "spot": true,
  "strandedness_detected": "reverse"
}
```

---

## 13. Infrastructure as Code

All infrastructure defined in Terraform:

```
infrastructure/
├── main.tf                    # Provider, backend config
├── vpc.tf                     # VPC, private subnets, NAT, S3 gateway endpoint
├── s3.tf                      # Bucket, lifecycle rules, encryption, Object Lock on atlas/
├── ecr.tf                     # Container repositories (star-aligner, deseq2-normalizer)
├── batch.tf                   # Compute environments, job queues, job definitions
├── dynamodb.tf                # Tracking table with GSI
├── iam.tf                     # All roles and policies (least-privilege per §8.1)
├── stepfunctions.tf           # Parent + child state machines
├── kms.tf                     # CMK for S3 encryption
├── cloudwatch.tf              # Dashboards, alarms, SNS topics
├── variables.tf               # Configurable parameters
└── outputs.tf                 # Pipeline endpoints, bucket names
```

**Key configurable variables:**

```hcl
variable "max_concurrent_instances" { default = 80 }
variable "samples_per_batch" { default = 7 }
variable "star_instance_type" { default = "r5d.4xlarge" }
variable "spot_bid_percentage" { default = 70 }
variable "qc_min_mapping_rate" { default = 60 }
variable "qc_min_samples_per_tissue" { default = 100 }
variable "samples_per_tissue" { default = 400 }
variable "sra_max_concurrent_downloads" { default = 50 }
```

**Batch Compute Environments:**

```hcl
resource "aws_batch_compute_environment" "alignment_spot" {
  compute_resources {
    type                = "SPOT"
    allocation_strategy = "SPOT_CAPACITY_OPTIMIZED"
    instance_type       = ["r5d.4xlarge", "r5dn.4xlarge", "r5ad.4xlarge", "r6id.4xlarge", "i3.4xlarge"]
    max_vcpus           = 1600
    min_vcpus           = 0
    bid_percentage      = var.spot_bid_percentage
  }
}

resource "aws_batch_compute_environment" "alignment_ondemand" {
  compute_resources {
    type          = "EC2"
    instance_type = ["r5d.4xlarge"]
    max_vcpus     = 320
  }
}

resource "aws_batch_job_definition" "alignment" {
  container_properties = {
    image   = "${aws_ecr_repository.star_aligner.repository_url}@sha256:..."
    vcpus   = 12
    memory  = 120000
  }
  retry_strategy { attempts = 3 }
}
```

---

## 14. Risks and Mitigations Summary

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| 1 | Spot instance interruptions | High | Medium | Mixed fleet 5+ types; Batch retries (3×); 80/20 Spot/OD split; OD fallback queue |
| 2 | NCBI SRA outage or rate limiting | Medium | High | Circuit breaker; gradual ramp 50→80; exponential backoff |
| 3 | Insufficient passing samples for rare tissues | Medium | Medium | Oversample 400/tissue; monitor early; expand SRA queries |
| 4 | Strandedness mismatch → wrong gene counts | High | High | Auto-detect from ReadsPerGene column ratios per sample |
| 5 | GTF/FASTA version mismatch | Low | Critical | Pin Ensembl 110; SHA-256 checksums; validate during index build |
| 6 | NVMe disk exhaustion on large samples | Medium | Low | 600 GB RAID-0; peak 357 GB for 30 GB SRA; safe margin |
| 7 | Batch effects dominate biological signal | High | Medium | Post-normalization PCA; consider ComBat/SVA correction |
| 8 | Cost overrun (especially NAT Gateway) | Medium | Low | Budget $2,500; billing alerts at $2,000; verify SRA cloud-native access |
| 9 | EC2 Spot vCPU quota too low | High | High | Request increase 5–7 days before production |
| 10 | Container supply chain compromise | Low | Medium | ECR scanning; pinned versions; image digests; non-root; SBOMs |

---

## 15. Implementation Timeline

| Day | Activity | Cost |
|---|---|---|
| 1–2 | Build Docker images; build STAR genome index; deploy Terraform IaC; configure Batch compute environments | ~$5 |
| 3 | Phase 1: single-sample smoke test (including NAT Gateway verification) | ~$1 |
| 4 | Phase 2: instance right-sizing + batching validation (20 samples) | ~$15 |
| 5–6 | Phase 3: single-tissue pilot (400 samples) | ~$50 |
| 7–8 | Phase 4: concurrency ramp test (3 tissues, 900 samples) | ~$150 |
| 9 | Fix issues from testing; finalize concurrency settings and instance types | $0 |
| 10–11 | Phase 5: full production run (7,250 samples) | ~$1,350 |
| 12–13 | Post-processing: review QC, re-run failed samples, generate final matrices | ~$100 |
| 14 | Validation: compare atlas expression profiles against GTEx for overlapping tissues | $0 |
| **Total** | | **~$1,670** |

---

## Appendix A: Comparison Notes

### Unique Insights Included

- **[Source: critical-review]** Strandedness auto-detection from STAR column ratios — prevents systematic count errors that QC metrics cannot catch.
- **[Source: critical-review]** FASTQ integrity validation (R1/R2 line count matching) — catches silent `fasterq-dump` corruption.
- **[Source: critical-review]** Circuit breaker logic for SRA outages — prevents retry storms.
- **[Source: critical-review]** Comprehensive table of bugs in existing SLURM scripts — essential for correct migration.
- **[Source: critical-review]** DESeq2 normalization assumptions analysis (median-of-ratios validity for atlas context).
- **[Source: critical-review]** Post-normalization QC (PCA, size factor bounds, correlation analysis).
- **[Source: performance]** Multi-sample batching with `--genomeLoad LoadAndKeep` — 30% throughput improvement, $300–$484 savings.
- **[Source: performance]** Resource waste quantification — identifies $660 potential savings from right-sizing.
- **[Source: performance]** Missing benchmarks table — systematic approach to collecting critical unknowns during testing.
- **[Source: performance]** Concurrency ramp test (Phase 4) — empirically determines SRA throttling inflection point.
- **[Source: performance]** Throughput modeling with concrete wall-clock estimates.
- **[Source: security]** Least-privilege IAM roles per stage with explicit permission boundaries.
- **[Source: security]** KMS encryption, VPC isolation, S3 gateway endpoint, CloudTrail audit.
- **[Source: security]** Container security practices (pinned digests, ECR scanning, SBOMs, non-root).
- **[Source: security]** Reference genome integrity via SHA-256 checksums.

### Unique Insights Excluded

- **[Security plan] Separate Stage 1 and Stage 2 on different instances**: Excluded because fused architecture (agreed upon by critical-review and performance plans) eliminates ~50 TB of S3 FASTQ storage and transfer, saving ~$1,000+ and 5 min/sample.
- **[Security plan] `--outSAMtype BAM SortedByCoordinate`**: Excluded because BAMs are unnecessary for the atlas (only gene counts needed). Skipping BAMs saves ~30% runtime, ~80% disk, and avoids ~30 TB of S3 storage.
- **[Security plan] 30% mapping rate threshold**: Excluded in favor of 60% (with 40–60% review band) because samples at 30–55% are often contaminated or have high rRNA, producing unreliable counts.
- **[Security plan] FASTQ upload to S3 without compression**: Excluded; FASTQs never touch S3 in the fused architecture.
- **[Security plan] AWS Network Firewall for NCBI egress restriction**: Excluded as impractical given CDN IPs; defense-in-depth is achieved through IAM, VPC, and security groups.
- **[Critical-review] EBS gp3 volume cost analysis**: Superseded by NVMe-based architecture where local storage is free.
- **[Critical-review] $4,650 base cost estimate**: Superseded by the more accurate $1,422 estimate reflecting fused+NVMe+batching architecture.
