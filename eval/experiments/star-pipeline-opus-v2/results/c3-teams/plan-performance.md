# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas — Performance-Focused Implementation Plan

---

## 1. Architecture Overview

The pipeline processes ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three sequential stages: (1) SRA download and FASTQ conversion, (2) STAR alignment with gene counting, and (3) DESeq2 normalization. The architecture is based on a virtual cluster of EC2 spot instances pulling work from an SQS queue, with an NFS server distributing the STAR genome index, S3 for persistent storage, and DynamoDB for metadata tracking.

### High-Level Architecture Diagram

```
┌─────────────┐     ┌─────────┐     ┌──────────────────────────────────────┐
│ NCBI SRA    │     │ Metadata│     │          NFS on EC2 instance         │
│ (S3 bucket  │     │  Query  │     │   (STAR index, 29.5 GiB, release 111)│
│  us-east-1) │     │ System  │     └──────────────┬───────────────────────┘
└──────┬──────┘     └────┬────┘                    │ mount (index loaded
       │                 │                         │  directly to RAM)
       │          ┌──────▼──────┐                  │
       │          │  SQS Queue  │◄── SRA IDs ──────┤
       │          │ (per-tissue │                   │
       │          │  or pooled) │                   │
       │          └──────┬──────┘                   │
       │                 │ poll                     │
       │     ┌───────────▼────────────┐            │
       │     │  EC2 Auto Scaling Group │            │
       │     │  (r7a.2xlarge spot)     │────────────┘
       │     │  50 workers             │
       ▼     │                         │
  prefetch   │  ┌──────────────────┐   │
  ─────────► │  │ Worker Pipeline: │   │     ┌─────────┐
              │  │ prefetch → fasterq│  │────►│   S3    │ (results: gene
              │  │ -dump → STAR →   │  │     │ bucket  │  counts, logs)
              │  │ upload results   │  │     └─────────┘
              │  └──────────────────┘   │
              └────────────┬───────────┘
                           │
                    ┌──────▼──────┐    ┌────────────┐
                    │  DynamoDB   │    │ CloudWatch │
                    │ (metadata,  │    │ (metrics,  │
                    │  status)    │    │  alarms)   │
                    └─────────────┘    └────────────┘

              ┌──────────────────────────────────────┐
              │  DESeq2 Normalization (post-hoc)     │
              │  Single r7a.2xlarge instance, per    │
              │  tissue type, reads counts from S3   │
              └──────────────────────────────────────┘
```

### Tissue Types (20)

adipose tissue, breast cells, endometrium, endothelium, epithelium, fibrocytes, heart muscle, intestine, kidney cells, liver tissues, lymphocytes, lymphoid tissue, nervous cells, neutrophiles, ovarian cells, prostate tissue, retina, smooth muscle, thyroid cells, urinary bladder.

---

## 2. Pipeline Orchestration

### 2.1 Job Scheduling and Work Distribution

**Queue-based pull model using Amazon SQS:**

- A master script queries the NCBI SRA metadata database for each tissue type, selects up to 400 SRA IDs per tissue (8,000 total), and publishes them as individual messages to an SQS queue.
- Each SQS message contains: `{ sra_id, tissue_type, sra_file_size_bytes }`.
- **Visibility timeout**: 60 minutes (covers the full per-sample pipeline duration for the largest files; the mean processing time is ~8 minutes, but outliers up to 30 GB can take 30–45 minutes).
- **Message retention**: 14 days, allowing re-processing of failed samples.
- Workers in the EC2 Auto Scaling Group poll the SQS queue in a loop. Each worker processes one SRA file at a time through the complete per-sample pipeline (download → convert → align → upload results), then polls for the next message.
- On successful completion, the worker deletes the SQS message and writes a record to DynamoDB. On failure, the message becomes visible again after the visibility timeout expires, enabling automatic retry.
- **Dead-letter queue (DLQ)**: After 3 failed receive attempts (maxReceiveCount = 3), the message is moved to a DLQ for manual inspection. This prevents infinite retry loops on consistently failing samples (e.g., corrupted SRA files, non-human data).

**Rationale for single-queue pull model over fan-out:** The pull model naturally load-balances across heterogeneous file sizes. A worker that finishes a small file quickly picks up the next one immediately, while a worker processing a large file stays busy. This avoids the straggler problem inherent in static partitioning schemes.

### 2.2 Per-Sample Pipeline Steps and Dependencies

Each sample is processed sequentially through three stages on a single worker:

```
Stage 1: Download + Convert        Stage 2: Alignment              Stage 3: Upload
┌─────────────────────┐    ┌─────────────────────────────┐    ┌───────────────────┐
│ prefetch $SRA_ID    │    │ STAR --genomeDir /mnt/index  │    │ Upload ReadsPerGene│
│   → $SRA_ID.sra     │───►│   --readFilesIn *_1.fq *_2.fq│───►│  .tab to S3        │
│ fasterq-dump --split│    │   --runThreadN 8             │    │ Upload Log.final   │
│   → *_1.fq, *_2.fq  │    │   --quantMode GeneCounts     │    │  .out to S3        │
│ rm $SRA_ID.sra      │    │   --outSAMtype None          │    │ Write metadata to  │
└─────────────────────┘    │ Early stopping monitor       │    │  DynamoDB          │
                           │ rm *.fq after alignment      │    │ Delete SQS message │
                           └─────────────────────────────┘    └───────────────────┘
```

**Key design decisions:**
- **`--outSAMtype None`**: Since we only need gene counts (from `--quantMode GeneCounts`), we skip BAM output entirely. This eliminates ~20 GiB of BAM I/O and the associated BAM sorting memory spikes (which caused 1% OOM errors in the reference experiment). This is a significant optimization over the original SLURM scripts which produced sorted BAM files.
- **Immediate cleanup**: SRA files are deleted after FASTQ conversion; FASTQ files are deleted after alignment. This keeps peak disk usage per sample to a maximum of ~550 GiB (for a 30 GB SRA file expanding 17× to FASTQ).
- **Sequential per-sample, parallel across samples**: Each worker processes one sample at a time. Parallelism is achieved by running 50 workers simultaneously.

### 2.3 DESeq2 Normalization (Post-Processing)

Normalization is a batch operation that runs after all samples for a given tissue type have been aligned:

1. A coordinator script monitors DynamoDB for completion status per tissue type.
2. Once a tissue type has ≥100 successfully aligned samples with mapping rate ≥30%, the normalization step is triggered.
3. A single r7a.2xlarge instance downloads all `ReadsPerGene.out.tab` files for that tissue from S3, runs the DESeq2 R script (size factor estimation + normalized counts export), and uploads the resulting TSV matrix to S3.
4. DESeq2 normalization for 100–200 samples × ~60,000 genes is computationally lightweight (minutes, <8 GiB RAM). It does not require the high-memory STAR configuration.

---

## 3. Resource Management

### 3.1 Instance Selection and Sizing

**Primary worker instance: r7a.2xlarge (Spot)**

| Property | Value | Justification |
|---|---|---|
| vCPUs | 8 | 8 physical AMD EPYC cores (no SMT); best cost-efficiency for STAR (efficiency drops above 8 threads) |
| RAM | 64 GiB | 29.5 GiB for STAR index + ~30 GiB headroom for alignment working memory and OS |
| On-demand price | $0.6086/hr | — |
| Spot price (est.) | ~$0.24–0.30/hr | 50–60% discount; r7a.2xlarge has historically low interruption rate |
| EBS | 550 GiB gp3, 500 MiB/s, 3000 IOPS | Sufficient for largest FASTQ expansion (30 GB × 17 = 510 GiB); gp3 baseline perf is adequate |

**Rationale for r7a.2xlarge:** Validated in the reference papers (Kica et al. 2024, 2025) as the fastest and cheapest instance type for STAR alignment. The r7a family uses AMD EPYC 9R14 (Zen 4) processors with 8 physical cores per 2xlarge (no SMT), achieving near-linear STAR scaling. Instances with SMT (e.g., m6a) show efficiency drops beyond 8 threads. The high memory-per-vCPU ratio (8 GiB/vCPU) matches STAR's memory-intensive profile and avoids waste during less CPU-intensive stages (prefetch, fasterq-dump).

**NFS server instance: c6in.xlarge (On-demand)**

| Property | Value |
|---|---|
| vCPUs | 4 |
| RAM | 8 GiB |
| Network | Up to 30 Gbps |
| Purpose | Serve 29.5 GiB STAR index to ≤50 workers simultaneously |

A single c6in.xlarge can distribute the index to 50 workers within ~14 minutes (validated experimentally). The high network bandwidth of the c6in family is critical for parallel NFS reads during initialization. Cost is negligible ($0.05/hr × duration of experiment).

**DESeq2 normalization instance: r7a.2xlarge (On-demand)**

Reuses the same instance type for simplicity. Normalization is lightweight; a smaller instance (e.g., m7a.large) would suffice but the cost difference is trivial for a short-lived task.

### 3.2 Storage Architecture

| Storage tier | Type | Size | Purpose | Lifecycle |
|---|---|---|---|---|
| Worker local EBS | gp3 | 550 GiB per worker | SRA download, FASTQ conversion, STAR temp files | Terminated with instance |
| NFS EBS volume | gp3 | 50 GiB | STAR index (29.5 GiB) | Retained; snapshot for reuse |
| S3 results bucket | S3 Standard | ~50 GiB total | Gene count files (~7 KB each × 7,250), logs, normalized matrices | Permanent |
| S3 intermediate | S3 Standard | — | Not used; intermediates stay on local EBS | — |

**Key storage performance considerations:**
- gp3 baseline performance (3000 IOPS, 125 MiB/s) is provisioned up to 500 MiB/s throughput for worker EBS. This is necessary because `fasterq-dump` and STAR both perform heavy sequential I/O. Insufficient throughput creates an I/O bottleneck that underutilizes CPU.
- IOPS are less critical than throughput for this workload (large sequential reads/writes dominate).
- 97% of input SRA files are <10 GB. For these, peak disk usage is ~75 GiB (10 × 7.5 expansion). The 550 GiB provisioning handles the 3% of files up to 30 GB.

### 3.3 Network Architecture

- All resources deployed in **us-east-1** (same region as NCBI SRA data on S3) to avoid cross-region data transfer costs.
- Workers and NFS server placed in the **same Availability Zone** to minimize NFS latency and avoid cross-AZ transfer charges ($0.01/GB).
- SRA `prefetch` downloads from the NCBI public S3 bucket are free (no egress charges from public datasets).
- S3 uploads for results are free (no ingress charges).
- **Cross-AZ cost for NFS index distribution**: ~$0.30 per worker if cross-AZ; eliminated by single-AZ placement. If spot capacity in one AZ is insufficient, accepting the $0.30/worker cross-AZ cost is acceptable.

### 3.4 Custom AMI

A pre-built Amazon Machine Image (AMI) includes:
- SRA Toolkit 3.0+ (prefetch, fasterq-dump)
- STAR 2.7.10b
- R 4.x with DESeq2, tximport, readr, dplyr
- NFS client utilities
- CloudWatch agent
- Pipeline worker script (Python)
- Monitoring/early-stopping daemon

This eliminates per-instance software installation time and ensures reproducibility.

---

## 4. Performance Analysis and Bottleneck Identification

### 4.1 Per-Sample Timing Breakdown

Based on the large-scale experiment (7,216 files, 50 workers) from Kica et al. 2025:

| Stage | % of pipeline time | Mean duration (2.5 GB SRA) | Bound by |
|---|---|---|---|
| prefetch (download) | ~10–15% | ~1 min | Network I/O |
| fasterq-dump (convert) | ~10–15% | ~1 min | Disk I/O + CPU |
| STAR alignment | ~70–75% | ~6 min | CPU + RAM |
| Result upload + cleanup | <5% | ~10 sec | Network I/O |
| **Total per sample** | **100%** | **~8 min (mean)** | — |

STAR dominates. The pipeline is **compute-bound** at steady state, with STAR consuming 78% CPU utilization during alignment.

### 4.2 Scalability Analysis

**Throughput model (50 workers):**
- Mean processing time per sample: ~8 minutes
- Throughput: 50 samples / 8 min = 6.25 samples/minute = 375 samples/hour
- Total time for 7,250 samples: ~19.3 hours (validated: actual large-scale experiment took ~22 hours including initialization, spot interruptions, and tail effects)

**Scaling behavior:**

| Workers | Est. throughput (samples/hr) | Est. total time (hrs) | Bottleneck |
|---|---|---|---|
| 10 | 75 | 96.7 | None (linear) |
| 25 | 187 | 38.7 | None (linear) |
| 50 | 375 | 19.3 | NFS init (~14 min); spot availability |
| 100 | 750 | 9.7 | NFS bandwidth ceiling; SQS polling rate; spot capacity |
| 200 | ~1,200 | ~6 | NFS server becomes bottleneck; need EFS or multiple NFS servers |

**Scalability ceilings:**

1. **NFS index distribution (50–100 workers)**: A single c6in.xlarge NFS server can serve the 29.5 GiB index to ~50 workers in 14 minutes. Beyond 50 workers, initialization time grows or workers stall waiting for NFS bandwidth. **Mitigation**: Upgrade to c6in.2xlarge or switch to Amazon EFS (Elastic File System) which scales throughput automatically. Alternatively, use S3 Express One Zone for index distribution (supports hundreds of thousands of requests/second).

2. **Spot instance capacity**: Requesting 50+ r7a.2xlarge spot instances in a single AZ may hit capacity limits. **Mitigation**: Use a diversified Spot allocation strategy across multiple instance types (r7a.2xlarge, r7i.2xlarge, r6a.2xlarge) and multiple AZs (accepting cross-AZ NFS costs).

3. **SQS polling**: SQS supports nearly unlimited throughput for standard queues. Not a bottleneck at any realistic scale.

4. **NCBI SRA download bandwidth**: At 50 concurrent downloads, each fetching ~40 MB/s, total bandwidth is ~2 GB/s. NCBI's S3 hosting can handle this. At 200+ workers, download throttling may occur. **Missing benchmark**: No published data on NCBI SRA per-client or aggregate download rate limits.

5. **Tail latency**: The largest SRA files (25–30 GB) take 30–45 minutes per sample versus 8 minutes mean. With 50 workers, the final batch of files determines tail completion time. If all large files queue at the end, the tail could extend by 30+ minutes. **Mitigation**: Sort SQS messages by file size (largest first) so large files start processing early. This is a simple but impactful optimization.

### 4.3 Resource Utilization Analysis

From the large-scale experiment (Kica et al. 2025):

| Metric | Value | Assessment |
|---|---|---|
| Average CPU utilization (full pipeline) | 58% | Moderate; 42% idle time is during I/O-bound stages (prefetch, fasterq-dump) |
| Average CPU utilization (STAR only) | 78% | Good; remaining 22% is memory access stalls |
| RAM utilization | 45–55% of 64 GiB (93% of time) | 29.5 GiB index + ~3–6 GiB working set. ~30 GiB wasted. |
| RAM utilization > 60% | 1.7% of time | Only during large BAM sorts (eliminated with `--outSAMtype None`) |
| Disk utilization | Bursty; peaks during fasterq-dump | gp3 500 MiB/s throughput sufficient |

**Key finding — RAM overprovisioning**: Workers use only ~35 GiB of 64 GiB RAM for 98% of runtime. The remaining 29 GiB is wasted. However, no 8-vCPU instance family offers less than 64 GiB with sufficient memory bandwidth for STAR. Using a smaller instance (e.g., r7a.xlarge with 32 GiB) would not fit the index (29.5 GiB) plus working memory. This is an inherent inefficiency of the r7a.2xlarge choice — the price of sufficient RAM ceiling.

**Potential optimization — `--outSAMtype None`**: The original pipeline produces sorted BAM files, which occasionally require 20+ GiB of additional memory for sorting. By switching to `--outSAMtype None` (since only gene counts are needed), we eliminate:
- BAM sorting memory spikes (cause of 1% OOM errors)
- ~20 GiB of disk I/O per sample
- Estimated 10–15% reduction in per-sample STAR execution time

This optimization was not applied in the reference experiments and represents an improvement over their design.

### 4.4 Missing Benchmarks and Measurement Gaps

| Gap | Impact | Recommended measurement |
|---|---|---|
| `fasterq-dump` I/O throughput vs. gp3 provisioning | May be over-provisioning disk throughput for small files | Profile fasterq-dump disk I/O on gp3 125 MiB/s vs. 500 MiB/s for median file size |
| NCBI SRA download rate limits under concurrency | Could throttle at >50 concurrent prefetch calls | Test prefetch throughput with 10/50/100 concurrent clients |
| `--outSAMtype None` impact on STAR runtime | Estimated 10–15% saving but not validated at scale | Run A/B comparison on 100 samples |
| EFS vs. NFS for index distribution at >50 workers | EFS scales but has higher latency; impact on index load time unknown | Benchmark STAR `--genomeLoad` from EFS vs. NFS |
| Memory usage with `--outSAMtype None` | Should eliminate OOM errors but not validated | Monitor peak RSS across 1000 samples |
| Early stopping overhead | Monitoring daemon adds CPU/disk overhead | Measure daemon CPU usage relative to STAR |
| Spot interruption recovery time | 8.3 min measured for index reload; could samples be checkpointed? | Evaluate STAR checkpoint feasibility for large files |

---

## 5. Error Handling

### 5.1 Download Failures

| Error | Detection | Response |
|---|---|---|
| `prefetch` network timeout | Non-zero exit code | Retry up to 3 times with exponential backoff (30s, 60s, 120s). SRA Toolkit has built-in retry logic. |
| SRA file not found / access denied | `prefetch` error output | Log to DynamoDB with status `NOT_FOUND`. Delete SQS message (no retry). |
| Disk full during download | Exit code + df check | Should not occur with 550 GiB provisioning. If triggered, log and terminate sample. |
| Partial download / corruption | `fasterq-dump` fails on corrupt SRA | Retry prefetch from scratch (SRA files are atomic). |

### 5.2 Alignment Failures

| Error | Detection | Response |
|---|---|---|
| STAR OOM | Exit code 137 (SIGKILL) or STAR error log | Log to DynamoDB with status `OOM`. With `--outSAMtype None`, this should be rare. Do not retry (same file will OOM again). Move to DLQ. |
| Low mapping rate (<30%) | Early stopping monitor reads `Log.progress.out` after 10% of reads processed | Kill STAR process, log with status `LOW_MAPPING_RATE`, delete FASTQ, proceed to next sample. Saves ~23% of total STAR compute time. |
| STAR crash / segfault | Non-zero exit code ≠ 137 | Retry once. If fails again, log with status `STAR_ERROR` and move to DLQ. |
| Index not loaded / NFS unavailable | STAR error on genome load | Worker enters wait loop (30s intervals, max 10 min). If NFS unresponsive, terminate instance (ASG replaces it). |

### 5.3 Early Stopping Implementation

Based on the validated approach from Kica et al. (2024, 2025):

1. A monitoring daemon (lightweight Python script) polls STAR's `Log.progress.out` file every 5 seconds during alignment.
2. `Log.progress.out` reports the percentage of mapped reads at each progress checkpoint.
3. After ≥10% of total reads have been processed, if the mapping rate is below 30%, the daemon sends SIGTERM to the STAR process.
4. The worker logs the early termination with the observed mapping rate and moves to the next sample.
5. **Impact**: In the reference experiment, 3.8% of samples (38/1000) were early-terminated, saving 19.5% of total STAR execution time. At full scale (7,250 files), this translates to ~160 hours of saved compute time across 50 workers.

### 5.4 Spot Instance Interruptions

- **Detection**: EC2 metadata endpoint provides 2-minute warning before spot termination.
- **Response**: Worker catches the termination notice, logs current sample state to DynamoDB with status `SPOT_INTERRUPTED`, and stops processing. The SQS message visibility timeout expires, making the sample available for another worker.
- **Impact**: In the reference experiment (50 spot r7a.2xlarge), 138 interruptions occurred over 1,102.5 node-hours, wasting 2.9% of total runtime. Each interruption costs one index reload (~8.3 minutes).
- **Mitigation**: Use Spot placement score API to select the AZ with highest availability. Consider capacity-optimized allocation strategy.

### 5.5 Idempotency and Deduplication

- Before starting processing, each worker checks DynamoDB for the SRA ID. If a record with status `COMPLETED` exists, the worker deletes the SQS message and moves on (preventing duplicate work from redriven messages).
- All DynamoDB writes use conditional expressions to prevent race conditions.

---

## 6. Data Flow and Storage Lifecycle

### 6.1 Per-Sample Data Flow

```
Time ──────────────────────────────────────────────────────────►

NCBI S3 ──prefetch──► local EBS: $SRA_ID/$SRA_ID.sra (0.2–30 GB)
                       │
                       ▼ fasterq-dump
                       local EBS: ${SRA_ID}_1.fastq, ${SRA_ID}_2.fastq (1.5–510 GB)
                       │  ← DELETE $SRA_ID.sra
                       ▼ STAR alignment
                       local EBS: ${SRA_ID}ReadsPerGene.out.tab (200 KB)
                       local EBS: ${SRA_ID}Log.final.out (2 KB)
                       │  ← DELETE *.fastq
                       ▼ upload
                       S3: s3://atlas-results/{tissue}/{SRA_ID}/ReadsPerGene.out.tab
                       S3: s3://atlas-results/{tissue}/{SRA_ID}/Log.final.out
                       DynamoDB: {sra_id, tissue, status, mapping_rate, timestamp, ...}
                       │  ← DELETE local results
                       ▼ (worker polls next SQS message)
```

### 6.2 Peak Disk Usage per Worker

| Phase | Files on disk | Size (median 2.5 GB SRA) | Size (max 30 GB SRA) |
|---|---|---|---|
| After prefetch | SRA file | 2.5 GB | 30 GB |
| During fasterq-dump | SRA + partial FASTQ + temp | ~22 GB | ~270 GB |
| After fasterq-dump, SRA deleted | 2× FASTQ | ~19 GB | ~510 GB |
| During STAR | 2× FASTQ + STAR temp | ~21 GB | ~530 GB |
| After STAR, FASTQ deleted | Gene counts + log | ~0.2 MB | ~0.2 MB |

**550 GiB EBS is sufficient** for all file sizes in the 200 MB–30 GB SRA range.

### 6.3 Aggregate Data Volumes

| Data type | Total volume | Storage location | Retention |
|---|---|---|---|
| Input SRA files (compressed) | ~17 TB | NCBI S3 (not copied) | N/A |
| Intermediate FASTQ (per sample, transient) | ~130 TB aggregate | Worker local EBS | Deleted immediately |
| Gene count files | ~1.5 GB (7,250 × 200 KB) | S3 | Permanent |
| STAR logs | ~15 MB (7,250 × 2 KB) | S3 | Permanent |
| Normalized matrices (20 tissues) | ~200 MB | S3 | Permanent |
| DynamoDB metadata | ~10 MB | DynamoDB | Permanent |

---

## 7. STAR Index Distribution

### 7.1 Primary Strategy: NFS on Dedicated EC2 Instance

**Setup:**
1. Launch a c6in.xlarge on-demand instance in the target AZ.
2. Attach a 50 GiB gp3 EBS volume; format and mount as NFS export.
3. Build or download the STAR genome index (Ensembl release 111, toplevel FASTA + GTF):
   ```bash
   STAR --runMode genomeGenerate \
        --runThreadN 8 \
        --genomeDir /mnt/nfs/star_index \
        --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
        --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
        --limitGenomeGenerateRAM 168632691637
   ```
   Index generation takes ~1 hour on a 16-vCPU instance. The resulting index is 29.5 GiB (release 111 is 3× smaller than release 108's 85 GiB, and produces 12× faster alignments).
4. Export via NFS: `/mnt/nfs/star_index *(ro,sync,no_subtree_check)`

**Worker initialization:**
1. Worker mounts NFS share: `mount -t nfs4 $NFS_IP:/mnt/nfs/star_index /mnt/index`
2. STAR loads the index from the NFS mount directly into shared memory using `--genomeLoad LoadAndKeep`. This takes ~5–10 minutes per worker.
3. Subsequent STAR invocations on the same worker reuse the in-memory index (`--genomeLoad LoadAndKeep`), avoiding repeated loads.

**Performance:** 50 workers can load the index in parallel within ~14 minutes (validated experimentally). The NFS server's network is saturated during this phase but idle afterward.

### 7.2 Alternative: Amazon EFS

For deployments exceeding 50 workers, Amazon EFS (Elastic File System) provides auto-scaling throughput:
- Provisioned throughput mode: 1 GiB/s serves ~100 workers in ~5 minutes.
- Higher cost (~$0.30/GiB-month for storage + throughput charges) but eliminates NFS server management.
- Recommended for >100 worker deployments or when spot interruptions cause frequent index reloads.

### 7.3 Future Option: S3 Express One Zone

S3 Express One Zone provides single-digit millisecond latency and high throughput. Storing the 29.5 GiB index on S3 Express and having each worker copy it to local EBS at startup could eliminate the NFS server entirely. Estimated copy time: ~2 minutes at 300 MB/s. This approach avoids cross-AZ transfer costs and scales to any number of workers.

---

## 8. Quality Filtering

### 8.1 Pre-Alignment Filtering (Metadata-Based)

Applied during SRA ID selection, before any compute is consumed:

| Filter | Criterion | Rationale |
|---|---|---|
| Species | Human (Homo sapiens) in SRA metadata | Exclude non-human data. Note: metadata may be inaccurate. |
| Platform | Illumina | Standardize read characteristics |
| Library layout | Paired-end | Required by STAR parameters |
| Compressed size | 200 MB – 30 GB | Exclude empty/corrupt files (<200 MB) and extremely large files (>30 GB) that exceed disk provisioning |
| Tissue type | Match target tissue list | Ensure coverage of 20 tissues |

**Limitation**: Metadata filtering is imperfect. The NCBI SRA metadata query can return false positives (non-human data labeled as human). This is why 400 samples are selected per tissue despite only needing 100–200 — a 2× oversampling factor to absorb quality filtering losses.

### 8.2 During-Alignment Filtering (Early Stopping)

- **Mapping rate threshold**: 30% (configurable)
- **Minimum reads processed**: 10% of total reads in the file
- **Trigger**: If mapping rate < 30% after 10% of reads, STAR is killed
- **Root causes for low mapping**: Non-human DNA/RNA contamination, single-cell data mislabeled as bulk RNA-seq, heavily degraded samples
- **Expected rejection rate**: ~3.8% of samples (based on reference experiment)

### 8.3 Post-Alignment Filtering

After STAR completes, before including in DESeq2 normalization:

| Filter | Criterion | Action |
|---|---|---|
| Final mapping rate | < 30% (from Log.final.out) | Exclude from normalization |
| Total mapped reads | < 1 million | Exclude (insufficient depth for reliable quantification) |
| Excessive rRNA content | > 50% of reads mapping to rRNA genes | Exclude (library prep failure) |
| Gene detection | < 5,000 genes with ≥ 10 reads | Exclude (possible contamination or wrong tissue) |

### 8.4 Tissue-Level Quality Gate

- Require ≥100 samples passing all quality filters per tissue before running DESeq2 normalization.
- If a tissue type has <100 passing samples after processing all 400 candidates, flag for manual review and potentially expand the input dataset.
- Target: 100–200 good-quality samples per tissue type.

---

## 9. Cost Estimation

### 9.1 Compute Costs

**STAR alignment workers (50 × r7a.2xlarge Spot):**

| Parameter | Value |
|---|---|
| Total samples | 7,250 |
| Mean processing time per sample | 8 minutes |
| Total compute time | 7,250 × 8 min = 966.7 hrs (single-threaded equivalent) |
| With 50 workers | 966.7 / 50 = 19.3 hrs wall clock |
| Total node-hours | 50 × 22 hrs (incl. init + tail) = 1,100 node-hours |
| Spot price (r7a.2xlarge) | ~$0.27/hr (55% discount from $0.6086) |
| **Compute cost** | **1,100 × $0.27 = $297** |

With early stopping saving 23% of STAR time (which is 71% of pipeline time): effective STAR time reduction = 0.23 × 0.71 = 16.3% overall. This is already factored into the 8-minute mean.

**NFS server (c6in.xlarge On-demand):**

| Parameter | Value |
|---|---|
| Duration | ~24 hrs |
| Price | $0.456/hr |
| **Cost** | **$11** |

**DESeq2 normalization (r7a.2xlarge On-demand):**

| Parameter | Value |
|---|---|
| Duration | ~2 hrs (20 tissues × ~5 min each) |
| Price | $0.6086/hr |
| **Cost** | **$1.22** |

### 9.2 Storage Costs

**EBS (gp3, 550 GiB per worker):**

| Parameter | Value |
|---|---|
| Volume cost | $0.08/GiB-month. 550 GiB × 50 workers = 27,500 GiB |
| Duration | ~1 day (~1/30 month) |
| Base cost | 27,500 × $0.08 / 30 = $73.33 |
| Provisioned throughput (500 MiB/s, above 125 MiB/s free tier) | 375 MiB/s extra × $0.040/MiB/s-month × 50 workers / 30 = $25 |
| **Total EBS cost** | **~$98** |

**S3 storage:**
- Results: ~2 GB total, negligible cost (~$0.05/month)
- PUT requests: 7,250 × 2 files = 14,500 PUTs = $0.07

### 9.3 Data Transfer Costs

| Transfer | Cost |
|---|---|
| SRA downloads from NCBI S3 (same region) | Free (public dataset) |
| NFS cross-AZ (if applicable) | 50 workers × 29.5 GiB × $0.01/GB = $14.75 |
| S3 uploads (same region) | Free |
| **Total data transfer** | **$0 – $15** |

### 9.4 Other Services

| Service | Cost |
|---|---|
| SQS | ~$0.50 (7,250 messages × 3 polls each × $0.40/million) |
| DynamoDB | ~$1 (7,250 writes × $1.25/million) |
| CloudWatch | ~$5 (custom metrics, log groups) |

### 9.5 Total Cost Summary

| Component | Cost | % |
|---|---|---|
| EC2 Spot compute | $297 | 63% |
| EBS storage | $98 | 21% |
| NFS server | $11 | 2% |
| Data transfer | $0–15 | 0–3% |
| Other (SQS, DynamoDB, CW, DESeq2) | $8 | 2% |
| **Contingency (spot interruptions, retries, ~10%)** | **~$42** | **9%** |
| **Total estimated cost** | **~$460–$475** | **100%** |
| **Cost per sample** | **~$0.065** | — |

This aligns closely with the reference experiment result of $477 for 7,216 files.

**On-demand comparison:** Using on-demand instances instead of spot would cost ~$0.6086/hr × 1,100 hrs = $669 for compute alone, bringing total to ~$780 — roughly 65% more expensive.

### 9.6 Cost Optimization Opportunities

| Optimization | Estimated savings | Feasibility |
|---|---|---|
| `--outSAMtype None` (skip BAM) | 10–15% of STAR time → ~$30–45 | High (validated approach, no BAM needed) |
| Reduce EBS to 300 GiB (drop >10 GB files) | ~$40 (covers 97% of files) | Medium (need separate queue for large files) |
| Use gp3 baseline throughput (125 MiB/s) | ~$25 (throughput provisioning) | Low (risks I/O bottleneck on large files) |
| Savings Plans / Reserved Instances | Not applicable (short-duration workload) | N/A |

---

## 10. Testing Approach

### 10.1 Phase 1: Unit Validation (1–2 samples, manual)

**Objective**: Verify tool invocations, parameters, and data flow on a single EC2 instance.

**Steps:**
1. Launch one r7a.2xlarge on-demand instance with the custom AMI.
2. Build STAR index from Ensembl release 111 genome + GTF.
3. Run the complete pipeline manually for 2 SRA IDs (one small ~1 GB, one medium ~5 GB):
   ```bash
   prefetch $SRA_ID
   fasterq-dump --split-files $SRA_ID
   STAR --genomeDir /mnt/index \
        --readFilesIn ${SRA_ID}_1.fastq ${SRA_ID}_2.fastq \
        --runThreadN 8 \
        --quantMode GeneCounts \
        --outSAMtype None \
        --outFileNamePrefix STAR_${SRA_ID}
   ```
4. Verify outputs: `ReadsPerGene.out.tab` exists, `Log.final.out` shows >30% mapping rate.
5. Run DESeq2 normalization on the 2 gene count files to verify the R script works end-to-end.

**Validation criteria:**
- Gene count file has ~60,000 rows (one per gene)
- Mapping rate is plausible (57–87% for good samples)
- DESeq2 produces a normalized counts TSV without errors
- Peak disk usage matches predictions

**Duration**: ~1 hour. **Cost**: ~$1.

### 10.2 Phase 2: Integration Test (50 samples, automated)

**Objective**: Validate the full cloud architecture (SQS, NFS, DynamoDB, auto scaling, early stopping).

**Steps:**
1. Deploy infrastructure via Terraform (or CloudFormation): SQS queue, DynamoDB table, NFS server, ASG with 5 workers.
2. Load 50 SRA IDs (from 3–4 tissue types, including known low-quality samples) into SQS.
3. Start workers and observe:
   - SQS message consumption and deletion
   - NFS index load timing (5 workers in parallel)
   - Early stopping triggering on low-quality samples
   - DynamoDB records for all 50 samples
   - S3 uploads for successful samples
4. Intentionally terminate one instance to test spot interruption handling.
5. Run DESeq2 normalization on a completed tissue type.

**Validation criteria:**
- All 50 samples processed (some rejected by quality filters)
- No messages left in queue or DLQ (except intentional failures)
- Terminated instance's sample was reprocessed by another worker
- CloudWatch metrics show expected CPU/memory patterns
- Total time matches prediction: 50 × 8 min / 5 workers = ~80 min

**Duration**: ~2 hours. **Cost**: ~$10.

### 10.3 Phase 3: Scale Test (500 samples, full automation)

**Objective**: Validate performance at 10% scale and extrapolate to full dataset.

**Steps:**
1. Load 500 SRA IDs (25 per tissue type) into SQS.
2. Run with 25 workers (half of full scale).
3. Measure:
   - Throughput (samples/hour) — compare to prediction of 187/hr
   - Spot interruption rate
   - Early stopping rate
   - Memory usage distribution (confirm `--outSAMtype None` eliminates OOM)
   - EBS I/O throughput utilization
   - NFS server load during initialization
4. Identify any samples that fail in unexpected ways.

**Validation criteria:**
- Throughput within 15% of prediction
- Zero OOM errors (with `--outSAMtype None`)
- Early stopping rate ~3–5%
- All 20 tissue types have at least some successful samples

**Duration**: ~3 hours. **Cost**: ~$30.

### 10.4 Phase 4: Full Production Run (7,250 samples)

**Objective**: Process the complete dataset.

**Steps:**
1. Load all 7,250 SRA IDs (up to 400 per tissue) into SQS.
2. Deploy 50 workers.
3. Monitor via CloudWatch dashboard:
   - Active instances (ASG size)
   - SQS queue depth (approach to zero)
   - DynamoDB write rate
   - Per-tissue completion counts
4. Trigger DESeq2 normalization as each tissue type reaches ≥100 qualifying samples.
5. After completion, review DLQ for failed samples, investigate root causes.

**Duration**: ~22 hours. **Cost**: ~$460–475.

### 10.5 Validation of Final Output

- Verify 20 normalized count matrices (one per tissue type)
- Each matrix should have 100–200 columns (samples) × ~60,000 rows (genes)
- Spot-check: compare expression profiles of housekeeping genes (GAPDH, ACTB) across tissues — should show consistent high expression
- Cross-tissue comparison: tissue-specific markers should show expected patterns (e.g., albumin high in liver, insulin high in pancreas-adjacent tissues)
- Generate QC report: distribution of mapping rates, gene detection rates, and DESeq2 size factors per tissue

---

## 11. Infrastructure as Code and Deployment

### 11.1 Terraform Modules

```
modules/
├── vpc/          # VPC, subnet (single AZ), security groups
├── nfs/          # c6in.xlarge + EBS + NFS setup, STAR index
├── sqs/          # Input queue + dead-letter queue
├── dynamodb/     # Metadata table (sra_id as partition key)
├── s3/           # Results bucket with lifecycle policies
├── asg/          # Launch template, AMI, ASG (min=0, max=50, desired=50)
├── iam/          # Instance profiles (SQS, S3, DynamoDB, CloudWatch access)
└── monitoring/   # CloudWatch dashboard, alarms
```

### 11.2 Deployment Sequence

1. `terraform apply -target=module.vpc` — create network
2. `terraform apply -target=module.nfs` — launch NFS server, build/load STAR index (~1 hr)
3. `terraform apply -target=module.sqs -target=module.dynamodb -target=module.s3` — create supporting services
4. Run SRA ID loader script to populate SQS queue
5. `terraform apply -target=module.asg` — launch workers (they auto-connect to NFS, poll SQS)
6. Monitor until SQS queue is empty
7. Run DESeq2 normalization
8. `terraform destroy` — tear down all infrastructure

### 11.3 Monitoring and Observability

**CloudWatch Dashboard:**
- SQS: ApproximateNumberOfMessagesVisible (queue depth), NumberOfMessagesReceived
- ASG: GroupInServiceInstances (running workers)
- Per-instance: CPUUtilization, MemoryUtilization (via CloudWatch agent)
- Custom metrics: samples_completed, samples_failed, early_stopped (published by worker script)
- DynamoDB: ConsumedWriteCapacityUnits

**Alarms:**
- SQS DLQ depth > 0 → SNS notification (investigate failures)
- ASG instances < desired capacity for > 30 min → spot capacity issue
- No SQS messages received for > 30 min while queue non-empty → worker stall

---

## 12. Double Queue Architecture (Advanced Optimization)

As identified in the reference paper's future work, a dual-queue architecture can improve resource utilization:

**Queue 1 — Small files (SRA < 10 GiB, ~97% of samples):**
- Workers use 300 GiB EBS (smaller, cheaper)
- Peak FASTQ size ~75 GiB; lower throughput provisioning (250 MiB/s) sufficient
- Lower OOM risk; smaller BAM sorts (if BAM were produced)

**Queue 2 — Large files (SRA 10–30 GiB, ~3% of samples):**
- Workers use 550 GiB EBS
- Higher throughput provisioning (500 MiB/s)
- Assigned to on-demand instances (large files more impacted by spot interruption — a 30-minute alignment restarted from scratch wastes more than an 8-minute one)

**Impact**: Estimated ~15% reduction in EBS costs ($15 savings). Additionally reduces tail latency by ensuring large files don't block small-file workers.

---

## 13. Risk Assessment and Mitigation

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| Spot capacity insufficient for 50× r7a.2xlarge in one AZ | Medium | Delayed start, reduced throughput | Use capacity-optimized strategy; diversify across r7a/r7i/r6a families |
| NCBI SRA download throttling at high concurrency | Low | Slower download stage | Rate-limit prefetch calls; use SRA Toolkit's built-in retry logic |
| NFS server failure | Low | All workers stall | Use EBS snapshots for quick recovery; consider EFS for HA |
| Genome index version mismatch | Low | Incorrect results | Pin Ensembl release 111 in build script; store index on S3 as backup |
| SRA metadata false positives (>5% non-human) | Medium | Wasted compute, fewer valid samples | Early stopping catches most; expand input sample pool if needed |
| Cost overrun from retries/interruptions | Low | ~10% budget increase | 10% contingency built into estimate; monitor cost in real-time |
| STAR version incompatibility with index | Low | Alignment failures | Pin STAR 2.7.10b in AMI; validate in Phase 1 testing |

---

## 14. Summary of Key Performance Metrics

| Metric | Value |
|---|---|
| Total samples | 7,250 |
| Total input data | ~17 TB (compressed SRA) |
| Total FASTQ data processed | ~130 TB |
| Worker instance type | r7a.2xlarge (8 vCPU, 64 GiB RAM) |
| Number of workers | 50 (Spot) |
| Mean processing time per sample | ~8 minutes |
| Throughput | ~375 samples/hour |
| Wall-clock time (including init) | ~22 hours |
| Total node-hours | ~1,100 |
| Early stopping savings | ~23% of STAR time |
| Spot savings | ~50–60% vs. on-demand |
| Average CPU utilization | 58% (pipeline), 78% (STAR) |
| Average RAM utilization | 45–55% of 64 GiB |
| Total estimated cost | ~$460–475 |
| Cost per sample | ~$0.065 |
| Expected quality-pass rate | ~96% of samples |
| Final output per tissue | 100–200 samples in normalized count matrix |
