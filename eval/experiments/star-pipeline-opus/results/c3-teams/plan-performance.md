# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas: Performance-Oriented Implementation Plan

---

## 1. Executive Summary

This plan describes a scalable, cost-efficient AWS pipeline that processes ~7,250 RNA-seq samples from the NCBI Sequence Read Archive (SRA) into uniformly normalized gene expression matrices covering 20 human tissue types. The architecture is based on validated designs from Kica et al. (2024, 2025) and leverages EC2 Spot instances, SQS-based work distribution, NFS-hosted STAR index distribution, and application-level optimizations (early stopping, right-sized instances) to achieve an estimated total cost of ~$480 and a wall-clock time of ~22 hours with 50 parallel workers.

---

## 2. Architecture Overview

### 2.1 High-Level Components

```
┌──────────────┐     ┌──────────┐     ┌───────────────────────────────────┐
│ NCBI SRA     │     │ SQS      │     │  EC2 Spot Worker Pool (ASG)       │
│ (S3, us-east-1)│◄───│ Queue    │◄────│  r7a.2xlarge × 50                │
└──────────────┘     │ (SRA IDs)│     │  8 vCPU, 64 GiB RAM              │
                     └──────────┘     │  550 GB GP3 EBS each             │
                                      │  Custom AMI w/ STAR, SRA Toolkit │
                                      └──────────┬────────────────────────┘
                                                  │
                     ┌──────────────┐             │ mount NFS
                     │ NFS Server   │◄────────────┘
                     │ c6in.xlarge  │
                     │ STAR Index   │
                     │ (29.5 GiB)   │
                     └──────────────┘

Results → S3 bucket (gene counts, logs, normalized matrices)
Metadata → DynamoDB (per-sample status, metrics, timing)
Monitoring → CloudWatch (CPU, memory, disk, custom metrics)
```

### 2.2 AWS Services Used

| Service | Role |
|---|---|
| **EC2 Spot Instances** (r7a.2xlarge) | Worker nodes running the three-stage per-sample pipeline |
| **EC2 On-Demand** (c6in.xlarge) | NFS server hosting the STAR genome index |
| **Auto Scaling Group (ASG)** | Manages worker fleet size, replaces terminated Spot instances |
| **SQS** | Work queue distributing SRA IDs to workers; provides at-least-once delivery and visibility timeout |
| **S3** | Persistent storage for results (gene counts, normalized matrices, logs) |
| **DynamoDB** | Tracks per-sample processing status, prevents duplicate work, stores alignment metrics |
| **CloudWatch** | Real-time monitoring of CPU, memory, disk utilization, and custom pipeline metrics |
| **EBS (GP3)** | Block storage on each worker for intermediate files (SRA, FASTQ, BAM) |
| **Terraform** | Infrastructure-as-code for reproducible deployment |

---

## 3. Pipeline Stages: Detailed Design

### 3.1 Stage 0: Infrastructure Setup (One-Time)

**STAR Genome Index Generation**
- Build the index from `Homo_sapiens.GRCh38.dna.toplevel.fa` (Ensembl release 111) and the corresponding GTF annotation file.
- Use a single r7a.2xlarge instance (or larger) with the command:
  ```bash
  STAR --runThreadN 8 --runMode genomeGenerate \
       --genomeDir /index_hg38 \
       --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
       --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
       --limitGenomeGenerateRAM 60000000000
  ```
- Output: 29.5 GiB index (release 111 is 3× smaller and 12× faster than release 108).
- Store index on the NFS server and also archive to S3 for reproducibility.

**NFS Server Setup**
- Launch a `c6in.xlarge` instance (4 vCPU, 8 GiB RAM, up to 25 Gbps network).
- Attach a 50 GB GP3 EBS volume, copy the STAR index from S3.
- Export the index directory via NFS (read-only).
- A single c6in.xlarge serves the 29.5 GiB index to 50 workers in ~14 minutes during initialization.

**Custom AMI**
- Base: Amazon Linux 2023
- Pre-installed: STAR 2.7.10b, SRA Toolkit 3.0.x (`prefetch`, `fasterq-dump`), R with DESeq2, Python 3 (orchestration scripts), AWS CLI, CloudWatch agent.
- NFS client packages pre-configured.

**SQS Queue Population**
- Query NCBI SRA metadata for each of the 20 tissue types: human origin, Illumina platform, paired-end, compressed size 200 MB–30 GB.
- Select up to 400 SRA IDs per tissue (8,000 total candidates) to yield 100–200 good-quality samples per tissue after quality filtering.
- Push all SRA IDs as individual messages to the SQS queue with tissue-type metadata attributes.

### 3.2 Stage 1: Download and Convert (Per-Sample)

**Tool invocations:**
```bash
# Download SRA file from NCBI (hosted on S3 in us-east-1)
prefetch --max-size 35G $SRA_ID -O /local/sra/

# Convert to paired-end FASTQ
fasterq-dump --split-files --threads 4 --temp /local/tmp \
    /local/sra/$SRA_ID/$SRA_ID.sra -O /local/fastq/
```

**Resource profile:**
- Network-bound (downloading from NCBI S3 in same region).
- `fasterq-dump` is I/O-intensive; requires temporary disk space up to 3× the SRA file size.
- Duration: 2–15 minutes per sample depending on file size.
- Disk footprint: SRA file (0.2–30 GB) + FASTQ files (~7.5× SRA size on average, up to 17×) + temp space.

**Cleanup:** Delete SRA file immediately after FASTQ conversion succeeds. Delete temporary fasterq-dump files.

### 3.3 Stage 2: Alignment with STAR (Per-Sample)

**Tool invocation:**
```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/index_hg38 \
     --readFilesIn ${SRA_ID}_1.fastq ${SRA_ID}_2.fastq \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /local/star_output/STAR_${SRA_ID}_ \
     --outTmpDir /local/tmp/star_${SRA_ID}
```

**Resource profile:**
- CPU-intensive: uses all 8 vCPUs during mapping phase.
- Memory: STAR loads 29.5 GiB index into RAM + 1–20 GiB for BAM sorting (typically 1–2 GiB, outliers up to 20 GiB). The 64 GiB on r7a.2xlarge provides sufficient headroom.
- Duration: 3–120 minutes per sample (mean ~8 minutes); STAR accounts for 70–75% of total per-sample pipeline time.
- Disk I/O: reads FASTQ (potentially 200+ GB for the largest files), writes BAM.

**Early stopping optimization (critical for performance):**
- Monitor `Log.progress.out` during alignment. After 10% of reads have been processed, check the intermediate mapping rate.
- If the mapping rate is below 30%, terminate the STAR process immediately.
- This saves an estimated 23% of total STAR execution time across the full dataset (validated in the large-scale experiment by Kica et al. 2025).
- Inputs identified for early termination are typically single-cell sequencing data mislabeled in SRA metadata, or non-human contamination.

**Index loading:**
- On worker initialization, STAR uses `--genomeLoad LoadAndKeep` to load the index from NFS into shared memory once.
- Subsequent alignments on the same worker reuse the loaded index (no re-loading penalty).
- Index loading takes 5–10 minutes per worker from NFS.

**Outputs:** `STAR_${SRA_ID}_ReadsPerGene.out.tab` (gene-level counts), `STAR_${SRA_ID}_Log.final.out` (alignment metrics).

**Cleanup:** Delete FASTQ files and BAM files after extracting gene counts and logs. Only retain `ReadsPerGene.out.tab` and `Log.final.out`.

### 3.4 Stage 3: Normalization with DESeq2 (Per-Tissue, Batch)

**Execution:** Runs once per tissue type after all samples for that tissue have completed alignment.

**Tool invocation (R script):**
```r
library(DESeq2)

# Import gene count matrices from all samples for one tissue
count_files <- list.files(path = tissue_dir, pattern = "ReadsPerGene.out.tab")
# Build count matrix from STAR GeneCounts column 2 (unstranded)
count_matrix <- build_count_matrix(count_files)

# Create DESeq2 dataset and normalize
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = sample_metadata,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts,
            file = paste0(tissue_name, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

**Resource profile:**
- Lightweight compared to alignment: minutes per tissue, minimal CPU/memory.
- Can run on a single small instance or as a final step on one of the workers.
- Requires all gene count files for a tissue to be collected first (download from S3).

---

## 4. Pipeline Orchestration

### 4.1 Worker Loop (Per-Instance)

Each EC2 worker runs a continuous loop:

```
1. Initialize:
   a. Mount NFS share (STAR index)
   b. Load STAR index into shared memory (5-10 min)
   c. Configure SRA Toolkit for cloud-based access

2. Processing loop:
   a. Poll SQS for next SRA ID (long polling, 20s)
   b. If no message: sleep, then poll again; exit after N empty polls
   c. Process sample:
      i.   prefetch + fasterq-dump  → FASTQ files
      ii.  STAR alignment with early stopping → gene counts
      iii. Upload results to S3
      iv.  Record status + metrics in DynamoDB
      v.   Delete local intermediate files
   d. Delete SQS message (acknowledge completion)
   e. Return to step 2a
```

### 4.2 Job Dependencies

```
Per-sample (embarrassingly parallel):
  Download → Convert → Align → Upload counts

Per-tissue (barrier synchronization):
  All samples for tissue X complete → Collect counts from S3 → DESeq2 normalization

Overall:
  All tissues normalized → Final atlas assembly
```

### 4.3 SQS Configuration

| Parameter | Value | Rationale |
|---|---|---|
| Visibility timeout | 120 minutes | Longest samples take up to 2 hours end-to-end |
| Message retention | 14 days | Allows for restarts and debugging |
| Receive wait time | 20 seconds | Long polling reduces empty responses |
| Dead letter queue | After 3 receives | Captures persistently failing samples for manual inspection |
| Max in-flight | 50 per worker | One at a time per worker (sequential processing on each node) |

### 4.4 DynamoDB Schema

```
Table: pipeline_status
  Partition key: sra_id (String)
  Attributes:
    - tissue_type (String)
    - status (String): QUEUED | DOWNLOADING | ALIGNING | COMPLETED | FAILED | EARLY_STOPPED
    - worker_id (String)
    - start_time, end_time (Number, epoch)
    - mapping_rate (Number)
    - uniquely_mapped_reads (Number)
    - input_size_bytes (Number)
    - star_duration_seconds (Number)
    - error_message (String, optional)
```

---

## 5. Resource Management

### 5.1 Instance Selection: Why r7a.2xlarge

Based on extensive benchmarking (Kica et al. 2025, Table 1):

| Instance | vCPU | Cores | RAM | On-demand $/h | STAR time (50 files) | Total cost (50 files) |
|---|---|---|---|---|---|---|
| r6a.2xlarge | 8 | 4 | 64 GiB | $0.4536 | 8.00 h | $3.63 |
| r6i.2xlarge | 8 | 4 | 64 GiB | $0.5040 | 8.04 h | $4.05 |
| **r7a.2xlarge** | **8** | **8** | **64 GiB** | **$0.6086** | **5.48 h** | **$3.33** |
| r7i.2xlarge | 8 | 4 | 64 GiB | $0.5292 | 7.66 h | $4.05 |

**Key findings:**
- r7a.2xlarge (AMD EPYC 9R14, 8 physical cores, no SMT) is both fastest and cheapest per sample.
- 8 vCPU is the sweet spot: STAR efficiency drops noticeably beyond 8 threads (84% efficiency at 16 threads on m7a.large for 2 GiB files, worse with SMT).
- 64 GiB RAM accommodates the 29.5 GiB STAR index + BAM sorting overhead (typically 1–2 GiB, outliers up to 20 GiB) + OS and tool overhead.
- Memory-to-CPU ratio of 8 GiB/vCPU matches STAR's memory-intensive profile; lower ratios waste CPU during non-alignment steps.

### 5.2 Storage: EBS GP3 Configuration

| Parameter | Value | Rationale |
|---|---|---|
| Volume size | 550 GB | Accommodates the largest FASTQ expansion: 30 GB SRA × 17× = 510 GB + temp space |
| Throughput | 500 MiB/s | Sufficient for STAR I/O; higher throughput has diminishing returns |
| IOPS | 3,000 | Baseline GP3 default; adequate for sequential read/write patterns |

**Note:** 97% of input files are <10 GB compressed, producing <75 GB FASTQ. The 550 GB provisioning handles the worst-case 3% of files up to 30 GB. A dual-queue architecture (Section 9.2) could reduce disk requirements for the small-file queue to ~150 GB.

### 5.3 Auto Scaling Group Configuration

| Parameter | Value |
|---|---|
| Min instances | 0 |
| Desired instances | 50 |
| Max instances | 60 |
| Instance type | r7a.2xlarge (primary), r6a.2xlarge (fallback) |
| Capacity type | Spot (50–60% discount) |
| Allocation strategy | capacity-optimized (reduces interruption risk) |
| Health check grace period | 15 minutes (index loading time) |

### 5.4 Spot Instance Considerations

- r7a.2xlarge Spot discount: ~50–60% (on-demand $0.6086/h → Spot ~$0.24–0.30/h).
- In a validated 1000-file experiment, only 5 interruptions occurred across 50 instances, losing <1% of total runtime.
- In the large-scale 7,216-file experiment, 138 interruptions occurred but still saved 50% on compute costs.
- **Interruption handling:** If a Spot instance is terminated, the SRA ID returns to the SQS queue after the visibility timeout expires (120 min). A replacement instance picks it up. No checkpoint mechanism is needed because mean per-sample processing time is ~8 minutes.
- **Risk mitigation:** Use `capacity-optimized` allocation strategy; specify multiple AZs and fallback instance types (r6a.2xlarge, r7i.2xlarge).

---

## 6. Data Flow and Storage Lifecycle

### 6.1 Per-Sample Data Flow

```
Stage       Local Disk                  S3                          Cleanup
──────────────────────────────────────────────────────────────────────────────
Download    /local/sra/{ID}.sra         —                           —
Convert     /local/fastq/{ID}_1.fastq   —                           Delete .sra
            /local/fastq/{ID}_2.fastq
Align       /local/star/STAR_{ID}_*     —                           Delete .fastq
Upload      —                           s3://atlas/{tissue}/{ID}/   Delete all local
                                          ReadsPerGene.out.tab
                                          Log.final.out
Normalize   (batch on coordinator)      s3://atlas/{tissue}/        —
                                          normalized_counts.tsv
```

### 6.2 Storage Budget Per Worker

| Data | Size Range | Typical | Notes |
|---|---|---|---|
| SRA file | 0.2–30 GB | 2.5 GB | Deleted after FASTQ conversion |
| FASTQ files (paired) | 1.5–510 GB | 18.75 GB | ~7.5× SRA average, 17× worst case |
| fasterq-dump temp | up to 1× FASTQ | ~18 GB | Concurrent with conversion |
| STAR output (BAM + counts) | 0.5–50 GB | ~5 GB | BAM deleted, only counts kept |
| STAR temp directory | 1–20 GB | ~2 GB | Deleted after alignment |
| **Peak concurrent** | **up to ~550 GB** | **~45 GB** | During conversion of largest files |

### 6.3 S3 Storage (Persistent)

| Data | Size | Retention |
|---|---|---|
| Gene count files (7,250 × ~1 MB) | ~7.3 GB | Permanent |
| Alignment logs (7,250 × ~5 KB) | ~36 MB | Permanent |
| Normalized matrices (20 tissues × ~50 MB) | ~1 GB | Permanent |
| STAR index archive | 29.5 GB | Permanent |
| **Total S3** | **~38 GB** | — |

---

## 7. Error Handling

### 7.1 Download Failures

| Error | Detection | Response |
|---|---|---|
| `prefetch` network timeout | Non-zero exit code | Retry up to 3 times with exponential backoff (30s, 60s, 120s) |
| SRA file not found / access denied | `prefetch` error message | Mark as FAILED in DynamoDB, log error, move to next sample |
| Corrupted SRA file | `fasterq-dump` fails validation | Re-download once; if fails again, mark FAILED |
| Disk full during conversion | `fasterq-dump` error | Should not occur with 550 GB provisioning; log as critical error |

### 7.2 Alignment Failures

| Error | Detection | Response |
|---|---|---|
| Low mapping rate (<30%) | Early stopping monitor on `Log.progress.out` after 10% of reads | Kill STAR process, mark EARLY_STOPPED, record partial mapping rate |
| Out of memory (BAM sort) | STAR exit code / OOM killer in dmesg | Mark FAILED; 1.7% of samples may exceed 60% of 64 GiB RAM; these are outlier large files |
| STAR crash / segfault | Non-zero exit code | Retry once; if fails again, mark FAILED |
| Timeout (>2 hours) | Wrapper script timer | Kill STAR, mark FAILED (likely corrupted/anomalous input) |

### 7.3 Spot Instance Interruption

- AWS provides a 2-minute warning via instance metadata.
- Worker script catches the warning, logs current state to DynamoDB (status: INTERRUPTED), and performs graceful shutdown.
- The SQS message becomes visible again after visibility timeout, and another worker retries.
- No data loss: intermediate files on the terminated instance's EBS are discarded (ephemeral).

### 7.4 Quality Filtering Summary

Samples are filtered at multiple stages:

1. **Pre-pipeline (metadata filtering):** Human, Illumina, paired-end, 200 MB–30 GB compressed size.
2. **During alignment (early stopping):** Mapping rate <30% after 10% of reads → terminate early.
3. **Post-alignment (quality gate):** Final mapping rate <30% or uniquely mapped reads <1 million → exclude from normalization.
4. **Per-tissue minimum:** Require at least 100 passing samples per tissue; if below threshold, add more candidates from the broader SRA metadata pool.

---

## 8. Index Distribution Strategy

### 8.1 Primary: NFS Server

- A single `c6in.xlarge` instance (up to 25 Gbps network) serves the 29.5 GiB STAR index via NFS.
- Workers mount the NFS share read-only at `/mnt/nfs/index_hg38`.
- STAR loads the index from NFS directly into shared memory (`--genomeLoad LoadAndKeep`).
- **Loading time:** 50 workers loading simultaneously takes ~14 minutes (validated experimentally).
- **Cost:** c6in.xlarge On-Demand ~$0.2268/h × 24 h = ~$5.44 for entire experiment duration.
- **Cross-AZ data transfer:** ~$0.30 per worker initialization (29.5 GiB × $0.01/GB). For 50 workers: ~$15. For 60 workers (with replacements after Spot interruptions): ~$18.

### 8.2 Alternative Approaches (Future Optimization)

| Approach | Pros | Cons |
|---|---|---|
| **Amazon EFS** | Managed, no server to maintain, auto-scaling | Higher per-GB cost, potentially slower for burst reads |
| **S3 Express One Zone** | Very high throughput, no cross-AZ cost | Requires copying index to local storage before loading |
| **EBS Snapshot + fast restore** | Each worker gets its own copy | Higher storage cost, slower than NFS for shared read |
| **Pre-baked AMI with index** | Zero initialization time | 29.5 GB AMI is slow to launch, inflexible if index changes |

The NFS approach is validated, simple, and cost-effective for the target scale of 50 workers.

---

## 9. Performance Analysis and Bottleneck Identification

### 9.1 Time Behavior

**Per-sample processing time breakdown** (from large-scale experiment, n=7,216):

| Phase | Mean Duration | % of Total | Variance |
|---|---|---|---|
| Download (prefetch) | ~1.5 min | ~12% | High (depends on file size and NCBI throughput) |
| Convert (fasterq-dump) | ~1.5 min | ~12% | Proportional to file size |
| Alignment (STAR) | ~8 min | ~71% | High (3 min to 120 min; file-size dependent) |
| Upload results to S3 | ~0.5 min | ~5% | Low |
| **Total per-sample** | **~11.5 min** | **100%** | — |

**Wall-clock time estimate for full dataset (50 workers):**

- Total samples: 7,250
- Samples per worker: 7,250 / 50 = 145
- Mean per-sample time: 11.5 minutes
- Per-worker sequential time: 145 × 11.5 min = 1,668 min ≈ 27.8 hours
- With early stopping saving 23% of STAR time (71% of total): effective savings ~16% → 27.8 × 0.84 ≈ 23.4 hours
- Add initialization overhead: 14 min index loading → **~23.6 hours wall-clock**

**Total node-hours:** 50 workers × 23.6 h = 1,180 node-hours (consistent with the paper's reported 1,102.5 node-hours for 7,216 files).

### 9.2 Identified Bottlenecks and Scalability Ceilings

#### Bottleneck 1: Large File Tail Effect
- **Problem:** SRA files range from 200 MB to 30 GB. The largest files (3% >10 GB) take 60–120 minutes to process, while typical files complete in 5–15 minutes. If large files cluster on a few workers toward the end, they create a "tail" where most workers are idle while a few process large files.
- **Impact:** Can add 1–2 hours to wall-clock time.
- **Mitigation:** Sort SQS messages by file size (largest first) so large files are processed early while all workers are active. Alternatively, implement a dual-queue architecture: a "large" queue (SRA >10 GiB) and a "small" queue (<10 GiB), with workers draining the large queue first.
- **Missing benchmark:** No measured distribution of per-sample completion times segmented by file size bucket. This should be captured in the pilot run.

#### Bottleneck 2: NFS Index Distribution at Scale
- **Problem:** The NFS server becomes a bottleneck if worker count exceeds ~50–60, as all workers attempt to load the 29.5 GiB index simultaneously during initialization.
- **Impact:** Index loading time increases linearly beyond the server's network capacity. A c6in.xlarge at 25 Gbps can serve ~3.1 GB/s; 50 workers each loading 29.5 GiB need 50 × 29.5 = 1,475 GiB total transfer → ~475 seconds (8 min) at full bandwidth, but in practice takes 14 min due to NFS overhead.
- **Scalability ceiling:** Beyond ~80 workers, loading time exceeds 20 minutes and becomes a significant fraction of the initialization cost. At 200 workers, it would take ~56 minutes.
- **Mitigation for larger scale:** Use a larger NFS server (c6in.2xlarge), multiple NFS replicas, or migrate to Amazon EFS / S3 Express One Zone.

#### Bottleneck 3: NCBI Download Throughput
- **Problem:** All workers download from NCBI's S3 bucket simultaneously. While NCBI's infrastructure is robust, per-client throttling or transient load could slow downloads.
- **Impact:** Download phase is typically 12% of per-sample time; if throttled, it could double.
- **Missing benchmark:** No measured aggregate download throughput at 50-worker concurrency. The pilot should measure this.
- **Mitigation:** Implement exponential backoff and retry; stagger worker startup slightly (30-second intervals) to avoid thundering herd on NCBI.

#### Bottleneck 4: SQS Message Processing Rate
- **Problem:** At 50 workers polling SQS, the request rate is manageable (~3 requests/min per worker = 150 requests/min total). SQS supports millions of requests per second, so this is not a bottleneck.
- **Assessment:** No bottleneck at current scale. Would remain non-bottleneck even at 1,000 workers.

#### Bottleneck 5: EBS I/O for Large Files
- **Problem:** GP3 baseline of 500 MiB/s throughput and 3,000 IOPS. For the largest files (30 GB SRA → ~500 GB FASTQ), `fasterq-dump` writes heavily.
- **Impact:** At 500 MiB/s, writing 500 GB takes ~17 minutes. This is acceptable but dominates processing time for the largest files.
- **Mitigation:** For a dual-queue architecture, the large-file workers could use GP3 with provisioned 1,000 MiB/s throughput.
- **Missing benchmark:** EBS I/O wait time as a fraction of per-sample time, segmented by file size.

#### Bottleneck 6: Spot Instance Availability
- **Problem:** Requesting 50 r7a.2xlarge Spot instances simultaneously in a single AZ may not be fully satisfied.
- **Impact:** In the large-scale experiment, workers were unable to reach target count at the beginning (visible in Fig. 9). This delayed the ramp-up phase.
- **Mitigation:** Spread across multiple AZs (accepting cross-AZ NFS transfer costs); specify fallback instance types in the ASG launch template (r6a.2xlarge, r7i.2xlarge); use `capacity-optimized` allocation strategy.

#### Bottleneck 7: Memory Pressure from BAM Sorting Outliers
- **Problem:** STAR BAM sorting typically uses 1–2 GiB but outliers can require up to 20 GiB. Combined with the 29.5 GiB index, peak memory can reach ~50 GiB on 64 GiB instances.
- **Impact:** 1% of samples fail with OOM errors during BAM sorting (observed in the large-scale experiment).
- **Mitigation:** Set `--limitBAMsortRAM 20000000000` (20 GB) in STAR to cap BAM sorting memory. Files that exceed this limit fail gracefully and are marked FAILED. Since we over-sample (400 per tissue), losing 1% is acceptable.

### 9.3 Resource Utilization Analysis

From the large-scale experiment (Kica et al. 2025):

| Metric | Value | Assessment |
|---|---|---|
| Average CPU utilization (whole pipeline) | 58% | Moderate; non-STAR phases (download, convert) are I/O-bound, not CPU-bound |
| Average CPU utilization (STAR only) | 78% | Good; STAR efficiently uses available cores |
| RAM utilization (93% of instances) | 45–55% of 64 GiB | 29–35 GiB used; index is 29.5 GiB + working memory |
| RAM utilization (1.7% of instances) | >60% of 64 GiB | Outlier BAM sorting; 64 GiB headroom is justified |
| STAR share of total pipeline time | 71% | Dominant phase; optimizations here have highest impact |
| Disk utilization peak | ~45 GB typical, ~550 GB worst case | 550 GB provisioning is adequate |

**Utilization gaps and improvement opportunities:**
- CPU underutilization during download/convert phases (12% + 12% = 24% of time at low CPU). Could overlap download of next sample with alignment of current sample via pipelining (concurrent two-sample processing per worker), but this would require careful disk space management.
- RAM overprovisioned for 93% of files. A dual-queue with 48 GiB instances for small files (via ECS Fargate as in the serverless paper) could save costs, but adds architectural complexity.

---

## 10. Cost Estimation

### 10.1 Compute Costs

**EC2 Spot Workers (r7a.2xlarge):**
- Spot price: ~$0.27/h (55% discount from $0.6086 on-demand)
- Total node-hours: ~1,180 h
- Cost: 1,180 × $0.27 = **$318.60**

**NFS Server (c6in.xlarge, On-Demand):**
- Price: $0.2268/h
- Duration: ~30 h (setup + full experiment + teardown margin)
- Cost: 30 × $0.2268 = **$6.80**

**Index generation instance (one-time):**
- r7a.2xlarge On-Demand for ~1 hour: **$0.61**

### 10.2 Storage Costs

**EBS GP3 (550 GB per worker):**
- GP3 pricing: $0.08/GB-month
- 50 volumes × 550 GB × (24 h / 730 h per month) = 50 × 550 × 0.033 = **$907.50** (if billed per-month rate)
- More accurately: 50 × 550 GB × $0.08/GB-month × (1 day / 30 days) = **$73.33**
- Additional provisioned throughput: 500 MiB/s (375 MiB/s above baseline) at $0.040/MiB/s-month × 50 volumes × (1/30 month) = **$25.00**
- **Total EBS: ~$98**

**S3 (results storage):**
- ~38 GB at $0.023/GB-month: negligible (~$0.87/month ongoing)

**NFS server EBS (50 GB):**
- Negligible: ~$0.13 for 1 day

### 10.3 Data Transfer

**Cross-AZ NFS transfer (index loading):**
- 60 worker initializations (50 + replacements) × 29.5 GiB × $0.01/GB = **$17.70**

**S3 uploads (results):**
- Intra-region, free. PUT requests: 7,250 × 2 files × $0.005/1000 = **$0.07**

### 10.4 Other Services

| Service | Cost |
|---|---|
| DynamoDB (on-demand, ~15K writes + reads) | ~$0.02 |
| SQS (~50K messages) | ~$0.02 |
| CloudWatch (custom metrics) | ~$3.00 |

### 10.5 Total Cost Summary

| Category | Cost | % |
|---|---|---|
| EC2 Spot (workers) | $318.60 | 66.4% |
| EC2 On-Demand (NFS + index gen) | $7.41 | 1.5% |
| EBS storage | $98.00 | 20.4% |
| Data transfer | $17.70 | 3.7% |
| Other (DynamoDB, SQS, CloudWatch, S3) | $4.00 | 0.8% |
| **Buffer (10% contingency for Spot interruption retries)** | **$34.00** | **7.1%** |
| **Total estimated** | **~$480** | **100%** |

**Per-sample cost:** $480 / 7,250 = **~$0.066 per SRA file** (consistent with the paper's reported $0.066).

### 10.6 Cost Sensitivity Analysis

| Scenario | Change | Impact |
|---|---|---|
| Spot price increases to $0.36/h (40% discount instead of 55%) | +$106 | Total ~$586 |
| No early stopping (23% more STAR time) | +$73 | Total ~$553 |
| 100 workers instead of 50 (faster, but more interruptions) | Wall-clock ~12h, cost +$40 (more Spot replacements) | Total ~$520 |
| On-Demand instead of Spot | +$395 | Total ~$875 |
| Dual-queue with 200 GB EBS for small files | –$40 EBS savings | Total ~$440 |

---

## 11. Testing Approach

### 11.1 Phase 1: Single-Instance Validation (1–2 hours)

**Goal:** Verify tool installation, data flow, and correct output format on a single r7a.2xlarge instance.

**Steps:**
1. Launch one r7a.2xlarge On-Demand instance from the custom AMI.
2. Set up NFS server with STAR index.
3. Manually process 3 known-good SRA samples (small, medium, large file sizes) and 1 known-bad sample (expected to trigger early stopping).
4. Verify:
   - FASTQ files are correctly paired.
   - STAR produces `ReadsPerGene.out.tab` with expected gene count format.
   - Early stopping correctly terminates low-mapping-rate samples.
   - `Log.final.out` contains expected alignment statistics.
   - Results upload correctly to S3.
   - DynamoDB records are created with correct fields.

### 11.2 Phase 2: Small-Scale Integration Test (4–6 hours)

**Goal:** Validate orchestration, SQS flow, and worker lifecycle with a small fleet.

**Steps:**
1. Queue 50 SRA IDs (2–3 per tissue, mix of file sizes).
2. Launch ASG with 5 Spot workers.
3. Monitor:
   - SQS message consumption rate and visibility timeout behavior.
   - Worker initialization (NFS mount, index loading).
   - End-to-end processing time per sample.
   - DynamoDB status updates.
   - CloudWatch metrics (CPU, memory, disk).
4. Intentionally terminate one worker to verify SQS message re-delivery.
5. After all 50 samples complete, run DESeq2 normalization on one tissue subset.
6. Validate normalized count matrix format and values.

**Measurements to capture:**
- Per-sample time breakdown (download, convert, align, upload).
- NFS index loading time with 5 concurrent workers.
- Aggregate NCBI download bandwidth.
- EBS I/O metrics (throughput, IOPS, latency).
- Memory high-water mark during STAR alignment.

### 11.3 Phase 3: Medium-Scale Stress Test (12–18 hours)

**Goal:** Validate at ~10% scale to confirm cost model and identify scaling issues.

**Steps:**
1. Queue 700 SRA IDs (~35 per tissue).
2. Launch ASG with 20 Spot workers.
3. Let the pipeline run to completion without manual intervention.
4. Analyze:
   - Spot interruption count and impact.
   - Distribution of processing times (identify tail latency).
   - Error rates by category (download failure, low mapping rate, OOM, timeout).
   - Early stopping trigger rate (expected ~4% based on prior experiments).
   - Total cost (validate against projection of ~$48).
5. Run DESeq2 normalization for all tissues.
6. Review gene expression matrices for biological plausibility (e.g., tissue-specific markers).

### 11.4 Phase 4: Full-Scale Execution (~24 hours)

**Steps:**
1. Populate SQS with all ~7,250 (up to 8,000) SRA IDs.
2. Launch ASG with 50 workers.
3. Monitor via CloudWatch dashboard:
   - Active instance count vs. desired.
   - SQS queue depth (approximate number of messages).
   - DynamoDB write throughput.
   - Per-tissue completion progress.
4. After queue is drained, trigger DESeq2 normalization batch job.
5. Validate all 20 tissue matrices.
6. Tear down all infrastructure (ASG to 0, terminate NFS server, detach/delete EBS volumes).

### 11.5 Validation Criteria

| Criterion | Target |
|---|---|
| Per-tissue sample count (after filtering) | ≥100 good-quality samples |
| Overall success rate | ≥95% of queued samples either COMPLETED or correctly EARLY_STOPPED |
| Mapping rate for COMPLETED samples | >30% (by definition of quality gate) |
| Gene count matrix dimensions | ~60,000 genes × 100–200 samples per tissue |
| Normalized counts non-negative | All values ≥ 0 |
| Known tissue markers present | Tissue-specific genes show expected high expression |
| Total cost within 20% of estimate | < $576 |

---

## 12. Operational Runbook

### 12.1 Infrastructure Deployment (Terraform)

```
terraform/
├── main.tf              # Provider, backend config
├── vpc.tf               # VPC, subnets (us-east-1, multi-AZ)
├── nfs.tf               # NFS server instance, security group, EBS
├── workers.tf           # Launch template, ASG, Spot config
├── queue.tf             # SQS queue + dead letter queue
├── storage.tf           # S3 bucket, DynamoDB table
├── monitoring.tf        # CloudWatch dashboard, alarms
├── iam.tf               # IAM roles (worker: S3, SQS, DynamoDB, CloudWatch)
└── variables.tf         # Configurable: worker_count, instance_type, ebs_size
```

### 12.2 Monitoring Dashboard

CloudWatch dashboard with:
- Active EC2 instances (from ASG)
- SQS: ApproximateNumberOfMessagesVisible (queue depth), NumberOfMessagesReceived
- DynamoDB: count of COMPLETED, FAILED, EARLY_STOPPED items
- Per-instance: CPUUtilization, MemoryUtilization (via CloudWatch agent), DiskUtilization
- Custom metric: samples_processed_per_minute

### 12.3 Alerting

| Alarm | Condition | Action |
|---|---|---|
| Worker count <40 for >30 min | ASG cannot fill Spot capacity | Notify; consider adding fallback instance types or switching to On-Demand |
| DLQ message count >0 | Persistently failing samples | Investigate root cause |
| Error rate >10% in 1-hour window | Systematic failure | Pause ASG, investigate |
| NFS server unhealthy | EC2 status check failure | Auto-recover (EC2 auto-recovery) |

---

## 13. Summary of Key Performance Decisions

| Decision | Rationale | Validated By |
|---|---|---|
| r7a.2xlarge instances | Best cost-efficiency for STAR (8 physical cores, 64 GiB, AMD EPYC 9R14) | Kica et al. 2025, Table 1 |
| 8 threads for STAR | Optimal efficiency; >8 threads shows diminishing returns | Kica et al. 2025, Figs. 5-7 |
| Early stopping at 30% mapping rate after 10% of reads | Saves 23% of total STAR time; identifies non-human/single-cell data | Kica et al. 2024, 2025 |
| Ensembl release 111 index | 12× faster and 3× smaller than release 108 | Kica et al. 2024 |
| NFS for index distribution | 14 min to serve 50 workers; simple, cost-effective | Kica et al. 2025 |
| Spot instances | 50–60% cost reduction with <3% time waste from interruptions | Kica et al. 2025, Fig. 8-9 |
| 550 GB GP3 EBS | Handles worst-case FASTQ expansion (17× for 30 GB SRA) | Kica et al. 2025, Section 4.3 |
| SQS + DynamoDB for orchestration | At-least-once delivery, deduplication, persistent state tracking | Kica et al. 2025, Section 4.4 |
| 50 parallel workers | Balances wall-clock time (~24h), Spot availability, and NFS server capacity | Kica et al. 2025, Section 7 |

---

## 14. Risks and Open Questions

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Spot capacity shortage for r7a.2xlarge in us-east-1 | Medium | Slower processing (fewer workers) | Multi-AZ, fallback instance types |
| NCBI SRA throttling at 50 concurrent downloads | Low | Extended download times | Exponential backoff, staggered starts |
| NFS server single point of failure | Low | All workers stall | EC2 auto-recovery; keep index on S3 for re-provisioning |
| STAR version incompatibility with new index | Low | Incorrect gene counts | Pin STAR version in AMI; validate in Phase 1 |
| SRA metadata false positives >50% for some tissues | Medium | Insufficient good samples per tissue | Over-sample (400 per tissue); monitor per-tissue yield in real-time |
| EBS costs higher than estimated (volume lifecycle) | Low | 10–20% cost overrun | Terraform destroys volumes promptly after experiment |

**Open questions for pilot runs:**
1. What is the actual Spot price for r7a.2xlarge in us-east-1 at time of execution?
2. What is the per-tissue early stopping rate? (Varies significantly: some tissues may have 50% false positives in SRA metadata.)
3. What is the aggregate download throughput from NCBI at 50-worker concurrency?
4. What fraction of samples require >40 GiB RAM during BAM sorting?
5. Can index loading be parallelized across AZs with multiple NFS replicas without unacceptable cross-AZ cost?
