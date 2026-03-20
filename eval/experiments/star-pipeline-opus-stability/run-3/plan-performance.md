# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas — Performance-Focused Implementation Plan

---

## 1. Architecture Overview

The pipeline processes ~7,250 paired-end RNA-seq samples across 20 human tissue types through three sequential stages: **Download/Convert → STAR Alignment → DESeq2 Normalization**. The architecture uses **AWS Batch** as the primary orchestrator, **Amazon S3** for durable storage, and **Amazon ECR** for containerized tool images. All compute runs in **us-east-1** to minimize data transfer latency from the NCBI SRA archive hosted in the same region.

### High-Level Data Flow

```
NCBI SRA (us-east-1)
    │  prefetch + fasterq-dump
    ▼
S3: s3://atlas-pipeline/fastq/{tissue}/{SRR_ID}/
    │  STAR alignment (--quantMode GeneCounts)
    ▼
S3: s3://atlas-pipeline/counts/{tissue}/{SRR_ID}/
    │  DESeq2 normalization (per tissue)
    ▼
S3: s3://atlas-pipeline/results/{tissue}/normalized_counts.tsv
```

---

## 2. Pipeline Orchestration

### 2.1 Orchestration Engine: AWS Step Functions + AWS Batch

- **AWS Step Functions** manages the top-level workflow: per-tissue fan-out, per-sample fan-out within each tissue, quality gate aggregation, and final normalization trigger.
- **AWS Batch** executes the compute-intensive containerized jobs (download, alignment, normalization).
- **Alternative considered**: Nextflow on AWS Batch. While Nextflow is widely used in genomics, Step Functions provides native AWS integration, built-in retry/error handling, and avoids the operational overhead of running a Nextflow head node. For a pipeline with only three well-defined stages (not a complex DAG), Step Functions is sufficient.

### 2.2 Job Dependencies and Parallelism

| Stage | Parallelism Model | Dependency |
|---|---|---|
| Download/Convert | Per-sample, up to 200 concurrent jobs | None (entry point) |
| Alignment | Per-sample, up to 100 concurrent jobs | Requires FASTQ from Stage 1 |
| Normalization | Per-tissue (20 jobs total) | Requires all passing counts for that tissue |

**Concurrency limits** are enforced via AWS Batch job queue fair-share scheduling and Step Functions `MaxConcurrency` on Map states.

### 2.3 Workflow Structure

```
Step Function: ProcessAtlas
  ├── Parallel: BuildStarIndex (one-time, if not cached)
  └── Map: ForEachTissue (20 iterations)
       └── Map: ForEachSample (100–400 per tissue)
            ├── BatchJob: DownloadAndConvert
            ├── BatchJob: StarAlignment (depends on download)
            └── Pass: RecordResult
       └── Task: QualityGate (filter by mapping rate)
       └── BatchJob: DESeq2Normalization (per tissue)
```

### 2.4 Scheduling Throughput

- Step Functions Map state supports up to 10,000 concurrent iterations — well above the ~400 samples/tissue maximum.
- AWS Batch dispatches jobs to a managed compute environment with auto-scaling. Job submission rate is throttled by the Step Functions StartExecution API (default 500 state transitions/sec), which is not a bottleneck for ~7,250 total samples.

### 2.5 Potential Bottleneck: Job Scheduling Latency

AWS Batch managed compute environments take 2–5 minutes to launch new EC2 instances. With 7,250 jobs and a concurrency cap of ~200, the fleet needs ~36 scaling cycles. **Mitigation**: pre-warm the compute environment by setting `minvCpus` to a non-zero value (e.g., 200 vCPUs) before launching the pipeline, then reset to 0 after completion.

---

## 3. Resource Management

### 3.1 Instance Sizing

| Stage | Instance Type | vCPUs | RAM | Rationale |
|---|---|---|---|---|
| Download/Convert | c6i.xlarge (Spot) | 4 | 8 GB | I/O-bound; fasterq-dump uses ~4 threads effectively; minimal RAM |
| STAR Alignment | r6i.4xlarge (Spot) | 16 | 128 GB | STAR index requires ~32 GB RAM for GRCh38; alignment uses 8–12 threads; 128 GB provides headroom for BAM sorting and GeneCounts |
| STAR Index Build | r6i.4xlarge (On-Demand) | 16 | 128 GB | One-time job; ~40 min; needs ~100 GB RAM with full GRCh38 + GTF |
| DESeq2 | r6i.xlarge (Spot) | 4 | 32 GB | R single-threaded; 100–200 count files per tissue fit in ~8 GB |

**Why r6i.4xlarge for alignment (not r6i.2xlarge)?** The original SLURM scripts allocate 180 GB and 12 threads. STAR's shared-memory genome index is ~27 GB for GRCh38, but alignment working memory plus sorted BAM output can spike to 40–60 GB for large samples (30 GB compressed SRA → ~100 GB FASTQ → substantial intermediate data). The 128 GB of r6i.4xlarge provides a 2× safety margin while keeping costs reasonable at Spot pricing.

### 3.2 Spot Instance Strategy

- All production jobs use **Spot instances** (60–80% discount over On-Demand).
- r6i.4xlarge Spot price in us-east-1: ~$0.30–0.40/hr (vs. $1.008 On-Demand).
- c6i.xlarge Spot: ~$0.05–0.07/hr (vs. $0.17 On-Demand).
- **Spot interruption handling**: AWS Batch automatically retries interrupted Spot jobs on a different instance. Each job definition sets `attempts: 3` with exponential backoff.
- **Capacity diversification**: The Batch compute environment uses `SPOT_CAPACITY_OPTIMIZED` allocation strategy across r6i.4xlarge, r6i.8xlarge, r5.4xlarge, and r5a.4xlarge to reduce interruption probability.

### 3.3 Scalability Ceiling: Spot Capacity

At peak, the alignment stage needs ~100 concurrent r6i.4xlarge instances (1,600 vCPUs). In us-east-1, this is well within typical Spot capacity for memory-optimized instances. However, if a sudden demand spike occurs (e.g., AWS re:Invent week), Spot availability can drop. **Mitigation**: the compute environment includes an On-Demand fallback (`BEST_FIT_PROGRESSIVE` with mixed allocation) that activates if Spot capacity is unavailable for >10 minutes.

### 3.4 Storage Provisioning

| Storage Tier | Purpose | Size | Type |
|---|---|---|---|
| Instance EBS (gp3) | Download scratch, FASTQ conversion, STAR temp files | 500 GB per alignment instance, 200 GB per download instance | Ephemeral, launch template |
| S3 Standard | FASTQ files, count files, final results | ~50 TB peak (FASTQ expansion from 17 TB compressed) | Durable |
| S3 Intelligent-Tiering | Archival of final results + logs | ~500 GB | Long-term |

**EBS throughput bottleneck**: Default gp3 volumes provide 3,000 IOPS and 125 MB/s. STAR alignment of large files benefits from higher throughput. The launch template configures gp3 volumes with **6,000 IOPS and 400 MB/s throughput** (additional cost: ~$0.02/hr per instance). For the largest samples (>10 GB FASTQ per mate), this prevents I/O from becoming the alignment bottleneck.

**Missing benchmark**: The exact I/O profile of fasterq-dump writing paired-end FASTQ to EBS has not been benchmarked in this plan. If fasterq-dump's write throughput exceeds 125 MB/s (likely for large files with multiple threads), the download instances also need provisioned IOPS, adding ~$0.01/hr per instance.

---

## 4. Container Images and Tool Versions

Three Docker images, stored in Amazon ECR:

| Image | Contents | Size |
|---|---|---|
| `atlas-sra-tools` | SRA Toolkit 3.1.x (prefetch, fasterq-dump), aws-cli, pigz | ~800 MB |
| `atlas-star` | STAR 2.7.11b, samtools, aws-cli | ~500 MB |
| `atlas-deseq2` | R 4.3+, DESeq2, tximport, readr, dplyr, aws-cli | ~1.5 GB |

Images are built via CodeBuild and tagged with tool version + pipeline version for reproducibility.

---

## 5. Detailed Stage Implementation

### 5.1 Stage 1: Download and Convert

**Container**: `atlas-sra-tools`

**Steps per sample**:
1. `prefetch --max-size 35G ${SRR_ID}` — downloads compressed SRA file to local EBS (~2.3 GB median, up to 30 GB).
2. `fasterq-dump --split-3 --threads 4 --temp /scratch/tmp ${SRR_ID}` — converts to paired-end FASTQ files on local EBS.
3. `pigz -p 4 ${SRR_ID}_1.fastq ${SRR_ID}_2.fastq` — compress FASTQs with parallel gzip.
4. `aws s3 cp` — upload compressed FASTQs to S3.
5. Clean up local SRA and uncompressed files.

**Timing estimate** (per sample):
- Prefetch: 2–15 min (median ~5 min for 2.3 GB at ~50 MB/s from SRA on S3 in same region)
- fasterq-dump: 3–10 min (median ~5 min)
- Compression + upload: 2–5 min
- **Total: ~12–30 min per sample** (median ~15 min)

**Throughput at scale**: With 200 concurrent download jobs, the pipeline processes ~800 samples/hr. The full 7,250 samples complete in **~9 hours**.

**Bottleneck: SRA download throttling.** NCBI may rate-limit concurrent prefetch connections from the same IP range/AWS account. If throttling is detected (via monitoring prefetch error codes or slowdown below 5 MB/s), reduce concurrency to 100 and enable exponential backoff. Alternatively, use the SRA data hosted on AWS Open Data (`s3://sra-pub-run-odp/`) with direct S3-to-S3 copy, which avoids NCBI API throttling entirely.

**Bottleneck: fasterq-dump temporary space.** fasterq-dump creates large temporary files — roughly 6–8× the compressed SRA size. A 30 GB SRA file needs ~200 GB scratch space. The 200 GB EBS volume on download instances is insufficient for the largest files. **Mitigation**: the job definition checks SRA file size from metadata before submission and routes files >10 GB to instances with 500 GB EBS volumes (same instance type, different launch template).

### 5.2 Stage 2: STAR Alignment

**Container**: `atlas-star`

**Pre-requisite**: STAR genome index must be available.

**Steps per sample**:
1. Download compressed FASTQs from S3 to local EBS.
2. Decompress FASTQs (`pigz -d`).
3. Run STAR alignment:
   ```bash
   STAR \
     --runThreadN 12 \
     --genomeDir /ref/star_index \
     --readFilesIn ${SRR_ID}_1.fastq ${SRR_ID}_2.fastq \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /output/STAR_${SRR_ID}_ \
     --outTmpDir /scratch/star_tmp
   ```
4. Parse `STAR_${SRR_ID}_Log.final.out` to extract mapping rate.
5. Upload `STAR_${SRR_ID}_ReadsPerGene.out.tab` (gene counts) and `Log.final.out` to S3.
6. **Discard BAM** — not needed for gene-level atlas; saves ~80% of output storage.
7. Clean up local files.

**Timing estimate** (per sample):
- S3 download + decompress: 3–8 min
- STAR alignment (12 threads, ~40M paired-end reads median): **5–15 min** (STAR processes ~550M reads/hr at 12 threads; median sample at 40M reads → ~4.4 min alignment; large samples with 200M+ reads → 20+ min)
- Upload + cleanup: 1–2 min
- **Total: ~10–25 min per sample** (median ~15 min)

**Throughput at scale**: With 100 concurrent alignment jobs, the pipeline processes ~400 samples/hr. The full 7,250 samples complete in **~18 hours**.

**Combined Stage 1+2 throughput**: Since alignment (18 hr) is the bottleneck, the overall pipeline (excluding normalization) takes approximately **20 hours** with staggered execution — download jobs feed alignment jobs in a streaming fashion.

### 5.3 STAR Genome Index Distribution

The STAR genome index for GRCh38 is ~27–30 GB. Three distribution strategies evaluated:

| Strategy | Latency | Cost | Complexity |
|---|---|---|---|
| **A. S3 download per job** | 3–5 min per job | S3 GET costs ($0.0004/GB × 30 GB × 7,250 = ~$87) | Low |
| **B. EBS snapshot in launch template** | <1 min (pre-attached) | Snapshot storage (~$1.50/mo) + EBS volume cost | Medium |
| **C. Amazon FSx for Lustre (linked to S3)** | Sub-second (shared FS) | ~$0.14/GB/mo × 30 GB = ~$4.20/mo; plus throughput cost | High |

**Recommended: Strategy B — EBS snapshot.** The STAR index is built once, stored as an EBS snapshot, and the alignment compute environment's launch template attaches a volume created from this snapshot. Every alignment instance boots with the index already on a dedicated EBS volume mounted at `/ref/star_index`. No download latency, no per-job cost, and the 30 GB volume adds ~$0.08/hr in gp3 costs per instance.

**Why not shared memory (`--genomeLoad LoadAndKeep`)?** AWS Batch schedules one container per instance in this configuration (the container requests ~100 GB of the 128 GB available). Running multiple alignment containers per instance to amortize index loading would require r6i.8xlarge (256 GB, $2.016/hr On-Demand) and careful vCPU/memory partitioning. The added complexity is not justified given that EBS snapshot distribution eliminates the index loading bottleneck entirely.

### 5.4 Stage 3: DESeq2 Normalization

**Container**: `atlas-deseq2`

**Steps per tissue**:
1. List all passing gene count files in `s3://atlas-pipeline/counts/{tissue}/`.
2. Download all `ReadsPerGene.out.tab` files for the tissue.
3. Run R script:
   ```r
   library(DESeq2)
   # Import gene counts from STAR output (column 2 = unstranded, 3 = sense, 4 = antisense)
   count_matrix <- read_star_counts(count_files)  # custom function
   col_data <- data.frame(sample = sample_ids, condition = rep("baseline", length(sample_ids)))
   dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = col_data, design = ~ 1)
   dds <- estimateSizeFactors(dds)
   normalized_counts <- counts(dds, normalized = TRUE)
   write.table(normalized_counts, file = "normalized_counts.tsv", sep = "\t", quote = FALSE)
   ```
4. Upload `normalized_counts.tsv` and size factors log to S3.

**Note on design formula**: The original scripts use `design = ~ condition` (stimulus vs. control). For the atlas baseline, we use `design = ~ 1` (intercept-only) since all samples are treated as baseline representatives of the tissue type. Size factor normalization is independent of the design formula.

**Timing**: With 100–200 count files per tissue, normalization completes in **2–5 minutes** per tissue. All 20 tissues run in parallel → **5 minutes total**.

**Resource usage**: Peak memory for DESeq2 with 200 samples × ~60,000 genes is ~4 GB. The r6i.xlarge (32 GB) is oversized but allows headroom for edge cases with more genes or samples.

---

## 6. Error Handling

### 6.1 Download Failures

| Error | Detection | Response |
|---|---|---|
| SRA file not found (404) | prefetch exit code ≠ 0 | Mark sample as `DOWNLOAD_FAILED`, skip; log and continue |
| Network timeout | prefetch hangs >30 min | Job timeout kills container; AWS Batch retries (up to 3 attempts) |
| Corrupted download | fasterq-dump fails with checksum error | Retry from prefetch (attempt 2/3); if persistent, mark as `CORRUPT` |
| Disk full | fasterq-dump exits with I/O error | Job routed to wrong launch template; alert and re-route to large-EBS template |
| NCBI rate limiting | prefetch slows to <1 MB/s or returns HTTP 429 | Reduce concurrency dynamically via Step Functions; add jitter to retry |

### 6.2 Alignment Failures

| Error | Detection | Response |
|---|---|---|
| STAR out of memory | STAR exit code, dmesg OOM killer | Retry on r6i.8xlarge (256 GB); if still fails, mark as `ALIGN_FAILED` |
| STAR segfault/crash | Non-zero exit code, no Log.final.out | Retry up to 3 times; if persistent, mark as `ALIGN_FAILED` |
| Low mapping rate (<50%) | Parse `Log.final.out`, extract `Uniquely mapped reads %` | Mark sample as `LOW_QUALITY`; exclude from normalization |
| Very low mapping rate (<20%) | Same parsing | Flag as likely non-human or contaminated; mark `REJECTED` |
| Timeout (>2 hours) | AWS Batch job timeout | Likely very large file; retry on r6i.8xlarge with 4-hour timeout |

### 6.3 Normalization Failures

| Error | Detection | Response |
|---|---|---|
| Too few passing samples (<30) | Pre-normalization count check | Alert; attempt normalization with available samples; flag tissue as low-confidence |
| DESeq2 convergence failure | R script error output | Likely caused by outlier sample; remove highest-leverage sample and retry |
| Memory exhaustion | OOM exit code | Unlikely with r6i.xlarge; retry on r6i.2xlarge |

### 6.4 Centralized Error Tracking

All job outcomes are written to a **DynamoDB table** (`atlas_job_status`) with attributes:
- `srr_id` (partition key), `tissue` (sort key), `stage`, `status`, `attempt`, `error_message`, `mapping_rate`, `timestamp`

A **CloudWatch Dashboard** displays:
- Jobs in progress / completed / failed per stage
- Mapping rate distribution per tissue
- Spot interruption rate
- Cost accumulation

---

## 7. Quality Filtering

### 7.1 Pre-Alignment Filtering (metadata-based)

Before submitting samples to the pipeline, filter the SRA metadata query results:
- **Organism**: Homo sapiens (NCBI taxon ID 9606)
- **Platform**: Illumina
- **Layout**: PAIRED
- **File size**: 200 MB – 30 GB (compressed SRA)
- **Library strategy**: RNA-Seq
- **Library source**: TRANSCRIPTOMIC

This yields the ~400 candidates per tissue type.

### 7.2 Post-Alignment Filtering (quality-based)

After STAR alignment, parse `Log.final.out` for each sample:

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | ≥ 50% | Pass |
| Uniquely mapped reads % | 20–50% | Flag as marginal; include only if needed to reach 100 samples |
| Uniquely mapped reads % | < 20% | Reject |
| Number of input reads | ≥ 5,000,000 | Pass |
| Number of input reads | < 5,000,000 | Reject (too shallow for reliable quantification) |
| % of reads mapped to multiple loci | < 30% | Pass |
| % of reads unmapped: too short | < 30% | Pass (high values suggest adapter contamination or degraded RNA) |

### 7.3 Quality Gate Implementation

The Step Functions workflow includes a **Quality Gate** Lambda function between alignment and normalization:
1. Query DynamoDB for all completed alignment jobs for a tissue.
2. Apply the filtering thresholds above.
3. If ≥ 100 samples pass → trigger DESeq2 normalization with passing sample list.
4. If 50–99 samples pass → trigger normalization but flag tissue as below-target.
5. If < 50 samples pass → alert; do not normalize; investigate metadata quality.

### 7.4 Scalability Concern: Late Discovery of Bad Samples

Because input quality cannot be determined before alignment, the pipeline must process up to 400 samples per tissue to achieve 100–200 passing samples. This means ~50% of compute may be "wasted" on samples that are ultimately rejected. **This is by design** — the filtering ratio was determined empirically. However, if a specific tissue has an unusually high rejection rate (>75%), the pipeline should:
1. Alert the operator.
2. Expand the candidate pool by relaxing metadata filters (e.g., allowing single-end reads or broader tissue annotations).
3. Re-run the pipeline with additional candidates.

---

## 8. Data Flow and Storage Lifecycle

### 8.1 Storage Lifecycle per Sample

| Phase | Data on EBS (ephemeral) | Data on S3 (durable) |
|---|---|---|
| Download starts | SRA file (~2.3 GB) | — |
| fasterq-dump completes | SRA + FASTQ (~15 GB) + temp (~15 GB) | — |
| Compression + upload | gzipped FASTQs | `fastq/{tissue}/{SRR_ID}/*.fastq.gz` |
| EBS cleanup | Empty | FASTQs in S3 |
| Alignment starts | FASTQs downloaded (~6 GB gz) + decompressed (~15 GB) | FASTQs in S3 |
| STAR completes | FASTQs + BAM + counts + logs | FASTQs in S3 |
| Upload counts | — | `counts/{tissue}/{SRR_ID}/ReadsPerGene.out.tab` + logs |
| Cleanup | Empty | FASTQs + counts in S3 |

### 8.2 Intermediate Cleanup Policy

- **FASTQs on S3**: Retained until normalization completes for the tissue, then deleted. Estimated peak FASTQ storage: ~50 TB (if all 7,250 samples are in-flight). In practice, with staggered execution, peak is ~10–15 TB.
- **BAM files**: **Never uploaded to S3.** Discarded on the instance after gene counts are extracted. This saves ~40 TB of storage.
- **Gene count files**: Small (~1 MB each); retained permanently as provenance artifacts.
- **S3 lifecycle rule**: Objects in `fastq/` prefix are deleted 7 days after creation (safety margin beyond pipeline completion).

### 8.3 Peak Storage Estimate

| Storage | Size | Monthly Cost |
|---|---|---|
| S3 peak (FASTQs in transit) | ~15 TB | ~$345/mo (Standard) |
| S3 permanent (counts + results) | ~10 GB | ~$0.23/mo |
| EBS across fleet (200 instances × 500 GB) | 100 TB aggregate | Charged per instance-hour; ~$0.08/GB/mo prorated |

---

## 9. Cost Estimation

### 9.1 Compute Costs

#### Stage 1: Download/Convert
- 7,250 samples × 15 min median = 1,813 instance-hours
- c6i.xlarge Spot @ $0.06/hr = **~$109**

#### Stage 2: STAR Alignment
- 7,250 samples × 15 min median = 1,813 instance-hours
- r6i.4xlarge Spot @ $0.35/hr = **~$635**
- Large sample outliers (top 5% with >30 min alignment): add ~20% = **~$127**
- **Alignment subtotal: ~$762**

#### Stage 3: DESeq2 Normalization
- 20 tissues × 5 min = 1.7 instance-hours
- r6i.xlarge Spot @ $0.09/hr = **~$0.15** (negligible)

#### STAR Index Build (one-time)
- 1 instance × 1 hr × r6i.4xlarge On-Demand @ $1.008/hr = **~$1.01**

#### Compute Total: **~$872**

### 9.2 Storage Costs

| Item | Cost |
|---|---|
| S3 FASTQ storage (15 TB × 2 days average lifespan) | ~$23 |
| S3 PUT/GET requests (7,250 × 4 files × 2 stages) | ~$3 |
| EBS volumes (200 instances × 500 GB × 0.5 days average) | ~$220 |
| EBS STAR index snapshot (30 GB stored for 1 month) | ~$1.50 |
| **Storage Total** | **~$248** |

### 9.3 Other Costs

| Item | Cost |
|---|---|
| DynamoDB (tracking table, on-demand mode) | ~$5 |
| Step Functions (7,250 × 5 transitions) | ~$1 |
| CloudWatch Logs (100 GB) | ~$50 |
| ECR image storage | ~$1 |
| Data transfer (all within us-east-1) | $0 |
| **Other Total** | **~$57** |

### 9.4 Grand Total

| Category | Cost |
|---|---|
| Compute | $872 |
| Storage | $248 |
| Other | $57 |
| **Total** | **~$1,177** |
| **Contingency (30%)** | **~$353** |
| **Budget with contingency** | **~$1,530** |

The 30% contingency accounts for: Spot price fluctuation, retries due to failures/interruptions (~10% of jobs), larger-than-expected files, and debugging runs.

### 9.5 Cost Sensitivity Analysis

| Variable | Impact if 2× worse |
|---|---|
| Spot price doubles | +$872 → total ~$2,050 |
| 50% of samples need retry | +$436 → total ~$1,613 |
| All samples use max alignment time (25 min) | +$508 → total ~$1,685 |
| FASTQ storage retained 7 days instead of 2 | +$60 → total ~$1,237 |

The dominant cost driver is **alignment compute**. Optimization priority should focus on right-sizing alignment instances and maximizing Spot usage.

---

## 10. Performance Analysis and Bottleneck Identification

### 10.1 End-to-End Timeline

| Phase | Duration | Limiting Factor |
|---|---|---|
| STAR index build | 40 min | One-time; I/O + compute bound |
| Download/Convert (7,250 samples @ 200 concurrent) | ~9 hr | SRA download bandwidth; NCBI throttling |
| Alignment (7,250 samples @ 100 concurrent) | ~18 hr | STAR compute; instance count |
| Normalization (20 tissues in parallel) | 5 min | Trivial |
| **Total wall-clock time** | **~20 hr** | Alignment stage (pipeline bottleneck) |

Download and alignment overlap: as soon as the first FASTQs are available on S3, alignment jobs start. The effective wall-clock time is max(download, alignment) + normalization ≈ **20 hours**.

### 10.2 Identified Bottlenecks

#### Bottleneck 1: STAR Alignment Throughput (PRIMARY)
- **Nature**: STAR alignment is CPU-bound and requires 32 GB RAM, limiting instance choices to memory-optimized types.
- **Current capacity**: 100 concurrent r6i.4xlarge instances → 400 samples/hr.
- **Ceiling**: AWS Batch managed compute environments support up to 10,000 vCPUs by default (soft limit). 100 × r6i.4xlarge = 1,600 vCPUs, well within limits.
- **To halve wall-clock time**: Double concurrency to 200 instances (3,200 vCPUs). Cost increases proportionally but wall-clock drops to ~10 hr. Still within default vCPU quota.
- **To achieve <4 hours**: Need 500 concurrent instances (8,000 vCPUs). Requires quota increase request and may face Spot capacity limits.

#### Bottleneck 2: SRA Download Bandwidth
- **Nature**: prefetch downloads from NCBI SRA (or AWS Open Data mirror). Per-connection throughput: ~50–100 MB/s within us-east-1.
- **Ceiling**: At 200 concurrent downloads × 50 MB/s = 10 GB/s aggregate. This is within EC2 networking limits but may trigger NCBI rate limiting.
- **Mitigation**: Use `s3://sra-pub-run-odp/` (AWS Open Data) for direct S3-to-instance transfer, bypassing NCBI API. This also eliminates prefetch's overhead and may reduce download time by 30–50%.
- **Missing benchmark**: The actual rate-limiting behavior of NCBI under high concurrency from a single AWS account has not been tested. A test run with 50 concurrent downloads should establish the safe concurrency ceiling.

#### Bottleneck 3: EBS Provisioning for Large Samples
- **Nature**: The top 5% of samples (by compressed size) exceed 10 GB, expanding to 60–200 GB on disk during fasterq-dump. Fixed 200 GB EBS volumes are insufficient.
- **Mitigation**: Two launch templates (200 GB standard, 500 GB large). Job routing based on SRA metadata file size.
- **Missing benchmark**: The actual disk usage ratio (compressed SRA → peak disk during fasterq-dump) has not been measured. The 6–8× estimate is based on community reports. A test run with 10 large samples should validate this ratio.

#### Bottleneck 4: S3 Throughput for FASTQ Transfer
- **Nature**: Alignment instances download ~6 GB gzipped FASTQs from S3 before each run. At 100 concurrent instances, aggregate S3 read throughput is ~600 GB × (100/8 min) ≈ 125 GB/min.
- **Ceiling**: S3 supports 5,500 GET/s per prefix and ~100 Gbps throughput. With the prefix structure `fastq/{tissue}/{SRR_ID}/`, requests are naturally distributed. This is not a bottleneck.

### 10.3 Missing Benchmarks

The following benchmarks should be established during the testing phase (Section 11) before committing to full-scale execution:

1. **fasterq-dump disk usage ratio**: Measure peak disk consumption for 10 samples spanning the size range (200 MB, 1 GB, 5 GB, 15 GB, 30 GB). Determines EBS sizing.
2. **NCBI prefetch concurrent connection limit**: Test with 10, 50, 100, 200 simultaneous prefetch jobs from a single VPC. Measure per-connection throughput degradation.
3. **STAR alignment time distribution**: Align 50 samples spanning the size range. Establish the median, P90, and P99 alignment times to refine cost estimates.
4. **EBS I/O profile during alignment**: Monitor EBS read/write throughput during STAR runs. Determine if default gp3 throughput (125 MB/s) is sufficient or if provisioned throughput is needed.
5. **Spot interruption rate for r6i.4xlarge in us-east-1**: Monitor over 24 hours with 50 instances. Typical rates are 5–15% for memory-optimized instances; higher rates require On-Demand fallback or broader instance type diversification.

### 10.4 Scalability Under Peak Load

**Scenario**: All 7,250 samples submitted simultaneously (worst case for resource contention).

| Resource | Demand | Limit | Margin |
|---|---|---|---|
| AWS Batch vCPUs | 4,800 (200 download + 100 align) | 10,000 (default quota) | 2.1× |
| EC2 Spot instances (r6i.4xlarge) | 100 | Regional capacity ~5,000+ | 50× |
| S3 PUT requests | ~500/min | 3,500/s per prefix | 420× |
| DynamoDB writes | ~30/s | 4,000 WCU (on-demand) | 130× |
| Step Functions transitions | ~200/s peak | 500/s default | 2.5× |

**Step Functions is the tightest margin** at 2.5×. If the pipeline needs >200 state transitions/sec (unlikely but possible during fan-out), request a quota increase or add delays in the Map state.

---

## 11. Testing Approach

### 11.1 Phase 1: Unit Testing (1–2 days)

Test each container independently with a single sample:
1. **Download container**: Process 3 samples of varying sizes (small: 200 MB, medium: 2 GB, large: 15 GB). Verify FASTQ output integrity with `fastqc`. Measure disk usage and timing.
2. **Alignment container**: Align the 3 test FASTQs. Verify `ReadsPerGene.out.tab` output. Verify `Log.final.out` parsing. Measure RAM usage, timing, and I/O.
3. **Normalization container**: Run DESeq2 on a synthetic set of 50 count files. Verify output TSV format and size factor values.
4. **STAR index build**: Build index from GRCh38 + GTF. Verify index size (~27 GB). Create EBS snapshot.

**Expected cost**: ~$10

### 11.2 Phase 2: Integration Testing (1–2 days)

Test the full Step Functions workflow with a single tissue type:
1. Select a tissue with well-characterized SRA samples (e.g., liver — abundant high-quality RNA-seq data).
2. Process 20 samples end-to-end through the complete pipeline.
3. Validate:
   - All 20 samples tracked in DynamoDB with correct status progression.
   - Quality gate correctly filters samples by mapping rate.
   - DESeq2 produces a normalized count matrix with expected dimensions.
   - Intermediate FASTQs are cleaned up per lifecycle policy.
   - Error handling works: intentionally submit 2 invalid SRR IDs and verify graceful failure.

**Expected cost**: ~$20

### 11.3 Phase 3: Scale Testing (1 day)

Test at 10% scale to validate concurrency and resource contention:
1. Process 2 tissue types × 40 samples each = 80 samples concurrently.
2. Monitor:
   - AWS Batch scaling behavior (instance launch time, job queue depth).
   - Spot interruption rate and retry success.
   - S3 throughput and request rates.
   - DynamoDB throttling (none expected).
   - CloudWatch metrics for CPU, memory, disk utilization on alignment instances.
3. Measure actual cost and extrapolate to full scale. Compare with estimates in Section 9.

**Expected cost**: ~$50

### 11.4 Phase 4: Validation

After Phase 3, compare results against known references:
1. Cross-reference normalized expression values for well-studied genes (GAPDH, ACTB, housekeeping genes) against published tissue expression databases (GTEx, Human Protein Atlas).
2. Verify that tissue-specific marker genes show expected patterns (e.g., ALB highly expressed in liver, not in heart).
3. Generate PCA plots of normalized counts; samples should cluster by tissue type.

### 11.5 Total Testing Cost: ~$80

---

## 12. Operational Runbook

### 12.1 Pre-Launch Checklist

- [ ] STAR genome index built and stored as EBS snapshot
- [ ] All three container images built, tested, and pushed to ECR
- [ ] AWS Batch compute environments created (download, alignment, normalization)
- [ ] Launch templates configured with correct EBS sizes and STAR index snapshot
- [ ] Step Functions state machine deployed
- [ ] DynamoDB tracking table created
- [ ] CloudWatch dashboard configured
- [ ] S3 lifecycle rules in place for FASTQ cleanup
- [ ] Spot instance quota verified (≥5,000 vCPUs in us-east-1)
- [ ] Sample manifest CSV uploaded to S3 (SRR_ID, tissue, expected_size)

### 12.2 Monitoring During Execution

- **Every 30 min**: Check CloudWatch dashboard for job failure rate, Spot interruption rate, queue depth.
- **Hourly**: Verify S3 storage growth is within expected trajectory (~2 TB/hr peak).
- **Per tissue completion**: Verify quality gate output (number of passing samples, mapping rate distribution).
- **Alert thresholds**: >20% job failure rate, >30% Spot interruption rate, any tissue with <50 passing samples.

### 12.3 Post-Completion

1. Verify all 20 tissues have normalized count matrices.
2. Run validation checks (Section 11.4).
3. Delete intermediate FASTQs from S3 (if not already cleaned by lifecycle rule).
4. Terminate Batch compute environments (set minvCpus = 0, then delete).
5. Archive final results to S3 Intelligent-Tiering.
6. Export DynamoDB tracking table to S3 as CSV for provenance.

---

## 13. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| NCBI rate-limits downloads at high concurrency | Medium | Delays download stage by 2–3× | Use AWS Open Data S3 mirror; reduce concurrency |
| Spot capacity insufficient for r6i.4xlarge | Low | Delays alignment stage | Diversify across r5, r5a, r6i, r6a families |
| >60% samples rejected for a tissue | Low-Medium | Insufficient data for atlas | Pre-screen with pilot batch; expand candidate pool |
| STAR index snapshot becomes corrupted | Very Low | All alignment jobs fail | Rebuild index (40 min); keep index build script versioned |
| AWS Batch scaling takes >10 min | Medium | Reduces effective throughput | Pre-warm compute environment with minvCpus |
| S3 eventual consistency causes missing FASTQ | Very Low | Alignment job fails on download | S3 now has strong read-after-write consistency (resolved since 2020) |
| DESeq2 normalization produces outlier size factors | Low | Distorted expression values | Log size factors; flag tissues with CV > 2 for manual review |
| Total cost exceeds budget by >2× | Low | Budget overrun | Set AWS Budget alert at $1,200; auto-pause pipeline via SNS → Lambda |

---

## 14. Summary of Key Design Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Orchestrator | Step Functions + AWS Batch | Native AWS; simpler than Nextflow for 3-stage pipeline; built-in retry |
| Alignment instance | r6i.4xlarge Spot | 128 GB RAM covers STAR index + working memory; 16 vCPUs; ~$0.35/hr Spot |
| Index distribution | EBS snapshot in launch template | Zero download latency; simple; $0.08/hr per instance |
| BAM retention | Discard after counting | Saves ~40 TB S3 storage; BAMs not needed for gene-level atlas |
| Quality threshold | ≥50% unique mapping rate | Standard RNA-seq QC threshold; filters contaminated/non-human samples |
| Concurrency | 200 download / 100 alignment | Balances throughput vs. Spot capacity and NCBI throttling |
| FASTQ storage | Ephemeral (S3 lifecycle delete after 7 days) | Only needed between download and alignment; permanent retention wasteful |
| Cost strategy | Spot with On-Demand fallback | 60–80% savings; managed retries handle interruptions |
