# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Critical Review

> **Analytical stance**: This plan applies a systematic devil's advocate perspective. Every major design decision is accepted only after its assumptions are challenged, hidden risks are surfaced, and failure modes are named. The goal is not to reject the well-validated architecture but to expose exactly what could cause it to fail before a single dollar is spent in production — and to specify concrete mitigations for each risk.

---

## 1. Executive Summary

The proposed pipeline processes ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three sequential stages: download/FASTQ conversion, STAR alignment with gene counting, and DESeq2 normalization. The architecture is grounded in published experimental results (Kica et al. 2024, 2025) using:

- **EC2 Spot r7a.2xlarge** (8 vCPU / 8 physical AMD EPYC cores, 64 GB RAM) as workers
- **Amazon SQS** as the job dispatch queue
- **NFS-on-EC2** (c6in.xlarge) to serve the 29.5 GB STAR genome index
- **DynamoDB** for idempotency and state tracking
- **S3** for all durable output

**This architecture is broadly correct, and the experimental validation is unusually strong for a bioinformatics pipeline.** However, five critical failure modes exist that are not adequately addressed in the baseline design:

1. **The HPC reference scripts do not implement the pipeline described in the prompt** — they use STARsolo (single-cell mode) and Salmon-based DESeq2, not bulk `--quantMode GeneCounts`. The AWS implementation must be written from scratch against the papers, not the SLURM scripts.
2. **The SQS visibility timeout is undersized** — 90 minutes will cause duplicate processing of large (20–30 GB) samples.
3. **Cross-AZ NFS data transfer is a hidden cost bomb** — without pinning all workers to the same AZ as the NFS server, the index distribution cost exceeds total compute cost.
4. **DESeq2 size factor normalization is not designed for cross-lab atlas data** — it corrects for sequencing depth but not for systematic batch effects from different labs, protocols, and platforms.
5. **The 30% mapping rate threshold is a global constant applied to biologically heterogeneous tissues** — it will incorrectly accept some samples (contaminated, wrong organism) and may incorrectly reject others (immune cells with V(D)J recombination).

Estimated total cost for the full 7,250-file run with mitigations applied: **$420–$560** (spot pricing). Without the same-AZ constraint, cost rises to **$2,500+**.

---

## 2. Target Dataset and Tissue Types

**20 tissue types** from `tissues_list.txt`:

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

**Input dataset**: ~7,250 SRA files, ~17 TB compressed, 200 MB–30 GB per file. Selection criteria applied during metadata query: human origin, Illumina platform, paired-end reads, compressed size 200 MB–30 GB. Up to 400 SRA IDs sampled per tissue to account for quality filtering losses.

**Critical caveat**: SRA metadata is imperfect. Filtering by organism, platform, and layout will still return false positives — non-human samples, single-cell data mislabeled as bulk, and samples with severe quality issues. The pipeline must handle this gracefully through mapping rate filtering, not by trusting metadata alone.

---

## 3. Reference Script Analysis: What the Existing HPC Code Actually Does

Before designing the AWS pipeline, the `star_pipeline/` SLURM scripts must be read critically. **They do not implement the pipeline described in the prompt.**

### 3.1 The STAR Script Uses Single-Cell Mode

The `star.slurm` script invokes STARsolo with `--soloType CB_UMI_Simple`:

```bash
STAR --genomeDir "$INDEX" \
     --readFilesIn "$DIR_DATA"/"$i"_2.fastq "$DIR_DATA"/"$i"_1.fastq \
     --soloCBwhitelist None \
     --soloType CB_UMI_Simple \   # STARsolo: single-cell mode
     --outSAMtype BAM SortedByCoordinate \
     --outSAMattributes CR UR CY UY CB UB \
     --outFileNamePrefix STAR_"$i"
```

This invokes STARsolo for single-cell data — a fundamentally different analysis mode from `--quantMode GeneCounts` (bulk RNA-seq). Single-cell and bulk RNA-seq require different normalization strategies, different quality thresholds, and different downstream tools. **The SLURM scripts are unreliable as implementation references.** Use the published papers (Kica et al. 2024, 2025) as the authoritative specification.

**Risk if ignored**: Building the AWS pipeline from these scripts would produce single-cell counts processed through a bulk normalization pipeline — scientifically invalid output that could not be detected without extensive validation.

### 3.2 The DESeq2 Script Expects Salmon Output

The normalization script calls `tximport` with `type="salmon"` and reads `quant.sf` files — Salmon pseudo-alignment output. It is incompatible with STAR `ReadsPerGene.out.tab`. Additionally, the script contains a syntax error (line break mid-function: `dds = estimate\nSizeFactors(dds)`) and a hardcoded Windows path.

**Resolution**: The DESeq2 R script must be written from scratch to use `DESeqDataSetFromMatrix()` with STAR count files. The existing script cannot be lifted and shifted.

### 3.3 The Download Script Uses `fastq-dump`

The HPC script uses the legacy `fastq-dump --split-files`. The AWS implementation must use `fasterq-dump` (threaded, 4–8× faster, required for the processing throughput targets). This distinction matters for instance sizing and scheduling.

### 3.4 The Index Generation Script Omits the GTF

The SLURM index generation command lacks `--sjdbGTFfile`:

```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir "$INDEX" \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --limitGenomeGenerateRAM 168632691637
```

Without `--sjdbGTFfile`, STAR cannot produce accurate gene-level counts with `--quantMode GeneCounts`. It will still run, but counts will be unreliable (junction-based rather than annotation-based). This is a **silent correctness failure** — the pipeline produces output that looks valid but contains systematic errors.

**Corrected index generation command**:
```bash
STAR \
    --runMode genomeGenerate \
    --runThreadN 16 \
    --genomeDir /index/GRCh38_r111 \
    --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
    --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
    --limitGenomeGenerateRAM 180000000000
```

---

## 4. Architecture Overview

The validated architecture uses SQS + EC2 AutoScaling with DynamoDB state tracking. The pipeline is correct in its broad strokes; the critical issues are in the details of configuration and constraint handling.

```
NCBI SRA (public S3, us-east-1)
         │
         │ (same region, no egress cost)
         ▼
┌──────────────────────────────────────────────────────────┐
│                    us-east-1a VPC                         │
│  ┌──────────┐   SRA IDs    ┌──────────────────────────┐  │
│  │  SRA ID  │─────────────▶│  SQS Standard Queue      │  │
│  │  loader  │              │  Visibility timeout: 12h  │  │
│  └──────────┘              └──────────┬───────────────┘  │
│                                       │ poll              │
│                                       ▼                   │
│  ┌──────────────────────────────────────────────────────┐ │
│  │     EC2 AutoScaling Group (Spot r7a.2xlarge)         │ │
│  │   ALL in us-east-1a (same AZ as NFS server)          │ │
│  │  ┌──────────┐  ┌──────────┐       ┌──────────┐       │ │
│  │  │ Worker 1 │  │ Worker 2 │  ...  │ Worker N │       │ │
│  │  │ 700GB EBS│  │ 700GB EBS│       │ 700GB EBS│       │ │
│  │  └────┬─────┘  └────┬─────┘       └────┬─────┘       │ │
│  └───────┼─────────────┼─────────────────┼──────────────┘ │
│          │    NFS mount (intra-AZ: $0)    │               │
│          └─────────────▼─────────────────┘               │
│                  ┌─────────────┐                          │
│                  │ NFS Server  │ c6in.xlarge              │
│                  │ 29.5 GB     │ 25 Gbps NIC              │
│                  │ GRCh38 r111 │ 32 GB EBS                │
│                  └─────────────┘                          │
│                                                           │
│  ┌─────────┐  ┌───────────┐  ┌────────────┐              │
│  │   S3    │  │ DynamoDB  │  │ CloudWatch │              │
│  │ results │  │ state     │  │ metrics    │              │
│  └─────────┘  └───────────┘  └────────────┘              │
└──────────────────────────────────────────────────────────┘
```

**Critical constraint annotated in diagram**: All workers AND the NFS server MUST be in the same AZ (us-east-1a). Cross-AZ NFS index transfer costs $0.01/GB — loading 29.5 GB to each of 7,250 sample runs across AZ boundaries = **$2,138 in hidden transfer cost**, exceeding the total compute cost. Same-AZ EC2-to-EC2 transfer via private IP is free.

---

## 5. Resource Configuration

### 5.1 Worker Instance: r7a.2xlarge

| Parameter | Value | Challenge and Rationale |
|---|---|---|
| Instance type | r7a.2xlarge | AMD EPYC 9R14 with 8 **physical** cores (no SMT). STAR threads map 1:1 to physical cores. Benchmarks show 5.48h for 50 files vs. 7.66–8.04h for Intel equivalents at comparable on-demand price. |
| RAM | 64 GB | STAR index: 29.5 GB. OS: ~2 GB. `fasterq-dump` buffers: ~4 GB. BAM sort: up to 8 GB (set `--limitBAMsortRAM 8589934592`). **This is tight.** If BAM output is not required downstream, use `--outSAMtype None` to eliminate BAM sorting entirely and free ~8–20 GB. |
| Purchasing model | Spot | 50–60% discount. **Challenge**: Spot interruption rates are non-zero. At 7,250 samples × ~1% interruption rate = ~72 interrupted runs. STAR has no checkpointing — all work on an interrupted instance is lost. SQS retry covers this but wastes compute. |
| Spot fallback | Add r6a.2xlarge, r7i.2xlarge as capacity pools | Spot price diversification reduces interruption probability. r7a.2xlarge is fastest but in constrained supply. |
| STAR threads | `--runThreadN 8` | Matches physical core count. **Do not use more** — SMT (hyperthreading) does not benefit STAR's memory-bound alignment pass and can degrade performance by 10–15%. |

**Hidden risk — BAM files**: The SLURM scripts use `--outSAMtype BAM SortedByCoordinate`. If this is carried into AWS, every sample produces a 10–60 GB BAM file. Uploading 7,250 BAM files at an average 15 GB each = 108.75 TB of S3 storage = **$2,501/month in S3 costs**. Unless downstream analyses require BAM files, use `--outSAMtype None`. The `ReadsPerGene.out.tab` file (~1 MB per sample) is all DESeq2 needs.

### 5.2 EBS Storage per Worker: 700 GB (Not 550 GB)

The published papers recommend 550 GB. This is insufficient for worst-case inputs.

**Failure analysis for 550 GB**:
- 30 GB SRA file (maximum allowed by selection criteria)
- `fasterq-dump` expansion factor: average 7.5×, documented worst case 17×
- At 17× expansion: 30 GB → 510 GB FASTQ
- Plus SRA file itself: 30 GB
- Plus STAR temp (BAM sort, star_tmp): ~20 GB
- **Total peak: 560 GB** — exceeds 550 GB EBS

A full disk mid-alignment is a **silent failure** — STAR writes errors to log but the worker script may not detect this and will report a generic failure. The sample gets re-queued and the next worker will fail in exactly the same way if it receives the same oversized file.

**Recommended EBS**: 700 GB, GP3, 500 MiB/s throughput, 3000 IOPS. Cost delta: (700 - 550) GB × $0.08/GB-month × (22h / 730h) ≈ $0.036 per sample — negligible.

**Use `--temp /mnt/scratch/tmp` with `fasterq-dump`** to ensure temp files go to the large EBS volume, not to the default system /tmp (often a small tmpfs).

### 5.3 SQS Visibility Timeout: 12 Hours (Not 90 Minutes)

The baseline plan sets the SQS visibility timeout to 90 minutes. This is wrong for large samples.

**Calculation for worst-case 30 GB SRA file**:
- `prefetch` download: ~30 min (at 100 MB/s sustained from S3)
- `fasterq-dump` conversion: ~45 min (at 8 threads, 17× expansion = 510 GB output)
- STAR alignment: ~4–6 hours for 510 GB of FASTQ reads
- **Total**: ~6.5–7.5 hours

A 90-minute visibility timeout means the SQS message becomes visible again while STAR is still running on a 30 GB file. A second worker picks up the same SRA ID and starts a duplicate run. Both workers complete simultaneously. DynamoDB's final status update is non-atomic, leading to duplicate uploads and state corruption.

**Set SQS visibility timeout to 12 hours.** Workers must also renew visibility (via `ChangeMessageVisibility`) every 30 minutes while actively processing, to prevent timeout for any file size. This heartbeat pattern is essential.

```bash
# Worker heartbeat — runs in background while processing
while kill -0 $MAIN_PID 2>/dev/null; do
    aws sqs change-message-visibility \
        --queue-url $QUEUE_URL \
        --receipt-handle "$RECEIPT_HANDLE" \
        --visibility-timeout 43200  # 12 hours
    sleep 1800  # Renew every 30 minutes
done &
HEARTBEAT_PID=$!
```

### 5.4 NFS Index Server: c6in.xlarge

| Parameter | Value |
|---|---|
| Instance type | c6in.xlarge (4 vCPU, 8 GB RAM, 25 Gbps NIC) |
| Storage | 32 GB EBS GP3 (for the 29.5 GB index) |
| NFS export | `/data/star-index` read-only, all workers in same AZ |
| Cost | ~$0.27/h × 24h = ~$6.50/day |

**SPOF risk**: The NFS server is a single EC2 instance. If it fails or is Spot-interrupted (if run as Spot), all workers stall waiting for the index mount. The index cannot be re-mounted without worker restart.

**Mitigation**:
- Run the NFS server as **On-Demand** (not Spot) — it costs ~$6/day, which is negligible vs. $400 compute cost
- Deploy an AWS Lambda function triggered by a CloudWatch alarm on NFS server CPU < 0.1% for 5 minutes (likely hung state), which restarts the instance
- Alternatively, pre-cache the index to EBS on each worker at startup from S3 (S3→EC2 in same region is free and faster than expected: ~1.5–2 GB/s sustained = ~20 seconds for 29.5 GB, much faster than the NFS 14-minute load time documented in benchmarks)

**Note on the 14-minute NFS load time**: Workers load the STAR index into RAM from NFS. The 14-minute figure is for STAR to load the index from NFS-mounted storage into process memory across 50 concurrent workers. This includes NFS contention. Stagger worker startup with random sleep 0–300 seconds to spread NFS load across the server's 25 Gbps capacity.

---

## 6. Pipeline Orchestration

### 6.1 SQS-Based Job Dispatch

The SQS-based design is correct. AWS Batch was considered in the papers but rejected due to scheduling latency and lack of low-level control needed for early stopping and index pre-loading. This rejection is defensible.

**SQS queue configuration**:
```
Queue type: Standard (not FIFO — ordering not required)
Visibility timeout: 43200 (12 hours)
Message retention: 14 days
Max receive count: 3 (before DLQ)
DLQ redrive policy: maxReceiveCount=3
```

**Each SQS message**:
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "file_size_bytes": 2400000000,
  "enqueue_timestamp": "2026-03-18T15:25:02Z"
}
```

**Queue population** (before workers start):
```bash
# Query NCBI Entrez for each tissue
for tissue in $(cat tissues_list.txt); do
    esearch -db sra -query \
        "$tissue[organism field] AND Homo sapiens[organism] AND \
         ILLUMINA[platform] AND PAIRED[layout]" | \
    efetch -format runinfo | \
    awk -F',' '$NR>1 && $7 >= 200000000 && $7 <= 30000000000 {print $1}' | \
    head -400 | \
    while read sra_id; do
        aws sqs send-message \
            --queue-url $QUEUE_URL \
            --message-body "{\"sra_id\":\"$sra_id\",\"tissue\":\"$tissue\"}"
    done
done
```

**Challenge**: `esearch`/`efetch` rate limits are strict (3 requests/second without API key, 10/second with). With 20 tissues querying up to 400 IDs each, the metadata query phase can take 30–60 minutes. Use an NCBI API key and implement exponential backoff.

### 6.2 Worker Lifecycle

```
Worker startup:
  1. Configure SRA Toolkit for S3-direct download (CRITICAL — see §6.4)
  2. Mount NFS: mount -t nfs ${NFS_HOST}:/data/star-index /mnt/star-index
     [with retry and alerting if mount fails after 3 attempts]
  3. Verify NFS mount: ls /mnt/star-index/SA >/dev/null || exit 1
  4. Staggered start: sleep $((RANDOM % 300))  # Spread NFS load

Processing loop (until queue empty):
  1. Receive SQS message (long-polling: --wait-time-seconds 20)
  2. Parse sra_id, tissue, file_size_bytes
  3. Check DynamoDB: if status in [success, low_quality, permanently_failed] → delete msg, skip
  4. If DynamoDB shows retry_count >= 3 → mark permanently_failed, delete msg, skip
  5. Update DynamoDB: status=processing, instance_id, start_time, retry_count++
  6. Start visibility heartbeat in background
  7. Run Stage 1: prefetch + fasterq-dump (§7.1)
     On failure: update DynamoDB status=download_failed, kill heartbeat, do NOT delete msg
  8. Run Stage 2: STAR alignment + early stopping (§7.2)
     On early stop: update DynamoDB status=low_quality, delete msg, goto cleanup
     On failure: update DynamoDB status=alignment_error, kill heartbeat, do NOT delete msg
  9. Check final mapping rate from Log.final.out
     If < 30%: update DynamoDB status=low_quality, delete msg, goto cleanup
 10. Upload ReadsPerGene.out.tab to S3
     If upload fails: do NOT delete msg, let heartbeat expire for retry
 11. Upload Log.final.out + pipeline.log to S3
 12. Update DynamoDB: status=success, mapping_rate, star_runtime_sec, end_time
 13. Delete SQS message
 14. Cleanup: rm -rf /mnt/scratch/${sra_id}/
 15. Kill heartbeat
 16. Goto step 1

Termination:
  - On SIGTERM (spot interruption): kill heartbeat, let visibility timeout expire
  - Do NOT update DynamoDB to interrupted — the heartbeat expiring is sufficient
    (the next worker picking up the message will check DynamoDB and retry)
```

### 6.3 AutoScaling Policy

- **Minimum**: 0 workers (queue empty = scale to zero)
- **Target**: 50 workers at peak
- **Maximum**: 100 workers (request EC2 Spot vCPU quota increase to 1,600 vCPUs before run)
- **Scale-out**: Add 10 workers per 50 messages in queue above current worker count × 1
- **Scale-in**: Remove workers after 10 minutes of no SQS message received
- **Lifecycle hook**: Give workers 120 seconds to gracefully complete cleanup before termination

**Critical**: Request the EC2 Spot vCPU quota increase for `r7a.2xlarge` (8 vCPU × 100 workers = 800 vCPUs) **before** the production run. Default account limits (typically 32–64 vCPUs for Spot) will hard-cap the worker pool and cause the run to silently stall.

### 6.4 NCBI S3 Direct Download Configuration

**This is a hidden dependency not mentioned in the SLURM scripts.**

Without explicit SRA Toolkit configuration, `prefetch` routes downloads through NCBI's HTTPS endpoints (slow, throttled). When running in AWS us-east-1, SRA data should be fetched directly from the NCBI S3 mirror (`s3://sra-pub-run-odp/`), which is co-located in us-east-1.

Configure SRA Toolkit on each worker at startup:
```bash
mkdir -p ~/.ncbi
cat > ~/.ncbi/user-settings.mkfg << 'EOF'
/repository/remote/main/AWS/access = "enabled"
/repository/remote/main/AWS/root = "s3://sra-pub-run-odp"
/repository/user/main/public/root = "/mnt/scratch"
EOF
```

This configuration allows `prefetch` to download directly from S3 at S3-internal speeds (~500 MB/s for large files) rather than NCBI HTTP (~50–100 MB/s throttled). **Without this**, download times can be 5–10× longer, fundamentally changing the throughput and cost model.

### 6.5 DESeq2 Normalization Trigger

DESeq2 runs once per tissue after sufficient samples pass quality filtering. It cannot be triggered by SQS alone — it requires a conditional batch job triggered on tissue quota achievement.

**Implementation**: A CloudWatch Events Rule (EventBridge) runs every 30 minutes and checks DynamoDB for tissues that have newly reached 100 successful samples but not yet been normalized:

```python
# Lambda function triggered by EventBridge every 30 minutes
def check_tissue_quotas():
    for tissue in TISSUES:
        count = dynamodb.query(
            IndexName="tissue-status-index",
            KeyConditionExpression="tissue = :t AND status = :s",
            ExpressionAttributeValues={":t": tissue, ":s": "success"}
        )["Count"]

        normalized = dynamodb.get_item(
            Key={"record_type": "normalization_status", "tissue": tissue}
        ).get("Item", {}).get("status") == "complete"

        if count >= 100 and not normalized:
            # Launch AWS Batch job for DESeq2 normalization
            batch.submit_job(
                jobName=f"deseq2-{tissue}",
                jobQueue="deseq2-queue",
                jobDefinition="deseq2-normalization",
                containerOverrides={"environment": [{"name": "TISSUE", "value": tissue}]}
            )
            # Mark as triggered to avoid duplicate launches
            dynamodb.put_item(Item={"record_type": "normalization_status",
                                    "tissue": tissue, "status": "triggered"})
```

This ensures each tissue is normalized exactly once, as soon as 100 good-quality samples are available — without waiting for all 20 tissues.

---

## 7. Detailed Stage Implementation

### 7.1 Stage 1: Download and FASTQ Conversion

```bash
#!/bin/bash
set -euo pipefail

SRA_ID="$1"
TISSUE="$2"
SCRATCH="/mnt/scratch/${SRA_ID}"
mkdir -p "${SCRATCH}/tmp"

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] [$SRA_ID] $*" | tee -a "${SCRATCH}/pipeline.log"; }

# Stage 1a: Download compressed SRA file from NCBI S3 (same region, free)
log "Starting prefetch"
if ! prefetch \
    --output-directory "${SCRATCH}" \
    --max-size 35g \
    --progress \
    "${SRA_ID}" 2>&1 | tee -a "${SCRATCH}/pipeline.log"; then
    log "ERROR: prefetch failed with exit code $?"
    exit 1
fi

SRA_FILE="${SCRATCH}/${SRA_ID}/${SRA_ID}.sra"
if [ ! -f "${SRA_FILE}" ]; then
    log "ERROR: SRA file not found after prefetch: ${SRA_FILE}"
    exit 1
fi

# Stage 1b: Convert to paired FASTQ
log "Starting fasterq-dump"
if ! fasterq-dump \
    --outdir "${SCRATCH}" \
    --temp "${SCRATCH}/tmp" \
    --threads 8 \
    --split-files \
    --skip-technical \
    "${SRA_FILE}" 2>&1 | tee -a "${SCRATCH}/pipeline.log"; then
    log "ERROR: fasterq-dump failed with exit code $?"
    exit 1
fi

# Verify FASTQ files exist and are non-empty
for f in "${SCRATCH}/${SRA_ID}_1.fastq" "${SCRATCH}/${SRA_ID}_2.fastq"; do
    if [ ! -s "$f" ]; then
        log "ERROR: FASTQ file missing or empty: $f"
        exit 1
    fi
done

# Delete SRA file immediately to free disk before alignment
rm -rf "${SCRATCH}/${SRA_ID}/"
log "Stage 1 complete. Disk usage: $(du -sh ${SCRATCH} | cut -f1)"
```

**Error handling**:
- Non-zero exit from `prefetch` → mark `download_failed` in DynamoDB, do not delete SQS message (retryable)
- SRA ID returns 404 (file retracted/embargoed) → mark `not_found`, delete SQS message (permanent)
- Disk full → CloudWatch alarm triggers; instance auto-terminates; SQS message retried on next worker

### 7.2 Stage 2: STAR Alignment with Early Stopping

**STAR version**: 2.7.10b
**Index**: GRCh38 Ensembl Release 111 (29.5 GB) — **not Release 108** (85 GB, 12× slower)

```bash
#!/bin/bash
set -euo pipefail

SRA_ID="$1"
TISSUE="$2"
SCRATCH="/mnt/scratch/${SRA_ID}"
INDEX="/mnt/star-index"
OUT_DIR="${SCRATCH}/star_out"
mkdir -p "${OUT_DIR}" "${SCRATCH}/star_tmp"

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] [$SRA_ID] $*" | tee -a "${SCRATCH}/pipeline.log"; }

# Count total reads for early-stopping percentage calculation
TOTAL_READS=$(wc -l < "${SCRATCH}/${SRA_ID}_1.fastq")
TOTAL_READS=$((TOTAL_READS / 4))
log "Total reads: ${TOTAL_READS}"

# Launch STAR in background
STAR \
    --runThreadN 8 \
    --genomeDir "${INDEX}" \
    --readFilesIn "${SCRATCH}/${SRA_ID}_1.fastq" "${SCRATCH}/${SRA_ID}_2.fastq" \
    --outSAMtype None \
    --quantMode GeneCounts \
    --outFileNamePrefix "${OUT_DIR}/${SRA_ID}_" \
    --outTmpDir "${SCRATCH}/star_tmp" \
    --limitBAMsortRAM 8589934592 \
    2>&1 | tee -a "${SCRATCH}/pipeline.log" &
STAR_PID=$!

log "STAR started with PID ${STAR_PID}"

# Early stopping monitor
EARLY_STOP=false
EARLY_STOP_RATE=""

while kill -0 "$STAR_PID" 2>/dev/null; do
    sleep 60
    PROGRESS_FILE="${OUT_DIR}/${SRA_ID}_Log.progress.out"
    if [ -f "$PROGRESS_FILE" ]; then
        # Parse last complete line from progress log
        LAST_LINE=$(grep -E "^\d" "$PROGRESS_FILE" 2>/dev/null | tail -1 || true)
        if [ -n "$LAST_LINE" ]; then
            READS_DONE=$(echo "$LAST_LINE" | awk '{print $2}' || echo "0")
            MAP_RATE=$(echo "$LAST_LINE" | awk '{print $8}' | tr -d '%' || echo "0")

            # After processing ≥10% of reads, check mapping rate
            if [ "$TOTAL_READS" -gt 0 ] && [ "$READS_DONE" -gt 0 ]; then
                PCT_DONE=$(awk "BEGIN {printf \"%.1f\", $READS_DONE * 100 / $TOTAL_READS}")
                if awk "BEGIN {exit !($PCT_DONE >= 10)}"; then
                    if awk "BEGIN {exit !($MAP_RATE < 30)}"; then
                        log "EARLY STOP: mapping rate ${MAP_RATE}% < 30% at ${PCT_DONE}% reads"
                        kill "$STAR_PID"
                        EARLY_STOP=true
                        EARLY_STOP_RATE="$MAP_RATE"
                        break
                    fi
                fi
            fi
        fi
    fi
done

wait "$STAR_PID" || true
STAR_EXIT=$?

if [ "$EARLY_STOP" = "true" ]; then
    log "Sample rejected: low mapping rate ${EARLY_STOP_RATE}%"
    # Update DynamoDB: status=low_quality, mapping_rate=$EARLY_STOP_RATE
    aws dynamodb update-item \
        --table-name atlas-pipeline-state \
        --key "{\"sra_id\":{\"S\":\"${SRA_ID}\"}}" \
        --update-expression "SET #s = :s, mapping_rate = :r" \
        --expression-attribute-names '{"#s":"status"}' \
        --expression-attribute-values "{\":s\":{\"S\":\"low_quality\"},\":r\":{\"N\":\"${EARLY_STOP_RATE}\"}}"
    exit 2  # Special exit code: low quality (caller deletes SQS msg)
fi

if [ "$STAR_EXIT" -ne 0 ]; then
    log "ERROR: STAR failed with exit code ${STAR_EXIT}"
    exit 1  # Caller will NOT delete SQS msg → retried
fi

# Read final mapping rate from Log.final.out
FINAL_LOG="${OUT_DIR}/${SRA_ID}_Log.final.out"
FINAL_MAP=$(grep "Uniquely mapped reads %" "$FINAL_LOG" | awk '{print $NF}' | tr -d '%')
log "Final mapping rate: ${FINAL_MAP}%"

# Post-alignment mapping rate check
if awk "BEGIN {exit !($FINAL_MAP < 30)}"; then
    log "Sample rejected: final mapping rate ${FINAL_MAP}% < 30%"
    # Update DynamoDB: status=low_quality
    exit 2
fi

log "Stage 2 complete. Mapping rate: ${FINAL_MAP}%"
echo "$FINAL_MAP"  # Return to caller
```

**Key parameter rationale**:
- `--outSAMtype None`: Eliminates BAM output entirely. DESeq2 only needs `ReadsPerGene.out.tab`. This frees ~10–60 GB disk and ~8–20 GB RAM per sample.
- `--quantMode GeneCounts`: Produces strand-specific gene counts. Use column 2 (unstranded) from `ReadsPerGene.out.tab` unless strand information is known.
- `--limitBAMsortRAM 8589934592`: Safety cap (not needed if `--outSAMtype None`, but retained as defensive guard in case BAM output is re-enabled later).
- `--outTmpDir`: Separate temp directory prevents STAR temp files and FASTQ files from competing for space.

### 7.3 Stage 3: DESeq2 Normalization

The DESeq2 script must be written from scratch — the HPC reference is for Salmon and is incompatible.

```r
#!/usr/bin/env Rscript
library(DESeq2)
library(dplyr)

tissue <- Sys.getenv("TISSUE_NAME", stop("TISSUE_NAME not set"))
counts_dir <- Sys.getenv("COUNTS_DIR", stop("COUNTS_DIR not set"))
output_file <- Sys.getenv("OUTPUT_FILE", paste0("normalized_counts_", tissue, ".tsv"))

message("Processing tissue: ", tissue)

# Discover per-sample count files
count_files <- list.files(counts_dir, pattern = "_counts\\.tab$", full.names = TRUE)
if (length(count_files) < 2) stop("At least 2 samples required for DESeq2 normalization")
message("Found ", length(count_files), " samples")

sample_ids <- sub("_counts\\.tab$", "", basename(count_files))

# Read STAR GeneCounts output
# Column 2 = unstranded counts; skip first 4 metadata rows (N_unmapped, N_multimapping, etc.)
read_star_counts <- function(f) {
    tryCatch({
        d <- read.table(f, header = FALSE, skip = 4, sep = "\t",
                        col.names = c("gene_id", "unstranded", "sense", "antisense"))
        d[, c("gene_id", "unstranded")]
    }, error = function(e) {
        warning("Failed to read: ", f, " — ", e$message)
        NULL
    })
}

count_list <- lapply(count_files, read_star_counts)
names(count_list) <- sample_ids

# Remove samples that failed to load
failed <- sapply(count_list, is.null)
if (any(failed)) {
    warning("Removing ", sum(failed), " samples with read errors")
    count_list <- count_list[!failed]
    sample_ids <- sample_ids[!failed]
}

# Merge into count matrix (genes × samples)
count_matrix <- Reduce(
    function(a, b) merge(a, b, by = "gene_id", all = TRUE),
    count_list
)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix <- count_matrix[, -1]
colnames(count_matrix) <- sample_ids
count_matrix[is.na(count_matrix)] <- 0L
count_matrix <- as.matrix(count_matrix)

message("Count matrix: ", nrow(count_matrix), " genes × ", ncol(count_matrix), " samples")

# Build DESeqDataSet
col_data <- data.frame(sample = sample_ids, row.names = sample_ids)
dds <- DESeqDataSetFromMatrix(
    countData = count_matrix,
    colData   = col_data,
    design    = ~ 1  # No experimental design for atlas normalization
)

# Remove genes with zero counts in all samples (reduces matrix size)
dds <- dds[rowSums(counts(dds)) > 0, ]

# Size factor estimation and normalization
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

message("Writing output to: ", output_file)
write.table(
    normalized_counts,
    file      = output_file,
    sep       = "\t",
    quote     = FALSE,
    col.names = NA,
    row.names = TRUE
)
message("Done: ", nrow(normalized_counts), " genes, ", ncol(normalized_counts), " samples")
```

**Critical limitation — noted for scientific transparency**: DESeq2 size factor normalization corrects for sequencing depth differences but does not correct for batch effects from different labs, RNA extraction protocols, library preparation kits, or sequencing platforms. Samples from different labs processed in this atlas will retain technical variation. This is an inherent limitation of using publicly deposited data and should be documented prominently in the atlas metadata. For downstream cross-tissue comparisons, users should apply additional batch correction (ComBat-seq, limma::removeBatchEffect) using lab/study of origin as a covariate.

---

## 8. STAR Genome Index: Build and Distribution

### 8.1 Index Generation (One-Time, Pre-Run)

Build on a high-memory instance (r6i.8xlarge, 256 GB RAM), terminate after completion.

**Critical**: Include `--sjdbGTFfile` — the SLURM reference script omits this, causing silent gene count errors.

```bash
#!/bin/bash
# Run on r6i.8xlarge (256 GB RAM) — run once, terminate after completion
# Expected runtime: ~3 hours; memory peak: ~168 GB
set -euo pipefail

REF_DIR="/data/reference"
INDEX_DIR="/data/star-index-grch38-r111"
mkdir -p "${INDEX_DIR}"

# Download reference data from Ensembl
wget -P "${REF_DIR}" \
    "https://ftp.ensembl.org/pub/release-111/fasta/homo_sapiens/dna/Homo_sapiens.GRCh38.dna.toplevel.fa.gz"
wget -P "${REF_DIR}" \
    "https://ftp.ensembl.org/pub/release-111/gtf/homo_sapiens/Homo_sapiens.GRCh38.111.gtf.gz"
gunzip "${REF_DIR}/"*.gz

STAR \
    --runMode genomeGenerate \
    --runThreadN 16 \
    --genomeDir "${INDEX_DIR}" \
    --genomeFastaFiles "${REF_DIR}/Homo_sapiens.GRCh38.dna.toplevel.fa" \
    --sjdbGTFfile "${REF_DIR}/Homo_sapiens.GRCh38.111.gtf" \
    --limitGenomeGenerateRAM 180000000000

# Upload index and reference to S3
aws s3 sync "${INDEX_DIR}/" "s3://atlas-reference/star-index-grch38-r111/"
aws s3 sync "${REF_DIR}/" "s3://atlas-reference/genome/"

echo "Index size: $(du -sh ${INDEX_DIR})"  # Expected: ~29.5 GB
```

**Reference version rationale**: Ensembl Release 111 vs. Release 108 produces a 29.5 GB vs. 85 GB index — a 3× size difference. STAR alignment is 12× faster with the smaller index at <1% difference in mapping rates. This is the single most impactful optimization in the entire pipeline and must not be substituted with a more recent or older release without re-benchmarking.

### 8.2 NFS Index Distribution

```bash
# NFS server user-data (run at launch via Terraform user_data)
#!/bin/bash
set -euo pipefail

# Download index from S3
aws s3 sync s3://atlas-reference/star-index-grch38-r111/ /data/star-index/ \
    --no-progress

# Configure NFS export (read-only, same-subnet workers only)
apt-get install -y nfs-kernel-server
echo "/data/star-index 10.0.1.0/24(ro,sync,no_subtree_check,no_root_squash)" \
    >> /etc/exports
exportfs -a
systemctl enable --now nfs-kernel-server

# Verify index is complete
ls -la /data/star-index/SA  # Must exist; ~24 GB file
```

```bash
# Worker startup: mount NFS with retry
MAX_RETRIES=10
for i in $(seq 1 $MAX_RETRIES); do
    if mount -t nfs "${NFS_HOST}:/data/star-index" /mnt/star-index \
            -o ro,noatime,rsize=65536,wsize=65536; then
        echo "NFS mounted successfully"
        break
    fi
    echo "NFS mount failed, attempt $i/$MAX_RETRIES, retrying in 30s..."
    sleep 30
    if [ "$i" -eq "$MAX_RETRIES" ]; then
        echo "ERROR: NFS mount failed after ${MAX_RETRIES} attempts"
        # Alert via CloudWatch custom metric
        aws cloudwatch put-metric-data \
            --namespace AtlasPipeline \
            --metric-name NfsMountFailure \
            --value 1
        exit 1
    fi
done

# Stagger to avoid NFS stampede
sleep $((RANDOM % 300))
```

---

## 9. Quality Filtering

### 9.1 Pre-Alignment: Metadata Filters

Applied during SRA ID selection before queue population. These are necessary but not sufficient:
- Organism: Homo sapiens
- Platform: ILLUMINA
- Library layout: PAIRED
- Compressed size: 200 MB–30 GB
- Library strategy: prefer RNA-Seq; exclude WGS, WXS, AMPLICON (reduces wrong-data-type ingestion)

**Challenge**: NCBI metadata is self-reported and frequently incorrect. Studies marked "RNA-Seq" include scRNA-seq, spatial transcriptomics, and degraded samples. The metadata filters are a first pass only.

### 9.2 During Alignment: Early Stopping at 10% Read Threshold

The 30% mapping rate threshold used in the papers is empirically derived. It is not a universal biological threshold — it reflects that most high-quality bulk RNA-seq samples aligned to the correct reference genome should achieve 70–95% mapping rates.

**Known limitations of the global 30% threshold**:

| Scenario | Risk |
|---|---|
| Immune cell samples (lymphocytes, neutrophiles) | V(D)J recombination produces reads that don't map to the genome. Mapping rates of 40–60% are normal. A 30% threshold passes these, but they are true biological outliers that may distort atlas counts for immune genes. |
| Very old samples (pre-2015 sequencing protocols) | Lower quality reads, more adaptor contamination. May map at 35–50% after alignment, passing the 30% cutoff, but with high error rates. |
| Samples with rRNA contamination (failed depletion) | High read counts but concentrated in a few genomic loci. Mapping rate may be normal (70%+) but the count distribution is pathological. Mapping rate alone does not catch this. |
| Non-human samples with partial human contamination | May map at 30–40% (human reads) and pass the filter, contributing biologically incorrect counts. |

**Recommended additions to quality filtering**:
1. **Minimum mapped read count**: At least 5 million uniquely mapped reads. Samples with 100,000 reads (very shallow sequencing) produce highly noisy count estimates and should be excluded regardless of mapping rate.
2. **Multi-mapper fraction**: If >40% of reads are multi-mappers, the gene count quality is unreliable.
3. **Configurable per-tissue thresholds**: Store thresholds in DynamoDB and make the worker query them per tissue before applying the cutoff.

### 9.3 Post-Alignment: Final Quality Gate

Even samples that pass early stopping get a final check from `Log.final.out`:
- Uniquely mapped reads ≥ 30% (or tissue-specific threshold)
- Mapped read count ≥ 5 million
- If either fails: `status=low_quality`, do not upload counts

### 9.4 Tissue Quota Shortfall Handling

If a tissue reaches 400 processed SRA IDs but fewer than 100 pass quality filtering, the tissue is under-represented. **The plan must specify what happens.** Options:

1. **Widen the search**: Re-query SRA with relaxed size filters (100 MB–50 GB) for tissues with <100 passing samples
2. **Accept partial tissue**: Include tissues with ≥50 samples with an annotation flag in the atlas metadata
3. **Exclude the tissue**: Remove from the atlas entirely with documentation

Recommended: Trigger a CloudWatch alarm when a tissue's passing sample count reaches 0 after 200 processed samples. Investigate manually before proceeding. Some tissues (retina, endometrium) are historically under-represented in SRA; 400 total samples may not yield 100 high-quality bulk RNA-seq samples.

---

## 10. Error Handling

### 10.1 Error Classification and Response

| Error Type | Detection | Response | Retry? |
|---|---|---|---|
| `prefetch` network timeout | Non-zero exit | Mark `download_failed`; SQS msg re-visible after heartbeat stop | Yes (max 3) |
| SRA file not found (retracted) | 404 error in `prefetch` log | Mark `not_found`; delete SQS msg | No |
| `fasterq-dump` failure | Non-zero exit | Mark `conversion_failed`; do not delete SQS | Yes (max 3) |
| Disk full during conversion | `fasterq-dump` exit 28 | Mark `disk_full`; CloudWatch alarm; instance terminates | Next instance retries |
| STAR OOM (if BAM enabled) | STAR exit non-zero, OOM in log | Mark `oom_error`; if recurs 3×, mark permanent | Once on larger instance |
| STAR crash (non-OOM) | Non-zero exit | Mark `alignment_error`; do not delete SQS | Yes (max 3) |
| Low mapping rate (early stop) | Mapping rate < threshold | Mark `low_quality`; delete SQS msg | No (data property) |
| Low mapping rate (final check) | Log.final.out < threshold | Mark `low_quality`; delete SQS msg | No |
| S3 upload failure | Non-zero aws s3 cp | Do not delete SQS; heartbeat expires | Yes (max 3) |
| Spot interruption | SIGTERM received | Stop heartbeat; let SQS timeout expire | Automatic via SQS |
| Permanent failure (3 retries) | DynamoDB retry_count ≥ 3 | Mark `permanently_failed`; delete SQS; SNS alert | No |

### 10.2 Dead-Letter Queue

Messages that fail `maxReceiveCount` (3) times are moved to the DLQ. Monitor DLQ depth with CloudWatch alarm (threshold > 0 triggers SNS notification). Inspect DLQ messages daily during the run. Common causes:
- SRA IDs that are consistently unavailable (NCBI outage, retracted data)
- Files that consistently exceed disk space limits (>30 GB files that slipped through size filter)
- Transient NCBI rate limiting (re-queue after 24 hours)

### 10.3 Spot Interruption Recovery

When the spot termination notice arrives (2 minutes before termination):
1. The worker receives SIGTERM
2. The heartbeat process is killed (visibility timeout stops being renewed)
3. After 12 hours, the SQS message becomes visible again
4. The next worker checks DynamoDB: if `status=processing` and `instance_id` != self, it assumes the previous instance was interrupted and processes the sample from scratch
5. No partial state recovery is possible — STAR has no checkpointing

**Acceptable cost of interruptions**: With 7,250 samples at ~1% interruption rate = ~72 re-runs. At average 1.5h wasted per interruption × $0.27/h spot price ≈ **$29 wasted**. Acceptable.

---

## 11. Data Flow and Storage

### 11.1 S3 Bucket Layout

```
s3://atlas-reference/       (versioning enabled, lifecycle: no expiry)
    genome/
        Homo_sapiens.GRCh38.dna.toplevel.fa
        Homo_sapiens.GRCh38.111.gtf
    star-index-grch38-r111/     # 29.5 GB STAR index

s3://atlas-results/         (versioning disabled; lifecycle: Glacier after 1 year)
    counts/{tissue}/{sra_id}_counts.tab    # ReadsPerGene.out.tab (~1 MB each)
    normalized/{tissue}/
        normalized_counts.tsv              # DESeq2 output per tissue
        normalization_metadata.json        # Sample count, date, software versions

s3://atlas-logs/            (lifecycle: delete after 90 days)
    {sra_id}/
        {sra_id}_Log.final.out
        {sra_id}_pipeline.log
    pipeline_summary.tsv                   # Full run summary
```

**Cost**: `atlas-results/counts/` at ~7,250 files × 1 MB = 7.25 GB = $0.17/month. Not the $2,500/month mistake that BAM files would cost.

### 11.2 Temporary Storage Lifecycle (Per Sample on Worker EBS)

```
/mnt/scratch/{sra_id}/
  Phase 1 — Download:
    {sra_id}.sra           ← downloaded (~2.5 GB avg, up to 30 GB)
    {sra_id}/ subdirectory

  Phase 2 — FASTQ conversion:
    tmp/                   ← fasterq-dump temp (~1-2× FASTQ size)
    {sra_id}_1.fastq      ← (~7.5× SRA size avg; up to 225 GB)
    {sra_id}_2.fastq      ←
    [SRA file deleted here]

  Phase 3 — Alignment:
    star_out/
      {sra_id}_ReadsPerGene.out.tab   ← KEEP until uploaded
      {sra_id}_Log.final.out          ← KEEP until uploaded
      {sra_id}_Log.progress.out       ← delete after alignment
    star_tmp/                          ← delete after alignment

  Phase 4 — Cleanup:
    Everything deleted after successful S3 upload
    rm -rf /mnt/scratch/{sra_id}/
```

**Never delete before upload**: A script that deletes FASTQ or count files before confirming S3 upload success will cause permanent data loss on S3 failures. The upload must be confirmed (exit code 0 from `aws s3 cp`) before cleanup.

### 11.3 DynamoDB Schema

Table: `atlas-pipeline-state` (on-demand billing)

| Attribute | Type | Notes |
|---|---|---|
| `sra_id` (PK) | String | SRA accession |
| `tissue` | String | Tissue type |
| `status` | String | `queued` \| `processing` \| `success` \| `low_quality` \| `download_failed` \| `conversion_failed` \| `alignment_error` \| `permanently_failed` \| `not_found` |
| `retry_count` | Number | Incremented on each processing attempt |
| `mapping_rate` | Number | Final or early-stopping rate (%) |
| `mapped_reads` | Number | Uniquely mapped read count |
| `instance_id` | String | EC2 instance processing this sample |
| `start_time` | String | ISO 8601 |
| `end_time` | String | ISO 8601 |
| `star_runtime_sec` | Number | STAR wall time |
| `file_size_bytes` | Number | SRA compressed size |
| `error_message` | String | Error details |

GSI: `(tissue, status)` → count successful samples per tissue for normalization trigger.

Separate table: `atlas-normalization-state`

| Attribute | Type | Notes |
|---|---|---|
| `tissue` (PK) | String | Tissue type |
| `status` | String | `pending` \| `triggered` \| `complete` \| `failed` |
| `sample_count` | Number | Samples included in normalization |
| `normalized_at` | String | ISO 8601 completion time |

---

## 12. Infrastructure as Code (Terraform)

All AWS resources managed via Terraform with remote state in S3 + DynamoDB state locking.

```hcl
# terraform/backend.tf
terraform {
  backend "s3" {
    bucket         = "atlas-terraform-state"
    key            = "star-pipeline/terraform.tfstate"
    region         = "us-east-1"
    dynamodb_table = "atlas-terraform-locks"
    encrypt        = true
  }
}
```

Key Terraform modules:
1. **VPC**: Single AZ (us-east-1a), private subnets for all compute, NAT gateway for outbound access
2. **SQS**: `atlas-sra-queue` + `atlas-sra-dlq` with maxReceiveCount=3
3. **DynamoDB**: `atlas-pipeline-state` + `atlas-normalization-state`, on-demand billing
4. **S3**: `atlas-reference`, `atlas-results`, `atlas-logs`, `atlas-terraform-state`
5. **IAM**: Worker role (S3 read/write scoped to atlas buckets, SQS consume, DynamoDB read/write, CloudWatch PutMetricData); NFS server role (S3 read for index)
6. **NFS Server**: c6in.xlarge On-Demand in us-east-1a, 32 GB EBS, user-data installs and exports index
7. **Launch Template**: r7a.2xlarge Spot, 700 GB GP3 EBS, custom AMI, IAM profile, us-east-1a only
8. **AutoScaling Group**: min=0, max=100, target=50; scaling on SQS `ApproximateNumberOfMessagesVisible`
9. **EventBridge Rule**: Every 30 min → Lambda → check tissue quotas → trigger DESeq2 Batch jobs
10. **AWS Batch**: Compute environment + job queue for DESeq2 normalization
11. **CloudWatch**: Dashboard, alarms, log groups

**Custom AMI** (built with EC2 Image Builder or Packer):
- Base: Amazon Linux 2023
- STAR 2.7.10b (compiled from source or Bioconda)
- SRA Toolkit 3.x (with `user-settings.mkfg` pre-configured for S3 direct access)
- R 4.x + DESeq2 + BiocManager (Bioconductor)
- AWS CLI v2, nfs-utils, bc, jq
- Pipeline scripts installed to `/opt/atlas-pipeline/`

**Packer template**: Build the AMI once; version it by date and commit hash. If STAR is updated, rebuild the AMI and update the Launch Template. Never bake secrets into AMIs.

---

## 13. Monitoring and Observability

### 13.1 Custom CloudWatch Metrics

Workers emit metrics every sample:
```bash
aws cloudwatch put-metric-data \
    --namespace AtlasPipeline \
    --metric-data "[
        {\"MetricName\":\"SamplesProcessed\",\"Value\":1,\"Unit\":\"Count\"},
        {\"MetricName\":\"MappingRate\",\"Value\":${FINAL_MAP},\"Unit\":\"Percent\"},
        {\"MetricName\":\"STARRuntimeSeconds\",\"Value\":${STAR_RUNTIME},\"Unit\":\"Seconds\"},
        {\"MetricName\":\"EBSUsedGB\",\"Value\":${EBS_USED},\"Unit\":\"Gigabytes\"}
    ]" \
    --dimensions Name=Tissue,Value="${TISSUE}"
```

### 13.2 CloudWatch Dashboard

Real-time view of:
- SQS queue depth (messages remaining)
- Running EC2 instance count per tissue
- Successful samples per tissue (from DynamoDB)
- Mapping rate distribution (10th, 50th, 90th percentile)
- Spot interruption count (from EC2 AutoScaling termination events)
- DLQ message count (should be 0)
- EBS usage (P95 across instances)

### 13.3 Critical Alarms

| Alarm | Threshold | Action |
|---|---|---|
| DLQ depth > 0 | Immediate | SNS email + PagerDuty |
| Mean mapping rate < 40% (rolling 1h) | 2 consecutive periods | SNS — systematic quality issue |
| NFS server CPU < 0.5% for 15 min | May indicate instance hang | SNS + auto-restart Lambda |
| SQS queue depth = 0 AND success count < 6000 | End of run | SNS — pipeline ended early |
| EC2 Spot instance count drops to 0 unexpectedly | AutoScaling min breach | SNS |
| Worker EBS available < 100 GB | Per-instance alarm | Instance terminates; SQS retries |

---

## 14. Cost Estimation (With Hidden Costs Identified)

### 14.1 Compute Cost

| Instance | Type | Rate | Hours | Cost |
|---|---|---|---|---|
| Workers (50 × r7a.2xlarge Spot) | Spot ~$0.27/h | 50 × 22h | 1,100 h | **~$297** |
| NFS server (c6in.xlarge On-Demand) | $0.27/h | 26h (run + buffer) | 26 h | **~$7** |
| Index builder (r6i.8xlarge On-Demand, one-time) | $1.78/h | 3h | 3 h | **~$5** |
| DESeq2 (r5.xlarge Spot, 20 tissues × 30 min) | $0.10/h | 10 h | 10 h | **~$1** |

### 14.2 Storage Cost

| Item | Size | Rate | Duration | Cost |
|---|---|---|---|---|
| EBS GP3 per worker (700 GB × 50 workers) | 35,000 GB-h | $0.08/GB-month ÷ 730 | 22h | **~$85** |
| S3: count files (7,250 × 1 MB = 7.25 GB) | 7.25 GB | $0.023/GB/month | ongoing | **$0.17/month** |
| S3: logs (7,250 × ~0.5 MB = 3.6 GB) | 3.6 GB | $0.023/GB/month | 90 days | **<$1** |
| S3: reference + index (30 GB) | 30 GB | $0.023/GB/month | ongoing | **$0.69/month** |

### 14.3 Data Transfer — The Hidden Cost Bomb

| Item | Calculation | Cost |
|---|---|---|
| NCBI SRA download (same-region S3) | Free | $0 |
| NFS index: intra-AZ (same AZ) | Free | **$0** |
| NFS index: cross-AZ (WRONG — do NOT do this) | 29.5 GB × 7,250 loads × $0.01/GB | **$2,138** ← avoid |
| S3 uploads (results + logs) | ~20 GB total | **$0.46** |
| CloudWatch metrics | ~7,250 samples × 4 metrics = 29,000 | **~$3** |

**The cross-AZ transfer cost alone ($2,138) exceeds total compute cost ($310).** Pinning all workers to the same AZ as the NFS server is non-negotiable and must be enforced in Terraform (subnet restriction to us-east-1a only).

### 14.4 Total Cost Summary

| Category | Cost |
|---|---|
| Compute (EC2 Spot + NFS + DESeq2) | ~$310 |
| Storage (EBS + S3) | ~$87 |
| Data transfer (same-AZ NFS = $0) | ~$4 |
| Other (DynamoDB, SQS, Lambda, Batch) | ~$5 |
| **Grand total** | **~$406** |
| Cost per sample (7,250 files) | **~$0.056** |
| **If cross-AZ NFS (WRONG)** | **~$2,540** |

**Spot price variability**: r7a.2xlarge spot prices in us-east-1 range from $0.18–$0.35/h. At $0.35/h: $385 compute, total ~$480. At $0.18/h: $198 compute, total ~$295. Budget for $420–$560 to cover price variation.

**Cost reduction levers** (in decreasing impact):
1. Spot vs. On-Demand: saves ~55% on compute (~$200)
2. `--outSAMtype None` (no BAM): saves $2,500/month storage + disk I/O time
3. Ensembl Release 111 vs. 108: 12× faster STAR = 11× fewer compute hours for alignment
4. Early stopping (30% threshold): saves ~23% of STAR compute time (~$50)
5. Same-AZ NFS: saves $2,138 vs. cross-AZ transfer

---

## 15. Testing Approach

### 15.1 Phase 0: Local Validation (Docker)

Before deploying any AWS infrastructure, validate the core tool chain locally:

```bash
# Build Docker image with all tools
docker build -t atlas-pipeline:dev .

# Test with a single small SRA ID (e.g., SRR1234567, ~200 MB)
docker run --rm -v $(pwd)/data:/data atlas-pipeline:dev \
    /opt/atlas-pipeline/run_sample.sh SRR1234567 "liver tissues"
```

Verify:
- [ ] `fasterq-dump` produces paired FASTQ files (not interleaved)
- [ ] STAR with `--quantMode GeneCounts` produces `ReadsPerGene.out.tab` with gene IDs from Ensembl Release 111
- [ ] `ReadsPerGene.out.tab` has 4-row header (N_unmapped, N_multimapping, N_noFeature, N_ambiguous) followed by gene counts
- [ ] DESeq2 R script reads the count file correctly (skip 4 rows, use column 2 for unstranded)
- [ ] DESeq2 produces a valid normalized matrix for a 3-sample test dataset
- [ ] Early stopping triggers when artificially setting mapping rate < 30%

This phase costs $0 (runs on developer laptop). **Do not skip it** — it catches the SLURM script mismatch issues before any AWS spend.

### 15.2 Phase 1: Small-Scale Smoke Test (10 Samples, 2 Tissues)

Deploy infrastructure to a test VPC. Use 2 spot workers. Select 10 SRA IDs manually (2 tissues × 5 sizes: 200 MB, 1 GB, 5 GB, 15 GB, 28 GB).

```bash
terraform workspace new test
terraform apply -var="max_workers=2" -var="environment=test"
./scripts/populate-queue.sh --sra-ids sra_test_ids.txt
```

Validate:
- [ ] SRA toolkit S3-direct config works (download speed > 200 MB/s, not ~50 MB/s)
- [ ] NFS mount succeeds from workers within 60 seconds
- [ ] STAR with GTF produces gene IDs (ENSG...), not just junction counts
- [ ] DynamoDB records all state transitions correctly
- [ ] SQS message deleted after success, not after early stop rejection
- [ ] Heartbeat renews visibility every 30 min (verify in SQS console)
- [ ] CloudWatch receives metrics for all 10 samples
- [ ] S3 output structure matches expected layout
- [ ] Full cleanup: worker EBS shows <5 GB used after each sample
- [ ] Cost for 10 files: < $3

**Expected runtime**: ~1–2 hours with 2 workers.

### 15.3 Phase 2: Tissue-Scale Validation (400 Samples, 1 Tissue)

Run one complete tissue (e.g., liver — well-characterized in GTEx and HPA) end-to-end:

```bash
terraform apply -var="max_workers=10"
./scripts/populate-queue.sh --tissue "liver tissues" --limit 400
```

Validate biologically:
- [ ] Mapping rate distribution: median 75–90% for liver (cross-check vs. GTEx liver samples)
- [ ] Early stopping catches ≥ 10% of samples (expected for SRA metadata quality)
- [ ] DESeq2 normalization completes once 100 passing samples are collected
- [ ] DESeq2 output contains ~60,000 gene IDs (all Ensembl genes, including zero-count ones)
- [ ] Albumin (ALB), APOB, CYP3A4 show high expression (liver-specific markers)
- [ ] Correlation of median normalized counts vs. GTEx v10 liver: Pearson r > 0.85

If correlation with GTEx liver is < 0.85, investigate:
- Wrong STAR parameters? Wrong GTF column?
- Wrong strand (try column 3 instead of column 2 in ReadsPerGene.out.tab)
- A significant fraction of single-cell data mislabeled as bulk in the sample

**This cross-validation step is critical and is not optional.** Processing 7,250 samples and producing an atlas that does not correlate with validated reference data is a failure mode that must be caught before full-scale production.

**Expected runtime**: ~4–5 hours with 10 workers.
**Expected cost**: < $25.

### 15.4 Phase 3: Spot Interruption Recovery Test

During Phase 2, manually terminate 2 workers mid-alignment:

```bash
aws ec2 terminate-instances --instance-ids i-xxxx i-yyyy
```

Verify:
- [ ] SQS messages become visible again after 12 hours OR heartbeat stop
- [ ] For demonstration: temporarily reduce visibility timeout to 5 minutes
- [ ] A new worker picks up the interrupted samples within 15 minutes
- [ ] DynamoDB shows the interrupted samples re-processed successfully
- [ ] No duplicate count files uploaded to S3 (DynamoDB dedup works)

### 15.5 Phase 4: Full Production Run (7,250 Samples, 20 Tissues)

Only after Phase 2 GTEx validation passes:

```bash
terraform apply -var="max_workers=100"
./scripts/populate-queue.sh --tissues-file tissues_list.txt --limit-per-tissue 400
```

Pre-run checklist:
- [ ] EC2 Spot vCPU quota for r7a.2xlarge raised to 1,600 vCPUs
- [ ] AWS Budget alert set at $200, $400, $600
- [ ] All 20 tissues queued (verify message count = ~8,000)
- [ ] NFS server running and index verified
- [ ] CloudWatch dashboard showing all metrics
- [ ] Team member on-call for first 6 hours

**Expected wall time**: ~22–26 hours with 50 workers (or ~11–13 hours with 100 workers).
**Expected total cost**: ~$406–$560.

---

## 16. Critical Risks Summary

### Scientific Risks (High Impact, Not Fully Mitigated by Architecture)

| Risk | Severity | Mitigation |
|---|---|---|
| Batch effects across labs dominate biological signal | High | Log study/lab metadata per sample; recommend ComBat-seq for downstream users; document in atlas metadata |
| DESeq2 not designed for cross-lab multi-tissue normalization | High | Use per-tissue normalization (not global); document scope limitation; consider additional CPM/TPM output |
| Tissues fail to reach 100 good-quality samples | Medium | Pre-check SRA availability per tissue during planning; define fallback protocol |
| STAR GTF omitted → wrong gene counts | Critical | Verified in Phase 0 and Phase 2 cross-validation |

### Technical Risks (Mitigated in This Plan)

| Risk | Mitigation |
|---|---|
| Cross-AZ NFS transfer costs $2,138 | Pin workers and NFS server to us-east-1a; enforced in Terraform |
| SQS visibility timeout too short (90 min) | Set to 12 hours + heartbeat renewal |
| Disk full on 30 GB files | 700 GB EBS instead of 550 GB |
| BAM file storage ($2,500/month) | `--outSAMtype None` |
| NCBI HTTPS throttling | SRA Toolkit configured for S3-direct download |
| NFS server SPOF | On-Demand (not Spot); CloudWatch alarm + auto-restart Lambda |
| EC2 Spot vCPU quota | Request quota increase to 1,600 vCPUs before run |
| STAR GTF omission (from SLURM script) | Corrected in index generation command |
| DESeq2 script incompatibility | Rewritten from scratch for STAR GeneCounts input |

---

## 17. Output Artifacts and Provenance

### 17.1 Final Outputs in S3

```
s3://atlas-results/
    counts/{tissue}/{sra_id}_counts.tab      # 7,250 files, ~1 MB each
    normalized/{tissue}/
        normalized_counts.tsv                # 20 tissue matrices
        normalization_metadata.json          # Sample count, versions, date

s3://atlas-logs/
    pipeline_summary.tsv                     # Per-sample: status, mapping_rate, runtime
    {sra_id}/pipeline.log                    # Per-sample full log
    {sra_id}/Log.final.out                   # STAR alignment metrics
```

### 17.2 Provenance Metadata (normalization_metadata.json)

```json
{
  "tissue": "liver tissues",
  "sample_count": 187,
  "normalized_at": "2026-03-19T12:34:56Z",
  "software_versions": {
    "star": "2.7.10b",
    "sra_toolkit": "3.1.0",
    "r": "4.3.2",
    "deseq2": "1.42.0",
    "bioconductor": "3.18"
  },
  "reference": {
    "genome": "Homo_sapiens.GRCh38.dna.toplevel",
    "ensembl_release": 111,
    "gtf": "Homo_sapiens.GRCh38.111.gtf"
  },
  "quality_thresholds": {
    "min_mapping_rate_pct": 30,
    "min_mapped_reads": 5000000,
    "early_stop_pct_reads_processed": 10
  },
  "sra_selection_criteria": {
    "organism": "Homo sapiens",
    "platform": "ILLUMINA",
    "library_layout": "PAIRED",
    "size_range_bytes": [200000000, 30000000000]
  }
}
```

This machine-readable provenance enables reproducibility and supports downstream batch correction workflows that need to know which samples came from which study.

---

## 18. Summary of Key Decisions and Critical Challenges

| Decision | Choice | Critical Challenge Addressed |
|---|---|---|
| Compute | r7a.2xlarge Spot | Best benchmark result; 8 physical AMD EPYC cores = no SMT overhead for STAR |
| Orchestration | SQS + EC2 AutoScaling | Validated in papers; low latency vs. AWS Batch; supports early stopping and custom init |
| SQS visibility timeout | 12 hours + heartbeat | 90 min (papers' recommendation) causes duplicate processing of 30 GB files |
| EBS | 700 GB GP3 | 550 GB has zero margin for worst-case FASTQ expansion (up to 17×) |
| BAM output | `--outSAMtype None` | Prevents $2,500/month unintended BAM storage; frees RAM and disk for alignment |
| Index | Ensembl Release 111 (29.5 GB) | 12× faster than Release 108 (85 GB) at <1% mapping rate cost |
| GTF in index build | `--sjdbGTFfile` included | SLURM script omits GTF → silent gene count errors |
| NFS placement | Same AZ as all workers | Cross-AZ NFS transfer costs $2,138 = more than total compute |
| NFS server purchasing | On-Demand (not Spot) | NFS server failure cascades to all workers |
| DESeq2 script | Written from scratch | SLURM reference uses Salmon (wrong) + contains syntax errors |
| STAR mode | `--quantMode GeneCounts` | SLURM reference uses STARsolo (single-cell) — wrong analysis mode |
| SRA download | S3-direct via `user-settings.mkfg` | Default HTTPS routing is 5–10× slower and throttled |
| Quality validation | GTEx cross-correlation in Phase 2 | Must validate before full run; 30% mapping rate alone insufficient |
| Batch effects | Documented; metadata logged | DESeq2 does not correct cross-lab batch effects; disclose to atlas users |
