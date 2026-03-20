# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas — Performance Analysis

---

## 1. Architecture Overview

The pipeline migrates a SLURM-based HPC workflow to AWS, processing ~7,250 paired-end RNA-seq samples across 20 human tissue types from the NCBI SRA into a uniformly normalized Transcriptomics Atlas. All infrastructure is deployed in **us-east-1** to colocate with the NCBI SRA archive.

### Core Services

| Component | AWS Service | Purpose |
|---|---|---|
| Orchestration | AWS Step Functions + AWS Batch | DAG coordination, job scheduling, retry logic |
| Compute | EC2 (Spot + On-Demand) via Batch | Download, alignment, normalization |
| Storage | Amazon S3 | Durable intermediate and final outputs |
| Container registry | Amazon ECR | Docker images for each pipeline stage |
| Tracking | DynamoDB | Per-sample status, mapping rates, error metadata |
| Monitoring | CloudWatch + SNS | Dashboards, alerts, cost tracking |

### High-Level Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│                        AWS Step Functions                               │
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

**Key architectural decision — fused Stages 1+2**: Download, FASTQ conversion, and STAR alignment execute on the same instance, communicating via local NVMe storage. This eliminates a ~40 TB S3 round-trip for intermediate FASTQ files, saving both time (3–8 min/sample) and cost.

---

## 2. Pipeline Orchestration

### 2.1 Job Scheduling with Step Functions + AWS Batch

A top-level Step Functions state machine drives the entire pipeline:

1. **Stage 0**: Single AWS Batch job builds the STAR genome index (one-time prerequisite).
2. **Per-tissue parallel Map**: Step Functions `Map` state iterates over the 20 tissue types in parallel.
3. **Per-sample processing (nested Map)**: Within each tissue, a nested `Map` state fans out across all candidate samples (up to 400), with a configurable `maxConcurrency`.
4. **Fused Stage 1+2**: Each sample runs a single AWS Batch job that downloads, converts, aligns, and uploads gene counts.
5. **Per-tissue aggregation gate**: After all samples for a tissue reach terminal state (COUNTED or FAILED), a final AWS Batch job runs DESeq2 normalization.

### 2.2 Dependency Model

```
Stage 0: STAR genomeGenerate (one-time, ~45 min)
    │
    ▼
Stages 1+2 per sample (7,250× parallel, up to concurrency cap):
    prefetch → fasterq-dump → STAR → upload counts to S3
    │                                    (all on same instance, local NVMe)
    ▼
Stage 3 per tissue (20× parallel, after all tissue samples complete):
    DESeq2 normalization → upload matrix to S3
```

- Stages 1+2 are embarrassingly parallel across samples — no cross-sample dependencies.
- Stage 3 depends on all Stage 1+2 jobs for a given tissue completing.
- There are no cross-tissue dependencies.

### 2.3 Concurrency Control

| Parameter | Value | Rationale |
|---|---|---|
| Max concurrent fused jobs | 80–100 | Each uses 12 vCPUs on r5d.4xlarge (16 vCPU instance); 100 instances × 16 vCPU = 1,600 vCPUs — within default Spot quota |
| Multi-sample batching | 7–10 samples/instance | Amortizes STAR index load (~5–8 min) across multiple samples |
| Step Functions Map concurrency | `maxConcurrency: 100` | Prevents overwhelming Batch queue; adjustable after testing |
| Normalization concurrency | 20 | One per tissue type, runs in parallel |

### 2.4 Step Functions Event Limit Mitigation

A single Step Functions execution has a 25,000 event history limit. With 7,250 samples × ~6 state transitions each = ~43,500 events — this exceeds the limit.

**Solution**: Use a two-level state machine hierarchy:
- **Parent state machine**: Iterates over 20 tissues, launching one child execution per tissue.
- **Child state machine** (per tissue): Iterates over ~400 samples for that tissue. At 400 × 6 = 2,400 events, this stays well within limits.

---

## 3. Resource Management

### 3.1 Compute Environment Sizing

| Stage | Instance Type | vCPUs | RAM | Local Storage | Justification |
|---|---|---|---|---|---|
| Stage 0: Index build | r5.4xlarge | 16 | 128 GB | EBS gp3 500 GB | `STAR --runMode genomeGenerate` needs ~100 GB RAM peak; one-time job |
| Stages 1+2: Download + Align | **r5d.4xlarge** | 16 | 128 GB | 2×300 GB NVMe | STAR needs ~32 GB for index + ~10–20 GB working memory; NVMe avoids EBS I/O cost and latency |
| Stage 3: DESeq2 | r5.xlarge | 4 | 32 GB | EBS gp3 50 GB | DESeq2 on ~200 samples × 60K genes needs ~8–16 GB |

**Why r5d.4xlarge for alignment?**
- The `d` suffix provides local NVMe instance storage (2×300 GB). FASTQ intermediates (up to 300 GB for the largest samples) stay on local disk — free, ephemeral, and at ~1.5 GB/s sequential throughput.
- STAR genome index for GRCh38 with all contigs requires ~32 GB RAM. With `--outSAMtype None` (no BAM output), working memory adds ~10–20 GB. Total: ~42–52 GB. The 128 GB instance provides comfortable headroom for the rare outlier sample.
- STAR scales well to 12 threads but shows diminishing returns beyond that. 12 of 16 available vCPUs are allocated to STAR, leaving headroom for system processes and `aws s3 cp`.

**Why not r5d.2xlarge (64 GB)?** Technically feasible for most samples (peak ~52 GB), but a 64 GB instance leaves only ~12 GB headroom after the kernel, container overhead, and STAR working memory. A single unusually large sample could trigger OOM. The 128 GB instance adds ~$0.25/hr but eliminates OOM risk — a worthwhile trade for a pipeline processing 7,250 samples where even a 1% OOM rate means 72 failed-then-retried jobs.

### 3.2 Spot Instance Strategy

| Configuration | Detail |
|---|---|
| Allocation strategy | `SPOT_CAPACITY_OPTIMIZED` — selects from deepest capacity pools |
| Instance type diversification | r5d.4xlarge, r5dn.4xlarge, r5ad.4xlarge, r6id.4xlarge, i3.4xlarge |
| Spot/On-Demand ratio | 80% Spot / 20% On-Demand |
| Retry on interruption | AWS Batch `attempts: 3` — Spot interruption triggers automatic retry |
| On-Demand fallback queue | Lower-priority queue with On-Demand instances catches jobs that fail Spot 3× |

**Expected Spot pricing**: r5d.4xlarge On-Demand = $1.152/hr; Spot ≈ $0.35–0.50/hr (57–70% savings).

### 3.3 Storage Architecture

| Storage Location | Type | Content | Size | Lifecycle |
|---|---|---|---|---|
| `s3://atlas-pipeline/index/` | S3 Standard | STAR genome index | ~30 GB | Permanent |
| `s3://atlas-pipeline/counts/{tissue}/{accession}/` | S3 Standard | `ReadsPerGene.out.tab` (~7 KB each) | ~50 MB total | Permanent |
| `s3://atlas-pipeline/logs/{tissue}/{accession}/` | S3 Standard | `Log.final.out`, mapping rates | ~500 MB total | 90-day lifecycle |
| `s3://atlas-pipeline/atlas/{tissue}/` | S3 Standard | Normalized TSV matrices | ~200 MB total | Permanent (final output) |
| Local NVMe (per instance) | Instance storage | SRA files, FASTQs, STAR working files | Up to 600 GB RAID-0 | Ephemeral |

**Critical insight**: By fusing download+alignment on local NVMe, the pipeline avoids storing ~50–100 TB of intermediate FASTQ data on S3. Only the tiny gene count files (~7 KB each) are uploaded. This is the single largest cost and time savings in the architecture.

---

## 4. Detailed Stage Implementations

### 4.1 Stage 0: STAR Genome Index Build (One-Time)

```bash
STAR --runThreadN 16 \
     --runMode genomeGenerate \
     --genomeDir /index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --limitGenomeGenerateRAM 120000000000
```

- **Runtime**: ~30–45 minutes on r5.4xlarge with 16 threads.
- **Output**: ~30 GB index directory uploaded to `s3://atlas-pipeline/index/`.
- **Note**: The `--sjdbGTFfile` parameter is essential — without it, `--quantMode GeneCounts` in Stage 2 will not produce gene-level counts.

### 4.2 Stages 1+2: Fused Download + Alignment (Per Sample)

**Docker container**: `star-aligner` (Ubuntu 22.04 + SRA Toolkit 3.0.x + STAR 2.7.11b + AWS CLI)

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
if [ ! -d "$INDEX_DIR/SA" ]; then
    aws s3 sync s3://atlas-pipeline/index/ $INDEX_DIR/
fi

# Stage 1: Download SRA file
prefetch --max-size 40G -O $WORK_DIR $SRA_ID

# Stage 1: Convert to FASTQ
fasterq-dump --split-files --threads 12 --temp $WORK_DIR/tmp \
    -O $WORK_DIR/fastq $WORK_DIR/$SRA_ID/$SRA_ID.sra

# Validate FASTQ output
if [ ! -f "$WORK_DIR/fastq/${SRA_ID}_1.fastq" ] || \
   [ ! -f "$WORK_DIR/fastq/${SRA_ID}_2.fastq" ]; then
    echo "ERROR: FASTQ conversion failed for $SRA_ID"
    aws dynamodb update-item --table-name atlas-tracking \
        --key "{\"tissue\": {\"S\": \"$TISSUE\"}, \"sample_id\": {\"S\": \"$SRA_ID\"}}" \
        --update-expression "SET #s = :s" \
        --expression-attribute-names '{"#s": "status"}' \
        --expression-attribute-values '{":s": {"S": "FAILED_DOWNLOAD"}}'
    exit 1
fi

# Free disk space — SRA file no longer needed
rm -rf $WORK_DIR/$SRA_ID $WORK_DIR/tmp

# Stage 2: STAR alignment with gene counting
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
    s3://atlas-pipeline/counts/$TISSUE/$SRA_ID/ReadsPerGene.out.tab
aws s3 cp $WORK_DIR/star_out/${SRA_ID}_Log.final.out \
    s3://atlas-pipeline/logs/$TISSUE/$SRA_ID/Log.final.out

# Update tracking table
aws dynamodb update-item --table-name atlas-tracking \
    --key "{\"tissue\": {\"S\": \"$TISSUE\"}, \"sample_id\": {\"S\": \"$SRA_ID\"}}" \
    --update-expression "SET #s = :s, mapping_rate = :m" \
    --expression-attribute-names '{"#s": "status"}' \
    --expression-attribute-values "{\":s\": {\"S\": \"COUNTED\"}, \":m\": {\"N\": \"$MAPPING_RATE\"}}"

# Cleanup local disk for next sample in batch
rm -rf $WORK_DIR/fastq $WORK_DIR/star_out
```

**Performance note on `--outSAMtype None`**: The original SLURM scripts produce `BAM SortedByCoordinate`, generating 10–50 GB BAM files with additional RAM for sorting. Since only gene counts are needed for the atlas, `--outSAMtype None` eliminates this entirely — ~30% faster per sample and ~80% less disk I/O.

### 4.3 Multi-Sample Batching (Index Load Amortization)

The STAR genome index (~30 GB) takes 5–8 minutes to load into RAM — a significant per-sample overhead. To amortize this, each instance processes 7–10 samples sequentially with `--genomeLoad LoadAndKeep`:

```bash
#!/bin/bash
# batch_wrapper.sh — processes multiple samples on one instance
SAMPLE_LIST=$1  # TSV: SRA_ID\tTISSUE

# Setup NVMe, download index (once)
setup_instance.sh

# Load STAR index into shared memory (once)
STAR --genomeDir $INDEX_DIR --genomeLoad LoadAndExit

# Process each sample sequentially
while IFS=$'\t' read -r SRA_ID TISSUE; do
    process_sample.sh "$SRA_ID" "$TISSUE"  # Uses --genomeLoad LoadAndKeep
done < "$SAMPLE_LIST"

# Remove index from shared memory
STAR --genomeDir $INDEX_DIR --genomeLoad Remove
```

| Samples per instance | Index overhead per sample | Effective throughput improvement |
|---|---|---|
| 1 | 5–8 min (100%) | Baseline |
| 5 | 1.0–1.6 min (20%) | ~25% faster |
| 7 | 0.7–1.1 min (14%) | ~28% faster |
| 10 | 0.5–0.8 min (10%) | ~30% faster |

### 4.4 Stage 3: DESeq2 Normalization (Per Tissue)

Triggered once all samples in a tissue reach terminal state. The job queries DynamoDB for passing samples, downloads their gene count files from S3, and runs DESeq2 size factor normalization.

```r
library(DESeq2)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]
output_file <- args[3]

# Read all STAR gene count files (column 2 = unstranded counts)
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab",
                          recursive = TRUE, full.names = TRUE)

read_star_counts <- function(filepath) {
  df <- read.table(filepath, header = FALSE, sep = "\t", skip = 4)
  setNames(df$V2, df$V1)
}

count_matrix <- do.call(cbind, lapply(count_files, read_star_counts))
colnames(count_matrix) <- basename(dirname(count_files))

coldata <- data.frame(
  row.names = colnames(count_matrix),
  tissue = rep(tissue, ncol(count_matrix))
)

dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = coldata,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts, file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)
```

**Wrapper script** downloads count files from S3, filters by mapping rate (from DynamoDB query), runs R, and uploads the result:

```bash
#!/bin/bash
set -euo pipefail
TISSUE=$1
WORKDIR=/scratch/deseq2/${TISSUE}

# Download all count files for this tissue
aws s3 sync s3://atlas-pipeline/counts/${TISSUE}/ ${WORKDIR}/counts/

# Query DynamoDB for samples below quality threshold and remove them
# (Python helper script exports low-quality sample IDs)
python3 filter_low_quality.py --tissue "$TISSUE" --min-mapping-rate 60 \
    --output ${WORKDIR}/exclude_list.txt

while read ACCESSION; do
    rm -rf ${WORKDIR}/counts/${ACCESSION}
done < ${WORKDIR}/exclude_list.txt

# Run DESeq2 normalization
Rscript deseq2_normalize.R "$TISSUE" "${WORKDIR}/counts" \
    "${WORKDIR}/${TISSUE}_normalized_counts.tsv"

# Upload to S3
aws s3 cp "${WORKDIR}/${TISSUE}_normalized_counts.tsv" \
    "s3://atlas-pipeline/atlas/${TISSUE}/${TISSUE}_normalized_counts.tsv"
```

**Runtime**: 2–5 minutes per tissue on r5.xlarge. All 20 tissues run in parallel — total wall-clock ~5 minutes.

---

## 5. STAR Genome Index Distribution Strategy

The ~30 GB STAR genome index must be available on every alignment instance. Options evaluated:

| Strategy | First-instance latency | Per-instance cost | Complexity | Best for |
|---|---|---|---|---|
| **A. S3 sync per instance** | ~3–5 min | $0.03 S3 GET | Low | Default, with batching |
| B. Custom AMI with baked index | ~0 (on disk at boot) | $1.50/mo AMI storage | Medium | Frequent reruns |
| C. EBS snapshot | ~1–2 min (attach) | $2.40/mo snapshot | Medium | Moderate scale |
| D. FSx for Lustre | ~0 (shared mount) | ~$4.20/mo | High | Continuous pipelines |

**Recommendation: Strategy A (S3 sync) with multi-sample batching.** With 7–10 samples per instance, the 3–5 min download is amortized to <1 min/sample. At ~1,000 instance launches × 30 GB = ~30 TB of S3 GET traffic (free within region), this is the simplest approach. The S3 download uses NVMe-local storage, achieving ~500–800 MB/s within us-east-1.

**Fallback**: If the pipeline is run repeatedly (monthly refreshes), switch to Strategy B (baked AMI) to eliminate download latency entirely.

---

## 6. Error Handling and Resilience

### 6.1 Error Classification and Automated Response

| Error | Detection | Response | Max Retries |
|---|---|---|---|
| Download timeout / transient SRA error | `prefetch` non-zero exit | Exponential backoff retry via Batch | 3 |
| SRA file not found | `prefetch` specific error code | Mark `FAILED_DOWNLOAD` in DynamoDB, skip | 0 |
| FASTQ conversion failure | Missing output files | Retry with `fasterq-dump --force` | 2 |
| STAR OOM | Exit code 137 | Retry on r5d.8xlarge (escalation queue) | 1 |
| STAR alignment error (other) | Non-zero exit | Retry once; mark `FAILED_ALIGNMENT` on second failure | 1 |
| Low mapping rate (< 50%) | Parse `Log.final.out` | Mark `LOW_QUALITY`, exclude from DESeq2 | 0 |
| Very low mapping rate (< 10%) | Parse `Log.final.out` | Flag as likely non-human; log for manual review | 0 |
| Spot interruption | 2-min warning / Batch event | Automatic retry on new instance | 3 |
| S3 upload failure | AWS CLI non-zero exit | Retry with `--retry-mode adaptive` | 3 |
| NVMe disk full | `fasterq-dump` / STAR exits | Alert; potentially need larger instance for extreme samples | 1 |
| DESeq2 R error | R non-zero exit | Log and alert; manual investigation | 0 |
| Too few passing samples (< 50 per tissue) | Pre-normalization check | Alert; consider relaxing quality threshold or sampling more accessions | N/A |

### 6.2 Spot Interruption Handling

- **Batch retry policy**: `attempts: 3` with automatic rescheduling on new instances.
- **Allocation diversification**: Allow 5+ instance types across 3+ AZs to maximize Spot pool depth.
- **On-Demand fallback**: A secondary compute environment with On-Demand instances picks up jobs that exhaust Spot retries.
- **Work loss on interruption**: Since jobs are fused (download + align), a Spot interruption loses all progress for the current sample. With 7 samples/instance and batch mode, interruption loses only the in-progress sample — completed samples already have counts in S3.

### 6.3 Idempotency and Resumability

All jobs are idempotent: re-running a sample overwrites the same S3 key and DynamoDB record. This enables:
- **Resume from failure**: Query DynamoDB for `status != COUNTED` and resubmit only pending/failed samples.
- **Incremental updates**: Add new SRA accessions and process only those not yet in the tracking table.

---

## 7. Data Flow and Storage Lifecycle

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
S3:   counts/{tissue}/{SRA_ID}/ReadsPerGene.out.tab
S3:   logs/{tissue}/{SRA_ID}/Log.final.out
      │ [NVMe cleaned for next sample in batch]
      │ [instance terminated after batch completes]
```

### 7.2 Peak Storage Analysis

**Per-instance worst case**: 30 GB SRA file expanding ~10× = 300 GB FASTQ + 30 GB index on disk:
- Peak: 30 + 300 + 30 = 360 GB
- After SRA deletion: 300 + 30 = 330 GB
- Available NVMe (r5d.4xlarge RAID-0): 600 GB ✅

**S3 at peak** (all 7,250 samples processed):
- Gene counts: 7,250 × 7 KB ≈ 50 MB
- Logs: 7,250 × 2 KB ≈ 15 MB
- Normalized matrices: 20 × ~10 MB ≈ 200 MB
- STAR index: ~30 GB
- **Total persistent S3**: ~30.3 GB

**Key**: No FASTQ data ever touches S3 — the fused architecture eliminates the ~40–100 TB transient storage requirement entirely.

### 7.3 Cleanup Strategy

| Data | Deletion Trigger | Method |
|---|---|---|
| Local SRA files | After FASTQ conversion | `rm -rf` in job script |
| Local FASTQ files | After STAR produces counts | `rm -rf` in job script |
| Local STAR output | After S3 upload confirmed | `rm -rf` in job script |
| All local data | Instance termination | Automatic (NVMe is ephemeral) |
| S3 logs | After 90 days | S3 lifecycle policy |
| S3 counts | Retained indefinitely | For atlas reruns |

---

## 8. Quality Filtering

### 8.1 Pre-alignment Filtering (Manifest Stage)

Applied during SRA metadata querying to build the sample manifest:
- Organism: Homo sapiens (taxon ID 9606)
- Platform: Illumina
- Library layout: PAIRED
- Source: TRANSCRIPTOMIC
- File size: 200 MB – 30 GB compressed
- Exclude known problematic BioProjects (maintained exclusion list)

Sample up to 400 accessions per tissue type to account for ~50% quality attrition.

### 8.2 Post-alignment Filtering (Automated)

Parse `Log.final.out` after each alignment:

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | < 50% | Exclude from normalization |
| Uniquely mapped reads % | < 10% | Flag as likely non-human; log for review |
| Number of input reads | < 1,000,000 | Exclude (insufficient sequencing depth) |
| % reads mapped to multiple loci | > 40% | Flag for review (possible contamination) |

### 8.3 Pre-normalization Filtering (Per Tissue)

Before running DESeq2:
- Apply mapping rate threshold (default ≥ 60%, configurable)
- Require minimum total assigned reads ≥ 1M
- Require minimum 100 passing samples per tissue
- If fewer than 100 pass: alert, consider relaxing threshold to 50% or sampling more accessions

### 8.4 Expected Attrition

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

## 9. Performance Analysis — Time Behavior

### 9.1 Per-Sample Timing Breakdown

| Sub-step | Typical Duration | Large Sample (30 GB SRA) |
|---|---|---|
| `prefetch` (SRA download) | 1–3 min | 5–10 min |
| `fasterq-dump` (FASTQ conversion, 12 threads) | 2–5 min | 15–25 min |
| STAR index load into RAM | 5–8 min (first sample); 0 (batched) | Same |
| STAR alignment (12 threads) | 5–20 min | 30–60 min |
| S3 upload (counts + logs) | < 5 sec | < 5 sec |
| **Total (first sample in batch)** | **13–36 min** | **55–103 min** |
| **Total (subsequent batched)** | **8–28 min** | **50–95 min** |

### 9.2 Critical Bottleneck: STAR Index Load Time

The STAR index load (5–8 min) represents 14–60% of per-sample wall time if not amortized. This is the single largest source of wasted compute.

**Impact without batching**: 5–8 min × 7,250 samples = 604–967 instance-hours wasted on index loading alone, at ~$0.50/hr = **$300–$484 in pure waste**.

**Impact with batching (7 samples/instance)**: 5–8 min × 1,036 instance launches = 86–138 instance-hours, amortized to <1 min/sample.

### 9.3 End-to-End Throughput Model

With batching (7 samples/instance, ~20 min average per sample after amortization):

| Concurrent Instances | Samples/Hour | Total Wall Time (Stages 1+2) | Notes |
|---|---|---|---|
| 50 | ~1,050 | ~7 hours | Conservative; within default Spot quota |
| 80 | ~1,680 | ~4.3 hours | Recommended; reliable Spot availability |
| 100 | ~2,100 | ~3.5 hours | Needs vCPU quota increase |
| 200 | ~4,200 | ~1.7 hours | Aggressive; Spot capacity may be constrained |

**Adding Stage 3 (DESeq2)**: ~5 min parallel across all 20 tissues.

**Total pipeline wall time (recommended 80 instances)**: ~4.5–6 hours including ramp-up, Spot provisioning delays, and Stage 3.

### 9.4 Critical Path Analysis

The critical path runs through:
1. Stage 0 (index build): ~45 min
2. Longest tissue's samples through Stage 1+2: At 80 instances processing all tissues simultaneously, each tissue's 400 samples share the instance pool. The last sample to complete determines when Stage 3 can begin for that tissue.
3. Stage 3 (DESeq2): ~5 min after all samples for a tissue complete.

With 80 instances and 7,250 total samples: 7,250 / 80 instances = ~91 batches; at 7 samples/batch and ~2.5 hr/batch: 91 / 80 = ~1.1 sequential rounds × 2.5 hr = **~2.8 hours** for the alignment stage. Adding overheads: **~4–6 hours total**.

---

## 10. Performance Analysis — Resource Utilization

### 10.1 Instance Utilization by Stage

**Fused Download + Alignment (r5d.4xlarge: 16 vCPU, 128 GB RAM)**

| Resource | During Download | During fasterq-dump | During STAR | Weighted Average |
|---|---|---|---|---|
| CPU | 5–10% (network-bound) | 50–70% (12 threads) | 70–85% (12 threads) | ~55% |
| Memory | 2–4 GB (3%) | 4–8 GB (5%) | 42–52 GB (35–40%) | ~25% |
| NVMe I/O | Write: 200–500 MB/s | Read+Write: 500–1000 MB/s | Read: 300–800 MB/s | ~40% |
| Network | 500–2000 Mbps (SRA) | 0 | 0 | ~15% (download phase only) |

**Key observation — memory under-utilization**: The 128 GB instance averages only ~25% memory utilization. The ~32 GB STAR index is the mandatory minimum; the remaining ~76 GB is insurance. This is the primary candidate for right-sizing optimization (see §10.2).

**Normalization (r5.xlarge: 4 vCPU, 32 GB RAM)**

| Resource | Utilization | Assessment |
|---|---|---|
| CPU | 30–50% | DESeq2 size factor estimation partially parallelizable |
| Memory | 25–50% (8–16 GB for 200 samples) | Well-sized with headroom |

### 10.2 Resource Waste Quantification

| Source of Waste | Magnitude | Cost Impact | Mitigation |
|---|---|---|---|
| Memory over-provisioning (128 GB, using ~52 GB) | ~60% memory idle × 2,590 instance-hrs | ~$750 (Spot) in unused RAM capacity | Benchmark r5d.2xlarge (64 GB) during testing |
| CPU idle during `prefetch` download | ~90% CPU idle × ~30% of per-sample time | ~$130 | Inherent to download-bound phase |
| Instance idle during index load (first sample/batch) | 5–8 min × 1,036 instances | ~$50 (Spot) | Already mitigated by batching |
| 4 vCPUs unused by STAR (12 of 16 used) | 25% CPU waste during alignment | ~$60 | Could run 2 STAR jobs on r5d.8xlarge |

### 10.3 Optimization Opportunity: r5d.2xlarge (64 GB)

If benchmarking confirms STAR + `--outSAMtype None` peaks at ≤52 GB for 99%+ of samples:

| Metric | r5d.4xlarge (128 GB) | r5d.2xlarge (64 GB) | Savings |
|---|---|---|---|
| On-Demand price | $1.152/hr | $0.576/hr | 50% |
| Spot price (est.) | $0.45/hr | $0.22/hr | 51% |
| Total compute cost (Spot) | ~$1,321 | ~$660 | ~$661 |
| OOM risk | Negligible | Low (~1–2% of samples) | Needs fallback queue |

**Recommendation**: Benchmark on r5d.2xlarge during Phase 2 testing with 10 diverse samples (including the largest). If OOM occurs on >1% of samples, stick with r5d.4xlarge. Otherwise, use r5d.2xlarge as primary with an r5d.4xlarge fallback queue for OOM retries.

---

## 11. Performance Analysis — Capacity Under Expected and Peak Loads

### 11.1 AWS Service Limits

| Service | Default Limit | Pipeline Requirement | Status |
|---|---|---|---|
| EC2 Spot vCPU limit (r-family, us-east-1) | Often 640 | 1,280 (80 × 16 vCPU) | **Must request increase** |
| EC2 On-Demand vCPU limit | Often 640 | 320 (20 × 16 vCPU) | Likely OK at 80/20 split |
| AWS Batch max vCPUs per compute env | 256 (default) | 1,600 | **Must request increase** |
| Step Functions child executions | 1,000 concurrent | 20 (one per tissue) | OK |
| Step Functions Map concurrency | 40 default → 10,000 max | 100 per tissue | **Increase from default** |
| S3 request rate per prefix | 5,500 GET/s, 3,500 PUT/s | ~100 concurrent PUTs | OK |
| DynamoDB on-demand write throughput | 40,000 WCU burst | ~200 writes/sec peak | OK |
| NAT Gateway bandwidth (per AZ) | 100 Gbps | ~50 Gbps peak (SRA downloads) | OK; use VPC endpoint for S3 |

### 11.2 SRA Download Throughput Ceiling

The NCBI SRA is a shared public resource with no bandwidth SLA:

- **Observed typical** (from within us-east-1): 100–500 MB/s per connection
- **Risk at 80+ concurrent `prefetch`**: NCBI may throttle high-volume downloaders
- **Observed throttling threshold**: Anecdotal reports suggest >200 concurrent connections may trigger rate limiting

**Mitigations**:
- Start with 50 concurrent downloads, ramp to 80 over 30 minutes while monitoring per-job throughput
- Use `vdb-config --set /repository/user/main/public/root` to prefer cloud-native SRA paths
- Monitor: if average download speed drops below 20 MB/s for >5 minutes, reduce concurrency
- Implement per-job timeout: if `prefetch` takes >30 min, kill and retry

### 11.3 Spot Capacity Risk

Running 80 concurrent r5d.4xlarge (1,280 Spot vCPUs) in us-east-1:

| Concurrency | Expected Spot Availability | Interruption Rate | Risk Level |
|---|---|---|---|
| 50 instances | >99% | <5% | Low |
| 80 instances | ~95–98% | 5–10% | Low–Medium |
| 100 instances | ~90–95% | 8–15% | Medium |
| 200 instances | ~75–85% | 15–25% | High |

**Mitigations**:
- Instance type diversification (r5d.4xlarge, r5dn.4xlarge, r5ad.4xlarge, r6id.4xlarge, i3.4xlarge)
- Multi-AZ compute environment (3+ AZs)
- 20% On-Demand baseline guarantees forward progress even during Spot capacity crunches
- CloudWatch alarm on Spot interruption rate; auto-scale On-Demand ratio if >20%

### 11.4 Scalability Ceilings

| Ceiling | Limit | Current Headroom | Impact if Hit |
|---|---|---|---|
| Step Functions event history | 25,000 per execution | Mitigated by per-tissue child SMs | None (design handles it) |
| S3 prefix throughput | 5,500 GET/s | Distributed across ~8,000 prefixes | Not a concern |
| Single-AZ Spot pool | Finite per instance type/AZ | Multi-AZ + multi-type diversifies | Delays if all AZs constrained |
| Batch job scheduling latency | 30–120s per new instance | Batching 7 samples/instance reduces launch count 7× | Negligible |
| NVMe capacity on r5d.4xlarge | 600 GB RAID-0 | Largest sample: ~330 GB peak | Safe with margin |

---

## 12. Bottleneck Identification and Missing Benchmarks

### 12.1 Ranked Bottlenecks

| # | Bottleneck | Severity | Impact | Mitigation |
|---|---|---|---|---|
| 1 | **EC2 Spot vCPU service quota** | **Critical** | Pipeline cannot scale above default limit; blocks start | Request quota increase 5–7 days before first production run |
| 2 | **STAR index load time (5–8 min)** | **High** | Without batching: 600+ wasted instance-hours ($300+) | Multi-sample batching with `--genomeLoad LoadAndKeep` |
| 3 | **SRA download throttling** | **High** | Could 2–3× download time at high concurrency | Gradual ramp-up; monitor throughput; configurable concurrency cap |
| 4 | **Memory over-provisioning** | **Medium** | ~$660 potential savings if 64 GB instances work | Benchmark r5d.2xlarge during testing |
| 5 | **Spot interruption on long-running samples** | **Medium** | Large samples (>30 GB SRA) take >1 hr; interruption loses all progress | Retry policy handles it; wastes compute |
| 6 | **CPU idle during download phase** | **Low** | ~90% CPU waste during prefetch | Inherent; small cost impact (~$130) |

### 12.2 Missing Benchmarks (Must Collect During Testing)

| Benchmark | Why It Matters | How to Measure | Impact on Plan |
|---|---|---|---|
| **STAR peak memory on r5d.2xlarge** | Could halve compute cost | Run 10 diverse samples (small/medium/large); monitor RSS | Instance type selection |
| **STAR index load time from NVMe** | Validates batching benefit | Time `STAR --genomeLoad LoadAndExit` on r5d.4xlarge | Batch size calculation |
| **SRA prefetch throughput at 50/80/100 concurrency** | Establishes throttling inflection point | Gradual ramp test; plot throughput/connection vs. concurrency | Concurrency cap setting |
| **fasterq-dump expansion ratio distribution** | Affects disk sizing | Measure for 20+ samples across size range | NVMe RAID sizing |
| **STAR alignment time distribution (P50/P95/P99)** | Scheduling and timeout tuning | Align 100 diverse samples; histogram | Batch timeout, cost model |
| **Spot interruption rate for r5d.4xlarge in us-east-1** | Determines On-Demand fallback ratio | Monitor over 24-hr test run; use Spot placement score API | Spot/OD ratio |
| **`--genomeLoad LoadAndKeep` shared memory overhead** | Validates no extra RAM beyond 32 GB index | Monitor `/dev/shm` usage across 7 sequential samples | Memory sizing |
| **DESeq2 memory at 200–400 samples** | Confirms r5.xlarge sizing | Synthetic 400-sample × 60K gene matrix; monitor peak RSS | Stage 3 instance type |
| **NVMe gp3 IOPS adequacy for fasterq-dump** | fasterq-dump join phase does random I/O | Monitor IOPS during fasterq-dump on NVMe | Storage tier |

---

## 13. Cost Estimation

### 13.1 Compute Costs

**Stage 0 — Index Generation (one-time):**

| Resource | Duration | Cost |
|---|---|---|
| r5.4xlarge On-Demand | 1 hour | $1.01 |
| EBS gp3 500 GB | 1 hour | $0.06 |
| **Subtotal** | | **$1.07** |

**Stages 1+2 — Download + Alignment (7,250 samples, batched 7/instance):**

| Scenario | Instances | Hrs/Instance | Total Instance-Hrs | Avg $/hr | Cost |
|---|---|---|---|---|---|
| 100% On-Demand | 1,036 | 2.5 | 2,590 | $1.152 | **$2,984** |
| 80% Spot / 20% OD | 1,036 | 2.5 | 2,590 | ~$0.51 | **$1,321** |
| If r5d.2xlarge works (Spot) | 1,036 | 2.5 | 2,590 | ~$0.25 | **$648** |

**Stage 3 — DESeq2 Normalization:**

| Resource | Instances × Duration | Cost |
|---|---|---|
| r5.xlarge On-Demand × 20 | 20 × 0.1 hr | $1.26 |

### 13.2 Storage Costs

| Resource | Size | Duration | Cost |
|---|---|---|---|
| S3: STAR index | 30 GB | Ongoing | $0.69/mo |
| S3: Gene counts + logs | ~500 MB | Ongoing | $0.01/mo |
| S3: Normalized matrices | ~200 MB | Ongoing | $0.005/mo |
| DynamoDB (on-demand) | 7,250 items | Ongoing | <$1/mo |
| Local NVMe | Included | Ephemeral | $0 |

### 13.3 Data Transfer

| Transfer | Volume | Cost |
|---|---|---|
| SRA → EC2 (same region) | ~17 TB | $0 (free within us-east-1) |
| S3 ↔ EC2 (same region) | ~30 GB index + ~50 MB counts | $0 |

### 13.4 Other Services

| Service | Estimated Cost |
|---|---|
| Step Functions (state transitions) | ~$10 |
| ECR image storage | <$5 |
| CloudWatch Logs | ~$15 |
| **Total other** | **~$30** |

### 13.5 Total Cost Summary

| Configuration | Compute | Storage + Other | **Total** |
|---|---|---|---|
| **Recommended (80% Spot, r5d.4xlarge)** | $1,321 | ~$32 | **~$1,353** |
| On-Demand only (r5d.4xlarge) | $2,984 | ~$32 | **~$3,016** |
| Optimistic (Spot, r5d.2xlarge if feasible) | $648 | ~$32 | **~$680** |

### 13.6 Cost Sensitivity

| Variable | Impact on Total |
|---|---|
| Spot price spike (+50%) | +~$400 → $1,750 |
| No multi-sample batching | +~40% compute → $1,890 |
| Larger average sample size (×2) | +~30% runtime → $1,760 |
| Using r5d.2xlarge instead | -~51% compute → $680 |

---

## 14. Testing Approach

### 14.1 Phase 1: Single-Sample Smoke Test (~1 hour, ~$1)

**Goal**: End-to-end data flow validation with one known-good sample.

1. Select one well-characterized SRA accession (e.g., ENCODE liver RNA-seq).
2. Build STAR index (Stage 0) on r5.4xlarge — verify upload to S3.
3. Run fused Stage 1+2 manually on r5d.4xlarge — verify:
   - `prefetch` downloads successfully
   - `fasterq-dump` produces paired FASTQ files
   - STAR produces `ReadsPerGene.out.tab` with ~60,000 gene rows and non-zero counts
   - Mapping rate > 70%
   - Counts upload to S3 successfully
4. Run Stage 3 with this single sample — verify R script executes without error.
5. **Record baselines**: timing per sub-step, peak RSS, disk usage, network throughput.

### 14.2 Phase 2: Instance Right-Sizing + Batching Validation (~4 hours, ~$15)

**Goal**: Establish minimum viable instance types and validate multi-sample batching.

1. Select 20 samples: 10 known-good (diverse tissues) + 5 known-problematic + 5 large (>10 GB SRA).
2. Run on both r5d.2xlarge (64 GB) and r5d.4xlarge (128 GB) — monitor peak RSS per sample.
3. Validate `--genomeLoad LoadAndKeep` batching with 5 sequential samples — compare total time to 5 individual launches.
4. **Collect benchmarks**:
   - STAR peak memory across sample sizes
   - Index load time from NVMe
   - fasterq-dump expansion ratios
   - Alignment time P50/P95/P99

### 14.3 Phase 3: Single-Tissue Pilot (~6 hours, ~$50)

**Goal**: Validate orchestration, error handling, quality filtering, and concurrency at tissue scale.

1. Select one tissue type with ~400 candidate accessions.
2. Deploy full Step Functions + Batch infrastructure.
3. Run with concurrency cap of 20 instances.
4. Verify:
   - Jobs run concurrently up to cap
   - Retry behavior on injected failures
   - DynamoDB tracking updates correctly
   - Quality filtering correctly flags/excludes low-quality samples
   - DESeq2 normalization produces valid matrix with ≥100 columns
   - NVMe cleanup works; no disk accumulation
5. **Measure**: SRA download throughput at 20 concurrent, Spot interruption rate, failure rate breakdown.

### 14.4 Phase 4: Concurrency Ramp Test (3 tissues, ~8 hours, ~$150)

**Goal**: Establish SRA throttling inflection point and Spot capacity behavior.

1. Select 3 tissue types (300 × 3 = 900 accessions).
2. Ramp concurrency: 20 → 40 → 60 → 80 instances over the run.
3. **Critical measurements**:
   - Per-job download throughput vs. concurrency (SRA throttling inflection)
   - Spot availability and interruption rate at each concurrency level
   - EBS/NVMe provisioning latency
   - End-to-end per-sample time at each level
   - Actual cost vs. estimate
4. Use results to set final concurrency cap and On-Demand ratio for production.

### 14.5 Phase 5: Full Production Run (20 tissues, ~7,250 samples)

1. Submit all 20 tissues using optimal concurrency from Phase 4.
2. Monitor via CloudWatch dashboard:
   - Active/completed/failed jobs per tissue
   - Spot interruption rate
   - Instance count and queue depth
   - SRA download throughput
3. Expected wall-clock: ~4–8 hours.
4. Expected cost: ~$1,300–$1,500 (Spot).

### 14.6 Validation Criteria

- Gene count files are non-empty with ~60,000 gene rows
- All passing samples have ≥50% uniquely mapped reads
- Each tissue's normalized matrix has 100–200+ sample columns
- DESeq2 size factors are within 0.3–3.0 for >95% of samples (biologically plausible)
- Results for overlapping samples match original HPC output within floating-point tolerance
- Total cost within 20% of estimate

---

## 15. Monitoring and Observability

### 15.1 CloudWatch Dashboard

| Widget | Metric Source | Alert Threshold |
|---|---|---|
| Jobs active / completed / failed | AWS Batch | Failure rate > 15% |
| Spot interruption count | EC2 Spot events | > 20% in 1-hour window |
| Per-tissue completion % | DynamoDB query | Stalled > 2 hours |
| Average per-sample wall time | Custom CloudWatch metric | P95 > 2 hours |
| SRA download throughput (avg MB/s) | Custom metric from job logs | Drops below 20 MB/s for >10 min |
| Estimated spend | Cost Explorer API | > 80% of budget ($1,500) |
| Instance count by type | Batch compute env | Drops to 0 unexpectedly |

### 15.2 DynamoDB Tracking Table

| Partition Key | Sort Key | Attributes |
|---|---|---|
| tissue (S) | sample_id (S) | status, mapping_rate, total_reads, download_time_sec, alignment_time_sec, error_message, retry_count, instance_type, spot_interrupted, timestamp |

GSI: `status-index` on `status` for querying all failed/pending samples across tissues.

### 15.3 Structured Job Logging

Each job emits JSON to CloudWatch Logs:

```json
{
  "sample_id": "SRR13696760",
  "tissue": "liver",
  "stage": "alignment",
  "star_version": "2.7.11b",
  "uniquely_mapped_pct": 82.3,
  "multi_mapped_pct": 8.1,
  "total_reads": 45000000,
  "wall_time_seconds": 720,
  "index_load_seconds": 45,
  "instance_type": "r5d.4xlarge",
  "spot": true
}
```

---

## 16. Infrastructure as Code

Use **Terraform** or **AWS CDK** to define all infrastructure:

```yaml
# Key resources (conceptual)
Resources:
  # ECR
  StarAlignerRepo:        # SRA Toolkit + STAR + AWS CLI
  DESeq2NormalizerRepo:   # R + DESeq2

  # Batch Compute Environments
  AlignmentSpotEnv:
    InstanceTypes: [r5d.4xlarge, r5dn.4xlarge, r5ad.4xlarge, r6id.4xlarge]
    AllocationStrategy: SPOT_CAPACITY_OPTIMIZED
    MaxvCpus: 1600
    MinvCpus: 0

  AlignmentOnDemandEnv:
    InstanceTypes: [r5d.4xlarge]
    MaxvCpus: 320

  NormalizationEnv:
    InstanceTypes: [r5.xlarge]
    MaxvCpus: 80

  # Batch Job Queues
  AlignmentQueue:
    ComputeEnvironments:
      - AlignmentSpotEnv (priority 1)
      - AlignmentOnDemandEnv (priority 2)

  # Batch Job Definition
  AlignmentJobDef:
    Container:
      Image: !Ref StarAlignerRepo
      Vcpus: 12
      Memory: 120000  # 120 GB
    RetryStrategy:
      Attempts: 3

  # DynamoDB
  TrackingTable:
    KeySchema: {tissue: HASH, sample_id: RANGE}
    BillingMode: PAY_PER_REQUEST
    GSI: status-index

  # S3
  PipelineBucket:
    LifecycleRules:
      - Prefix: logs/
        ExpirationDays: 90

  # Step Functions (parent + child state machines)
  # SNS alert topic
  # CloudWatch dashboard + alarms
  # VPC with S3 Gateway Endpoint
```

---

## 17. Summary of Key Decisions

| Decision | Choice | Performance Rationale |
|---|---|---|
| Architecture | Fused download + alignment on same instance | Eliminates ~40 TB S3 FASTQ round-trip; saves ~5 min/sample |
| Orchestration | Step Functions (parent/child) + AWS Batch | Managed, scalable; child SMs avoid 25K event limit |
| Compute (alignment) | r5d.4xlarge Spot (benchmark r5d.2xlarge) | 128 GB RAM for STAR; NVMe for fast local I/O; Spot saves 60–70% |
| Index distribution | S3 download per instance + multi-sample batching | Simplest; ~3 min download amortized to <1 min/sample over 7 samples |
| Multi-sample batching | 7–10 samples per instance with `--genomeLoad LoadAndKeep` | Amortizes 5–8 min index load; ~30% throughput improvement |
| STAR output mode | `--quantMode GeneCounts --outSAMtype None` | Only gene counts needed; ~30% faster, ~80% less disk |
| Quality threshold | ≥60% uniquely mapped reads (configurable) | Filters non-human/degraded samples; 50% fallback if needed |
| Concurrency target | 80 instances (1,280 Spot vCPUs) | ~4–6 hr wall-clock; reliable Spot availability |
| Spot strategy | `SPOT_CAPACITY_OPTIMIZED`, 5+ instance types, 80/20 Spot/OD | Minimizes interruptions; On-Demand baseline guarantees progress |
| Region | us-east-1 | Colocated with NCBI SRA — zero egress cost |
| Total estimated cost | ~$1,353 (Spot) / ~$3,016 (On-Demand) | 55% savings from Spot; additional 50% possible if r5d.2xlarge works |
| Expected wall-clock | ~4–6 hours (80 instances, batched) | Balances speed, cost, and Spot reliability |
