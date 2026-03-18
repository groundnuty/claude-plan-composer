# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas

---

## 1. Executive Summary

This plan describes the migration and scale-out of the Transcriptomics Atlas RNA-seq pipeline from a SLURM HPC cluster to AWS, targeting the processing of approximately 7,250 SRA files (~17 TB compressed) across 20 human tissue types. The architecture is cloud-native and validated by published benchmarks on this exact workload: a dynamic cluster of EC2 Spot instances pulling work from an SQS queue, with the STAR genome index served via NFS, results stored in S3, and job state tracked in DynamoDB. Infrastructure is provisioned with Terraform.

**Key design decisions, grounded in experimental evidence from the accompanying papers (Kica et al. 2024, 2025):**

- **r7a.2xlarge** (8 vCPU / 8 physical AMD EPYC cores, 64 GB RAM) is the most cost-efficient instance type for STAR alignment on this workload — $3.33 total cost and 5.48h execution time for 50 files, outperforming r6a.2xlarge ($3.63, 8.00h), r6i.2xlarge ($4.05, 8.04h), and r7i.2xlarge ($4.05, 7.66h).
- **Ensembl GRCh38 Release 111 toplevel** produces a 29.5 GB STAR index — 12× faster alignment than Release 108 (85 GB), at <1% mean difference in mapping rate.
- **Early stopping** monitors STAR's `Log.progress.out` after 10% of reads are processed and aborts alignment when mapping rate < 30%, saving ~19.5–23% of total STAR execution time.
- **Spot instances** (50–60% discount, low interruption rate for r7a.2xlarge in us-east-1) reduce compute cost roughly in half; in a large-scale run of 7,216 files with 50 instances, spot interruptions wasted less than 3% of total run time.
- **Estimated total cost**: ~$380–$480 for the full 7,250-file dataset with all optimizations applied, consistent with the published large-scale experiment reporting ~$477.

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

**Input**: Up to 400 SRA files sampled per tissue; 100–200 high-quality files retained per tissue after quality filtering. Total: ~7,250 files, ~17 TB compressed.

**Size distribution**: ~97% of all input files are smaller than 10 GB (right-skewed distribution, peak density below 5 GB). NCBI SRA files are hosted on AWS in us-east-1, eliminating egress charges for downloads.

**Selection criteria applied during SRA metadata query**: human origin, Illumina platform, paired-end reads, compressed file size 200 MB–30 GB.

**False positives**: SRA metadata queries may return non-human data despite organism filtering. The early-stopping mechanism handles this at alignment time — the primary category of early-stopped samples identified in benchmarks was large single-cell sequencing data with poor bulk-RNA mapping rates.

---

## 3. Pipeline Overview

The pipeline is a three-stage linear workflow per sample, with a fourth tissue-level normalization stage:

```
NCBI SRA (public S3, us-east-1)
        │
        ▼  Stage 1: Download & Convert
   prefetch  →  {sra_id}.sra
   fasterq-dump  →  {sra_id}_1.fastq + {sra_id}_2.fastq
        │
        ▼  Stage 2: Alignment + Early Stopping
   STAR 2.7.10b (--quantMode GeneCounts, --runThreadN 8)
   ├── Log.progress.out  ──►  monitored in background (early stopping at <30% after 10% reads)
   ├── {sra_id}_ReadsPerGene.out.tab  →  uploaded to S3 if mapping rate ≥ 30%
   └── {sra_id}_Log.final.out         →  always uploaded to S3
        │
        ▼  Stage 3: Per-tissue Normalization (batch, triggers per tissue)
   DESeq2 (R): collect all ReadsPerGene.out.tab for tissue from S3
   estimateSizeFactors() → counts(dds, normalized=TRUE)
   → normalized_counts_{tissue}.tsv  →  uploaded to S3
```

Stage 3 runs once per tissue after sufficient high-quality samples have been collected (≥100 successful alignments), and does not need to wait for all other tissues.

---

## 4. AWS Architecture

### 4.1 Services Used

| AWS Service | Role |
|---|---|
| **EC2 Spot** (r7a.2xlarge) | Worker nodes: download, convert, align, upload results |
| **EC2 AutoScaling Group** | Launch and terminate workers based on SQS queue depth |
| **SQS Standard Queue** | Distributes SRA IDs to workers; decouples job submission from execution |
| **SQS Dead-Letter Queue (DLQ)** | Receives messages that fail after 3 attempts |
| **S3** | Reference genome + STAR index backup, per-sample count outputs, logs, normalized results |
| **EBS GP3** | Worker local scratch storage (550 GB per instance) |
| **EC2 NFS Server** (c6in.xlarge) | Serves the precomputed STAR index to all workers over the network |
| **DynamoDB** | Tracks per-sample processing state; prevents duplicate work after Spot interruptions |
| **CloudWatch** | Custom metrics, log streams, alarms, operational dashboard |
| **AWS Batch** (optional) | Alternative for DESeq2 normalization jobs per tissue |
| **Terraform** | Infrastructure-as-code for reproducible deployment and full teardown |
| **Custom AMI** (Amazon Linux 2023) | Worker base image with STAR 2.7.10b, SRA Toolkit 3.x, R/DESeq2, pipeline scripts pre-installed |

### 4.2 Architecture Diagram (Logical)

```
NCBI SRA (public S3, us-east-1)
         │  (no egress cost, same region)
         ▼
┌──────────────────────────────────────────────────────────────────┐
│                         us-east-1 VPC (single AZ)               │
│                                                                  │
│  ┌──────────────┐    SRA IDs    ┌──────────────────────────┐    │
│  │  SRA ID      │──────────────►│  SQS Standard Queue      │    │
│  │  loader      │               └──────────┬───────────────┘    │
│  │  (EC2/local) │                          │  poll              │
│  └──────────────┘                          ▼                    │
│                                                                  │
│  ┌───────────────────────────────────────────────────────────┐  │
│  │         EC2 AutoScaling Group (Spot r7a.2xlarge)          │  │
│  │  ┌──────────┐  ┌──────────┐  ...   ┌──────────┐          │  │
│  │  │ Worker 1 │  │ Worker 2 │        │ Worker N │          │  │
│  │  │ 550GB EBS│  │ 550GB EBS│        │ 550GB EBS│          │  │
│  │  └────┬─────┘  └────┬─────┘        └────┬─────┘          │  │
│  └───────┼─────────────┼─────────────────── ┼───────────────┘  │
│          │             │  mount NFS (ro)     │                  │
│          └─────────────▼─────────────────────┘                  │
│                  ┌─────────────┐                                 │
│                  │ NFS Server  │  c6in.xlarge (25 Gbps NIC)     │
│                  │ /data/star- │  32 GB EBS GP3                 │
│                  │ index/      │  29.5 GB STAR index (r111)     │
│                  └─────────────┘                                 │
│                                                                  │
│  Results / Metadata / Monitoring                                 │
│  ┌─────────┐   ┌────────────┐   ┌──────────────┐               │
│  │   S3    │   │  DynamoDB  │   │  CloudWatch  │               │
│  │ results │   │  pipeline  │   │  metrics +   │               │
│  │ + logs  │   │  state     │   │  logs +      │               │
│  │ + index │   │  (dedup)   │   │  alarms      │               │
│  └─────────┘   └────────────┘   └──────────────┘               │
└──────────────────────────────────────────────────────────────────┘
```

**Single-AZ deployment**: All resources (workers, NFS server, SQS, DynamoDB endpoints) are placed in the same Availability Zone to avoid cross-AZ data transfer charges ($0.01/GB). Loading the 29.5 GB STAR index from the NFS server across AZs would cost ~$0.30 per worker; with 50 workers and potential re-launches, intra-AZ placement eliminates this cost entirely.

---

## 5. Resource Configuration

### 5.1 Worker Instances

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | **r7a.2xlarge** | 8 vCPU / 8 physical AMD EPYC cores, 64 GB RAM. Benchmarked as fastest (5.48h for 50 files) and cheapest ($3.33 total) among 4 comparable types. STAR scales nearly linearly to 8 physical cores; SMT (hyperthreading) provides diminishing returns — at 16 threads on m6a (SMT) efficiency drops to 72% for 10 GiB files vs. ~84–100% at 8 threads on m7a (no SMT). |
| Purchasing model | **Spot** (On-Demand fallback configured) | 50–60% cost reduction; r7a.2xlarge has low interruption rate in us-east-1. Mean processing time per file ~8 min, short enough that interruptions have limited impact. |
| STAR thread count (`--runThreadN`) | **8** | Matches physical core count for optimal CPU efficiency. Going beyond 8 vCPUs on SMT instances loses efficiency; r7a has 8 physical cores = 8 vCPUs. |
| RAM | 64 GB | STAR index: 29.5 GB. BAM sorting buffer: 1–2 GB typical (up to 20.5 GB for outliers). Remaining for FASTQ buffering, OS, fasterq-dump multi-thread cache. |
| EBS volume | **550 GB, GP3, 500 MiB/s throughput, 3000 IOPS** | fasterq-dump produces FASTQ ~7.5× SRA file size (up to 17× for outliers). Worst-case 30 GB SRA → ~220 GB FASTQ pair + ~100 GB fasterq-dump temp + ~50 GB STAR outputs = ~400 GB peak. 550 GB provides margin; 97% of files are <10 GB SRA so typical peak is well under 100 GB. GP3 at 500 MiB/s avoids I/O bottlenecks during fasterq-dump. |
| Worker count (scaling target) | **50** | Validated in published large-scale experiment: 50 r7a.2xlarge Spot instances processed 7,216 files in ~22h wall time. AutoScaling adjusts between 10 and 100 based on SQS queue depth. |

### 5.2 NFS Index Server

| Parameter | Value |
|---|---|
| Instance type | **c6in.xlarge** (4 vCPU, 8 GB RAM, 25 Gbps network) |
| Storage | 32 GB EBS GP3 (29.5 GB STAR index) |
| Role | Serves STAR index directory read-only over NFS to all workers |
| Index load time | ~14 minutes for 50 workers to concurrently load the 29.5 GB index from NFS into RAM |
| Lifecycle | Launched before workers start; kept running for the entire pipeline duration (cost is negligible fraction of total) |
| Scaling | Single c6in.xlarge is sufficient for 50 workers at 25 Gbps |

Workers mount the NFS share and load the STAR index directly from it into RAM — no local EBS copy required. This eliminates per-worker EBS space for the index and allows instant worker launch.

### 5.3 DESeq2 Normalization Node

| Parameter | Value |
|---|---|
| Instance type | r6i.xlarge (4 vCPU, 32 GB RAM) or r7a.xlarge; runs On-Demand |
| Role | Runs R/DESeq2 normalization per tissue after alignment completes |
| Execution model | AWS Batch job per tissue group, triggered by Lambda when tissue reaches 100+ successful samples |
| Runtime | Minutes per tissue (normalization is not compute-intensive compared to alignment) |
| Alternative | EC2 spot r7a.xlarge launched on-demand and terminated after all 20 tissue normalizations complete |

---

## 6. Pipeline Orchestration

### 6.1 Phase 0: One-Time Setup (Before First Run)

Before the main pipeline, complete these one-time preparation steps:

```
1. Build STAR index from GRCh38 Ensembl Release 111 (see §8)
2. Upload index to S3: s3://atlas-reference/star-index-grch38-r111/
3. Build custom AMI with STAR 2.7.10b, SRA Toolkit 3.x, R 4.x, DESeq2, pipeline scripts
4. Apply Terraform: provision VPC, subnets, SQS, DynamoDB, S3 buckets, NFS server, ASG
5. NFS server user-data: sync index from S3 to /data/star-index/, start nfs-server
```

### 6.2 SRA ID Queue Population

A lightweight coordinator script (runs on a small EC2 t3.medium or locally) queries NCBI SRA metadata for each tissue type and populates the SQS queue:

```python
# Pseudocode for queue population
for tissue in tissues_list:
    sra_ids = query_ncbi_entrez(
        organism="Homo sapiens",
        platform="ILLUMINA",
        layout="PAIRED",
        size_range="200MB-30GB",
        strategy="RNA-Seq",
        limit=400
    )
    for sra_id, metadata in sra_ids:
        # Check DynamoDB — skip if already processed
        if not dynamodb.get_item(sra_id):
            sqs.send_message({
                "sra_id": sra_id,
                "tissue": tissue,
                "file_size_bytes": metadata["size"]
            })
            dynamodb.put_item(sra_id, tissue=tissue, status="queued")
```

**Total**: ~8,000 SQS messages (~7,250 target + ~750 buffer for quality filtering).

Each SQS message body:
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "file_size_bytes": 2400000000
}
```

### 6.3 Worker Lifecycle (Per EC2 Instance)

Each worker executes the following loop on startup via an `init.sh` script in the AMI user-data:

```
1.  Mount NFS share → /mnt/star-index/  (read-only, from NFS server private IP)
2.  Start spot-interruption monitor in background (polls EC2 metadata every 5s)
3.  Loop:
    a.  Poll SQS queue for next message (long-poll, 20s wait)
    b.  If queue empty → sleep 60s → retry; after 3 consecutive empty polls → self-terminate
    c.  Parse SRA ID and tissue from message
    d.  Check DynamoDB: if status == "success" → delete SQS message → continue loop
    e.  Set status = "processing" in DynamoDB, record instance_id and start_time
    f.  Create /mnt/scratch/{sra_id}/ on local EBS
    g.  [Stage 1] prefetch + fasterq-dump (see §7.1)
        → on failure: update DynamoDB status, conditional retry or DLQ logic
    h.  [Stage 2] STAR alignment with early-stopping monitor (see §7.2)
        → on early stop: mark "low_quality", delete SQS message, goto cleanup
        → on STAR error: mark "alignment_error", retry or DLQ logic
    i.  Parse final mapping rate from Log.final.out
    j.  If mapping_rate >= 30%:
           upload ReadsPerGene.out.tab to s3://atlas-results/counts/{tissue}/{sra_id}_counts.tab
           mark DynamoDB status = "success"
        else:
           mark DynamoDB status = "low_quality"
    k.  Upload Log.final.out + pipeline.log to s3://atlas-logs/{sra_id}/
    l.  Emit CloudWatch custom metrics (mapping_rate, star_runtime, file_size)
    m.  Delete SQS message
    n.  rm -rf /mnt/scratch/{sra_id}/   (full cleanup before next sample)
    o.  Check if tissue sample count >= 200 (DynamoDB GSI query); if so, skip
        further messages for that tissue
    p.  Continue loop
```

### 6.4 AutoScaling Policy

- **Scale-out**: Target tracking policy — add instances when `SQS ApproximateNumberOfMessagesVisible / RunningInstances > 10`. Scale up to 50 instances at peak (max 100 as safety cap).
- **Scale-in**: Terminate idle instances: no SQS message received in 5 consecutive polls (5 × 20s = ~2 min idle). Workers self-terminate cleanly by finishing the current sample first.
- **Cooldown**: 300s scale-in cooldown to prevent thrashing.
- **Launch template**: Spot with max price = $0.40/h (~2/3 on-demand); instance_interruption_behavior = terminate.

### 6.5 DESeq2 Normalization Trigger

An AWS Lambda function runs every 15 minutes and queries DynamoDB for tissues that have reached 100 successful samples but have not yet been normalized:

```python
def trigger_normalization(event, context):
    for tissue in ALL_TISSUES:
        success_count = dynamodb.query(
            IndexName="tissue-status-index",
            KeyCondition="tissue = :t AND status = :s",
            values={":t": tissue, ":s": "success"}
        )["Count"]
        already_normalized = s3.head_object(
            Bucket="atlas-results",
            Key=f"normalized/{tissue}/normalized_counts.tsv"
        ) is not None

        if success_count >= 100 and not already_normalized:
            batch.submit_job(
                jobName=f"deseq2-{tissue}",
                jobDefinition="deseq2-normalization",
                environment={"TISSUE_NAME": tissue, "MIN_SAMPLES": "100"}
            )
```

Per-tissue normalization begins as soon as 100 successful samples are available; it does not wait for all 20 tissues.

---

## 7. Detailed Stage Implementation

### 7.1 Stage 1: Download and Convert

**Reference**: Adapted from `sra/sra.slurm` (SLURM original uses `fastq-dump --split-files`; AWS version upgrades to `fasterq-dump` for multi-threaded, faster conversion and removes the network scratch filesystem dependency).

```bash
#!/bin/bash
# stage1_download.sh
set -euo pipefail

SRA_ID=$1
TISSUE=$2
SCRATCH=/mnt/scratch/${SRA_ID}
mkdir -p ${SCRATCH}/tmp

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] [${SRA_ID}] $*" | tee -a ${SCRATCH}/pipeline.log; }

log "Stage 1 START: download and convert"

# Download compressed SRA file from NCBI public S3 (us-east-1, no egress cost)
prefetch \
    --output-directory ${SCRATCH} \
    --max-size 35g \
    --progress \
    ${SRA_ID} \
    >> ${SCRATCH}/pipeline.log 2>&1

log "prefetch complete"

# Convert to paired FASTQ (multi-threaded)
# fasterq-dump is ~6x faster than fastq-dump; uses --temp for buffering
fasterq-dump \
    --outdir ${SCRATCH} \
    --temp ${SCRATCH}/tmp \
    --threads 8 \
    --split-files \
    --skip-technical \
    ${SCRATCH}/${SRA_ID}/${SRA_ID}.sra \
    >> ${SCRATCH}/pipeline.log 2>&1

log "fasterq-dump complete; FASTQ sizes: $(du -sh ${SCRATCH}/${SRA_ID}_*.fastq 2>/dev/null)"

# Remove .sra file immediately to free EBS space before alignment
rm -rf ${SCRATCH}/${SRA_ID}/
rm -rf ${SCRATCH}/tmp/

log "Stage 1 DONE"
```

**Key notes**:
- `fasterq-dump --threads 8` runs parallel I/O; requires ~2–3× the FASTQ output size in temp space during conversion — provision temp within the same EBS volume.
- `--split-files` produces `${SRA_ID}_1.fastq` and `${SRA_ID}_2.fastq` for paired-end reads.
- Delete the `.sra` file and temp immediately after conversion to avoid exceeding the 550 GB EBS budget before the large BAM is written.

**Failure handling**: If `prefetch` or `fasterq-dump` exits non-zero:
- Log full error output to CloudWatch Logs.
- Update DynamoDB `status = "download_failed"` (or `"conversion_failed"`).
- Do **not** delete the SQS message — let visibility timeout expire (90 min) for retry.
- After 3 failures, SQS moves the message to the DLQ automatically (`maxReceiveCount = 3`).

### 7.2 Stage 2: STAR Alignment with Early Stopping

**Reference**: Adapted from `star/star.slurm` (SLURM original uses `--soloCBwhitelist None --soloType CB_UMI_Simple` for single-cell; AWS version uses standard bulk RNA-seq mode with `--quantMode GeneCounts`).

**STAR version**: 2.7.10b
**Index**: GRCh38 Ensembl Release 111 toplevel (29.5 GB)

```bash
#!/bin/bash
# stage2_align.sh
set -uo pipefail

SRA_ID=$1
TISSUE=$2
SCRATCH=/mnt/scratch/${SRA_ID}
INDEX=/mnt/star-index        # NFS mount
OUT_DIR=${SCRATCH}/star_out
MAPPING_THRESHOLD=30         # % minimum acceptable mapping rate
EARLY_STOP_PCTS=10           # % of reads processed before checking

mkdir -p ${OUT_DIR}
log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] [${SRA_ID}] $*" | tee -a ${SCRATCH}/pipeline.log; }

log "Stage 2 START: STAR alignment (index: ${INDEX}, threads: 8)"

STAR \
    --runThreadN 8 \
    --genomeDir ${INDEX} \
    --readFilesIn ${SCRATCH}/${SRA_ID}_1.fastq ${SCRATCH}/${SRA_ID}_2.fastq \
    --outSAMtype BAM SortedByCoordinate \
    --outSAMattributes NH HI AS NM \
    --quantMode GeneCounts \
    --outFileNamePrefix ${OUT_DIR}/${SRA_ID}_ \
    --outTmpDir ${SCRATCH}/star_tmp \
    --limitBAMsortRAM 20000000000 \
    >> ${SCRATCH}/pipeline.log 2>&1 &

STAR_PID=$!
EARLY_STOP_TRIGGERED=false
LAST_MAP_RATE="N/A"

# Background early-stopping monitor
while kill -0 ${STAR_PID} 2>/dev/null; do
    sleep 30
    PROGRESS_FILE="${OUT_DIR}/${SRA_ID}_Log.progress.out"
    if [[ -f "${PROGRESS_FILE}" ]]; then
        # Extract % of reads processed and current mapping rate from Log.progress.out
        LAST_LINE=$(grep -E "^\s*[0-9]" "${PROGRESS_FILE}" 2>/dev/null | tail -1)
        PCTS_DONE=$(echo "${LAST_LINE}" | awk '{print $1}' | tr -d '%' 2>/dev/null || echo "0")
        MAP_RATE=$(echo "${LAST_LINE}" | awk '{print $5}' | tr -d '%' 2>/dev/null || echo "0")

        if [[ -n "${PCTS_DONE}" && -n "${MAP_RATE}" ]]; then
            LAST_MAP_RATE="${MAP_RATE}"
            # Only apply early stopping after >= 10% of reads processed
            if awk "BEGIN {exit !(${PCTS_DONE} >= ${EARLY_STOP_PCTS})}"; then
                if awk "BEGIN {exit !(${MAP_RATE} < ${MAPPING_THRESHOLD})}"; then
                    log "EARLY STOP: mapping rate ${MAP_RATE}% < ${MAPPING_THRESHOLD}% at ${PCTS_DONE}% reads"
                    kill ${STAR_PID}
                    EARLY_STOP_TRIGGERED=true
                    break
                fi
            fi
        fi
    fi
done

wait ${STAR_PID} || true   # capture exit code; early-stopped process exits non-zero

# Remove FASTQ files now (no longer needed)
rm -f ${SCRATCH}/${SRA_ID}_1.fastq ${SCRATCH}/${SRA_ID}_2.fastq

if [[ "${EARLY_STOP_TRIGGERED}" == "true" ]]; then
    log "Sample discarded: low quality (mapping rate ~${LAST_MAP_RATE}%)"
    # Update DynamoDB
    aws dynamodb update-item \
        --table-name atlas-pipeline-state \
        --key "{\"sra_id\": {\"S\": \"${SRA_ID}\"}}" \
        --update-expression "SET #s = :status, mapping_rate = :mr, end_time = :et" \
        --expression-attribute-names '{"#s": "status"}' \
        --expression-attribute-values "{\":status\":{\"S\":\"low_quality\"},\":mr\":{\"N\":\"${LAST_MAP_RATE}\"},\":et\":{\"S\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}}"
    exit 0
fi

# Extract final mapping rate from Log.final.out
FINAL_MAP=$(grep "Uniquely mapped reads %" \
    "${OUT_DIR}/${SRA_ID}_Log.final.out" \
    | awk '{print $NF}' | tr -d '%' 2>/dev/null || echo "0")

MULTI_MAP=$(grep "% of reads mapped to multiple loci" \
    "${OUT_DIR}/${SRA_ID}_Log.final.out" \
    | awk '{print $NF}' | tr -d '%' 2>/dev/null || echo "0")

TOTAL_MAP=$(awk "BEGIN {printf \"%.2f\", ${FINAL_MAP} + ${MULTI_MAP}}")

log "Final mapping rate: ${FINAL_MAP}% unique + ${MULTI_MAP}% multi = ${TOTAL_MAP}% total"

STATUS="low_quality"
if awk "BEGIN {exit !(${FINAL_MAP} >= ${MAPPING_THRESHOLD})}"; then
    # Upload gene count file to S3
    aws s3 cp \
        "${OUT_DIR}/${SRA_ID}_ReadsPerGene.out.tab" \
        "s3://atlas-results/counts/${TISSUE}/${SRA_ID}_counts.tab" \
        --quiet
    STATUS="success"
    log "Counts uploaded to S3"
fi

# Always upload alignment log
aws s3 cp \
    "${OUT_DIR}/${SRA_ID}_Log.final.out" \
    "s3://atlas-logs/${SRA_ID}/Log.final.out" \
    --quiet

# Update DynamoDB
STAR_RUNTIME=$(grep "Started job on" "${OUT_DIR}/${SRA_ID}_Log.final.out" | ... || echo "0")
aws dynamodb update-item \
    --table-name atlas-pipeline-state \
    --key "{\"sra_id\": {\"S\": \"${SRA_ID}\"}}" \
    --update-expression "SET #s = :status, mapping_rate = :mr, end_time = :et" \
    --expression-attribute-names '{"#s": "status"}' \
    --expression-attribute-values \
        "{\":status\":{\"S\":\"${STATUS}\"},\":mr\":{\"N\":\"${FINAL_MAP}\"},\":et\":{\"S\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}}"

# Emit CloudWatch metric
aws cloudwatch put-metric-data \
    --namespace "TranscriptomicsAtlas" \
    --metric-name "MappingRate" \
    --value "${FINAL_MAP}" \
    --dimensions "Tissue=${TISSUE}"

# Discard BAM files (counts are extracted; BAMs are not needed for atlas)
rm -rf ${OUT_DIR}/${SRA_ID}_Aligned* ${OUT_DIR}/${SRA_ID}_*tmp*

log "Stage 2 DONE: status=${STATUS}"
```

**Key STAR parameters**:

| Parameter | Value | Reason |
|---|---|---|
| `--runThreadN` | 8 | Matches physical core count on r7a.2xlarge (AMD EPYC, no SMT); optimal efficiency |
| `--quantMode GeneCounts` | enabled | Produces `ReadsPerGene.out.tab` with strand-aware gene-level counts; primary output |
| `--outSAMtype BAM SortedByCoordinate` | enabled | Required for `--quantMode`; BAM discarded after counts extracted |
| `--limitBAMsortRAM` | 20 GB | Caps BAM sort RAM; benchmarks show most files use 1–2 GB; 20 GB cap protects against outliers |
| `--outTmpDir` | separate | Isolates STAR's internal sort from FASTQ files to simplify space accounting |
| `--genomeDir` | `/mnt/star-index` | NFS mount; index loaded into RAM from NFS, no local EBS copy needed |

### 7.3 Stage 3: DESeq2 Normalization

The normalization R script runs per-tissue after sufficient high-quality count files are available in S3. It is adapted from the `DESeq2/salmon_deseq_tximport_export_atlas.R` reference script, updated to work directly with STAR's `ReadsPerGene.out.tab` output format.

```r
#!/usr/bin/env Rscript
# deseq2_normalize.R
library(DESeq2)
library(dplyr)

tissue     <- Sys.getenv("TISSUE_NAME")   # e.g., "liver tissues"
counts_dir <- Sys.getenv("COUNTS_DIR")   # local dir with downloaded count files
min_samples <- as.integer(Sys.getenv("MIN_SAMPLES", "100"))
out_s3     <- Sys.getenv("OUTPUT_S3_PREFIX")  # e.g., s3://atlas-results/normalized/

# List per-sample STAR GeneCounts files
count_files <- list.files(counts_dir, pattern = "_counts\\.tab$", full.names = TRUE)
sample_ids  <- sub("_counts\\.tab$", "", basename(count_files))

if (length(sample_ids) < min_samples) {
    stop(sprintf("Only %d samples for tissue '%s'; minimum %d required",
                 length(sample_ids), tissue, min_samples))
}

message(sprintf("Processing %d samples for tissue: %s", length(sample_ids), tissue))

# Read STAR ReadsPerGene.out.tab
# Format: gene_id | unstranded | forward | reverse (first 4 rows are summary statistics)
read_star_counts <- function(filepath) {
    d <- read.table(filepath, header = FALSE, skip = 4, sep = "\t",
                    col.names = c("gene_id", "unstranded", "forward", "reverse"))
    # Use unstranded counts (column 2) — appropriate for most Illumina RNA-seq protocols
    setNames(d[, c("gene_id", "unstranded")], c("gene_id", "count"))
}

count_list <- lapply(count_files, read_star_counts)
names(count_list) <- sample_ids

# Merge into a matrix (genes x samples)
count_matrix <- Reduce(function(a, b) merge(a, b, by = "gene_id", all = TRUE), count_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix <- count_matrix[, -1]
count_matrix[is.na(count_matrix)] <- 0L
storage.mode(count_matrix) <- "integer"

# Remove genes with zero counts across all samples
count_matrix <- count_matrix[rowSums(count_matrix) > 0, ]
message(sprintf("Genes with non-zero counts: %d", nrow(count_matrix)))

# Build DESeqDataSet (design ~ 1: atlas baseline, no experimental contrasts)
col_data <- data.frame(sample = sample_ids, row.names = sample_ids)
dds <- DESeqDataSetFromMatrix(
    countData = count_matrix,
    colData   = col_data,
    design    = ~ 1
)

# Size factor estimation and normalization
dds <- estimateSizeFactors(dds)
message("Size factors: ")
print(summary(sizeFactors(dds)))

normalized_counts <- counts(dds, normalized = TRUE)

# Write normalized matrix
tissue_safe <- gsub(" ", "_", tissue)
out_file    <- paste0("/tmp/normalized_counts_", tissue_safe, ".tsv")
write.table(normalized_counts, file = out_file, sep = "\t",
            quote = FALSE, col.names = NA)

# Upload to S3
system2("aws", c("s3", "cp", out_file,
                 paste0(out_s3, tissue_safe, "/normalized_counts.tsv"),
                 "--quiet"))

message(sprintf("Normalized matrix uploaded: %s x %d",
                nrow(normalized_counts), ncol(normalized_counts)))
```

**Output**: `normalized_counts_{tissue}.tsv` — rows are Ensembl gene IDs, columns are SRA accession IDs, values are DESeq2 size-factor-normalized counts (floating point).

---

## 8. STAR Genome Index: Build and Distribution

### 8.1 Index Generation (One-Time)

The STAR index is built once and stored on S3. It is derived from the same reference used in `star/star_index.slurm`, updated to use Ensembl Release 111 and supplemented with a GTF for `--quantMode GeneCounts`.

```bash
#!/bin/bash
# build_star_index.sh
# Run on a memory-optimized instance: r6i.8xlarge (256 GB RAM) or x2idn.16xlarge
# Index generation requires ~168 GB RAM for GRCh38 toplevel

set -euo pipefail

INDEX_DIR=/data/star-index-grch38-r111
REF_DIR=/data/ref
mkdir -p ${INDEX_DIR} ${REF_DIR}

# Download reference genome (Ensembl Release 111)
# ~3.1 GB compressed
wget -q -P ${REF_DIR} \
    "https://ftp.ensembl.org/pub/release-111/fasta/homo_sapiens/dna/Homo_sapiens.GRCh38.dna.toplevel.fa.gz"
gunzip ${REF_DIR}/Homo_sapiens.GRCh38.dna.toplevel.fa.gz

# Download GTF (required for --quantMode GeneCounts)
wget -q -P ${REF_DIR} \
    "https://ftp.ensembl.org/pub/release-111/gtf/homo_sapiens/Homo_sapiens.GRCh38.111.gtf.gz"
gunzip ${REF_DIR}/Homo_sapiens.GRCh38.111.gtf.gz

# Build STAR genome index
# --limitGenomeGenerateRAM: 168 GB (matches star_index.slurm: 168632691637 bytes)
STAR \
    --runMode genomeGenerate \
    --runThreadN 16 \
    --genomeDir ${INDEX_DIR} \
    --genomeFastaFiles ${REF_DIR}/Homo_sapiens.GRCh38.dna.toplevel.fa \
    --sjdbGTFfile ${REF_DIR}/Homo_sapiens.GRCh38.111.gtf \
    --limitGenomeGenerateRAM 168000000000

echo "Index size: $(du -sh ${INDEX_DIR})"
# Expected: ~29.5 GB (Ensembl Release 111 toplevel)

# Upload to S3 for durable storage and NFS server bootstrap
aws s3 sync ${INDEX_DIR}/ s3://atlas-reference/star-index-grch38-r111/
aws s3 cp ${REF_DIR}/Homo_sapiens.GRCh38.dna.toplevel.fa s3://atlas-reference/genome/
aws s3 cp ${REF_DIR}/Homo_sapiens.GRCh38.111.gtf s3://atlas-reference/genome/
```

**Critical optimization note**: Ensembl Release 111 produces a 29.5 GiB index vs. 85 GiB for Release 108 — 12× faster STAR execution time (weighted by FASTQ size), at <1% mean mapping rate difference. Between releases 109 and 110, a significant number of sequences were assigned to specific chromosome locations, reducing the FASTA size. This single choice dominates pipeline execution time.

**Instance for index build**: r6i.8xlarge (32 vCPU, 256 GB RAM, ~$2.00/h on-demand); index build takes ~2–4h. Total one-time cost: ~$5–8.

### 8.2 Index Distribution to Workers via NFS

**Strategy**: One c6in.xlarge NFS server hosts the index and serves it read-only to all workers within the same AZ.

**NFS server bootstrap** (Terraform user-data):
```bash
#!/bin/bash
set -euo pipefail

# Install NFS server
yum install -y nfs-utils

# Download STAR index from S3
mkdir -p /data/star-index
aws s3 sync s3://atlas-reference/star-index-grch38-r111/ /data/star-index/
echo "Index downloaded: $(du -sh /data/star-index)"

# Export read-only over NFS (restrict to VPC CIDR)
echo "/data/star-index 10.0.0.0/16(ro,sync,no_subtree_check,no_root_squash)" >> /etc/exports
exportfs -a
systemctl enable --now nfs-server
echo "NFS server ready"
```

**Worker NFS mount** (worker user-data, runs before alignment):
```bash
#!/bin/bash
NFS_HOST="${NFS_SERVER_PRIVATE_IP}"   # injected by Terraform
mkdir -p /mnt/star-index
mount -t nfs -o ro,soft,timeo=600,retrans=3 \
    ${NFS_HOST}:/data/star-index /mnt/star-index
echo "NFS mounted: $(ls /mnt/star-index | wc -l) index files"
```

**Performance**: A single c6in.xlarge (25 Gbps) can distribute the 29.5 GB index to 50 workers concurrently in ~14 minutes. Workers load the index into RAM directly from NFS during their first STAR alignment — no local EBS copy required.

**Data transfer cost**: Intra-AZ NFS traffic within the same VPC incurs no AWS data transfer charges. Cross-AZ would cost $0.01/GB × 29.5 GB × 50 workers = ~$14.75 — deploy all resources in the same AZ to avoid this.

---

## 9. Quality Filtering

Quality control happens at two distinct checkpoints:

### 9.1 Pre-alignment: Metadata-Based Filtering (SRA Query Stage)

Applied during SRA ID selection before populating the SQS queue:

| Filter | Criteria | Rationale |
|---|---|---|
| Organism | Homo sapiens | Primary filter; note: metadata false positives possible |
| Platform | ILLUMINA | STAR optimized for short-read Illumina sequencing |
| Library layout | PAIRED | Pipeline designed for paired-end (two FASTQ files) |
| Library strategy | RNA-Seq preferred | Exclude WGS, WXS, AMPLICON, ChIP-Seq |
| File size | 200 MB – 30 GB (compressed) | Exclude tiny test files (<200 MB) and oversized single-cell datasets (>30 GB) |
| Sample count | Up to 400 per tissue | Over-sample to account for expected ~25–50% quality loss |

### 9.2 During Alignment: Early Stopping

Implemented in the worker's STAR monitoring loop (see §7.2):

- **Trigger**: After STAR has processed ≥ 10% of total reads (configurable; 10% is sufficient for reliable mapping rate estimation per published analysis of 1,000 `Log.progress.out` files)
- **Threshold**: Mapping rate < 30% → terminate STAR immediately
- **Effect**: Saves ~19.5–23% of total STAR execution time across the full dataset
- **Primary cause of early stopping**: Large single-cell sequencing data (mRNA library coverage incompatible with bulk RNA-seq alignment) and misannotated non-human data
- **Threshold notes**: 30% is appropriate for atlas use cases; studies requiring highest quality (immunological, TCR analysis) should increase threshold; studies identifying novel RNA isoforms may use lower thresholds
- **Recording**: Sample marked `status = "low_quality"` in DynamoDB; not uploaded to S3; SQS message deleted (low quality is a data property, not a transient error — no retry)

### 9.3 Post-alignment: Final Mapping Rate Check

Even for samples that complete alignment without early stopping, a final check on `Log.final.out` applies the 30% threshold (uniquely mapped reads %) before uploading counts. Catches borderline cases that passed the 10% early-stopping check but ultimately produced poor alignments.

### 9.4 Per-tissue Sample Count Tracking

- Goal: 100–200 high-quality samples per tissue
- DynamoDB tracks `success` count per tissue via a GSI on `(tissue, status)`
- Workers check the tissue success count before starting a new sample for that tissue; if count ≥ 200, the worker skips that message (marks it as `skipped_quota_met` and deletes it)
- This prevents over-processing when one tissue reaches target before others

### 9.5 Quality Filtering Impact on Costs

At 30% threshold and 10% early-stop trigger point, the published benchmarks show ~19.5% savings on total STAR time. With early stopping disabled, the same 38 out of 1,000 samples that were terminated would have consumed approximately 30.4 out of 155.8 total hours — wasted computation. Early stopping is one of the highest-ROI optimizations available.

---

## 10. Error Handling

### 10.1 Download Failures (`prefetch` / `fasterq-dump`)

| Failure | DynamoDB Status | SQS Action | Retry |
|---|---|---|---|
| `prefetch` network timeout/error | `download_failed` | Leave message (visibility expires → re-appear) | Up to 3× (SQS `maxReceiveCount`) |
| SRA ID not found / invalid | `not_found` | Delete message | No retry |
| `fasterq-dump` conversion error | `conversion_failed` | Leave message | Up to 3× |
| EBS full during download | Instance self-terminates; message re-appears | Leave | Next worker picks up |
| All 3 retries exhausted | `download_failed` | Moved to DLQ | Manual inspection |

### 10.2 Alignment Failures (STAR)

| Failure | DynamoDB Status | SQS Action | Retry |
|---|---|---|---|
| Early stop: mapping rate < 30% | `low_quality` | Delete message | No retry |
| Final mapping rate < 30% | `low_quality` | Delete message | No retry |
| STAR OOM (BAM sort RAM exceeded) | `oom_error` | Delete message (no retry by default; add to special-handling queue) | Manual: reprocess on r7a.4xlarge (128 GB) if needed |
| STAR crash (non-zero exit, not OOM) | `alignment_error` | Leave message | Up to 2× |
| FASTQ files missing (stage 1 cleaned up prematurely) | `missing_fastq` | Leave message | 1× |

**OOM handling note**: Only 1.7% of samples in benchmarks required >60% of 64 GB RAM for BAM sorting. A separate small SQS queue (`atlas-sra-large-queue`) can receive these OOM SRA IDs for reprocessing on larger instances.

### 10.3 Spot Instance Interruption

1. **Detection**: Background process on each worker polls `http://169.254.169.254/latest/meta-data/spot/termination-time` every 5 seconds.
2. **On detection**: Worker stops accepting new SQS messages immediately.
3. **Completing current job**: If estimated remaining time < 90 seconds (e.g., waiting for S3 upload), complete the current task. Otherwise, write `status = "interrupted"` to DynamoDB and exit.
4. **SQS visibility timeout**: Set to **90 minutes** (covers the longest expected STAR alignment for a 30 GB SRA file). An interrupted worker's in-flight message reappears after 90 minutes and is picked up by another worker.
5. **Idempotency**: Workers check DynamoDB before starting any sample — `status == "success"` → skip and delete SQS message.
6. **Impact**: In the published large-scale experiment (7,216 files, 50 workers), only 138 spot interruptions occurred, wasting <3% of total run time.

### 10.4 Dead-Letter Queue (DLQ)

- **Configuration**: `maxReceiveCount = 3` on the main SQS queue → messages moved to DLQ after 3 failed attempts.
- **Monitoring**: CloudWatch alarm on `DLQ ApproximateNumberOfMessagesVisible > 0` → SNS notification.
- **Response**: Inspect DLQ messages manually; categorize failure types; decide whether to requeue, escalate resources, or discard.
- **Typical causes**: Corrupt SRA files, extremely unusual file formats, NCBI server-side errors.

### 10.5 DESeq2 Normalization Failures

- R script wrapped in `tryCatch`; errors logged to CloudWatch Logs and the AWS Batch job exit code.
- **Common causes**: Insufficient sample count (fewer than 100 passed quality filtering); a corrupt count file producing non-integer values.
- **Recovery**: Re-run the normalization job with a lowered `MIN_SAMPLES` threshold (e.g., 75 for tissues with lower availability), or flag the tissue for manual inspection.

### 10.6 Idempotency Guarantee

The DynamoDB table is the single source of truth. Every operation (download, align, upload, normalize) checks the current status before starting. Workers can be killed and restarted at any point without producing duplicate outputs. SQS standard queue at-least-once delivery is compensated by DynamoDB deduplication.

---

## 11. Data Flow and Storage Lifecycle

### 11.1 S3 Bucket Structure

```
s3://atlas-reference/
├── genome/
│   ├── Homo_sapiens.GRCh38.dna.toplevel.fa    # Ensembl Release 111 (~3.1 GB)
│   └── Homo_sapiens.GRCh38.111.gtf            # Gene annotations (~1.4 GB)
└── star-index-grch38-r111/                     # Precomputed STAR index (29.5 GB)
    ├── Genome
    ├── SA
    ├── SAindex
    └── ...

s3://atlas-results/
├── counts/
│   ├── {tissue}/
│   │   └── {sra_id}_counts.tab               # STAR ReadsPerGene.out.tab per sample
│   └── ...
└── normalized/
    ├── {tissue}/
    │   └── normalized_counts.tsv              # DESeq2 per-tissue normalized matrix
    └── ...

s3://atlas-logs/
├── {sra_id}/
│   ├── Log.final.out                          # STAR alignment summary
│   ├── Log.progress.out                       # STAR progress (if early-stopped)
│   └── pipeline.log                           # Full per-sample pipeline log
└── pipeline_summary.tsv                        # Aggregated per-sample summary
```

### 11.2 Temporary Storage Lifecycle (Per Worker, EBS)

```
[Sample start]
/mnt/scratch/{sra_id}/
├── {sra_id}.sra          (avg ~2.5 GB, up to 30 GB)
│
└── tmp/                  (fasterq-dump temp: ~2-3× FASTQ size during conversion)

[After fasterq-dump completes]
→ DELETE: {sra_id}.sra + tmp/     ← free before alignment

/mnt/scratch/{sra_id}/
├── {sra_id}_1.fastq      (~7.5× SRA size avg; up to 17× for outliers)
├── {sra_id}_2.fastq
├── star_tmp/             (STAR internal sort temp)
└── star_out/
    ├── {sra_id}_Aligned.sortedByCoord.out.bam
    ├── {sra_id}_ReadsPerGene.out.tab          ← uploaded to S3
    ├── {sra_id}_Log.final.out                 ← uploaded to S3
    └── {sra_id}_Log.progress.out

[After S3 upload completes]
→ DELETE: {sra_id}_1.fastq, {sra_id}_2.fastq (after STAR starts)
→ DELETE: star_out/Aligned.*.bam (BAM not needed after counts extracted)
→ DELETE: star_tmp/
→ DELETE: entire /mnt/scratch/{sra_id}/ at sample end

[Between samples: EBS returns to ~0 GB used]
```

**EBS peak usage analysis**:
- 97% of files: SRA <10 GB → FASTQ pair ~75 GB + temp ~30 GB + STAR outputs ~10 GB = ~115 GB peak
- Worst case (30 GB SRA): FASTQ pair ~220 GB + temp ~100 GB + BAM ~50 GB = ~370 GB peak
- 550 GB EBS provides comfortable margin even for worst-case files

### 11.3 DynamoDB Table Schema

**Table name**: `atlas-pipeline-state`
**Billing**: On-demand (pay-per-request; ~7,250 writes are negligible cost)

| Attribute | Type | Description |
|---|---|---|
| `sra_id` (PK) | String | SRA accession number (e.g., SRR13696760) |
| `tissue` | String | Tissue type label from tissues_list.txt |
| `status` | String | `queued` \| `processing` \| `success` \| `low_quality` \| `download_failed` \| `conversion_failed` \| `alignment_error` \| `oom_error` \| `interrupted` \| `not_found` \| `skipped_quota_met` |
| `mapping_rate` | Number | Uniquely mapped reads % (final or early-stopping estimate) |
| `instance_id` | String | EC2 instance ID that processed this sample |
| `start_time` | String | ISO 8601 UTC timestamp |
| `end_time` | String | ISO 8601 UTC timestamp |
| `star_runtime_sec` | Number | STAR wall-clock time in seconds |
| `file_size_bytes` | Number | SRA compressed file size from SRA metadata |
| `error_message` | String | Error details if failed; null otherwise |
| `retry_count` | Number | Number of processing attempts |

**Global Secondary Index**: `tissue-status-index` on `(tissue, status)` — supports efficient per-tissue success counting for normalization trigger and quota management.

---

## 12. Infrastructure as Code (Terraform)

All AWS resources are defined in Terraform for reproducibility, auditability, and full teardown after the run (to stop EBS/S3 ongoing costs).

### 12.1 Module Structure

```
terraform/
├── main.tf                   # Root module, wires everything together
├── variables.tf
├── outputs.tf
├── modules/
│   ├── networking/           # VPC, single-AZ subnet, security groups
│   ├── storage/              # S3 buckets (reference, results, logs), DynamoDB
│   ├── messaging/            # SQS queue + DLQ
│   ├── nfs_server/           # c6in.xlarge, EBS, user-data, SG
│   ├── workers/              # Launch Template, ASG, scaling policies
│   └── monitoring/           # CloudWatch dashboard, alarms, SNS
```

### 12.2 Key Resource Declarations

```hcl
# workers/launch_template.tf

resource "aws_launch_template" "worker" {
  name          = "atlas-worker-lt"
  image_id      = var.worker_ami_id    # Custom AMI with STAR, SRA Toolkit, R, DESeq2
  instance_type = "r7a.2xlarge"

  instance_market_options {
    market_type = "spot"
    spot_options {
      instance_interruption_behavior = "terminate"
      max_price                      = "0.40"    # ~2/3 of on-demand; auto-adjust to spot market
    }
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = 550
      volume_type           = "gp3"
      throughput            = 500     # MiB/s
      iops                  = 3000
      delete_on_termination = true
      encrypted             = true
    }
  }

  iam_instance_profile {
    arn = aws_iam_instance_profile.worker.arn
  }

  user_data = base64encode(templatefile("${path.module}/user-data.sh", {
    sqs_queue_url   = var.sqs_queue_url
    dynamodb_table  = var.dynamodb_table_name
    s3_results      = var.s3_results_bucket
    s3_logs         = var.s3_logs_bucket
    nfs_server_ip   = var.nfs_server_private_ip
    aws_region      = var.aws_region
  }))
}

# workers/autoscaling.tf

resource "aws_autoscaling_group" "workers" {
  name                = "atlas-workers"
  min_size            = 0
  max_size            = 100
  desired_capacity    = 50

  launch_template {
    id      = aws_launch_template.worker.id
    version = "$Latest"
  }

  vpc_zone_identifier = [var.single_az_subnet_id]   # Single AZ for NFS locality

  lifecycle {
    ignore_changes = [desired_capacity]
  }
}

# SQS-based target tracking scaling policy
resource "aws_autoscaling_policy" "sqs_tracking" {
  name                   = "sqs-queue-depth-tracking"
  autoscaling_group_name = aws_autoscaling_group.workers.name
  policy_type            = "TargetTrackingScaling"

  target_tracking_configuration {
    customized_metric_specification {
      metric_dimension {
        name  = "QueueName"
        value = var.sqs_queue_name
      }
      metric_name = "ApproximateNumberOfMessagesVisible"
      namespace   = "AWS/SQS"
      statistic   = "Sum"
    }
    target_value = 10.0   # 10 messages per running instance
  }
}

# messaging/sqs.tf

resource "aws_sqs_queue" "atlas_main" {
  name                       = "atlas-sra-queue"
  visibility_timeout_seconds = 5400   # 90 minutes (covers worst-case STAR alignment)
  message_retention_seconds  = 604800 # 7 days

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.atlas_dlq.arn
    maxReceiveCount     = 3
  })
}

resource "aws_sqs_queue" "atlas_dlq" {
  name = "atlas-sra-dlq"
  message_retention_seconds = 1209600  # 14 days
}
```

### 12.3 IAM Worker Role Permissions

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {"Effect": "Allow", "Action": ["s3:GetObject", "s3:ListBucket"],
     "Resource": ["arn:aws:s3:::atlas-reference", "arn:aws:s3:::atlas-reference/*"]},
    {"Effect": "Allow", "Action": ["s3:PutObject", "s3:GetObject"],
     "Resource": ["arn:aws:s3:::atlas-results/*", "arn:aws:s3:::atlas-logs/*"]},
    {"Effect": "Allow",
     "Action": ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility",
                "sqs:GetQueueAttributes"],
     "Resource": "arn:aws:sqs:us-east-1:*:atlas-sra-queue"},
    {"Effect": "Allow",
     "Action": ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem",
                "dynamodb:Query"],
     "Resource": "arn:aws:dynamodb:us-east-1:*:table/atlas-pipeline-state*"},
    {"Effect": "Allow",
     "Action": ["cloudwatch:PutMetricData"],
     "Resource": "*"},
    {"Effect": "Allow",
     "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
     "Resource": "arn:aws:logs:us-east-1:*:log-group:/atlas/*"}
  ]
}
```

### 12.4 Custom AMI (EC2 Image Builder / Packer)

The worker AMI is built once and reused across all runs. Software versions are pinned:

```bash
# AMI bake script (runs on Amazon Linux 2023)
dnf install -y nfs-utils aws-cli

# STAR 2.7.10b
wget https://github.com/alexdobin/STAR/releases/download/2.7.10b/STAR_2.7.10b.zip
unzip STAR_2.7.10b.zip && cp STAR_2.7.10b/Linux_x86_64_static/STAR /usr/local/bin/

# SRA Toolkit 3.x
wget https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.1.1/sratoolkit.3.1.1-centos_linux64.tar.gz
tar -xzf sratoolkit.3.1.1-centos_linux64.tar.gz
cp sratoolkit.3.1.1-centos_linux64/bin/{prefetch,fasterq-dump,fastq-dump} /usr/local/bin/

# R 4.x + DESeq2
dnf install -y R
Rscript -e "install.packages('BiocManager', repos='https://cloud.r-project.org')"
Rscript -e "BiocManager::install(c('DESeq2'), ask=FALSE)"

# Pipeline scripts
aws s3 cp s3://atlas-reference/scripts/ /opt/atlas/ --recursive
chmod +x /opt/atlas/*.sh /opt/atlas/*.R
```

---

## 13. Monitoring and Observability

### 13.1 Custom CloudWatch Metrics

Workers emit per-sample metrics via `aws cloudwatch put-metric-data --namespace TranscriptomicsAtlas`:

| Metric Name | Unit | Dimensions | Description |
|---|---|---|---|
| `SamplesProcessed` | Count | Tissue | Successful alignments |
| `SamplesLowQuality` | Count | Tissue | Early-stopped or low mapping rate |
| `SamplesErrored` | Count | ErrorType | Download/alignment failures |
| `MappingRate` | Percent | Tissue | Per-sample uniquely mapped reads % |
| `STARRuntimeSeconds` | Seconds | Tissue | Per-sample STAR wall time |
| `EBSUsedGB` | Gigabytes | InstanceId | Current scratch disk usage |
| `EarlyStopSavingsSeconds` | Seconds | — | CPU time saved by early stopping |

### 13.2 CloudWatch Dashboard

Real-time visibility into:
- **SQS queue depth**: Remaining work (time-to-completion estimate)
- **Running EC2 count**: Current AutoScaling group size
- **Success rate by tissue**: DynamoDB scan emitted every 5 min
- **Rolling average mapping rate**: 1-hour window
- **Spot interruption count**: From EC2 instance termination events
- **EBS usage distribution**: P50/P90/P99 per instance
- **DLQ depth**: Immediate alert if any messages arrive

### 13.3 Alarms and Notifications (SNS)

| Alarm | Condition | Action |
|---|---|---|
| DLQ messages received | `DLQ Depth > 0` for 1 period | SNS → email/Slack alert |
| Degraded data quality | `Avg MappingRate < 40%` for 2 consecutive 30-min periods | SNS → investigate false-positive SRA batch |
| Pipeline early completion | `SQS Empty AND Total Success Count < 7,000` at end of run | SNS → manual review |
| Low worker count | `ASG DesiredCapacity > 0 AND RunningInstances < 10` for 15 min | SNS → spot availability issue |
| EBS near-full | Per-instance `EBSAvailableGB < 50` | CloudWatch Logs warning; instance completes current sample and self-terminates |
| Budget alert | AWS Cost Explorer: actual spend > $200, $400 | SNS → cost monitoring |

### 13.4 Pipeline Summary Log

At the end of the run, a `pipeline_summary.tsv` is assembled from DynamoDB and uploaded to S3:

```
s3://atlas-logs/pipeline_summary.tsv
Columns: sra_id | tissue | status | mapping_rate | star_runtime_sec | file_size_bytes | instance_id | start_time | end_time
```

This provides full provenance for the atlas and enables downstream filtering.

---

## 14. Cost Estimation

All costs use AWS us-east-1 pricing as of early 2026. Spot prices are approximate (50–60% below on-demand).

### 14.1 Compute (EC2 Spot)

| Parameter | Value |
|---|---|
| Instance type | r7a.2xlarge |
| On-demand price | ~$0.6086/h |
| Spot price (estimated) | ~$0.24–$0.30/h |
| Avg STAR runtime per file | ~8 min (from benchmarks on 50-file sample) |
| Total STAR compute (7,250 files, 50 workers) | ~7,250 × 8 min / 50 workers = ~967 worker-minutes = ~19.3h per worker at peak; total ~1,102 worker-hours across all instances |
| Non-STAR pipeline steps (24–31% of total) | Additional ~330–480 worker-hours |
| Total worker-hours | ~1,430–1,580h |
| Spot compute cost at $0.27/h | **~$386–$427** |
| Early-stopping savings (~23%) | −$70–$80 applied above (already factored in) |

### 14.2 Storage (EBS + S3)

| Item | Calculation | Cost |
|---|---|---|
| EBS GP3 per instance (550 GB) | 50 instances × 550 GB × 22h / 730h/month × $0.08/GB/month | **~$66** |
| S3: gene count files | 7,250 files × ~2 MB avg = 14.5 GB × $0.023/GB | **~$0.33** |
| S3: logs | 7,250 × ~1 MB = 7.25 GB × $0.023/GB | **~$0.17** |
| S3: reference + index (29.5 GB) | 30 GB × $0.023/GB/month (ongoing) | **~$0.69/month** |
| **Storage total** | | **~$67** |

### 14.3 Data Transfer

| Item | Cost |
|---|---|
| SRA downloads from NCBI S3 (same region, NCBI covers) | **$0** |
| NFS index transfer (intra-AZ) | **$0** |
| S3 PUTs (results + logs: ~20 GB) | **~$1** |
| CloudWatch custom metrics | **~$2** |
| **Transfer total** | **~$3** |

### 14.4 Other Services

| Service | Cost |
|---|---|
| NFS server (c6in.xlarge, ~22h at $0.216/h on-demand) | **~$5** |
| DynamoDB (on-demand; ~7,250 writes + reads + GSI queries) | **~$1** |
| SQS (7,250 messages × ~20 API calls = 145K calls) | **<$1** |
| DESeq2 normalization (r7a.xlarge, 20 tissues × 10 min) | **~$1** |
| Lambda (normalization trigger, negligible invocations) | **<$0.01** |
| **Other total** | **~$8** |

### 14.5 Total Cost Summary

| Category | Cost |
|---|---|
| Compute (EC2 Spot) | ~$386–$427 |
| Storage (EBS + S3) | ~$67 |
| Data transfer | ~$3 |
| Other services | ~$8 |
| **Grand total** | **~$464–$505** |
| **Cost per sample** | **~$0.064–$0.070** |

**Consistency check**: The published large-scale experiment (7,216 files, 50 × r7a.2xlarge spot, with early stopping) reported a total cost of **~$477**, consistent with this estimate.

**Cost reduction levers** (for reference):
| Optimization | Savings |
|---|---|
| Spot vs. on-demand | ~50% compute reduction |
| Ensembl Release 111 vs. 108 | ~12× faster STAR (dominant effect, already included) |
| Early stopping at 30% threshold | ~23% STAR CPU savings (~$70–80) |
| Without spot instances | Total ~$850–$1,000 |
| Increasing worker count to 100 | Halves wall time (~11h); minimal cost difference |

---

## 15. Testing Approach

### 15.1 Pre-flight: Script Validation

Before any AWS deployment:
- **Shell scripts**: Lint with `shellcheck`; test stage1/stage2 scripts locally on a sample SRA ID (1 GB file) using Docker with STAR and SRA Toolkit installed.
- **R script**: Run `Rscript --vanilla deseq2_normalize.R` on a synthetic 5-sample count matrix (3 genes, 5 samples); verify normalized output shape and non-NA values.
- **DynamoDB mock**: Use DynamoDB Local (docker image `amazon/dynamodb-local`) to test all state transitions without AWS costs.
- **SQS mock**: LocalStack for end-to-end message flow testing.
- **Terraform**: `terraform validate` + `terraform plan` in a staging environment; verify IAM policies with `aws iam simulate-principal-policy`.

### 15.2 Small-Scale Smoke Test (5 Files, 2 Workers)

Before any large run, validate the full pipeline end-to-end:

**Sample selection**: 5 manually chosen SRA IDs covering the file size range:
- ~200 MB (e.g., from epithelium)
- ~1 GB (e.g., from liver tissues) — known good mapping rate
- ~5 GB (e.g., from kidney cells)
- ~15 GB (e.g., from heart muscle)
- ~1 GB with known low mapping rate (to test early stopping)

```bash
# Populate queue with 5 test samples
./scripts/populate-queue.sh \
    --sra-ids SRR_test1,SRR_test2,SRR_test3,SRR_test4,SRR_test5_lowquality \
    --tissue "liver tissues"

# Deploy minimal infrastructure (2 workers)
terraform apply -var="worker_desired_capacity=2" -var="worker_max_size=2"
```

**Validation checklist**:
- [ ] All 5 SRA files downloaded and converted to FASTQ (check CloudWatch logs)
- [ ] STAR alignment completes for 4/5 samples; early-stops for the low-quality sample
- [ ] `ReadsPerGene.out.tab` uploaded to S3 for the 4 successful samples
- [ ] DynamoDB records correct `status` for each SRA ID
- [ ] DESeq2 normalization runs successfully on a 4-sample matrix
- [ ] CloudWatch receives custom metrics for all 5 samples
- [ ] Full scratch EBS cleanup: `/mnt/scratch/` empty after each sample
- [ ] No DLQ messages
- [ ] Cost for 5 files: < $2

**Expected runtime**: 30–60 min.

### 15.3 Medium-Scale Validation (100 Files, 2 Tissues, 10 Workers)

```bash
./scripts/populate-queue.sh \
    --tissues "liver tissues,kidney cells" \
    --limit-per-tissue 50

terraform apply -var="worker_desired_capacity=10" -var="worker_max_size=10"
```

**Validation checklist**:
- [ ] Mapping rate distribution for successful samples is in the 57–87% range (matching published benchmarks for this dataset)
- [ ] Early stopping triggers for ≥1 low-quality sample (verify via DynamoDB `low_quality` count)
- [ ] **Spot interruption recovery test**: Manually terminate 1 running worker via AWS console; confirm the in-progress sample is re-processed by another worker after the 90-min SQS visibility timeout
- [ ] DLQ remains empty
- [ ] DESeq2 outputs per-tissue normalized matrix with ~60,000 rows (GRCh38 toplevel gene count) for each tissue
- [ ] Per-tissue sample count in DynamoDB matches S3 object count
- [ ] Cost for 100 files: < $10

**Expected runtime**: 2–3h.

### 15.4 Pre-Production Canary Run (500 Files, All 20 Tissues, 20 Workers)

Run 25 files per tissue across all 20 tissues:

```bash
./scripts/populate-queue.sh \
    --tissues-file tissues_list.txt \
    --limit-per-tissue 25

terraform apply -var="worker_desired_capacity=20" -var="worker_max_size=20"
```

**Purpose**: Validate per-tissue quota tracking, AutoScaling policy behavior, and CloudWatch dashboard readability. Provides accurate cost extrapolation for the full run.

**Expected cost**: ~$30–$45. **Expected runtime**: ~4–5h.

**Go/no-go criteria**:
- Average mapping rate across tissues ≥ 50%
- No systematic failures in DLQ
- Cost for 500 files extrapolates to ≤ $550 for 7,250 files
- All 20 tissues show ≥ 15 successful samples

### 15.5 Full Production Run

After canary validation passes all criteria:

```bash
./scripts/populate-queue.sh \
    --tissues-file tissues_list.txt \
    --limit-per-tissue 400

terraform apply -var="worker_desired_capacity=50" -var="worker_max_size=100"
```

**Monitor via CloudWatch dashboard** throughout:
- SQS queue depth (draining rate; ETA to completion)
- Success rate per tissue (DynamoDB scan)
- Spot interruption frequency
- EBS usage distribution (alert if any instance approaches 500 GB)
- Average mapping rate (alert if drops below 40% rolling 1h)

**Expected wall-clock time**: ~22–24h with 50 workers.
**Expected total cost**: ~$464–$505.

---

## 16. Pre-Run Checklist

Before launching the production run, verify each item:

**Infrastructure**:
- [ ] STAR index built from Ensembl GRCh38 Release 111 toplevel and uploaded to `s3://atlas-reference/star-index-grch38-r111/`
- [ ] Reference FASTA and GTF available on `s3://atlas-reference/genome/`
- [ ] Custom worker AMI built and tested (STAR version `STAR --version` = 2.7.10b)
- [ ] NFS server AMI or user-data validated: index syncs from S3 and NFS exports correctly
- [ ] Terraform plan reviewed (`terraform plan`) with no unexpected resource changes
- [ ] All three test tiers (smoke, medium-scale, canary) passed

**Configuration**:
- [ ] SQS visibility timeout = 5400 seconds (90 minutes)
- [ ] SQS DLQ configured with `maxReceiveCount = 3`
- [ ] DynamoDB GSI on `(tissue, status)` present
- [ ] IAM worker role verified: S3 read/write, SQS consume, DynamoDB write, CloudWatch metrics
- [ ] All workers and NFS server in the **same AZ** to avoid cross-AZ transfer costs

**Monitoring**:
- [ ] CloudWatch dashboard created and verified during canary run
- [ ] SNS alarm topics subscribed (email/Slack)
- [ ] AWS Budget alert configured: alarm at $200, $400, $600
- [ ] Spot price cap reviewed ($0.40/h acceptable given current market)

**Data**:
- [ ] Queue populated with all 20 tissues × ≤400 SRA IDs = ~7,250–8,000 messages
- [ ] DynamoDB pre-populated with all SRA IDs in `queued` status (prevents re-queuing)
- [ ] Duplicate SRA IDs across tissues resolved (same SRA ID should not be queued twice)

---

## 17. Post-Run Teardown

After the pipeline completes and outputs are verified:

```bash
# Verify all outputs
aws s3 ls s3://atlas-results/normalized/ --recursive | wc -l   # Should be 20
aws s3 ls s3://atlas-results/counts/ --recursive | wc -l       # Should be ~5,000–7,250

# Export pipeline summary from DynamoDB to S3
python3 scripts/export-summary.py --table atlas-pipeline-state \
    --output s3://atlas-logs/pipeline_summary.tsv

# Tear down compute infrastructure (stop EBS and EC2 costs)
terraform destroy -target module.workers
terraform destroy -target module.nfs_server
# Keep S3 buckets and DynamoDB for reference (minimal ongoing cost)
```

**Ongoing costs after teardown**:
- S3 storage: ~$0.69/month for reference + index; ~$0.50/month for results and logs
- DynamoDB: ~$0.25/month for table storage (~7,250 items)
- Total: ~$1.50/month (negligible for archival purposes)

---

## 18. Output Artifacts

Upon completion, the following outputs are available in S3:

```
s3://atlas-results/
├── counts/{tissue}/{sra_id}_counts.tab        # ~5,000–7,250 per-sample STAR GeneCounts files
└── normalized/{tissue}/normalized_counts.tsv  # 20 tissue-level DESeq2 normalized matrices

s3://atlas-logs/
├── {sra_id}/
│   ├── Log.final.out                          # STAR alignment metrics (every sample)
│   └── pipeline.log                           # Full per-sample pipeline log
└── pipeline_summary.tsv                        # Aggregated per-sample provenance table
```

**`pipeline_summary.tsv` columns**:

```
sra_id | tissue | status | mapping_rate | star_runtime_sec | file_size_bytes | instance_id | start_time | end_time
```

**Normalized matrix format**: Rows = Ensembl gene IDs (e.g., `ENSG00000139618`), columns = SRA accession IDs, values = DESeq2 size-factor-normalized counts (floating-point). Gene rows with zero counts across all samples are excluded.

---

## 19. Summary of Key Design Decisions

| Decision | Choice | Rationale |
|---|---|---|
| **Instance type** | EC2 Spot r7a.2xlarge | Fastest (5.48h) and cheapest ($3.33) for 50-file STAR benchmark; 8 physical AMD EPYC cores = optimal STAR thread count with no SMT overhead |
| **Purchasing model** | Spot with On-Demand fallback | ~50% cost reduction; r7a.2xlarge low interruption rate; mean 8-min job time limits Spot impact |
| **Orchestration** | SQS + AutoScaling | Stateless, serverless job dispatch; handles Spot interruptions naturally via message visibility timeout; no workflow engine required |
| **Index distribution** | NFS (c6in.xlarge, ~$5 total) | Workers load 29.5 GB index into RAM from NFS in ~14 min; no per-worker EBS needed for index; avoids per-instance S3 download (slow and costly at scale) |
| **Genome release** | Ensembl GRCh38 Release 111 toplevel | 29.5 GB vs. 85 GB for Release 108; 12× faster STAR alignment; <1% mapping rate difference — the single highest-impact optimization |
| **STAR threads** | 8 | Matches physical core count on r7a.2xlarge; efficiency drops sharply beyond 8 threads (72–84% at 16 threads on SMT instances) |
| **Early stopping** | 30% threshold after 10% reads | Saves 19.5–23% of total STAR compute; primary rejects are single-cell and misannotated non-human data; threshold is tunable per use case |
| **EBS size** | 550 GB GP3 at 500 MiB/s | Covers worst-case 30 GB SRA file (up to ~400 GB peak); 97% of files stay well under 100 GB peak; GP3 with 500 MiB/s avoids I/O bottlenecks |
| **State tracking** | DynamoDB | Idempotent re-processing after Spot interruptions; deduplication; per-tissue quota tracking; GSI enables efficient per-tissue success counts |
| **Normalization** | DESeq2 size-factor method | Standard for bulk RNA-seq; consistent with original pipeline; per-tissue to maximize biological relevance |
| **Infrastructure** | Terraform | Reproducible deployment; full teardown after run to eliminate ongoing EBS and EC2 costs |
| **Single AZ** | Yes (all resources) | Eliminates $0.01/GB cross-AZ NFS transfer charges; critical at 29.5 GB × 50 workers scale |
