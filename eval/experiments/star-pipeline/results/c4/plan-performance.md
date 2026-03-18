# Plan

## AWS-Based RNA-seq Pipeline for Human Transcriptomics Atlas — Performance-Focused Implementation Plan

**Scope:** 7,250 SRA files (~17 TB compressed) across 20 human tissue types
**Goal:** Uniformly processed, normalized gene expression matrices (DESeq2) per tissue
**Primary objective of this plan:** Maximize throughput, minimize wall-clock time, identify bottlenecks, and provide empirically-grounded cost estimates

---

## 1. System Architecture Overview

The pipeline is structured as a pull-based, worker-queue architecture on AWS, mirroring the production system validated in Kica et al. (ICCS 2025) on the identical 7,216-file dataset. All primary compute occurs in **us-east-1** — the same region as the NCBI-owned S3 bucket hosting the SRA files — eliminating intra-region data transfer fees for downloads.

### Core AWS services

| Service | Role |
|---|---|
| **EC2 AutoScaling Group** | Homogeneous pool of spot worker instances |
| **Amazon SQS** | Job queue of SRA accession IDs; decouples submission from execution |
| **Amazon S3** | Persistent storage for reference data, results, and logs |
| **Amazon DynamoDB** | Per-sample status tracking; prevents duplicate reprocessing |
| **Amazon CloudWatch** | Real-time metrics, CPU/memory dashboards, alarms |
| **EC2 (NFS server)** | Single dedicated instance exports the STAR genome index via NFS |
| **Terraform** | Idempotent infrastructure-as-code for repeatable deployment |

### Pipeline data flow (end-to-end)

```
NCBI SRA (S3, us-east-1)
        │  prefetch
        ▼
  [EBS: SRA file]
        │  fasterq-dump
        ▼
  [EBS: FASTQ files]  ←── STAR index (NFS mount, loaded to RAM)
        │  STAR --quantMode GeneCounts
        ▼
  [EBS: BAM + ReadsPerGene.out.tab]
        │  upload results
        ▼
  S3 (results bucket)
        │  (after tissue batch completes)
        ▼
  DESeq2 (R) normalization  →  S3: normalized TSV per tissue
```

Intermediate files (SRA, FASTQ, BAM) are kept only on local EBS and deleted after successful result upload. Only the count files and logs are persisted to S3.

---

## 2. Pipeline Orchestration

### 2.1 Queue population

Before workers launch, a lightweight **coordinator** (Lambda or a single EC2 t3.micro) performs:
1. Queries NCBI SRA metadata API (entrez) for each tissue type in `tissues_list.txt`, filtering: human origin, Illumina platform, paired-end, compressed size 200 MB–30 GB
2. Selects up to 400 SRA accession IDs per tissue (to yield 100–200 after quality filtering)
3. Writes IDs into SQS in batches of 10 (SQS batch send API)
4. Creates DynamoDB items with status `QUEUED` for each accession

**SQS configuration:**
- **Visibility timeout:** 90 minutes (generous upper bound for a single-file pipeline run, including initialization)
- **Message retention:** 14 days
- **Dead-letter queue (DLQ):** After 3 receive attempts (maxReceiveCount=3), messages routed to DLQ for manual inspection
- Queue type: Standard (at-least-once delivery; DynamoDB deduplication prevents double-processing)

### 2.2 Worker lifecycle

Each EC2 worker (AMI pre-baked with all software) runs the following loop on startup:

```
1. INITIALIZATION (once per instance)
   a. Mount NFS share from index server
   b. STAR reads index from NFS directly into RAM (~14 min for 50 concurrent workers)
   c. Signal CloudWatch: worker READY

2. PROCESSING LOOP (repeat until queue empty)
   a. SQS ReceiveMessage (long-poll, 20s)
   b. Check DynamoDB: if status != QUEUED → delete message, continue
   c. Update DynamoDB: status = IN_PROGRESS, worker_id, start_time
   d. prefetch <SRA_ID> --max-size 30g --output-directory /data/sra/
   e. fasterq-dump <SRA_ID> --split-files --threads 4 --outdir /data/fastq/
   f. STAR --runThreadN 8 --genomeDir /mnt/nfs/index \
           --readFilesIn R1.fastq R2.fastq \
           --quantMode GeneCounts \
           --outSAMtype BAM SortedByCoordinate \
           --outFileNamePrefix /data/star/<SRA_ID>/ \
           [early-stopping monitor in parallel]
   g. If mapping rate >= 30%:
        - Copy ReadsPerGene.out.tab + Log.final.out → S3
        - Update DynamoDB: status = COMPLETED, mapping_rate, end_time
      Else:
        - Update DynamoDB: status = FILTERED_LOW_QUALITY, mapping_rate
        - Log to CloudWatch
   h. Cleanup /data/{sra,fastq,star} for this sample
   i. SQS DeleteMessage

3. SHUTDOWN (when queue empty for >5 min or scale-in signal)
```

### 2.3 DESeq2 orchestration

DESeq2 normalization is a **per-tissue batch step** that runs only after sufficient good-quality samples have accumulated for a tissue. Two triggering strategies:

**Option A — Lambda trigger (recommended):** A DynamoDB Stream triggers a Lambda function on each COMPLETED update. Lambda counts completed samples per tissue; when a tissue reaches the target (e.g., 100 samples), it submits a DESeq2 job to AWS Batch or launches a dedicated EC2 instance. This allows tissues to be finalized incrementally without waiting for all 20 tissues to complete.

**Option B — Post-hoc trigger:** After the entire SQS queue is drained (AutoScaling scale-in event triggers CloudWatch alarm → SNS → Lambda), launch 20 parallel DESeq2 jobs in AWS Batch, one per tissue.

Option A is preferred because it overlaps normalization compute with ongoing alignment, and avoids a long tail where a few slow tissues delay the final output by hours.

### 2.4 Parallelism and scaling

- **Worker pool size:** 50 EC2 instances as validated in the large-scale experiment. This is not an architectural ceiling — it is the tested operational point. The SQS + AutoScaling pattern scales linearly to 100+ workers (see §10 for NFS ceiling).
- **AutoScaling policy:** Target tracking on SQS `ApproximateNumberOfMessagesVisible`. Target: 5 messages per instance (so 7,250 files → start with ~50 instances; scale down as queue drains).
- **Instance-level parallelism:** One SRA file processed at a time per instance. STAR uses all 8 vCPUs for a single alignment. Running two parallel alignments per instance would reduce per-job memory headroom below the required ~50 GB and halve STAR's thread count, degrading efficiency (see §3).

---

## 3. Resource Management and Instance Sizing

### 3.1 Recommended instance type: r7a.2xlarge

Based on benchmarking across current-generation 64 GiB RAM instances (Kica et al. ICCS 2025, Table 1):

| Instance | vCPU | Physical Cores | RAM (GiB) | On-demand $/h | STAR time (50 files) | Total cost |
|---|---|---|---|---|---|---|
| r6a.2xlarge | 8 | 4 | 64 | $0.4536 | 8.00 h | $3.63 |
| r6i.2xlarge | 8 | 4 | 64 | $0.5040 | 8.04 h | $4.05 |
| **r7a.2xlarge** | **8** | **8** | **64** | **$0.6086** | **5.48 h** | **$3.33** |
| r7i.2xlarge | 8 | 4 | 64 | $0.5292 | 7.66 h | $4.05 |

The **r7a.2xlarge** (AMD EPYC 9R14, 7th generation) is simultaneously the fastest and cheapest option because it provides 8 physical cores (no SMT sharing), which STAR exploits efficiently. At 16 threads, SMT-based instances (m6a, r6i) show only 72–84% efficiency; the r7a's 8 physical cores maintain high efficiency through the full alignment.

**Spot pricing:** r7a.2xlarge spot runs 50–60% below on-demand, approximately **$0.24–$0.30/h** in us-east-1, with relatively low interruption rates in the validated experiment (138 interruptions across 7,216 files = 1.9% of jobs).

**Why not larger instances?**
- r7a.4xlarge (16 vCPU, 128 GB): would require running two parallel STAR jobs to utilize CPU, halving memory headroom per job and complicating the worker logic
- Memory-optimized r7a.8xlarge: unnecessary; memory utilization was 45–55% on 64 GB instances in 93% of runs

### 3.2 Memory budget (per worker, r7a.2xlarge: 64 GiB)

| Component | Size |
|---|---|
| STAR genome index (GRCh38, Ensembl Release 111) | 29.5 GiB |
| STAR working memory during alignment | ~2–4 GiB |
| BAM sort memory (typical) | 1–2 GiB |
| BAM sort memory (outlier, worst case) | up to 20.5 GiB |
| OS + software overhead | ~2 GiB |
| **Safe headroom for typical files** | ~26 GiB remaining |
| **Minimum for worst-case BAM sort** | ~9 GiB margin (tight) |

For large files (>10 GB SRA), BAM sort memory spikes may exceed 64 GB. Mitigation: pass `--outBAMsortingBinsN 100` and `--limitBAMsortRAM 30000000000` to STAR to cap sort memory at 30 GB; STAR will spill to disk rather than OOM. This was the source of the 1% error rate in the production run.

**STAR thread count:** `--runThreadN 8` (matches physical core count; going beyond 8 on r7a.2xlarge degrades efficiency).

### 3.3 EBS configuration (per worker)

| Parameter | Value | Rationale |
|---|---|---|
| Volume size | 550 GiB | Accommodates SRA (up to 30 GB) + FASTQ (up to 17× = 510 GB for outliers) + BAM overhead |
| Volume type | GP3 | Predictable baseline performance |
| Throughput | 500 MiB/s | Required for large FASTQ files; fasterq-dump is I/O bound |
| IOPS | 3000 | GP3 baseline; sufficient per benchmarks |

**Disk lifecycle per sample:**
- Peak usage: SRA (up to 30 GB) + FASTQ pair (up to 210 GB for 30 GB SRA) + BAM (up to 100 GB for large samples) = up to ~340 GB simultaneously
- After upload of count file and log (< 5 MB), all intermediates are deleted
- Average sample uses ~20–40 GB peak disk (median SRA file is ~2.5 GB → FASTQ ~18 GB)

### 3.4 NFS index server

A single **c6in.xlarge** (4 vCPU, 8 GiB RAM, 12.5 Gbps network) exports the STAR index via NFS. The c6in family is network-optimized and provides sufficient bandwidth to distribute the 29.5 GiB index to 50 workers in approximately 14 minutes.

Workers mount the NFS share read-only and STAR `mmap`s the index directly from the mount — no local copy is required. This means workers can start processing immediately after loading the index, without waiting for a local copy operation.

### 3.5 STAR index build (one-time)

```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir /data/index_hg38 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 60000000000
```

- Uses Ensembl Release **111** toplevel FASTA (29.5 GiB index vs. 85 GiB for Release 108)
- One-time operation on an r7a.2xlarge with 180 GiB RAM headroom (`limitGenomeGenerateRAM` set accordingly)
- Index stored on S3 and pre-loaded onto the NFS server EBS volume before workers launch

**Critical:** Release 111 vs. 108 is not cosmetic — the 12× speedup and 3× memory reduction are the single largest non-parallelism optimization in the pipeline. Always use Release 111 (or later) toplevel.

---

## 4. STAR Index Distribution

### 4.1 NFS-based approach (current, recommended)

**Setup:**
1. Build index once, store in S3 (`s3://atlas-reference/star-index-r111/`)
2. On pipeline launch, Terraform provisions the c6in.xlarge NFS server
3. Instance startup script downloads index from S3 to a 100 GiB EBS gp3 volume
4. Exports `/data/star-index` via NFS: `/etc/exports` with `*(ro,sync,no_subtree_check,no_root_squash)`
5. All workers mount at `/mnt/nfs/star-index` via `/etc/fstab` on boot

**Performance characteristics:**
- Load time: 14 minutes for 50 concurrent workers to pull 29.5 GiB each (total: 50 × 29.5 GiB = 1,475 GiB transferred at 12.5 Gbps = ~950 seconds ≈ 16 min; empirically observed: 14 min)
- Cross-AZ transfer cost: $0.01/GB × 29.5 GiB × 50 workers = **$14.75** (one-time per run)
- If all workers are in the same AZ as the NFS server (achievable with AutoScaling zone specification), cross-AZ cost is **$0**

**Optimization: pin all resources to one AZ** (e.g., us-east-1a). This eliminates cross-AZ data transfer fees entirely. The spot availability risk of single-AZ is mitigated by r7a's broad spot pool. In the validated experiment, cross-AZ costs were ~$0.30/worker.

### 4.2 Alternative: Amazon EFS (simpler, higher cost)

Amazon EFS (General Purpose, Bursting) can replace the NFS server:
- No instance to manage
- Automatic scaling
- Baseline throughput: 1 MiB/s per GiB; with 29.5 GiB index, burst credits needed at start
- Cost: ~$0.30/GB-month; storing 29.5 GiB for 1 day = $0.09 — negligible
- EFS throughput limit at burst: 300 MiB/s shared among all workers → at 50 workers simultaneously loading 29.5 GiB, initialization becomes a bottleneck (~25 min vs. 14 min for NFS)
- **Verdict:** EFS is acceptable for <20 workers or where operational simplicity is preferred; NFS is faster at full scale

### 4.3 Future: Amazon S3 Express One Zone

S3 Express One Zone (available since 2023) supports >1 million requests/second and single-digit millisecond latency. Workers could load the index from S3 Express directly into RAM without an NFS intermediary, eliminating the dedicated index server. This is the highest-potential future optimization but requires STAR to be modified to read its index lazily from object storage (not currently supported).

---

## 5. Data Flow and Storage Lifecycle

### 5.1 Stage 1: Download and convert

```bash
# Step 1: prefetch (downloads SRA file from NCBI S3, no egress charge)
prefetch ${SRA_ID} --max-size 30g --output-directory /data/sra/

# Step 2: fasterq-dump (converts SRA → paired FASTQ)
fasterq-dump /data/sra/${SRA_ID}/${SRA_ID}.sra \
    --split-files \
    --threads 4 \
    --outdir /data/fastq/ \
    --temp /data/fastq/tmp/
```

**Note on fasterq-dump threads:** 4 threads is optimal for fasterq-dump — it is primarily I/O bound, not CPU bound. Using all 8 threads does not improve throughput and wastes CPU that could be used for other tasks.

**FASTQ expansion ratio:** FASTQ files are on average 7.5× the size of the compressed SRA file; outliers reach 17×. A 30 GB SRA file can produce up to 510 GB of FASTQ. The 550 GB EBS volume accommodates this.

**Decompression:** FASTQ files output by fasterq-dump are uncompressed. STAR can read gzip-compressed FASTQ (`--readFilesCommand zcat`) but the I/O overhead is typically not worth the storage savings on ephemeral EBS.

### 5.2 Stage 2: Alignment

```bash
STAR \
  --runThreadN 8 \
  --genomeDir /mnt/nfs/star-index \
  --readFilesIn /data/fastq/${SRA_ID}_2.fastq /data/fastq/${SRA_ID}_1.fastq \
  --quantMode GeneCounts \
  --outSAMtype BAM SortedByCoordinate \
  --outFileNamePrefix /data/star/${SRA_ID}/ \
  --outBAMsortingBinsN 100 \
  --limitBAMsortRAM 30000000000 \
  --outSAMattributes NH HI AS NM \
  --runRNGseed 12345
```

**Note on read order:** The SLURM script (`star.slurm`) places R2 before R1. This may be sample-specific. For standard Illumina paired-end RNA-seq, R1 is typically the forward read; verify with a test sample and inspect the Log.final.out for strand-specificity metrics.

**Output files used:**
- `${SRA_ID}/ReadsPerGene.out.tab` → input to DESeq2 (gene-level counts)
- `${SRA_ID}/Log.final.out` → alignment summary (mapping rate, number of reads)
- `${SRA_ID}/Log.progress.out` → real-time mapping rate for early stopping

**Files not persisted to S3:**
- `Aligned.sortedByCoord.out.bam` — large; deleted after count file confirmed
- FASTQ files — deleted after STAR completes

### 5.3 Stage 3: Upload and cleanup

```bash
# Upload results
aws s3 cp /data/star/${SRA_ID}/ReadsPerGene.out.tab \
    s3://atlas-results/counts/${TISSUE}/${SRA_ID}.ReadsPerGene.out.tab
aws s3 cp /data/star/${SRA_ID}/Log.final.out \
    s3://atlas-results/logs/${TISSUE}/${SRA_ID}.Log.final.out

# Record in DynamoDB
aws dynamodb update-item \
    --table-name atlas-samples \
    --key "{\"sra_id\": {\"S\": \"${SRA_ID}\"}}" \
    --update-expression "SET #s = :completed, mapping_rate = :rate, end_time = :ts" \
    ...

# Cleanup local storage
rm -rf /data/sra/${SRA_ID} /data/fastq/${SRA_ID}* /data/star/${SRA_ID}
```

### 5.4 Stage 4: DESeq2 normalization

DESeq2 runs per tissue type on a dedicated instance (m5.4xlarge, 16 vCPU, 64 GiB RAM) after sufficient samples are collected:

```r
library(DESeq2)

# Collect all count files for tissue from S3
count_files <- list.files("counts/liver_tissues/",
                           pattern = "*.ReadsPerGene.out.tab",
                           full.names = TRUE)

# Import STAR GeneCounts (column 2: unstranded counts)
counts <- lapply(count_files, function(f) {
  d <- read.table(f, skip=4, col.names=c("gene","unstranded","sense","antisense"))
  setNames(d$unstranded, d$gene)
})
count_matrix <- do.call(cbind, counts)

# DESeq2 size factor estimation and normalization
dds <- DESeqDataSetFromMatrix(count_matrix,
                               colData=data.frame(sample=colnames(count_matrix)),
                               design=~1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized=TRUE)

# Export
write.table(normalized_counts,
            file=paste0(tissue, "_normalized_counts.tsv"),
            sep="\t", quote=FALSE, col.names=NA)
```

**Memory for DESeq2:** With 200 samples × 60,000 genes (GRCh38 including non-coding) × 4 bytes = ~48 MB. The m5.4xlarge (64 GB RAM) is vastly over-provisioned; an m5.xlarge (16 GB) would suffice. However, m5.4xlarge provides faster parallelism for the variance estimation step and runs each tissue in ~5–10 minutes.

---

## 6. Error Handling

### 6.1 Download failures (prefetch)

| Failure type | Detection | Response |
|---|---|---|
| Network timeout | Non-zero exit code | Retry up to 3× with exponential backoff (30s, 60s, 120s) |
| SRA file not found (false positive metadata) | Exit code 3 / stderr "No data" | Mark DynamoDB status=SKIPPED_NOT_FOUND; do not retry |
| Disk full | Exit code + df check | Alert via CloudWatch; abort sample; resize EBS or skip |
| Spot interruption during download | Instance termination signal (2-min warning) | SQS visibility timeout expires; message becomes visible again; new worker picks it up |

### 6.2 fasterq-dump failures

| Failure type | Detection | Response |
|---|---|---|
| Corrupt SRA file | Non-zero exit code | Delete local SRA, re-prefetch once, retry fasterq-dump once |
| Non-human data / wrong library type | STAR produces 0 mapped reads | Handled at alignment quality filter stage |
| Disk space exhaustion | Exit code, df check | Clean up; mark SKIPPED_DISK_FULL; return message to queue |

### 6.3 STAR alignment failures

| Failure type | Detection | Response |
|---|---|---|
| OOM during BAM sort | STAR error in Log.out: "EXITING: FATAL INPUT ERROR" | Retry with `--limitBAMsortRAM 30000000000 --outBAMsortingBinsN 200` |
| Non-human sample | Mapping rate < 5% immediately | Early stopping terminates; mark FILTERED_NON_HUMAN |
| Corrupt FASTQ | STAR error parsing reads | Mark FAILED_CORRUPT; skip |
| Index not loaded | NFS mount check fails | Re-mount; wait; retry alignment |

**OOM handling detail:** BAM sorting is the primary source of the 1% error rate observed in production. The `--limitBAMsortRAM` flag prevents OOM by directing STAR to use disk-based sort when the limit is approached. Setting it to 30 GB leaves ~30 GB for the index and other overhead. For the rare large file (>15 GB SRA), this may slow sorting significantly.

### 6.4 Spot instance interruption

AWS provides a **2-minute warning** before spot termination. Workers should:
1. On receiving SIGTERM (spot interruption notice via instance metadata): stop current STAR process
2. Do **not** delete the SQS message (visibility timeout will expire in 90 min, making it visible again)
3. Update DynamoDB: status=INTERRUPTED
4. The AutoScaling group launches a replacement instance that picks up the message

Since mean processing time per file is ~8 minutes, and interruptions cause a full restart of that file (no checkpointing is practical with STAR), the cost per interruption is one file-worth of wasted compute. At 138 interruptions / 7,216 files = 1.9% interruption rate observed in production, and 50% compute savings from spot pricing, spot remains strongly cost-effective.

### 6.5 Dead-letter queue (DLQ)

After 3 failed receive attempts (implying 3 instance failures or timeouts on the same message), the SRA ID moves to the DLQ. A daily Lambda function scans the DLQ and emails a report listing failed accessions for manual review. Common causes: files >30 GB (outside size filter), non-human false positives, AWS service outages.

### 6.6 Resume capability

DynamoDB's status field enables safe resume. If the pipeline is stopped and restarted:
1. Re-populate SQS from DynamoDB, sending only records with status=QUEUED or status=INTERRUPTED
2. Records with status=COMPLETED are skipped
3. No reprocessing of successfully completed files

---

## 7. Quality Filtering

### 7.1 Early stopping during STAR alignment

The most impactful per-sample optimization. STAR writes real-time mapping rate to `Log.progress.out` approximately every 1 million reads. A monitoring process runs in parallel with STAR:

```bash
# Monitor STAR progress in parallel
(
  sleep 120  # Allow STAR to process initial reads
  while kill -0 $STAR_PID 2>/dev/null; do
    if [ -f /data/star/${SRA_ID}/Log.progress.out ]; then
      # Extract current mapping rate from progress log
      RATE=$(grep "Mapped" /data/star/${SRA_ID}/Log.progress.out | \
             tail -1 | awk '{print $NF}' | tr -d '%')
      SPOTS=$(grep "Number of input reads" /data/star/${SRA_ID}/Log.progress.out | \
              tail -1 | awk '{print $NF}')

      # Only evaluate after 10% of reads processed
      if [ -n "$SPOTS" ] && [ "$SPOTS" -gt "$((TOTAL_READS / 10))" ]; then
        if (( $(echo "$RATE < 30" | bc -l) )); then
          echo "Early stopping: mapping rate ${RATE}% after ${SPOTS} reads"
          kill -TERM $STAR_PID
          STATUS="FILTERED_LOW_QUALITY"
          break
        fi
      fi
    fi
    sleep 30
  done
) &
MONITOR_PID=$!
```

**Threshold:** 30% mapping rate (validated for Transcriptomics Atlas use case)
**Evaluation point:** After 10% of input reads processed
**Effect:** 23% reduction in total STAR runtime (saves ~254 h of the 1,102.5 node-hours at full scale)
**Identified cause of low mapping:** Primarily single-cell sequencing data (different library structure) or non-human false positives that pass the metadata filter

**Adjustable threshold:** The 30% threshold is appropriate for standard bulk RNA-seq. For specific downstream uses (novel transcript discovery), lower thresholds may be acceptable. For immunology studies requiring high-quality read assignment, higher thresholds (e.g., 60%) may be warranted.

### 7.2 Pre-alignment filtering opportunities

**Metadata-based filtering (before download):**
- Filter out SRA records flagged as "single cell" in the library strategy metadata field — these will produce low mapping rates against a bulk reference
- This alone could eliminate a significant fraction of false positives without downloading them
- Requires parsing the `library_strategy` and `library_source` fields from NCBI SRA metadata XML

**Post-fasterq-dump checks (optional):**
- Verify that two FASTQ files exist and are non-empty (paired-end check)
- Check read length consistency; extremely short reads (<50 bp) are poor input for STAR's default parameters
- These checks add minimal overhead (<1 second)

### 7.3 Tissue-level quality gates

After all samples for a tissue are processed:
1. Count samples with mapping_rate >= 30%
2. If count >= 100: proceed to DESeq2
3. If count < 100: flag tissue for manual review; optionally expand the candidate pool (re-query SRA for additional samples)

This gate prevents DESeq2 from running on under-represented tissues where normalization would be unreliable.

### 7.4 Per-sample QC recording

All quality metrics stored in DynamoDB:

```
atlas-samples table schema:
  sra_id (PK)
  tissue
  status: QUEUED | IN_PROGRESS | COMPLETED | FILTERED_LOW_QUALITY |
           SKIPPED_NOT_FOUND | FAILED_CORRUPT | INTERRUPTED
  mapping_rate (float)
  total_reads (int)
  uniquely_mapped_reads (int)
  worker_id
  start_time
  end_time
  sra_file_size_gb
  fastq_size_gb
```

This data enables post-hoc analysis: mapping rate distributions per tissue, correlation of mapping rate with SRA file size, interruption rate per instance type.

---

## 8. Cost Estimation

### 8.1 Empirical baseline (from Kica et al. ICCS 2025, large-scale experiment)

The paper reports processing 7,216 SRA files (2.5 GB avg, 17.9 TB total) with:
- 50 r7a.2xlarge spot instances, us-east-1
- 1,102.5 total node-hours
- **Total cost: $477**
  - Compute: 70% = **$334**
  - Storage: 18.5% = **$88**
  - Data transfer: 11.5% = **$55**
- Cost per FASTQ file: **$0.066**
- Spot instances reduced compute cost by ~50% vs. on-demand

Wall clock time: 1,102.5 node-hours / 50 instances ≈ **22 hours** for the full 7,216-file dataset.

### 8.2 Component-level breakdown (estimated for 7,250 files)

**Compute (EC2 Spot r7a.2xlarge):**
- Spot price: ~$0.25/h (conservative estimate; 50-60% below $0.6086 on-demand)
- 50 instances × 22 hours = 1,100 instance-hours
- Compute cost: 1,100 × $0.25 = **$275**
- Index server (c6in.xlarge on-demand ~$0.216/h × 24h): **$5**

**Storage (EBS GP3):**
- 50 workers × 550 GiB × 22/720 month × $0.08/GiB-month = **$67**
- Index server EBS (100 GiB × 1 day): $0.27 ≈ **$0**
- S3 results storage (~10 GB count files + logs × $0.023/GB-month): **< $1/month**

**Data transfer:**
- NFS cross-AZ (if unavoidable): 50 workers × 29.5 GiB × $0.01/GB ≈ **$15**
  (eliminable by pinning all resources to one AZ → $0)
- S3 upload (results, < 10 GB total): **$0** (free within same region)
- NCBI SRA download: **$0** (NCBI data on AWS in same region, no egress)

**DESeq2 compute:**
- 20 tissues × 1 m5.xlarge instance × 30 min × $0.192/h = **< $2**

**AWS managed services (SQS, DynamoDB, CloudWatch):**
- SQS: 7,250 messages × ~10 receives/message = 72,500 requests × $0.40/million = **< $0.05**
- DynamoDB: ~7,250 items, minimal reads/writes: **< $1**
- CloudWatch metrics + logs: **~$5**

**Total estimated cost: $370–$480**

The measured $477 in the paper includes all of the above. The $370 estimate assumes single-AZ deployment (eliminating cross-AZ transfer costs) and slightly more aggressive spot pricing.

### 8.3 On-demand alternative

If spot unavailability is a concern (e.g., time-critical deadline):
- On-demand r7a.2xlarge: $0.6086/h
- 50 instances × 22h = $670 compute alone
- Total: ~$800–$900

Spot is strongly recommended; the 1.9% interruption rate adds <1 hour to wall-clock time.

### 8.4 Scaling cost with worker count

| Workers | Wall clock | Spot compute | Total (estimated) |
|---|---|---|---|
| 10 | ~110 h | ~$275 | ~$430 |
| 25 | ~44 h | ~$275 | ~$430 |
| 50 | ~22 h | ~$275 | ~$430 |
| 100 | ~11 h | ~$275 | ~$460* |

*100 workers requires a more capable NFS server; slight cost increase. Compute cost stays nearly constant (same total node-hours); wall clock halves. The pipeline is **cost-neutral** to scaling up workers — the only incentive to run more workers is shorter wall-clock time.

---

## 9. Testing Approach

### 9.1 Phase 0: Single-sample smoke test (Day 1)

**Goal:** Verify the end-to-end pipeline works on one sample.
**Configuration:** 1 r7a.2xlarge on-demand instance, no AutoScaling
**Input:** 1 SRA ID from a tissue with known good mapping rates (e.g., liver, expected 70%+ mapping)
**Expected duration:** ~30–45 min (including index load)
**Success criteria:**
- `ReadsPerGene.out.tab` generated with >20,000 non-zero gene entries
- Mapping rate > 60%
- Log.final.out shows "Uniquely mapped reads %" > 60%
- File uploaded to S3, DynamoDB status = COMPLETED

### 9.2 Phase 1: Per-tissue mini-batch (Week 1)

**Goal:** Validate tissue coverage and identify tissue-specific failure modes.
**Configuration:** 5 r7a.2xlarge spot instances
**Input:** 10 SRA IDs per tissue × 20 tissues = 200 files
**Expected duration:** ~4–6 hours
**Success criteria:**
- At least 7/10 files per tissue achieve mapping rate > 30%
- Early stopping triggers on at least 1 file (validates the monitor works)
- Spot interruption recovery demonstrated on at least 1 file
- Per-tissue mapping rate distribution matches expected values (liver/kidney: >70%, lymphocytes: variable)

### 9.3 Phase 2: Medium-scale validation (Week 1–2)

**Goal:** Reproduce the published 50-file benchmark to validate instance configuration.
**Configuration:** 10 r7a.2xlarge spot instances
**Input:** 50 SRA files (mix of tissue types, representative size distribution)
**Expected duration:** ~8–12 hours
**Success criteria:**
- STAR execution time comparable to published 5.48h/worker figure
- CPU utilization 75–80% during alignment (validates core affinity)
- Memory usage 45–55% (validates 64 GB is right-sized)
- No OOM errors (validates `--limitBAMsortRAM` flag)

### 9.4 Phase 3: Full-scale validation (Week 2–3)

**Goal:** Process 3 tissues end-to-end including DESeq2.
**Configuration:** 50 r7a.2xlarge spot instances (full production configuration)
**Input:** Up to 400 SRA IDs per tissue for 3 tissues (~1,200 files)
**Expected duration:** ~5–6 hours
**Success criteria:**
- 100–200 good-quality samples per tissue after filtering
- DESeq2 completes without error
- Normalized count matrix TSV exported to S3
- Size factors distribution reasonable (median ~1.0, no extreme outliers >5)

### 9.5 Full run (Week 3+)

Process all 20 tissues. With Phase 3 validated, scale directly to full configuration.

### 9.6 Validation of output quality

After DESeq2 normalization:
- **Housekeeping gene check:** ACTB, GAPDH, B2M should show low variance and medium-high expression across all samples within a tissue
- **Known tissue markers:** ALB (liver), TTN (heart muscle), PTPRC (lymphocytes) should show high tissue-specific expression
- **PCA plot:** Samples from the same tissue should cluster; no extreme outliers
- **Size factor distribution:** Should span 0.3–3.0; values outside this range suggest normalization failure

---

## 10. Performance Analysis: Bottlenecks, Resource Utilization, and Scalability Ceilings

### 10.1 Observed resource utilization (large-scale experiment, Kica et al. 2025)

| Metric | Value | Implication |
|---|---|---|
| Average CPU utilization (pipeline-wide) | 58% | Non-STAR steps (prefetch, fasterq-dump) are I/O bound, not CPU bound |
| Average CPU utilization (STAR only) | 78% | Near-optimal for 8 physical cores |
| Memory utilization (45–55%) | 93% of runtime | 64 GB is right-sized for typical files |
| Memory > 60% | 1.7% of runtime | Caused by large-file BAM sorting; manageable |
| STAR fraction of total workload time | 71% | Download/convert is 29% — significant but not dominant |
| Error rate | 1% | Primarily OOM during BAM sort on large files |
| Effective throughput | ~330 files/hour (50 workers) | 7,216 files / 22h ≈ 328 files/h |

### 10.2 Bottleneck analysis

**Bottleneck 1: STAR index initialization (8.3 min for 50 workers)**
All workers load the 29.5 GiB index simultaneously at startup. This causes a 8–14 minute "cold start" period where no useful work is done. Mitigation:
- Pre-warm workers 15 minutes before queue is populated
- Use a rolling start (stagger instance launches by 30 seconds) to spread NFS load
- Alternatively, use EFS or S3 Express for lazy loading

**Bottleneck 2: BAM sort memory spikes**
1% of files (primarily large single-cell datasets that passed early stopping) cause OOM during BAM sort. Mitigation: `--limitBAMsortRAM 30000000000 --outBAMsortingBinsN 200` forces disk spilling. Trade-off: slower for these files but prevents failures.

**Bottleneck 3: fasterq-dump I/O throughput**
fasterq-dump is the primary I/O bottleneck. It generates uncompressed FASTQ at 300–500 MB/s on GP3. For large SRA files (>10 GB), this step can take 30–60 minutes. The GP3 volume configured at 500 MiB/s throughput is at the GP3 baseline limit. EBS io2 would provide higher throughput but at 4× the cost.

**Missing benchmark:** No published measurement of fasterq-dump throughput vs. SRA file size on r7a.2xlarge with GP3. The 24–31% of total time attributed to "non-STAR steps" includes both download and conversion but doesn't isolate fasterq-dump. This should be profiled in Phase 1 testing.

**Bottleneck 4: NFS saturation above 50 workers**
The c6in.xlarge NFS server has 12.5 Gbps network bandwidth. At 50 workers loading simultaneously: 50 × 29.5 GiB / 14 min = 1.76 GiB/s = 14 Gbps. This is at the limit of the c6in.xlarge's bandwidth. Scaling beyond 50 workers requires either:
- c6in.2xlarge or c6in.4xlarge NFS server (25 Gbps or 50 Gbps network)
- Amazon EFS with provisioned throughput
- Staggered worker start (solves peak load but extends total initialization time)

**Scalability ceiling: NFS server is the primary horizontal scaling limit.** Up to 50 simultaneous workers: proven. 51–100 workers: requires NFS server upgrade. Beyond 100: consider EFS or S3 Express.

**Bottleneck 5: Spot instance availability**
In the large-scale experiment, spot availability fluctuations caused the active instance count to dip below 50 at several points (visible in Fig. 9). The r7a.2xlarge was selected partly for its spot availability, but highly parallel workloads competing for the same instance type can cause pool exhaustion. Mitigation:
- Specify 2–3 instance types in the AutoScaling group (r7a.2xlarge, r6a.2xlarge, r7i.2xlarge) with a weighted capacity policy
- The capacity-optimized allocation strategy maximizes spot availability at slight cost increase

**Bottleneck 6: DESeq2 normalization (potential)**
DESeq2 must hold all samples for a tissue in memory simultaneously. With 200 samples × 60,000 genes = ~12 million matrix entries. At 8 bytes per double: ~96 MB. This is trivial. However, if sample counts increase significantly (e.g., 1,000 samples per tissue), memory requirements remain modest. DESeq2 is **not** a bottleneck for this workload.

### 10.3 Scalability ceilings

| Component | Current limit | Ceiling | Mitigation if exceeded |
|---|---|---|---|
| NFS server (c6in.xlarge) | 50 workers | ~60 workers | Upgrade to c6in.2xlarge (25 Gbps) |
| SQS queue | 7,250 messages | 120,000 messages/s throughput | No practical ceiling for this workload |
| EC2 spot pool (r7a.2xlarge) | 50 instances | Depends on AZ | Multi-instance-type launch template |
| EBS throughput (GP3, 500 MiB/s) | 1 file/instance | 500 MiB/s per volume | GP3 allows provisioned throughput up to 1,000 MiB/s at higher cost |
| S3 upload (results) | ~10 GB total | No practical ceiling | N/A |
| DynamoDB | 7,250 items | Scales to billions | N/A |

### 10.4 Time behavior under expected and peak loads

**Expected load (50 workers, 7,250 files, median 2.5 GB SRA):**
- Initialization: 14–15 min (index load)
- Processing: ~22 h at full concurrency (7,216 / 50 / rate)
- Tail: last 50 files processed sequentially as workers drain; tail adds <30 min
- Total wall clock: **~23–24 hours**

**Peak load (worker surge to 100 at start):**
- NFS bandwidth saturated; initialization extends to ~25–30 min
- 100 workers process 7,250 files in ~11 hours
- Cost is essentially unchanged (same total compute)

**Small file tail effect:** ~3% of files are < 200 MB (very fast, <2 min each). These are processed rapidly; workers will be idle at the end as the queue drains. AutoScaling should be configured to scale down when queue depth < 2 × number of workers to avoid paying for idle instances.

### 10.5 Missing benchmarks

The following measurements are not available from published papers and should be collected during Phase 1–2 testing:

1. **fasterq-dump throughput vs. file size:** Critical for understanding whether large files (>10 GB SRA) are primarily bottlenecked on conversion or alignment
2. **Per-tissue early stopping rate:** The published 23% total time saving is aggregate; knowing which tissues have high false-positive rates (expected: lymphocytes, neutrophils due to single-cell data contamination) enables tissue-specific queue prioritization
3. **NFS concurrent load behavior at 100 workers:** The c6in.xlarge ceiling is theoretical; empirical testing with 100 workers would confirm or refute the 50-worker ceiling
4. **DESeq2 size factor stability:** With 100 vs. 200 samples per tissue, do size factors converge? This determines the minimum viable sample count for reliable normalization
5. **prefetch download rate from NCBI S3:** Since NCBI data is in us-east-1 and workers are in us-east-1, download should be at full network speed. However, NCBI may rate-limit concurrent connections per IP. With 50 workers simultaneously downloading, the observed throughput per worker should be measured
6. **Spot price volatility over 22 hours:** The experiment was run at a specific time; spot prices and availability vary. Measuring the actual spot discount realized vs. the estimated 50% would refine the cost model

### 10.6 Identified areas for improvement (from paper's future work section)

1. **Double-queue architecture:** Separate SQS queues for files < 10 GB and files ≥ 10 GB. Smaller files can use smaller instances (r6a.xlarge, 32 GB RAM) if the index is pre-loaded; this reduces per-file cost by ~40% for the 97% of files that are < 10 GB. Requires STAR index to be resident in RAM already when the job starts.

2. **Metadata-based single-cell filtering:** Adding `library_strategy != "OTHER" AND library_strategy NOT LIKE "%single cell%"` to the initial SRA metadata query could eliminate the primary early-stopping trigger at zero download cost. Estimated saving: reduce the 23% STAR time saved by early stopping by ~50% (those files wouldn't be downloaded at all).

3. **EFS or S3 Express for index distribution:** Eliminates the NFS server operational overhead and cross-AZ transfer costs, and removes the 50-worker NFS ceiling. S3 Express is particularly promising given its high request throughput.

4. **Streaming alignment (future):** Pipe fasterq-dump stdout directly to STAR stdin, eliminating FASTQ disk writes. STAR supports `--readFilesIn <(fasterq-dump ...)`. This would reduce disk I/O by ~7.5× for the FASTQ stage. Requires careful testing for correctness with paired-end data.

---

## 11. Infrastructure-as-Code Summary

### 11.1 Terraform resources

```hcl
# Core infrastructure
- aws_sqs_queue (main + DLQ)
- aws_dynamodb_table (atlas-samples)
- aws_s3_bucket (atlas-results, atlas-reference)
- aws_iam_role (worker role: S3 read/write, SQS, DynamoDB, CloudWatch)

# Compute
- aws_ami (custom AMI with STAR 2.7.10b, SRA Toolkit, R/DESeq2)
- aws_launch_template (r7a.2xlarge, spot, 550 GB GP3 EBS, user_data)
- aws_autoscaling_group (min=0, max=100, target capacity=50)
- aws_autoscaling_policy (target tracking: SQS messages/instance = 5)
- aws_instance (NFS server: c6in.xlarge, 100 GB GP3)

# Monitoring
- aws_cloudwatch_dashboard (CPU, memory via CloudWatch Agent, SQS depth)
- aws_cloudwatch_metric_alarm (queue depth = 0 → scale down)
- aws_sns_topic + subscription (DLQ alerts)
```

### 11.2 AMI contents

The custom AMI pre-installs all software to eliminate per-instance setup time:
- STAR 2.7.10b (from source, optimized build)
- SRA Toolkit 3.0+ (prefetch, fasterq-dump)
- R 4.x + DESeq2 + BiocManager
- AWS CLI v2
- CloudWatch Agent (for memory/disk metrics not in default EC2 metrics)
- nfs-utils (for NFS mount)
- Python 3 + boto3 (for DynamoDB/SQS interaction in worker script)

AMI build time: ~20 minutes. Build once, reuse across all runs. Store in ECR or as AMI snapshot.

---

## 12. Summary and Recommendations

### Recommended configuration

| Parameter | Value | Source |
|---|---|---|
| Instance type | r7a.2xlarge (spot) | Kica et al. 2025, Table 1 |
| Workers | 50 | Validated at scale; NFS ceiling at ~60 |
| STAR threads | 8 | Matches physical cores; >8 degrades efficiency |
| STAR index | Ensembl Release 111 toplevel | 12× faster than Release 108 |
| EBS per worker | 550 GB GP3, 500 MiB/s, 3000 IOPS | Empirically sized for worst-case files |
| Early stopping threshold | 30% mapping rate after 10% reads | Saves 23% STAR runtime |
| Index distribution | NFS (c6in.xlarge) | 14 min init for 50 workers |
| Queue | SQS Standard + DLQ (3 retries) | Industry standard; free tier covers this workload |
| Metadata | DynamoDB | Prevents reprocessing; enables resume |
| Infrastructure | Terraform | Reproducible, version-controlled |

### Expected outcomes at full scale

- **Wall clock time:** ~22–24 hours for 7,250 files
- **Total cost:** $370–$480 (spot) or $800–$900 (on-demand)
- **Cost per file:** ~$0.065–$0.066
- **Expected yield:** ~80–90% of input files produce usable count data (10–20% filtered by early stopping or errors)
- **Output:** 20 normalized TSV matrices in S3, plus per-sample logs in DynamoDB and S3

### Key performance risks and mitigations

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| Spot unavailability for r7a.2xlarge | Medium | +4h wall clock | Multi-type launch template |
| NFS saturation at scale-up | Low | Init time doubles | c6in.2xlarge upgrade |
| BAM sort OOM on large files | Low (1%) | File retry | `--limitBAMsortRAM 30000000000` |
| Tissue under-representation (<100 good samples) | Low-Medium | Re-query SRA | Oversampling buffer (400 candidates per tissue) |
| Single-AZ spot pool exhaustion | Low | Fall back to multi-AZ | Accept cross-AZ NFS transfer cost |
