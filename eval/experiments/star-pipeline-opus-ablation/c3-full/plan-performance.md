# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Performance Analysis

---

## 1. Architecture Overview

### 1.1 Pipeline Structure

The pipeline processes ~7,250 RNA-seq samples from NCBI SRA across 20 human tissue types through four phases:

```
Phase 0: STAR Index Build (one-time, ~45 min)
    │
    ▼
Phase 1+2 (fused): Download + Convert + Align (per sample, 7,250× parallel)
    SRA (NCBI S3, us-east-1) → prefetch → fasterq-dump → STAR → gene counts → S3
    │
    ▼
Phase 3: DESeq2 Normalization (per tissue, 20× parallel)
    S3 (gene counts) → DESeq2 → S3 (normalized matrices)
```

**Critical design decision — fused Phases 1+2**: Download and alignment execute on the same instance, communicating via local NVMe storage rather than S3 round-trips. This eliminates writing ~50–100 TB of intermediate FASTQ data to S3, which would otherwise dominate both cost and wall-clock time.

### 1.2 AWS Services

| Service | Role | Performance Justification |
|---|---|---|
| **AWS Batch** | Job scheduling, Spot management, retry logic | Managed fleet scaling; eliminates custom autoscaling code |
| **EC2 Spot** (r5d.4xlarge) | Fused download + alignment workers | 128 GB RAM for STAR; 2×300 GB NVMe for local I/O |
| **EC2 Spot** (c6i.xlarge) | Fallback: separate download-only workers | Only if decoupled mode is needed |
| **S3** | Durable storage (index, counts, logs, output) | Only small files transit S3 during processing |
| **DynamoDB** | Per-sample status tracking with metrics | Single-digit ms reads for status queries |
| **ECR** | Docker images for each pipeline stage | Regional, avoids cross-region pull latency |
| **Step Functions** | High-level workflow coordination | Map state for per-tissue fan-out |
| **CloudWatch** | Metrics, alarms, dashboards | Real-time throughput monitoring |

### 1.3 Why AWS Batch

| Alternative | Throughput | Spot Support | Operational Overhead |
|---|---|---|---|
| **AWS Batch** (chosen) | Good (10–30s scheduling overhead) | Native | Low |
| **Nextflow + Batch** | Good (adds workflow overhead) | Via Batch | Medium (Nextflow Tower) |
| **EC2 + SQS + ASG** | Best (no scheduling layer) | Manual handling | High (custom code) |
| **AWS ParallelCluster** | Good | Limited | Medium (idle costs) |

AWS Batch is chosen because its managed Spot handling and retry logic eliminate the need for custom orchestration code. The 10–30 second per-job scheduling overhead is negligible compared to per-sample runtimes of 15–60 minutes.

---

## 2. Performance-Critical Bottleneck Analysis

### 2.1 Bottleneck Inventory

| Bottleneck | Severity | Impact | Section |
|---|---|---|---|
| STAR genome index load into RAM | **Critical** | 5–8 min per cold start; up to 970 wasted instance-hours if not batched | §2.2 |
| `fasterq-dump` disk expansion | **High** | 3–10× SRA size; can exhaust local storage on large samples | §3.2 |
| EC2 vCPU service quota | **High** | Default 1,600 vCPUs caps concurrency at ~100 r5d.4xlarge | §2.4 |
| SRA download throttling | **Medium** | NCBI may throttle >100–200 concurrent `prefetch` connections | §2.5 |
| Step Functions event limit | **Medium** | 25,000 events per execution; exceeded with 7,250 samples | §2.4 |
| Spot capacity availability | **Medium** | r5d.4xlarge Spot may be scarce in us-east-1 at peak | §3.3 |
| DESeq2 memory for large tissues | **Low** | 400 samples × 60,000 genes fits in 32 GB RAM | §5.1 |

### 2.2 Critical Bottleneck: STAR Genome Index Load

The STAR genome index for GRCh38 (all contigs, toplevel assembly) is approximately 27–32 GB. STAR must load this entire index into RAM before processing a single read. On r5d.4xlarge:

- **Cold load from NVMe**: 3–5 minutes (after S3 download to NVMe)
- **Cold load from EBS gp3**: 5–8 minutes
- **Warm load via `--genomeLoad LoadAndKeep`**: <10 seconds (index already in shared memory)

**Without mitigation**: 7,250 samples × 5 min overhead = **604 instance-hours wasted** on index loading alone (~$210–$350 at Spot prices).

**Mitigation — Multi-sample batching per instance**:

Process N samples sequentially on each instance, loading the index once:

```bash
# Load index into shared memory once
STAR --genomeDir $INDEX_DIR --genomeLoad LoadAndExit

# Process each sample with index in shared memory
for SRA_ID in $SAMPLE_LIST; do
    prefetch $SRA_ID ...
    fasterq-dump ...
    STAR --genomeLoad LoadAndKeep \
         --genomeDir $INDEX_DIR \
         --readFilesIn ${SRA_ID}_1.fastq ${SRA_ID}_2.fastq \
         --quantMode GeneCounts \
         --outSAMtype None \
         --runThreadN 12 ...
    # Upload counts, clean intermediates
done

# Remove index from shared memory
STAR --genomeDir $INDEX_DIR --genomeLoad Remove
```

| Samples/Instance | Index Overhead/Sample | Total Index Hours | Savings vs. Baseline |
|---|---|---|---|
| 1 (baseline) | 5 min | 604 hrs | — |
| 5 | 1 min | 121 hrs | 80% |
| 10 | 0.5 min | 60 hrs | 90% |
| 15 | 0.33 min | 40 hrs | 93% |

**Recommended batch size: 7–10 samples per instance.** Beyond 10, the marginal gain is minimal, and longer instance lifetimes increase Spot interruption risk.

**Implementation**: AWS Batch array jobs with a wrapper script that accepts a sample list. The Batch job definition runs a "batch coordinator" script that:
1. Downloads the STAR index from S3 to NVMe
2. Loads it into shared memory
3. Iterates over assigned samples
4. On Spot interruption signal (2-minute warning), finishes current sample, uploads partial results, and exits gracefully

**`--genomeLoad LoadAndKeep` prerequisites**:
- Container must have access to `/dev/shm` sized to ≥ 32 GB
- In the Batch job definition: `"linuxParameters": {"sharedMemorySize": 33000}` (in MiB)
- Verify IPC namespace is not isolated between sequential runs on the same container

### 2.3 Performance Optimization: `--outSAMtype None`

The original SLURM scripts likely use `--outSAMtype BAM SortedByCoordinate`, producing large BAM files (10–50 GB). Since the pipeline only needs gene counts (from `--quantMode GeneCounts`), BAM output is unnecessary.

| Setting | Disk per Sample | RAM for Sorting | Runtime Impact |
|---|---|---|---|
| `BAM SortedByCoordinate` | 10–50 GB | +16 GB | Baseline |
| `BAM Unsorted` | 10–50 GB | +2 GB | ~10% faster |
| **`None`** | **0 GB** | **0 GB** | **~30% faster** |

Using `--outSAMtype None` reduces per-sample alignment runtime by ~30% and eliminates the need for BAM sorting RAM. This is safe because the pipeline's only output is `ReadsPerGene.out.tab`.

### 2.4 Concurrency and Throughput Model

**Per-sample timing (fused Phase 1+2, with index batching):**

| Sub-step | Typical Sample (2 GB SRA) | Large Sample (20 GB SRA) | Very Large (30 GB SRA) |
|---|---|---|---|
| `prefetch` from NCBI S3 | 0.5–1 min | 3–5 min | 5–10 min |
| `fasterq-dump` (12 threads) | 1–3 min | 10–15 min | 15–25 min |
| STAR alignment (12 threads, index warm) | 3–8 min | 15–30 min | 25–50 min |
| S3 upload (counts + logs, ~10 KB) | <5 sec | <5 sec | <5 sec |
| Cleanup | <10 sec | <10 sec | <10 sec |
| **Total per sample** | **5–12 min** | **28–50 min** | **45–85 min** |
| **Amortized with batching** | **5–12 min** | **28–50 min** | **45–85 min** |

**Aggregate throughput projections:**

| Concurrency | Instance Type | Samples/Hr (avg 15 min/sample) | Wall Time (7,250 samples) | Compute Cost (Spot) |
|---|---|---|---|---|
| 50 instances | r5d.4xlarge | 200/hr | ~36 hours | ~$630 |
| 80 instances | r5d.4xlarge | 320/hr | ~23 hours | ~$640 |
| 100 instances | r5d.4xlarge | 400/hr | ~18 hours | ~$630 |
| 150 instances | r5d.4xlarge | 600/hr | ~12 hours | ~$635 |

Note: Total compute cost stays roughly constant regardless of concurrency — we're just trading wall time for parallelism. Cost savings come from Spot pricing and architectural efficiencies (fused stages, `--outSAMtype None`).

**Recommended operating point: 80–100 concurrent instances** for an 18–23 hour wall time. This stays within default vCPU quotas (100 × 16 = 1,600 vCPUs) and avoids potential SRA throttling.

**Step Functions event limit**: With 7,250 samples, a single Map state would generate >25,000 events (submission + completion for each). Mitigate by using **nested state machines per tissue** (20 parent executions, each with ~360 Map iterations) or by using Batch array jobs with the `Map` state tracking tissue-level completion only.

### 2.5 SRA Download Throughput

NCBI SRA data is hosted on AWS Open Data (`sra-pub-run-odp` bucket) in us-east-1. Since the pipeline also runs in us-east-1, downloads are intra-region with no data transfer cost.

**Bandwidth profile**:
- Single `prefetch` stream: 200–500 MB/s (from same region S3)
- 100 concurrent `prefetch` calls: ~20–50 GB/s aggregate (well within S3 limits)
- NCBI-imposed throttling: Unclear at >200 concurrent connections; not well-documented

**Mitigation for throttling**:
- Stagger job launches: AWS Batch naturally does this via scheduling delays
- Configure `prefetch` with `--max-size 35G` and retry on timeout
- If throttling detected (repeated timeouts), reduce `maxConcurrency` in Step Functions Map state
- Consider using SRA Toolkit's cloud-native mode (`vdb-config --accept-aws-charges yes`) for direct S3 access without the HTTP layer

### 2.6 Benchmark Gaps and Missing Data

The following performance-critical parameters lack benchmarks and **must be measured during the pilot phase** (§7):

| Parameter | Assumed Value | Risk if Wrong | How to Measure |
|---|---|---|---|
| STAR index load time (NVMe) | 3–5 min | Under/over-provision batch size | Time `STAR --genomeLoad LoadAndExit` on target instance |
| `fasterq-dump` expansion ratio | 3–10× | Disk exhaustion on large samples | Run 20 samples spanning the size range, measure output/input |
| STAR alignment time per sample | 5–30 min | Throughput projections off | Time 50 diverse samples |
| `--genomeLoad LoadAndKeep` overhead | <10 sec | Batching strategy invalid | Benchmark 2nd vs 1st sample on same instance |
| `/dev/shm` size needed | 32 GB | Index load fails | Measure actual shared memory consumption |
| NVMe RAID-0 throughput | ~1.5 GB/s | fasterq-dump slower than expected | `fio` benchmark on target instance |
| Spot interruption rate for r5d.4xlarge | 5–15% | Higher retry costs, longer wall time | Monitor during pilot; check AWS Spot Advisor |

---

## 3. Resource Management

### 3.1 Instance Selection Analysis

**STAR alignment requirements (the constraining workload):**

- RAM: ~32 GB for genome index + 2–4 GB working memory = ~36 GB minimum
- CPU: STAR scales well up to ~12 threads, diminishing returns beyond
- Disk I/O: fasterq-dump writes 0.6–300 GB of FASTQ; STAR reads sequentially
- Network: Only for initial S3 downloads (~30 GB index + SRA file) and final uploads (~10 KB)

**Instance comparison:**

| Instance | vCPU | RAM | Local Storage | Spot $/hr | STAR Jobs/Instance | $/sample-hr |
|---|---|---|---|---|---|---|
| r5.2xlarge | 8 | 64 GB | EBS only | ~$0.18 | 1 (limited CPU) | $0.18 |
| **r5d.4xlarge** | 16 | 128 GB | 2×300 GB NVMe | **~$0.40** | **1 (12 threads)** | **$0.40** |
| r5d.12xlarge | 48 | 384 GB | 2×900 GB NVMe | ~$1.10 | 3 (shared index) | $0.37 |
| r6id.4xlarge | 16 | 128 GB | 1×950 GB NVMe | ~$0.45 | 1 | $0.45 |
| r5dn.4xlarge | 16 | 128 GB | 2×300 GB NVMe + 25 Gbps | ~$0.50 | 1 | $0.50 |

**Recommended: r5d.4xlarge** for optimal cost-performance. The local NVMe storage eliminates EBS costs for intermediates, and 128 GB RAM provides comfortable headroom for STAR + fasterq-dump.

**Why not r5d.12xlarge with 3 concurrent STAR jobs?** While theoretically 10% cheaper per sample, running 3 concurrent STAR jobs sharing 384 GB RAM (32 GB index shared + 3 × 4 GB working = 44 GB) is viable, but:
- Disk contention: 3 concurrent fasterq-dump writes compete for NVMe bandwidth
- Memory pressure: 3 STAR instances sorting/processing simultaneously can spike to 60+ GB
- Spot interruption: losing a 12xlarge loses 3 in-flight samples instead of 1
- The added complexity of multi-job orchestration on one instance outweighs the 10% savings

**Instance diversity for Spot availability**: Configure the Batch compute environment with multiple equivalent instance types to improve Spot capacity:
```
r5d.4xlarge, r5ad.4xlarge, r5dn.4xlarge, r6id.4xlarge, m5d.4xlarge (if 128 GB not strictly needed — but 64 GB is too tight)
```
Use `BEST_FIT_PROGRESSIVE` allocation strategy for cost optimization, or `CAPACITY_OPTIMIZED` for availability.

### 3.2 Storage Sizing for Local NVMe

**Disk usage model per sample:**

| Data Type | Size Range | Notes |
|---|---|---|
| SRA file (prefetch output) | 0.2–30 GB | Compressed |
| FASTQ (fasterq-dump output) | 0.6–300 GB | Uncompressed, 3–10× SRA size |
| fasterq-dump temp files | ~same as FASTQ | During conversion, doubles disk usage briefly |
| STAR temp files | 1–5 GB | Intermediate alignment data |
| **Total peak usage** | **1.5–635 GB** | SRA + FASTQ + temp simultaneously |

**r5d.4xlarge local storage**: 2×300 GB NVMe = 600 GB in RAID-0

**Risk assessment**:
- P50 sample: ~5 GB SRA → ~25 GB FASTQ + 25 GB temp → **~55 GB peak** ✓
- P90 sample: ~15 GB SRA → ~75 GB FASTQ + 75 GB temp → **~165 GB peak** ✓
- P99 sample: ~25 GB SRA → ~150 GB FASTQ + 150 GB temp → **~325 GB peak** ✓
- Worst case: 30 GB SRA × 10× expansion → **~600+ GB peak** ⚠️

**Mitigation for very large samples**:
1. Delete the SRA file after fasterq-dump starts (free 30 GB): fasterq-dump reads the SRA file sequentially, but it must be complete before fasterq-dump begins. After conversion starts, delete is safe only if fasterq-dump has finished reading.
2. Actually: `fasterq-dump` needs the complete SRA file for the duration. The safest approach: delete the SRA file **after** fasterq-dump completes, before STAR starts. This frees up to 30 GB.
3. For extreme cases (>25 GB SRA), route to r5d.12xlarge instances with 1.8 TB NVMe.
4. Compress FASTQ with `pigz` before alignment? No — STAR can read gzipped FASTQ via `--readFilesCommand zcat`, but compression adds ~2 min and decompression during alignment adds I/O overhead. With fast NVMe, uncompressed is faster.

**Recommended**: Delete SRA file after fasterq-dump completes; delete FASTQ files after STAR completes. Process samples sequentially within a batch to keep peak disk under 350 GB for 99% of samples.

### 3.3 Spot Instance Strategy

**Spot pricing (us-east-1, as of 2025 data):**

| Instance | On-Demand | Spot (typical) | Savings |
|---|---|---|---|
| r5d.4xlarge | $1.152/hr | $0.35–$0.50/hr | 57–70% |

**Configuration:**
- **80% Spot / 20% On-Demand mix** for alignment jobs
- Capacity-optimized allocation strategy (reduces interruption probability)
- Instance diversification across r5d, r5ad, r6id families
- AWS Batch handles Spot interruption: terminates job, re-queues with retry count + 1

**Spot interruption handling in the multi-sample batch wrapper:**

```bash
# Trap SIGTERM (Spot 2-minute warning)
handle_interruption() {
    echo "Spot interruption received. Finishing current sample..."
    # Allow current STAR process to complete if possible (usually finishes within 2 min for small samples)
    # Upload any completed counts
    for completed in $COMPLETED_SAMPLES; do
        aws s3 cp ... # upload counts
        aws dynamodb update-item ... # mark COUNTED
    done
    # Mark current sample as INTERRUPTED (will be retried)
    aws dynamodb update-item --key "{\"sample_id\": {\"S\": \"$CURRENT_SAMPLE\"}}" \
        --update-expression "SET #s = :s" \
        --expression-attribute-values '{":s": {"S": "INTERRUPTED"}}'
    exit 0
}
trap handle_interruption SIGTERM
```

**Cost impact of interruptions:**

| Interruption Rate | Wasted Compute | Additional Cost | Wall Time Impact |
|---|---|---|---|
| 5% | ~32 instance-hours | ~$13 | Minimal (retried) |
| 10% | ~64 instance-hours | ~$26 | +1–2 hours |
| 20% | ~128 instance-hours | ~$51 | +3–5 hours |

Interruption rates above 15% should trigger a shift toward On-Demand instances or alternative instance types.

---

## 4. Phase 0: STAR Genome Index Build

### 4.1 Index Generation

```bash
STAR --runMode genomeGenerate \
    --runThreadN 16 \
    --genomeDir /mnt/index \
    --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
    --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
    --sjdbOverhang 100 \
    --limitGenomeGenerateRAM 200000000000
```

| Parameter | Value | Justification |
|---|---|---|
| Instance | r5.4xlarge (16 vCPU, 128 GB) | Index generation needs 60–160 GB RAM depending on assembly |
| Runtime | 30–90 minutes | Depends on thread count and RAM |
| Output | ~27–32 GB index directory | Uploaded to S3 |
| Cost | ~$1.50 (one-time) | On-Demand, single run |

**`--sjdbOverhang 100`**: This should ideally be read_length - 1. SRA samples range from 50 bp to 150 bp reads. Setting 100 (matching 101 bp reads) is an acceptable compromise. STAR tolerates mismatches but quantification accuracy may degrade slightly for 50 bp reads. Document this limitation.

**Primary assembly vs. toplevel**: Using `primary_assembly.fa` instead of `toplevel.fa` halves memory requirements (~32 GB vs ~60 GB for index generation) and produces a smaller index. Unless haplotype scaffolds are specifically needed for the atlas, primary assembly is recommended. **Benchmark both during pilot.**

### 4.2 Index Distribution Strategy

| Strategy | Load Time | Per-Run Cost | Scalability |
|---|---|---|---|
| S3 download to NVMe | 30–60 sec (10 Gbps) | $0.003/download | Good |
| EBS snapshot mount | 1–2 min (create from snap) | $0.002/GB-mo | Good |
| Pre-baked AMI | 0 (on disk at boot) | AMI storage cost | Good |
| EFS shared mount | 2–5 min first access | $8/mo | Poor at high concurrency |

**Recommended: S3 download to NVMe** for simplicity. At 10 Gbps network (r5d baseline), downloading 30 GB takes ~25 seconds. This is negligible compared to the 3–5 min RAM loading time, and it's the simplest to implement and maintain.

With multi-sample batching, the S3 download happens once per instance lifecycle (7–10 samples). The amortized download overhead is 3–8 seconds per sample.

**Cost of S3 downloads**: 7,250 samples ÷ 8 samples/instance = ~906 instances × 30 GB download = ~27 TB of S3 GET requests. At $0.09/GB for out-of-region (but this is within us-east-1, so $0.00/GB). S3 GET request cost: 906 requests × ~1000 GET ops each = ~$0.40 total. Negligible.

---

## 5. Phase 1+2: Fused Download, Convert, and Align

### 5.1 Job Architecture

Each AWS Batch job processes a batch of 7–10 samples on a single r5d.4xlarge instance:

```bash
#!/bin/bash
set -euo pipefail

# Input: JSON array of {srr_id, tissue} objects via environment variable
SAMPLES=$(echo "$BATCH_SAMPLES" | jq -r '.[]')
INDEX_S3="s3://atlas-pipeline/index/"
WORK="/local/nvme"
COMPLETED_SAMPLES=""

# Setup NVMe RAID-0
mdadm --create /dev/md0 --level=0 --raid-devices=2 /dev/nvme1n1 /dev/nvme2n1
mkfs.xfs /dev/md0
mount /dev/md0 $WORK

# Download STAR index to NVMe (once per instance)
aws s3 cp --recursive $INDEX_S3 $WORK/star_index/

# Load index into shared memory (once per instance)
STAR --genomeDir $WORK/star_index --genomeLoad LoadAndExit

# Spot interruption handler
trap 'upload_completed; mark_current_interrupted; STAR --genomeDir $WORK/star_index --genomeLoad Remove; exit 0' SIGTERM

# Process samples sequentially
for sample in $SAMPLES; do
    SRR_ID=$(echo $sample | jq -r '.srr_id')
    TISSUE=$(echo $sample | jq -r '.tissue')
    CURRENT_SAMPLE=$SRR_ID

    # Stage 1: Download and convert
    prefetch $SRR_ID --max-size 35G -O $WORK/sra/ --verify yes 2>&1 | tee $WORK/logs/${SRR_ID}_download.log || {
        mark_failed $SRR_ID "PREFETCH_FAILED"; continue
    }

    fasterq-dump --split-files --threads 12 --temp $WORK/tmp \
        $WORK/sra/$SRR_ID/$SRR_ID.sra -O $WORK/fastq/ 2>&1 | tee -a $WORK/logs/${SRR_ID}_download.log || {
        mark_failed $SRR_ID "FASTERQ_FAILED"; rm -rf $WORK/sra/$SRR_ID; continue
    }

    # Validate paired-end output
    if [[ ! -f "$WORK/fastq/${SRR_ID}_1.fastq" || ! -f "$WORK/fastq/${SRR_ID}_2.fastq" ]]; then
        mark_failed $SRR_ID "SINGLE_END"; rm -rf $WORK/sra/$SRR_ID $WORK/fastq/${SRR_ID}*; continue
    fi

    # Free disk: remove SRA file
    rm -rf $WORK/sra/$SRR_ID

    # Stage 2: STAR alignment
    STAR --runThreadN 12 \
         --genomeDir $WORK/star_index \
         --genomeLoad LoadAndKeep \
         --readFilesIn $WORK/fastq/${SRR_ID}_1.fastq $WORK/fastq/${SRR_ID}_2.fastq \
         --quantMode GeneCounts \
         --outSAMtype None \
         --outFileNamePrefix $WORK/star_out/${SRR_ID}_ 2>&1 | tee $WORK/logs/${SRR_ID}_align.log || {
        mark_failed $SRR_ID "STAR_FAILED"; rm -rf $WORK/fastq/${SRR_ID}* $WORK/star_out/${SRR_ID}*; continue
    }

    # Free disk: remove FASTQ
    rm -rf $WORK/fastq/${SRR_ID}*

    # Extract mapping rate
    MAPPING_RATE=$(grep "Uniquely mapped reads %" $WORK/star_out/${SRR_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')

    # Upload results
    aws s3 cp $WORK/star_out/${SRR_ID}_ReadsPerGene.out.tab s3://atlas-pipeline/counts/$TISSUE/$SRR_ID/
    aws s3 cp $WORK/star_out/${SRR_ID}_Log.final.out s3://atlas-pipeline/logs/$TISSUE/$SRR_ID/

    # Update tracking
    aws dynamodb update-item --table-name atlas-tracking \
        --key "{\"sample_id\": {\"S\": \"$SRR_ID\"}}" \
        --update-expression "SET #s = :s, mapping_rate = :m, tissue = :t" \
        --expression-attribute-names '{"#s": "status"}' \
        --expression-attribute-values "{\":s\": {\"S\": \"COUNTED\"}, \":m\": {\"N\": \"$MAPPING_RATE\"}, \":t\": {\"S\": \"$TISSUE\"}}"

    COMPLETED_SAMPLES="$COMPLETED_SAMPLES $SRR_ID"
    rm -rf $WORK/star_out/${SRR_ID}*
done

# Cleanup shared memory
STAR --genomeDir $WORK/star_index --genomeLoad Remove
```

### 5.2 AWS Batch Job Definition

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | r5d.4xlarge (16 vCPU, 128 GB) | STAR needs 32+ GB RAM; NVMe for fast local I/O |
| vCPUs per job | 14 | 12 for STAR + 2 for download/overhead; prevents Batch packing 2 jobs |
| Memory per job | 120 GB | Prevents Batch from co-scheduling; leaves OS headroom |
| Shared memory | 33,000 MiB | Required for `--genomeLoad LoadAndKeep` |
| Spot | Yes (capacity-optimized) | 57–70% savings; jobs are idempotent |
| Timeout | 6 hours | Covers 10 samples including worst-case large files |
| Retry strategy | 2 attempts | Handles Spot interruption; exponential backoff |
| Launch template | NVMe RAID-0 setup in user data | Runs before container starts |

### 5.3 Disk Space Management Timeline

For a typical batch of 8 samples on 600 GB NVMe:

```
Time →  Sample 1                    Sample 2                    Sample 3 ...
        ┌─────┐ ┌────────┐ ┌─────┐
        │ SRA │ │ FASTQ  │ │STAR │
        │ 5GB │ │ 25GB   │ │ tmp │
        └──┬──┘ └───┬────┘ │ 3GB │
           │        │      └──┬──┘
     delete after   delete    delete
     fasterq-dump   after     after
                    STAR      upload
Peak: ~58 GB                          ← well within 600 GB

Worst case (30 GB SRA, 10× expansion):
Peak: 30 GB SRA + 300 GB FASTQ + 300 GB fasterq-dump temp = 630 GB ← EXCEEDS 600 GB
```

**Handling the worst case**: For SRA files > 20 GB (identifiable from SRA metadata before submission), route to a separate Batch queue using r5d.12xlarge (1.8 TB NVMe). These represent <2% of samples.

### 5.4 Time Budget Analysis for the Full Dataset

**Sample size distribution (estimated from SRA metadata):**

| SRA Size Bucket | % of Samples | Count | Avg Process Time | Total Instance-Hours |
|---|---|---|---|---|
| 0.2–2 GB | 40% | 2,900 | 8 min | 387 |
| 2–5 GB | 30% | 2,175 | 15 min | 544 |
| 5–10 GB | 15% | 1,088 | 25 min | 453 |
| 10–20 GB | 10% | 725 | 40 min | 483 |
| 20–30 GB | 5% | 363 | 70 min | 423 |
| **Total** | **100%** | **7,250** | — | **~2,290** |

**Amortized index load overhead (8 samples/batch):** Add ~5 min per batch = 906 batches × 5 min = 75.5 hrs → ~1 min/sample.

**Total compute: ~2,365 instance-hours** on r5d.4xlarge.

---

## 6. Phase 3: DESeq2 Normalization

### 6.1 Per-Tissue Processing

After all samples for a tissue type are processed (or failed), a DESeq2 normalization job runs:

| Parameter | Value |
|---|---|
| Instance | r5.xlarge (4 vCPU, 32 GB) |
| Samples per tissue | 100–200 (after quality filtering) |
| Expected runtime | 5–20 min per tissue |
| Total for 20 tissues | ~1–2 hours (parallel) |
| RAM usage | ~4–16 GB (200 samples × 60,000 genes) |

### 6.2 Quality Filtering Before Normalization

The normalization job queries DynamoDB for all samples with `status=COUNTED` for the target tissue, then applies quality filters:

| Filter | Threshold | Rationale |
|---|---|---|
| Minimum uniquely mapped reads % | ≥ 60% | Below this indicates non-human or degraded sample |
| Minimum total input reads | ≥ 1,000,000 | Below this insufficient for reliable quantification |
| Maximum multi-mapping rate | ≤ 30% | High multi-mapping indicates contamination or ribosomal RNA |
| PCA outlier detection | > 3 SD from tissue centroid | Catches mislabeled or contaminated samples |

Samples failing any threshold are marked `FILTERED_OUT` in DynamoDB with the reason.

### 6.3 DESeq2 Performance Characteristics

DESeq2's `estimateSizeFactors()` and `estimateDispersions()` are the computational bottlenecks:
- **Time complexity**: Roughly O(n × g) where n = samples, g = genes
- **Memory**: The count matrix (200 samples × 60,000 genes × 8 bytes) = ~96 MB; DESeq2 intermediate objects inflate this to ~1–2 GB
- **For 400 samples** (maximum before filtering): ~4 GB RAM, ~10 min runtime

This is not a performance concern. r5.xlarge with 32 GB provides ample headroom.

---

## 7. Error Handling and Retry Strategy

### 7.1 Error Classification

| Error Type | Detection | Response | Performance Impact |
|---|---|---|---|
| `prefetch` timeout | Exit code ≠ 0 | Retry up to 3× with exponential backoff | +5–30 min per retry |
| `fasterq-dump` disk full | Exit code, disk space check | Route to larger instance type on retry | +15 min (new instance spin-up) |
| `fasterq-dump` produces single-end | Missing `_2.fastq` file | Mark FAILED_SINGLE_END, skip | No retry waste |
| STAR segfault / OOM | Exit code 137/139 | Retry on fresh instance (possible corrupted index load) | +10–15 min |
| STAR low mapping rate | Parsed from Log.final.out | Mark FAILED_LOW_MAPPING, do not retry | No retry waste |
| Spot interruption | SIGTERM signal | Save progress, re-queue remaining samples | +5–10 min |
| S3 upload failure | AWS CLI exit code | Retry 3× | +30 sec |
| DynamoDB throttling | ThrottlingException | Retry with jitter | +1–5 sec |

### 7.2 Retry Budget

| Scenario | Expected Failures | Retry Cost (instance-hours) | $ Cost |
|---|---|---|---|
| Download failures (5%) | 363 samples × 1 retry | ~91 hrs | $36 |
| Low mapping rate (10–15%) | 725–1,088 (no retry) | 0 | $0 |
| Spot interruption (10%) | 725 samples × partial redo | ~120 hrs | $48 |
| Disk full (2%) | 145 samples → larger instance | ~60 hrs | $30 |
| **Total retry overhead** | — | **~271 hrs** | **~$114** |

---

## 8. Data Flow and Storage Lifecycle

### 8.1 Data Volumes

| Data Type | Per Sample | Total (7,250) | Storage Location | Lifecycle |
|---|---|---|---|---|
| SRA file (compressed) | 0.2–30 GB | ~17 TB | NVMe (ephemeral) | Deleted after fasterq-dump |
| FASTQ (uncompressed) | 0.6–300 GB | ~50–100 TB | NVMe (ephemeral) | Deleted after STAR |
| Gene counts (TSV) | ~7 KB | ~50 MB | S3 (permanent) | Kept |
| STAR log | ~5 KB | ~36 MB | S3 (90-day lifecycle) | Auto-deleted |
| Normalized matrices | ~2–10 MB per tissue | ~100 MB | S3 (permanent) | Kept |
| STAR genome index | ~30 GB | ~30 GB | S3 (permanent) | Kept |

**Key insight**: By fusing download + alignment on instances with local NVMe, the pipeline avoids transferring ~50–100 TB of intermediate FASTQ through S3. This is the single largest performance and cost optimization in the architecture.

### 8.2 S3 Storage Cost

| Bucket Path | Size | Storage Class | Monthly Cost |
|---|---|---|---|
| `index/` | 30 GB | S3 Standard | $0.69 |
| `counts/` | 50 MB | S3 Standard | $0.001 |
| `logs/` | 36 MB | S3 Standard (90-day lifecycle) | $0.001 |
| `atlas/` | 100 MB | S3 Standard | $0.002 |
| **Total** | ~30.2 GB | — | **~$0.70/month** |

S3 storage is negligible because all large intermediates stay on ephemeral NVMe.

---

## 9. Cost Estimation

### 9.1 Compute Costs

| Phase | Instances | Instance-Hours | Spot $/hr | Cost |
|---|---|---|---|---|
| Phase 0: Index build | 1 × r5.4xlarge | 1.5 | $1.01 (On-Demand) | $1.52 |
| Phase 1+2: Align (Spot 80%) | ~906 batches × r5d.4xlarge | 2,365 × 0.8 = 1,892 | $0.42 | $795 |
| Phase 1+2: Align (On-Demand 20%) | — | 2,365 × 0.2 = 473 | $1.15 | $544 |
| Phase 1+2: Retry overhead | — | 271 | $0.42 | $114 |
| Phase 3: DESeq2 | 20 × r5.xlarge | 10 | $0.25 | $2.50 |
| **Total compute** | — | **~3,011** | — | **~$1,457** |

### 9.2 Other Costs

| Service | Usage | Cost |
|---|---|---|
| S3 storage | ~30 GB permanent | ~$0.70/mo |
| S3 requests | ~10M GET/PUT | ~$5 |
| DynamoDB | ~50K writes, ~100K reads | ~$1 (on-demand) |
| ECR | 3 images, ~5 GB | ~$0.50/mo |
| CloudWatch | Logs + metrics | ~$5 |
| Data transfer | $0 (all in us-east-1) | $0 |
| **Total other** | — | **~$12** |

### 9.3 Total Cost Summary

| Component | Cost | % of Total |
|---|---|---|
| Compute (Spot) | $909 | 62% |
| Compute (On-Demand) | $544 | 37% |
| Retry overhead | $114 | 8% |
| Infrastructure | $12 | <1% |
| **Total** | **~$1,469** | — |
| **Cost per sample** | **~$0.20** | — |

### 9.4 Cost Optimization Opportunities

| Optimization | Potential Savings | Trade-off |
|---|---|---|
| 100% Spot (no On-Demand) | -$544 → total ~$925 | Risk of stalling if Spot unavailable |
| Smaller instance (r5d.2xlarge, 64 GB) | -15% compute | Tight on RAM; may OOM on large samples |
| Graviton (r6gd.4xlarge) | -20% compute | STAR must be compiled for ARM; needs testing |
| Reserved Instances (1-year) | -40% On-Demand portion | Only if running pipeline monthly |
| Primary assembly instead of toplevel | Smaller index → faster load | Slight alignment differences |

### 9.5 Cost Guardrails

- **AWS Budgets alert** at $500, $1,000, $1,500, and $2,000
- **Batch compute environment max vCPUs**: 1,600 (hard cap to prevent runaway scaling)
- **DynamoDB on-demand pricing** (no over-provisioning risk)
- **S3 lifecycle rules** to delete logs after 90 days
- **CloudWatch alarm** if cost-per-sample exceeds $0.50 (indicates repeated failures or wrong instance type)

---

## 10. Monitoring and Observability

### 10.1 Key Performance Metrics

| Metric | Source | Alert Threshold | Dashboard |
|---|---|---|---|
| Samples completed/hour | DynamoDB scan | < 100/hr (at 80 instances) | Time-series |
| Samples failed/hour | DynamoDB scan | > 50/hr | Time-series with breakdown |
| Average mapping rate per tissue | DynamoDB query | < 60% average | Histogram |
| Instance utilization | CloudWatch EC2 | CPU < 30% sustained (wrong instance size) | Gauge |
| Spot interruption count | Batch events | > 20% of running jobs | Counter |
| Disk usage on NVMe | Custom CloudWatch metric | > 80% of 600 GB | Gauge per instance |
| Batch queue depth | CloudWatch Batch | > 500 RUNNABLE (scaling too slow) | Queue depth |

### 10.2 Real-Time Dashboard

CloudWatch dashboard with:
1. **Progress tracker**: Samples by status (PENDING → DOWNLOADING → ALIGNING → COUNTED → FILTERED_OUT → NORMALIZED) per tissue
2. **Throughput**: Samples processed per hour (5-minute aggregation)
3. **Error rate**: Failed samples per hour by error type
4. **Cost tracker**: Estimated spend vs. budget
5. **Instance fleet**: Running instances, Spot vs. On-Demand, interruptions

---

## 11. Testing Approach

### 11.1 Phase 1: Single-Sample Smoke Test (1 hour)

**Goal**: Verify end-to-end pipeline on one sample.

1. Pick one known-good SRA accession (e.g., a well-characterized ENCODE sample)
2. Run fused Phase 1+2 on r5d.4xlarge (On-Demand, for stability)
3. Verify: FASTQ created, STAR alignment succeeds, gene counts uploaded, DynamoDB updated
4. Compare gene counts against a reference (e.g., recount3 or GTEx for the same sample)
5. Record timing for each sub-step

**Key measurements**:
- Index download time from S3 to NVMe
- `--genomeLoad LoadAndExit` time
- fasterq-dump expansion ratio
- STAR wall time with 12 threads
- Peak memory usage
- Peak NVMe usage

### 11.2 Phase 2: Multi-Sample Batch Test (2–4 hours)

**Goal**: Validate multi-sample batching and `--genomeLoad LoadAndKeep`.

1. Select 10 samples spanning the SRA size range (0.5 GB, 2 GB, 5 GB, 10 GB, 20 GB)
2. Run batch wrapper with `--genomeLoad LoadAndKeep`
3. Verify: index loaded once, subsequent samples use shared memory
4. Measure: 2nd sample index load time vs. 1st (should be <10 sec vs. 3–5 min)
5. Monitor disk usage through the batch to validate cleanup between samples

### 11.3 Phase 3: Tissue Pilot (4–8 hours)

**Goal**: Process one complete tissue type end-to-end.

1. Select a tissue with ~300–400 candidate samples
2. Submit as Batch array job with batches of 8
3. Run at 10–20 concurrent instances (Spot)
4. Monitor throughput, failure rate, Spot interruptions
5. After all samples processed, run Phase 3 (DESeq2) normalization
6. Validate output matrix against known reference (e.g., GTEx tissue expression)

**Success criteria**:
- ≥ 90% of samples reach COUNTED status
- ≥ 60% of COUNTED samples pass quality filtering
- DESeq2 normalization completes without error
- Cost per sample ≤ $0.30
- No OOM kills, no disk full errors

### 11.4 Phase 4: Full-Scale Execution (18–24 hours)

1. Submit all 20 tissues (7,250 samples) with 80–100 concurrent instances
2. Monitor dashboard continuously for first 2 hours
3. If failure rate > 10% in first hour, pause and investigate
4. Expected completion: 18–24 hours

### 11.5 Validation Checklist

| Check | Method | Acceptable Range |
|---|---|---|
| Gene count file format | Parse ReadsPerGene.out.tab header | 4 columns, ~60,000 rows |
| Mapping rate distribution | Histogram across all samples | Median > 70%, P10 > 50% |
| Cross-tissue consistency | PCA of normalized counts | Tissues cluster separately |
| Reproducibility | Re-run 10 samples, compare counts | Identical counts (STAR is deterministic with same version + index) |
| Completeness | DynamoDB scan | ≥ 100 passing samples per tissue |

---

## 12. Reproducibility

### 12.1 Version Pinning

All tool versions are recorded in `pipeline_config.json` and baked into Docker images:

| Component | Version | Pinning Method |
|---|---|---|
| STAR | 2.7.11b | Compiled in Docker image, verified at runtime |
| SRA Toolkit | 3.0.10 | Installed in Docker image |
| DESeq2 | 1.40.2 | BiocManager install in Docker image |
| R | 4.3.2 | rocker/r-ver base image |
| Ensembl release | 111 | GTF + FASTA version in config |
| GRCh38 assembly | toplevel | SHA256 of FASTA in config |

### 12.2 Provenance Tracking

Each pipeline run is identified by a `run_id` (e.g., `atlas-2026-03-20`). All outputs in S3 are prefixed with the run_id. DynamoDB records include:
- `run_id`, `sample_id`, `tissue`, `status`
- `star_version`, `index_sha256`, `mapping_rate`
- `start_time`, `end_time`, `instance_id`
- `docker_image_digest`

### 12.3 Container Image Integrity

- All Docker images tagged with semantic version AND git commit SHA
- ECR image scanning enabled for CVE detection
- Images built in CI pipeline, not developer workstations
- Image digests (not just tags) referenced in Batch job definitions

---

## 13. Scalability Analysis

### 13.1 Current Scale: 7,250 Samples

| Resource | Usage | Limit | Headroom |
|---|---|---|---|
| EC2 vCPUs (Spot) | 1,600 (100 × r5d.4xlarge) | Default quota: 1,600 | At limit — request increase |
| S3 requests | ~10M total | 5,500/s per prefix | Ample |
| DynamoDB | ~150K operations | On-demand: unlimited | Ample |
| Step Functions events | 20 × ~2,000 events each | 25,000 per execution | Ample (nested) |
| Batch array size | 400 per tissue (max) | 10,000 per array | Ample |

### 13.2 Scaling to 50,000+ Samples

If the atlas expands beyond 7,250 samples:

| Bottleneck | Trigger | Mitigation |
|---|---|---|
| vCPU quota | >100 concurrent r5d.4xlarge | Request quota increase to 10,000+ vCPUs |
| SRA throttling | >500 concurrent prefetch | Implement token-bucket rate limiter in batch coordinator |
| S3 prefix hotspot | >5,500 PUTs/s to same prefix | Use hash-based prefix sharding |
| DynamoDB WCU | >40,000 writes/s | Unlikely; on-demand handles it |
| Step Functions | >25,000 events per execution | Already mitigated with per-tissue nesting |
| Cost | Linear: ~$10,000 for 50K samples | Spot-only, Graviton instances |

### 13.3 Scalability Ceilings

The architecture's hardest ceiling is **Spot capacity in us-east-1 for r5d.4xlarge**. At >200 concurrent instances, Spot availability may become unreliable. Mitigations:
1. Instance diversification (r5d, r5ad, r6id, m5d families)
2. Multi-AZ compute environments
3. Fall back to On-Demand for guaranteed progress
4. Consider spreading across us-east-1 and us-east-2 (adds cross-region SRA transfer cost of $0.01/GB)

---

## 14. Implementation Sequence

| Week | Milestone | Dependencies |
|---|---|---|
| 1 | Build Docker images, push to ECR. Set up S3 bucket, DynamoDB table, IAM roles. Build STAR index (Phase 0). | AWS account, SRA accession list |
| 1 | Single-sample smoke test (§11.1) | Docker images, STAR index |
| 2 | Multi-sample batch test (§11.2). Validate `--genomeLoad LoadAndKeep`, NVMe RAID-0, disk cleanup. | Smoke test passing |
| 2 | Set up Batch compute environments, job definitions, launch templates. Configure Spot fleet. | Batch test validated |
| 3 | Tissue pilot: process one tissue end-to-end (§11.3). Validate DESeq2 normalization. | Batch infra ready |
| 3 | Build CloudWatch dashboard, set up alarms and budget alerts. | Pilot running |
| 4 | Full-scale execution: all 20 tissues (§11.4). | Pilot validated |
| 4–5 | Post-processing: quality review, outlier analysis, documentation. Export final atlas matrices. | Full run complete |

---

## 15. Risk Register

| Risk | Probability | Impact | Mitigation | Residual Risk |
|---|---|---|---|---|
| STAR index > 32 GB shared memory | Medium | Jobs fail to load index | Measure actual size in pilot; increase `sharedMemorySize` | Low after pilot |
| fasterq-dump expansion > 10× | Low | Disk full on NVMe | Size-based routing to larger instances; monitor during pilot | Low |
| SRA throttling at scale | Medium | Slow downloads, timeouts | Rate limit concurrent prefetch; stagger tissue launches | Medium |
| Spot capacity shortage | Medium | Pipeline stalls | Instance diversification; On-Demand fallback | Low |
| Non-human samples in SRA metadata | High (expected ~10%) | Wasted compute on bad data | Quality filtering post-alignment; no pre-alignment fix | Accepted |
| STAR version mismatch | Low | Inconsistent counts | Version check at container startup; pinned images | Low |
| Cost overrun | Low | Budget exceeded | Alerts at $500/$1K/$1.5K; max vCPU cap | Low |
| `--genomeLoad LoadAndKeep` fails in Batch | Medium | No batching benefit; 80% more index overhead | Test in pilot; fall back to per-job loading | Medium |
