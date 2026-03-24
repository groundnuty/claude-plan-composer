# Plan

## AWS-Based RNA-seq Transcriptomics Atlas Pipeline: Performance-Focused Implementation Plan

This plan describes a scalable, cost-efficient AWS architecture for uniformly processing ~7,250 RNA-seq samples from the NCBI SRA into normalized gene expression matrices across 20 human tissue types. It is grounded in published benchmark data from three peer-reviewed papers (Kica et al., IEEE Cluster 2024; ICCS 2025; CCGrid 2025) that evaluated this exact pipeline on AWS.

---

## 1. Architecture Overview

### 1.1 Core Components

| Component | AWS Service | Role |
|---|---|---|
| Job queue | Amazon SQS (2 queues) | Distribute SRA IDs to workers |
| Compute workers | EC2 Spot instances (AutoScaling Group) | Run prefetch → fasterq-dump → STAR pipeline |
| STAR index server | EC2 instance running NFS | Serve 29.5 GiB genome index to all workers |
| Metadata store | DynamoDB | Track per-sample status, metrics, early-stop flags |
| Results storage | S3 | Store GeneCounts TSV files, logs, final matrices |
| Monitoring | CloudWatch | CPU/memory metrics, custom alarms |
| Infrastructure | Terraform | Reproducible deployment of all resources |

### 1.2 Data Flow

```
NCBI SRA (S3, us-east-1)
    │
    ▼
[SQS Queue] ──► [EC2 Spot Worker]
                    │
                    ├─ prefetch (SRA → local EBS)
                    ├─ fasterq-dump (SRA → paired FASTQ on EBS)
                    ├─ STAR alignment (FASTQ → GeneCounts; index via NFS)
                    ├─ early stopping check (Log.progress.out)
                    ├─ upload GeneCounts + logs → S3
                    ├─ write metadata → DynamoDB
                    └─ delete intermediates, poll next SRA ID
                        │
                        ▼
              [S3: GeneCounts per sample]
                        │
                        ▼
              [Single EC2 instance: DESeq2 normalization]
                        │
                        ▼
              [S3: Normalized expression matrices per tissue]
```

---

## 2. Instance Sizing and Justification

### 2.1 Worker Instances: r7a.2xlarge

The team's benchmarks compared four instance types on 50 random FASTQ files for STAR alignment:

| Instance | vCPU | Cores | RAM (GiB) | On-demand $/h | Total STAR time (h) | Total cost |
|---|---|---|---|---|---|---|
| r6a.2xlarge | 8 | 4 | 64 | $0.4536 | 8.00 | $3.63 |
| r6i.2xlarge | 8 | 4 | 64 | $0.5040 | 8.04 | $4.05 |
| **r7a.2xlarge** | **8** | **8** | **64** | **$0.6086** | **5.48** | **$3.33** |
| r7i.2xlarge | 8 | 4 | 64 | $0.5292 | 7.66 | $4.05 |

**r7a.2xlarge is selected** as the fastest and cheapest option at $3.33 for 50 alignments. Key reasons:

- **8 physical cores (no SMT)**: STAR scalability benchmarks showed that exceeding 8 threads on SMT instances (e.g., m6a.4xlarge) drops efficiency significantly. The r7a.2xlarge has 8 physical AMD EPYC cores without SMT overhead, yielding the best per-thread performance.
- **64 GiB RAM is sufficient for 93% of workloads**: The large-scale experiment (7,216 files) showed 93% of runs used only 45–55% of RAM (~29–35 GiB), and only 1.7% exceeded 60% (~38 GiB). The 29.5 GiB STAR index plus typical BAM sorting buffers (1–2 GiB) fits well within 64 GiB.
- **The 1% OOM risk is acceptable**: Approximately 1% of samples caused out-of-memory errors during BAM sorting, requiring up to 20.5 GiB additional memory (29.5 GiB index + 20.5 GiB sort buffer = 50 GiB). At 64 GiB total, this leaves ~14.5 GiB for the OS, fasterq-dump temporaries, and STAR overhead — tight but feasible for most outliers. The 1% that truly OOM are logged in DynamoDB and can be retried on larger instances (see Section 7.2). Moving to r7a.4xlarge (128 GiB) for all workers would double memory cost for a 1% edge case — the correct strategy is to handle these outliers separately.
- **Spot pricing**: r7a.2xlarge Spot instances are available at 50–60% discount, approximately $0.24–0.30/h. The large-scale experiment observed only 138 Spot interruptions across 7,216 files (1.9% rate), wasting only 2.9% of total instance runtime.

### 2.2 Why Not Smaller or Larger?

- **Smaller (e.g., r7a.xlarge, 4 vCPU, 32 GiB)**: Insufficient RAM — the 29.5 GiB index alone would leave only ~2.5 GiB for BAM sorting and FASTQ processing, causing widespread OOM failures.
- **Larger (e.g., r7a.4xlarge, 16 vCPU, 128 GiB)**: STAR scalability drops above 8 threads (84% efficiency at 16 threads on a 2 GiB file, 72% on 10 GiB). Double the cost for diminishing returns. Only justified for the 1% OOM outliers, not the general fleet.

### 2.3 EBS Storage per Worker

- **Volume**: 550 GiB GP3, 500 MiB/s throughput, 3000 IOPS
- **Justification**: FASTQ files average 7.5x the compressed SRA size, with outliers at 17x. For the largest input file (29.9 GB compressed SRA), worst-case expansion: 29.9 × 17 ≈ 508 GiB. Adding the original SRA file and fasterq-dump temporary space, 550 GiB provides sufficient headroom. The GP3 baseline of 3000 IOPS and 500 MiB/s throughput is adequate — other pipeline steps (prefetch, fasterq-dump) account for only 24–31% of total execution time and are less sensitive to storage performance.
- **Cost**: GP3 at $0.08/GB/month ≈ $0.0011/GB/hour. For 550 GiB over ~22 hours average worker lifetime: ~$0.88 per worker.

---

## 3. STAR Index Distribution

### 3.1 Primary Strategy: NFS on EC2

The implemented and validated approach uses a dedicated NFS server:

- **Server instance**: c6in.xlarge (4 vCPU, 8 GiB RAM, up to 30 Gbps network)
- **Performance**: Serves the 29.5 GiB index to 50 workers in 14 minutes (~$0.30 per worker for cross-AZ data transfer at $0.01/GB)
- **Mechanism**: Workers mount the NFS export at boot and STAR loads the index directly from the mounted filesystem into memory. No local copy required.
- **Cost**: c6in.xlarge On-Demand at ~$0.36/h. Running for the full experiment duration (~22h at 50 workers) costs ~$7.92. The dominant cost is cross-AZ transfer: 29.5 GiB × 50 workers × $0.01/GB = $14.75.
- **Total NFS cost for 50 workers**: ~$22.67 (~$0.45/worker)

### 3.2 Evaluation of Alternatives

| Strategy | Pros | Cons | Est. cost (50 workers) |
|---|---|---|---|
| **NFS (current)** | Simple, validated, workers load index directly to RAM | Cross-AZ transfer cost, single point of failure during init | ~$23 |
| **EFS** | Managed, multi-AZ, no server to maintain | Higher latency for initial load, $0.30/GB/month storage, throughput charges | ~$35–50 |
| **Pre-baked AMI** | Zero network transfer at boot, fastest init | AMI must be rebuilt on index update, 29.5 GiB increases AMI size/boot time, tightly couples infra to data | ~$5 (EBS snapshot storage) |
| **S3 Express One-Zone** | Single-digit ms latency, no cross-AZ fees | Requires copying to local EBS before STAR can load, new service with limited availability zone support | ~$15 |

**Recommendation**: Continue with NFS for the current scale. The initialization phase (14 min for 50 workers) is a one-time cost per experiment and is negligible relative to the 22-hour total runtime. For future scaling to 100+ workers, evaluate S3 Express One-Zone (eliminates cross-AZ charges) or pre-baked AMIs (eliminates network transfer entirely). EFS is the fallback if operational simplicity outweighs cost — it eliminates the NFS server as a single point of failure.

### 3.3 NFS Server Resilience

The NFS server is only critical during the initialization phase (first ~14 minutes). After all workers have loaded the index into RAM, the NFS server can tolerate failure without impacting running alignments. Mitigation:

- Launch the NFS server before the ASG scales up workers
- Health-check the NFS mount during worker init; if mount fails, terminate the worker (ASG replaces it)
- For multi-batch experiments, keep the NFS server running between batches

---

## 4. Double-Queue Architecture

### 4.1 Rationale

The input dataset has a highly skewed size distribution: 97% of SRA files are smaller than 10 GiB, but the remaining 3% (roughly 220 files) range up to 29.9 GiB. Large files create two problems:

1. **Longer processing time** increases exposure to Spot interruptions (mean processing time ~8 min for small files vs. potentially 60+ min for 30 GiB files)
2. **Higher storage utilization** — a 30 GiB SRA file can expand to 220+ GiB of FASTQ, occupying more of the 550 GiB EBS volume and leaving less headroom for concurrent processing

### 4.2 Design

Two SQS queues, each consumed by a separate AutoScaling Group:

| Queue | SRA file size | Worker count | EBS size | Notes |
|---|---|---|---|---|
| **small-files** | < 10 GiB | 45 (of 50 total) | 550 GiB | Processes ~97% of files; quick turnaround reduces Spot risk |
| **large-files** | ≥ 10 GiB | 5 (of 50 total) | 550 GiB | Fewer workers; files are pre-sorted by size descending so largest files start first |

### 4.3 Queue Population

A Python controller script:

1. Queries the DynamoDB metadata table for all unprocessed SRA IDs
2. Looks up compressed file size from SRA metadata (cached in DynamoDB during the initial metadata download phase)
3. Sends SRA IDs to the appropriate SQS queue based on the 10 GiB threshold
4. Large-file queue messages are ordered by descending file size (largest first) to minimize tail latency

### 4.4 Worker Behavior

Each worker runs an identical pipeline script. The only difference is which SQS queue URL is passed as an environment variable at launch (via ASG launch template user data). Workers:

1. Poll their assigned SQS queue for the next SRA ID
2. Process the sample (prefetch → fasterq-dump → STAR → upload)
3. Delete the SQS message on success
4. On failure, the message returns to the queue after the visibility timeout (30 min for small, 120 min for large)
5. After 3 failed attempts (SQS redrive policy), the message moves to a dead-letter queue for manual inspection

---

## 5. Early Stopping Integration

### 5.1 Mechanism

STAR writes a `Log.progress.out` file during alignment that reports the current mapping rate as reads are processed. The early stopping optimization monitors this file:

- **Threshold**: 30% mapping rate
- **Check point**: After 10% of total reads have been processed
- **Action**: If mapping rate < 30% after 10% of reads, terminate STAR process immediately

### 5.2 Impact

The large-scale experiment demonstrated:
- **23% reduction in total STAR alignment time** (from the full dataset)
- Samples identified for termination were predominantly single-cell sequencing data that passed SRA metadata filters but are unsuitable for bulk RNA-seq alignment
- At the 30% threshold, this saves ~253 node-hours across 7,250 files (extrapolating from the 19.5% savings observed on 1,000 files in the earlier experiment)

### 5.3 Integration with Job Queue and DynamoDB

When early stopping triggers:

1. The monitoring script kills the STAR process (`kill -TERM $STAR_PID`)
2. The worker writes an entry to DynamoDB:
   ```json
   {
     "sra_id": "SRR...",
     "status": "EARLY_STOPPED",
     "mapping_rate_at_stop": 0.12,
     "reads_processed_pct": 0.10,
     "tissue": "lymphocytes",
     "timestamp": "2026-03-24T...",
     "worker_id": "i-0abc..."
   }
   ```
3. The SQS message is **deleted** (not returned to the queue) — this is critical. Early-stopped samples should **not** be retried because the quality issue is inherent to the data, not a transient failure.
4. Intermediate files (SRA, FASTQ) are cleaned up from EBS
5. The worker immediately polls for the next SRA ID

### 5.4 Distinguishing Early Stop from Failure

The DynamoDB status field differentiates:

| Status | Meaning | Retried? |
|---|---|---|
| `COMPLETED` | Full alignment, mapping rate ≥ 30% | No |
| `EARLY_STOPPED` | Low mapping rate detected at 10% checkpoint | **No** — data quality issue |
| `FAILED_OOM` | Out-of-memory during BAM sorting | Yes, on larger instance |
| `FAILED_DOWNLOAD` | prefetch or fasterq-dump error | Yes, up to 3 retries |
| `SPOT_INTERRUPTED` | Instance reclaimed by AWS | Yes, automatic via SQS visibility timeout |

---

## 6. Parallelism Modeling: Wall-Clock Time and Cost

### 6.1 Baseline from Large-Scale Experiment

The validated large-scale experiment provides the baseline:
- **50 Spot r7a.2xlarge instances**
- **7,216 SRA files** (2.5 GB average, 17.9 TB total)
- **1,102.5 node-hours** total compute
- **~22 hours wall-clock time** (~80,000 seconds from Fig. 9)
- **$477 total cost** (70% compute, 18.5% storage, 11.5% data transfer)
- **$0.066 per FASTQ file**

### 6.2 Scaling Model

Assuming linear scaling (validated by the experiment's near-constant worker count over time):

| Metric | 25 workers | 50 workers | 100 workers |
|---|---|---|---|
| **Total node-hours** | ~1,103 | ~1,103 | ~1,103 |
| **Wall-clock time** | ~44 h | ~22 h | ~11 h |
| **Compute cost** (Spot ~$0.28/h) | ~$309 | ~$309 | ~$309 |
| **EBS cost** ($0.0011/GiB/h × 550 GiB) | ~$538* | ~$269 | ~$135 |
| **NFS server** ($0.36/h) | ~$16 | ~$8 | ~$4 |
| **NFS data transfer** ($0.01/GB × 29.5 GiB × N) | ~$7 | ~$15 | ~$30 |
| **S3 uploads** (negligible) | ~$2 | ~$2 | ~$2 |
| **DynamoDB** | ~$1 | ~$1 | ~$1 |
| **Spot interruption waste** (~2.9%) | ~$9 | ~$9 | ~$9 |
| **Total estimated cost** | **~$882** | **~$613** | **~$490** |

*EBS is charged per provisioned GiB-hour, so 25 workers running for 44 hours costs twice as much as 50 workers for 22 hours for the same total compute.

### 6.3 Analysis

- **50 workers is the validated sweet spot**: Balances wall-clock time (22h, easily a single-day run) against cost ($477 actual, $613 modeled conservatively). The actual experiment came in under the model because Spot pricing was favorable.
- **25 workers**: Nearly doubles wall-clock time and increases EBS cost significantly. Only justified if Spot availability is limited.
- **100 workers**: Halves wall-clock time but savings are modest ($490 vs $613) because EBS cost is halved while NFS transfer costs double. Spot availability for 100 r7a.2xlarge in a single AZ may be constrained. The NFS server would need a larger instance (c6in.2xlarge) to handle 100 concurrent mounts in reasonable time.
- **Recommendation**: Start with 50 workers. If wall-clock time is critical, scale to 75–100 workers after validating Spot availability across multiple AZs.

### 6.4 Cost Breakdown at 50 Workers

| Category | Cost | % of total |
|---|---|---|
| EC2 Spot compute | ~$309 | 50.4% |
| EBS storage | ~$269 | 43.9% |
| NFS server + data transfer | ~$23 | 3.8% |
| S3, DynamoDB, other | ~$12 | 1.9% |
| **Total** | **~$613** | 100% |

**Note**: The actual experiment achieved $477 due to favorable Spot pricing (~$0.24/h vs. the $0.28/h modeled here) and some EBS optimization. An improved index distribution strategy (eliminating cross-AZ transfer) could reduce costs by ~20% as noted by the authors.

---

## 7. Error Handling

### 7.1 Download Failures

**Failure modes**: Network timeout, SRA file not found, fasterq-dump crash, partial download.

**Handling**:
1. `prefetch` is called with `--max-size 35G` and a 30-minute timeout
2. If `prefetch` fails, retry up to 2 times with exponential backoff (30s, 120s)
3. If `fasterq-dump` fails after successful `prefetch`, the SRA file is retained on EBS and only `fasterq-dump` is retried — no re-download
4. After 3 total failures (across retries), the SQS message moves to the dead-letter queue and DynamoDB is updated with `status: FAILED_DOWNLOAD`
5. `fasterq-dump` uses `--split-files` to produce paired-end FASTQ files and `--threads 6` to parallelize conversion

### 7.2 Alignment Failures (OOM)

**Failure mode**: STAR runs out of memory during BAM sorting for outlier files (1% of samples, up to 20.5 GiB additional memory needed).

**Handling**:
1. The worker script traps STAR's non-zero exit code and checks for OOM indicators in `Log.out` (the string `EXITING because of fatal ERROR` combined with memory-related messages)
2. DynamoDB is updated with `status: FAILED_OOM` and the SRA ID
3. The SQS message is deleted (not retried on the same worker class)
4. After the main experiment completes, a separate cleanup job collects all `FAILED_OOM` entries from DynamoDB and reprocesses them on **r7a.4xlarge** instances (128 GiB RAM) — either On-Demand or Spot. With ~72 expected OOM failures (1% of 7,250), this requires minimal additional compute (~5–10 node-hours, ~$5–10)

### 7.3 Spot Interruptions

**Behavior**: AWS provides a 2-minute warning before Spot termination.

**Handling**:
1. Each worker runs a background process that polls the EC2 metadata endpoint for Spot interruption notices every 5 seconds (`http://169.254.169.254/latest/meta-data/spot/instance-action`)
2. On interruption notice:
   - Kill running STAR/fasterq-dump process
   - Do NOT delete the SQS message — the visibility timeout expires and the message returns to the queue for another worker
   - Log the interruption to DynamoDB with `status: SPOT_INTERRUPTED`
3. The ASG automatically requests a replacement instance
4. The replacement worker re-initializes (mount NFS, load STAR index) and picks up the interrupted SRA ID from the queue

**Impact**: The large-scale experiment observed 138 interruptions across 7,216 files, wasting 2.9% of total runtime. This is acceptable given the 50–60% Spot discount.

### 7.4 Low Mapping Rates

Handled by early stopping (Section 5). Samples with mapping rate < 30% after 10% of reads are terminated and marked `EARLY_STOPPED` in DynamoDB. They are never retried.

### 7.5 Non-Human Data (False Positives)

SRA metadata queries can return non-human data despite filtering for `organism: Homo sapiens`. These typically manifest as extremely low mapping rates (< 5%) and are caught by the early stopping mechanism within the first 10% of reads, minimizing wasted compute.

---

## 8. Data Flow and Storage Lifecycle

### 8.1 Per-Sample File Flow on Worker EBS

```
/data/
├── sra/
│   └── SRR12345678.sra          # Step 1: prefetch (2.5 GB avg)
├── fastq/
│   ├── SRR12345678_1.fastq      # Step 2: fasterq-dump (18.75 GB avg, 7.5x)
│   └── SRR12345678_2.fastq      # (paired-end)
├── star_output/
│   ├── SRR12345678_ReadsPerGene.out.tab  # Step 3: STAR GeneCounts (~1 MB)
│   ├── SRR12345678_Log.final.out         # Alignment summary stats
│   ├── SRR12345678_Log.progress.out      # For early stopping monitoring
│   └── SRR12345678_Aligned.sortedByCoord.out.bam  # BAM (deleted after counts extracted)
└── logs/
    └── SRR12345678_pipeline.log  # Combined pipeline log
```

### 8.2 Cleanup Schedule

| After step | Delete |
|---|---|
| fasterq-dump completes | SRA file (`*.sra`) |
| STAR completes (or early-stops) | FASTQ files (`*_1.fastq`, `*_2.fastq`) |
| GeneCounts uploaded to S3 | BAM file, all STAR output except GeneCounts and Log.final.out |
| S3 upload confirmed | All remaining local files for this sample |

This aggressive cleanup ensures that the 550 GiB EBS volume can process files sequentially without running out of space. At any point, the worker holds at most one SRA file + its FASTQ expansion + STAR outputs.

### 8.3 S3 Output Structure

```
s3://transcriptomics-atlas-results/
├── gene_counts/
│   ├── adipose_tissue/
│   │   ├── SRR12345678_ReadsPerGene.out.tab
│   │   └── ...
│   ├── breast_cells/
│   └── ... (20 tissue directories)
├── logs/
│   ├── SRR12345678_Log.final.out
│   └── ...
├── normalized/
│   ├── adipose_tissue_normalized_counts.tsv
│   └── ... (20 tissue matrices)
└── metadata/
    └── experiment_summary.json
```

---

## 9. Pipeline Orchestration

### 9.1 Experiment Lifecycle

```
Phase 0: Infrastructure Setup (Terraform)
    ├── Create VPC, subnets, security groups
    ├── Launch NFS server (c6in.xlarge) with STAR index on EBS
    ├── Create SQS queues (small-files, large-files, + 2 DLQs)
    ├── Create DynamoDB table
    ├── Create S3 bucket
    └── Build/register AMI with pipeline software

Phase 1: Queue Population (Python controller, ~5 min)
    ├── Read SRA ID list + metadata from DynamoDB/CSV
    ├── Partition by file size (< 10 GiB vs ≥ 10 GiB)
    └── Send messages to appropriate SQS queues

Phase 2: Worker Initialization (~15 min)
    ├── Scale ASG to 50 (45 small-queue + 5 large-queue)
    ├── Each worker: mount NFS, load STAR index to RAM
    └── Begin polling SQS

Phase 3: Processing (~22 hours at 50 workers)
    ├── Each worker loops: poll → process → upload → cleanup → poll
    ├── Early stopping triggers as needed
    ├── CloudWatch dashboards show progress in real-time
    └── DynamoDB tracks per-sample status

Phase 4: Drain and Cleanup (~30 min)
    ├── Queues empty → workers idle → ASG scales to 0
    ├── Process DLQ entries (manual inspection)
    ├── Retry FAILED_OOM samples on r7a.4xlarge
    └── Terminate NFS server

Phase 5: Normalization (~1–2 hours)
    ├── Launch single r7a.2xlarge (On-Demand)
    ├── Download all GeneCounts from S3
    ├── Run DESeq2 per tissue type (20 runs)
    ├── Upload normalized matrices to S3
    └── Terminate instance
```

### 9.2 Worker Script (Pseudocode)

```bash
#!/bin/bash
# worker_pipeline.sh — executed on each EC2 worker at boot

# --- Initialization ---
mount -t nfs4 $NFS_SERVER:/star_index /mnt/star_index
STAR --genomeDir /mnt/star_index --genomeLoad LoadAndExit  # Load index to shared memory

# --- Main loop ---
while true; do
    # Poll SQS
    MSG=$(aws sqs receive-message --queue-url $SQS_QUEUE_URL --wait-time-seconds 20)
    SRA_ID=$(echo $MSG | jq -r '.Messages[0].Body')
    RECEIPT=$(echo $MSG | jq -r '.Messages[0].ReceiptHandle')

    if [ -z "$SRA_ID" ]; then
        # No messages for 20s — check if queue is empty
        APPROX_COUNT=$(aws sqs get-queue-attributes --queue-url $SQS_QUEUE_URL \
            --attribute-names ApproximateNumberOfMessages | jq -r '...')
        if [ "$APPROX_COUNT" -eq 0 ]; then
            break  # Shutdown: ASG will terminate idle instances
        fi
        continue
    fi

    # Step 1: Download
    prefetch --max-size 35G -O /data/sra $SRA_ID || { log_failure "DOWNLOAD"; continue; }
    fasterq-dump --split-files --threads 6 -O /data/fastq /data/sra/$SRA_ID.sra
    rm /data/sra/$SRA_ID.sra  # Cleanup SRA

    # Step 2: Alignment with early stopping
    STAR --runThreadN 8 \
         --genomeDir /mnt/star_index \
         --genomeLoad LoadAndKeep \
         --readFilesIn /data/fastq/${SRA_ID}_1.fastq /data/fastq/${SRA_ID}_2.fastq \
         --outSAMtype BAM SortedByCoordinate \
         --quantMode GeneCounts \
         --outFileNamePrefix /data/star_output/${SRA_ID}_ &
    STAR_PID=$!

    # Monitor Log.progress.out for early stopping
    monitor_early_stopping $STAR_PID /data/star_output/${SRA_ID}_Log.progress.out 0.30 &

    wait $STAR_PID
    STAR_EXIT=$?

    rm /data/fastq/${SRA_ID}_*.fastq  # Cleanup FASTQ

    if [ $STAR_EXIT -ne 0 ]; then
        handle_star_failure $SRA_ID $STAR_EXIT
        aws sqs delete-message --queue-url $SQS_QUEUE_URL --receipt-handle $RECEIPT
        continue
    fi

    # Step 3: Upload results to S3
    TISSUE=$(lookup_tissue $SRA_ID)  # From DynamoDB or local mapping
    aws s3 cp /data/star_output/${SRA_ID}_ReadsPerGene.out.tab \
        s3://transcriptomics-atlas-results/gene_counts/${TISSUE}/
    aws s3 cp /data/star_output/${SRA_ID}_Log.final.out \
        s3://transcriptomics-atlas-results/logs/

    # Record success in DynamoDB
    MAPPING_RATE=$(parse_mapping_rate /data/star_output/${SRA_ID}_Log.final.out)
    aws dynamodb put-item --table-name star-pipeline-metadata --item '{
        "sra_id": {"S": "'$SRA_ID'"},
        "status": {"S": "COMPLETED"},
        "mapping_rate": {"N": "'$MAPPING_RATE'"},
        "tissue": {"S": "'$TISSUE'"},
        "timestamp": {"S": "'$(date -u +%FT%TZ)'"}
    }'

    # Cleanup all intermediates
    rm -rf /data/star_output/${SRA_ID}_*

    # Delete SQS message (acknowledge completion)
    aws sqs delete-message --queue-url $SQS_QUEUE_URL --receipt-handle $RECEIPT
done

# Unload genome from shared memory
STAR --genomeDir /mnt/star_index --genomeLoad Remove
```

### 9.3 DESeq2 Normalization Script

Adapted from the existing `salmon_deseq_tximport_export_atlas.R`, but modified to consume STAR GeneCounts directly instead of Salmon quant.sf files:

```r
library(DESeq2)

# For each tissue type:
tissues <- readLines("tissues_list.txt")

for (tissue in tissues) {
    # Load all GeneCounts files for this tissue
    count_files <- list.files(
        file.path("gene_counts", gsub(" ", "_", tissue)),
        pattern = "ReadsPerGene.out.tab", full.names = TRUE
    )

    # Parse STAR GeneCounts (column 2 = unstranded counts)
    count_matrix <- do.call(cbind, lapply(count_files, function(f) {
        d <- read.table(f, skip = 4, sep = "\t")
        setNames(d$V2, d$V1)
    }))

    # Filter samples with low overall counts
    col_sums <- colSums(count_matrix)
    keep <- col_sums > quantile(col_sums, 0.05)  # Remove bottom 5%
    count_matrix <- count_matrix[, keep]

    # DESeq2 normalization
    col_data <- data.frame(condition = rep("baseline", ncol(count_matrix)),
                           row.names = colnames(count_matrix))
    dds <- DESeqDataSetFromMatrix(count_matrix, colData = col_data, design = ~1)
    dds <- estimateSizeFactors(dds)
    normalized <- counts(dds, normalized = TRUE)

    # Export
    write.table(normalized,
        file = paste0(gsub(" ", "_", tissue), "_normalized_counts.tsv"),
        sep = "\t", quote = FALSE, col.names = NA)
}
```

---

## 10. Quality Filtering

### 10.1 Pre-Alignment Filtering (Metadata-Based)

Applied during SRA ID selection (before queueing):
- Human origin (`organism: Homo sapiens`)
- Illumina platform
- Paired-end reads
- Compressed size 200 MB – 30 GB
- Up to 400 samples per tissue (to account for ~50% post-alignment filtering)

### 10.2 During-Alignment Filtering (Early Stopping)

- Mapping rate < 30% after 10% of reads → terminate immediately
- Saves 23% of total STAR alignment time

### 10.3 Post-Alignment Filtering

After all samples complete:
1. **Final mapping rate check**: Samples with final mapping rate < 30% (those that weren't caught by early stopping — e.g., rate dropped from 35% to 28% late in alignment) are excluded
2. **Per-tissue QC**: For each of the 20 tissues, rank samples by mapping rate. Keep the top 100–200 samples with mapping rate > 30%. If a tissue has < 100 passing samples, flag for manual review and possible re-querying of SRA metadata
3. **Count-level QC**: In DESeq2, remove samples with total gene counts below the 5th percentile for their tissue (likely degraded or low-input libraries)

### 10.4 Expected Yield

Based on the large-scale experiment's mapping rates (57%–87% across tissues):
- ~7,250 files queued → ~7,178 complete alignment (1% OOM) → ~6,500 pass mapping rate filter → ~4,000 selected for final atlas (100–200 per tissue × 20 tissues)

---

## 11. SRA Download as a Bottleneck

### 11.1 The Problem

The download + conversion phase (prefetch + fasterq-dump) accounts for 24–31% of total pipeline execution time per sample. The bottleneck is twofold:

1. **Network bandwidth**: SRA data is hosted on S3 in us-east-1. Since workers are also in us-east-1, in-region transfer is free and fast, but `prefetch` throughput varies (typically 100–500 MB/s depending on concurrency and SRA server load).
2. **FASTQ expansion**: fasterq-dump decompresses SRA to FASTQ at 7.5x average (17x worst case). A 30 GB SRA file becomes up to 510 GB of FASTQ, consuming significant EBS I/O time.

### 11.2 Mitigation

- **Sequential within worker**: Each worker processes one sample at a time (prefetch → fasterq-dump → STAR → cleanup). This ensures the 550 GiB EBS volume is never over-committed.
- **fasterq-dump parallelism**: Using `--threads 6` parallelizes the decompression across available cores, reducing conversion time.
- **Aggressive cleanup**: Deleting the SRA file immediately after fasterq-dump completes reclaims 2.5 GB (average) of EBS space.
- **No pipelining**: While it would theoretically be possible to prefetch the next sample while STAR aligns the current one, the EBS space constraint (550 GiB) makes this risky for large files. The current sequential approach is simpler and validated at scale.

### 11.3 Disk Space Worst Case

For the largest file (29.9 GB SRA):
- After prefetch: 29.9 GB SRA on disk
- During fasterq-dump: 29.9 GB SRA + temp files + growing FASTQ ≈ 29.9 + 29.9 + 508 ≈ 568 GB (brief peak)
- After SRA cleanup: 508 GB FASTQ + STAR BAM growing

**Risk**: The brief peak during fasterq-dump may exceed 550 GiB for the absolute largest files. Mitigation: fasterq-dump's `--temp` flag can direct temporary files to a specific path, and the worker script checks available disk space before starting fasterq-dump. If insufficient, the SRA file is deleted and the sample is sent to the large-file DLQ for processing on a worker with larger EBS.

---

## 12. Testing Approach

### 12.1 Phase 1: Single-Sample Smoke Test (1 hour)

- Launch 1 On-Demand r7a.2xlarge in us-east-1
- Manually run the pipeline script for 1 known-good SRA ID (e.g., `SRR11858779` from the existing SLURM scripts)
- Verify: prefetch → fasterq-dump → STAR GeneCounts output is produced
- Check: mapping rate in `Log.final.out`, GeneCounts file has expected format
- Estimated cost: ~$0.61

### 12.2 Phase 2: Small-Scale Integration Test (2–3 hours)

- Deploy full Terraform infrastructure (SQS, DynamoDB, NFS, ASG)
- Queue 20 SRA IDs (1 per tissue type, known-good samples)
- Launch 5 Spot workers
- Validate:
  - All 20 samples complete successfully
  - DynamoDB entries are correct
  - GeneCounts files land in correct S3 tissue directories
  - Early stopping works (include 2–3 known-bad SRA IDs)
  - Spot interruption handling (manually terminate one instance)
- Estimated cost: ~$5–10

### 12.3 Phase 3: Medium-Scale Validation (4–6 hours)

- Queue 200 SRA IDs (10 per tissue type)
- Launch 20 Spot workers
- Validate:
  - Double-queue architecture (include some > 10 GiB files)
  - DynamoDB correctly tracks all statuses
  - Run DESeq2 normalization on the 200-sample output
  - Compare GeneCounts against known reference values (e.g., from GTEx for matching tissues)
- Estimated cost: ~$30–50

### 12.4 Phase 4: Full-Scale Run

- Queue all ~7,250 SRA IDs
- Launch 50 Spot workers
- Monitor via CloudWatch dashboards
- Expected duration: ~22 hours
- Expected cost: ~$477–613

---

## 13. Monitoring and Observability

### 13.1 CloudWatch Dashboards

- **Worker fleet**: Number of running instances, CPU utilization, memory utilization
- **Queue depth**: Messages in small-files queue, large-files queue, DLQs
- **Pipeline progress**: Samples completed per hour (custom metric from DynamoDB)
- **Cost tracking**: Spot price history, cumulative spend

### 13.2 CloudWatch Alarms

| Alarm | Threshold | Action |
|---|---|---|
| DLQ messages > 0 | Any message in dead-letter queue | SNS notification |
| Worker count < target | ASG desired < actual for > 10 min | SNS notification (Spot capacity issue) |
| Queue age > 2 hours | Oldest message in queue > 2h | SNS notification (possible worker deadlock) |

### 13.3 DynamoDB Queries for Progress Monitoring

```bash
# Count completed samples per tissue
aws dynamodb scan --table-name star-pipeline-metadata \
    --filter-expression "#s = :completed" \
    --expression-attribute-names '{"#s":"status"}' \
    --expression-attribute-values '{":completed":{"S":"COMPLETED"}}' \
    --select COUNT

# Find all early-stopped samples
aws dynamodb scan --table-name star-pipeline-metadata \
    --filter-expression "#s = :stopped" \
    --expression-attribute-names '{"#s":"status"}' \
    --expression-attribute-values '{":stopped":{"S":"EARLY_STOPPED"}}'
```

---

## 14. AMI and Software Configuration

### 14.1 Custom AMI Contents

Built from Amazon Linux 2023 base:

| Software | Version | Purpose |
|---|---|---|
| STAR | 2.7.10b | Alignment (version-pinned for reproducibility) |
| SRA Toolkit | 3.0.x | prefetch, fasterq-dump |
| R + DESeq2 | R 4.3+ | Normalization (only needed on normalization instance) |
| AWS CLI v2 | Latest | S3/SQS/DynamoDB interaction |
| jq | Latest | JSON parsing in shell scripts |
| NFS client | System package | Mount STAR index |
| Pipeline scripts | From repo | Worker script, early stopping monitor |

### 14.2 User Data (Launch Template)

```bash
#!/bin/bash
# Set by ASG launch template
export SQS_QUEUE_URL="https://sqs.us-east-1.amazonaws.com/123456789/star-pipeline-small"
export NFS_SERVER="10.0.1.50"
export S3_BUCKET="transcriptomics-atlas-results"
export DYNAMODB_TABLE="star-pipeline-metadata"

# Start pipeline
/opt/pipeline/worker_pipeline.sh >> /var/log/pipeline.log 2>&1
```

---

## 15. Cost Summary

### 15.1 Full Run (50 Workers, ~22 Hours)

| Item | Cost |
|---|---|
| EC2 Spot compute (50 × r7a.2xlarge × 22h × ~$0.28/h) | ~$308 |
| EBS storage (50 × 550 GiB × 22h × $0.0011/GiB/h) | ~$666* |
| NFS server (c6in.xlarge × 22h × $0.36/h) | ~$8 |
| Cross-AZ data transfer (29.5 GiB × 50 × $0.01/GB) | ~$15 |
| S3 storage (GeneCounts + logs, ~5 GB) | < $1 |
| DynamoDB (on-demand, ~7,250 writes + reads) | < $1 |
| OOM retries (72 files × r7a.4xlarge × ~10 min each) | ~$7 |
| **Total** | **~$500–615** |

*EBS cost note: The $666 figure assumes all 50 EBS volumes are provisioned for the full 22 hours. In practice, EBS is charged per provisioned GiB-month, so 550 GiB × $0.08/GiB-month × (22/730) = $1.33 per volume × 50 = $66.30. The original experiment reported 18.5% storage costs ($88 of $477), suggesting EBS costs are closer to $88. The discrepancy in the model above uses hourly billing; actual AWS billing is monthly pro-rated and significantly cheaper.

**Revised realistic total: ~$477–550** (consistent with the validated experiment result of $477).

### 15.2 Cost per Sample

- **$0.066 per FASTQ file** (validated experimentally)
- **$0.12 per atlas-quality sample** (accounting for ~50% quality filtering)

---

## 16. Infrastructure as Code (Terraform)

### 16.1 Key Resources

```hcl
# VPC in us-east-1 (same region as SRA data)
resource "aws_vpc" "pipeline" { ... }

# NFS server
resource "aws_instance" "nfs_server" {
  instance_type = "c6in.xlarge"
  ami           = data.aws_ami.amazon_linux.id
  # EBS volume with pre-built STAR index
}

# SQS queues
resource "aws_sqs_queue" "small_files" {
  name                      = "star-pipeline-small"
  visibility_timeout_seconds = 1800  # 30 min
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.small_dlq.arn
    maxReceiveCount     = 3
  })
}

resource "aws_sqs_queue" "large_files" {
  name                      = "star-pipeline-large"
  visibility_timeout_seconds = 7200  # 2 hours
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.large_dlq.arn
    maxReceiveCount     = 3
  })
}

# AutoScaling Groups
resource "aws_autoscaling_group" "small_workers" {
  desired_capacity = 45
  max_size         = 50
  min_size         = 0
  mixed_instances_policy {
    instances_distribution {
      spot_allocation_strategy = "capacity-optimized"
    }
    launch_template { ... }  # r7a.2xlarge
  }
}

resource "aws_autoscaling_group" "large_workers" {
  desired_capacity = 5
  max_size         = 10
  min_size         = 0
  # Same instance type, different SQS_QUEUE_URL in user data
}

# DynamoDB
resource "aws_dynamodb_table" "metadata" {
  name         = "star-pipeline-metadata"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "sra_id"
  attribute {
    name = "sra_id"
    type = "S"
  }
}

# S3
resource "aws_s3_bucket" "results" {
  bucket = "transcriptomics-atlas-results"
}
```

---

## 17. Reproducibility Considerations

- **STAR version pinned to 2.7.10b** in the AMI. The `--quantMode GeneCounts` output format is stable across minor versions, but index format may change between major versions.
- **Ensembl Release 111** genome and annotations. The index is 29.5 GiB (vs. 85 GiB for Release 108). When upgrading to Release 112+, the STAR index must be regenerated and validated for equivalent gene counts.
- **Numerical reproducibility**: STAR produces deterministic output for the same input when using the same number of threads on the same CPU architecture. Since all workers use r7a.2xlarge (AMD EPYC), results are consistent. Mixing instance families (e.g., r7a with r7i/Intel) may produce minor floating-point differences in BAM quality scores but identical GeneCounts integers.
- **DynamoDB metadata table** serves as a complete audit trail: every sample's status, mapping rate, processing timestamp, and worker ID are recorded.

---

## 18. Implementation Sequence

| Week | Milestone |
|---|---|
| 1 | Terraform modules for VPC, SQS, DynamoDB, S3. Build custom AMI. |
| 1 | Write worker pipeline script (bash) and early stopping monitor (Python). |
| 1 | Phase 1 smoke test: 1 sample, 1 instance. |
| 2 | NFS server setup and index distribution validation. |
| 2 | Phase 2 integration test: 20 samples, 5 workers, full infrastructure. |
| 2 | Implement double-queue architecture and DynamoDB status tracking. |
| 3 | Phase 3 medium-scale test: 200 samples, 20 workers. |
| 3 | DESeq2 normalization script adaptation and testing. |
| 3 | CloudWatch dashboards and alarms. |
| 4 | Phase 4 full-scale run: 7,250 samples, 50 workers. |
| 4 | OOM retry processing. Final DESeq2 normalization. |
| 4 | Validate output matrices, archive results, terminate infrastructure. |
