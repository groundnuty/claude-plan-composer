# Plan

## AWS-Based RNA-seq Pipeline for the Human Transcriptomics Atlas: Implementation Plan with Performance Analysis

---

## 1. Executive Summary

This plan describes the migration of a SLURM-based RNA-seq Transcriptomics Atlas pipeline to a scalable, cost-efficient AWS cloud architecture. The pipeline processes ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three stages: SRA download/conversion, STAR alignment with gene counting, and DESeq2 normalization. The design is directly informed by published benchmarks from Kica et al. (IEEE Cluster 2024, ICCS 2025, CCGrid 2025), which validated this exact workload on AWS at scale.

**Key design choices (empirically validated):**
- EC2 Spot r7a.2xlarge instances (8 vCPU, 64 GiB RAM) as workers
- SQS-driven work queue with per-sample parallelism across 50 workers
- NFS-based STAR index distribution (29.5 GiB, Ensembl release 111)
- Early stopping optimization saving ~23% of STAR compute time
- Estimated total cost: ~$480 (spot pricing) for the full dataset
- Estimated wall-clock time: ~22–26 hours with 50 workers

---

## 2. Architecture Overview

```
┌─────────────┐     ┌──────────────┐     ┌──────────────────────────────────┐
│ Metadata     │     │   Amazon     │     │     EC2 Auto Scaling Group       │
│ Query System │────▶│     SQS      │────▶│  (50× r7a.2xlarge Spot)         │
│ (SRA IDs)    │     │  (Job Queue) │     │                                  │
└─────────────┘     └──────────────┘     │  ┌────────┐ ┌────────┐ ┌──────┐ │
                                          │  │Worker 1│ │Worker 2│ │ ...  │ │
                                          │  └───┬────┘ └───┬────┘ └──┬───┘ │
                                          └──────┼──────────┼─────────┼─────┘
                                                 │          │         │
                            ┌────────────────────┼──────────┼─────────┘
                            │                    │          │
                    ┌───────▼────────┐   ┌───────▼──┐  ┌───▼─────────┐
                    │ NFS Instance   │   │ Amazon   │  │  DynamoDB   │
                    │ (c6in.xlarge)  │   │   S3     │  │  (metadata/ │
                    │ STAR Index     │   │ (results)│  │   logs)     │
                    └────────────────┘   └──────────┘  └─────────────┘
```

### Core AWS Services

| Service | Role | Configuration |
|---|---|---|
| **EC2 Auto Scaling Group** | Worker compute pool | r7a.2xlarge Spot, 50 instances |
| **Amazon SQS** | Job queue distributing SRA IDs | Standard queue, 12h visibility timeout |
| **EC2 (NFS server)** | STAR index distribution | c6in.xlarge, single instance |
| **Amazon S3** | Results storage (gene counts, logs) | Standard class, us-east-1 |
| **DynamoDB** | Processing metadata & dedup tracking | On-demand capacity |
| **CloudWatch** | Metrics and alerting | Per-instance CPU/memory/disk |
| **Terraform** | Infrastructure as Code | Full stack automation |

### Why This Architecture (Not AWS Batch, Step Functions, or ECS Fargate)

The EC2 Auto Scaling + SQS design was chosen based on empirical evaluation by the pipeline authors:

- **vs. AWS Batch**: AWS Batch adds scheduling overhead and less control over instance lifecycle. The long-running worker model (process many SRA files per instance) amortizes the 5–10 minute STAR index load time, which AWS Batch's per-job model would repeat for every sample.
- **vs. ECS Fargate**: Tested by Kica et al. (CCGrid 2025). Fargate processes 1000 SRA files in 207h vs. EC2's 138.6h — 49% slower due to older CPUs (5th/6th gen vs. 7th gen AMD EPYC). Fargate cost $127 vs. EC2's $96 for the same workload. Fargate also failed 11/1000 alignments due to insufficient memory (48 GB cap chosen to reduce cost; 64 GB Fargate tasks are disproportionately expensive).
- **vs. Step Functions**: Step Functions would add orchestration cost and complexity without benefit, since per-sample processing is embarrassingly parallel with no inter-sample dependencies until the final DESeq2 normalization.

---

## 3. Pipeline Stages in Detail

### 3.1 Stage 1: SRA Download and FASTQ Conversion

**Tools**: `prefetch` (download) → `fasterq-dump` (conversion)

**What happens per sample:**
1. Worker receives SRA ID (e.g., `SRR13696760`) from SQS
2. `prefetch $SRA_ID` downloads the compressed SRA file from NCBI's S3 bucket in us-east-1 to local EBS
3. `fasterq-dump --split-files $SRA_ID` converts to paired-end FASTQ files (`*_1.fastq`, `*_2.fastq`)
4. SRA file is deleted after successful conversion

**Adapted from the original SLURM script** (`sra/sra.slurm`):
```bash
# Original HPC version used fastq-dump; we use fasterq-dump for speed
# Original: fastq-dump --split-files -v "$i"
# Cloud version:
prefetch "$SRA_ID" -O /data/sra/
fasterq-dump --split-files --threads 4 --temp /data/tmp /data/sra/"$SRA_ID"/"$SRA_ID".sra
rm -rf /data/sra/"$SRA_ID"
```

**Resource profile:**
- CPU: Low (1–4 cores for `fasterq-dump`)
- Memory: Low (~2–4 GiB)
- Disk I/O: High — FASTQ files are on average 7.5× the SRA size (outliers up to 17×)
- Network: Moderate — downloading from NCBI S3 in same region (us-east-1)
- Duration: 2–15 minutes depending on file size

**Disk budget per sample (worst case):**
- SRA file: up to 30 GB
- FASTQ pair: up to 510 GB (17× expansion factor for outliers)
- `fasterq-dump` temp space: ~equal to FASTQ output
- Peak simultaneous disk: ~550 GiB

### 3.2 Stage 2: STAR Alignment with Gene Counting

**Tool**: STAR v2.7.10b with `--quantMode GeneCounts`

**What happens per sample:**
1. STAR reads pre-loaded genome index from shared memory (loaded once at instance startup from NFS)
2. Reads paired FASTQ files and maps reads to GRCh38 reference genome
3. Produces: sorted BAM file, `ReadsPerGene.out.tab` (gene counts), `Log.final.out` (mapping statistics)
4. Early stopping monitor checks `Log.progress.out` — aborts if mapping rate < 30% after 10% of reads processed

**Adapted from the original SLURM script** (`star/star.slurm`):
```bash
# Original HPC version (180GB RAM, 12 tasks):
# STAR --genomeDir "$INDEX" --readFilesIn "$DIR_DATA"/"$i"_2.fastq "$DIR_DATA"/"$i"_1.fastq \
#   --soloCBwhitelist None --soloType CB_UMI_Simple \
#   --outSAMtype BAM SortedByCoordinate --outFileNamePrefix STAR_"$i"

# Cloud version (optimized: 8 threads, GeneCounts mode, no solo/single-cell options):
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --genomeLoad LoadAndKeep \
     --readFilesIn /data/fastq/"${SRA_ID}"_1.fastq /data/fastq/"${SRA_ID}"_2.fastq \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /data/star_out/"${SRA_ID}"_ \
     --limitBAMsortRAM 20000000000
```

**Key differences from original HPC script:**
- Removed `--soloCBwhitelist None --soloType CB_UMI_Simple` (single-cell options not needed for bulk RNA-seq)
- Added `--quantMode GeneCounts` for direct gene counting
- Added `--genomeLoad LoadAndKeep` for shared-memory index reuse across sequential samples on the same instance
- Reduced from 180 GB to 64 GB RAM (sufficient with release 111 index at 29.5 GiB)

**Resource profile:**
- CPU: High (8 threads, ~78% utilization during alignment)
- Memory: ~32–36 GiB baseline (index in shared memory) + up to 20 GiB for BAM sorting; 93% of runs stay under 55% of 64 GiB
- Disk I/O: High (reading FASTQ, writing BAM)
- Duration: 1–120+ minutes depending on file size (mean ~8 minutes across the dataset)
- Accounts for **71% of total pipeline time per sample**

**Early stopping implementation:**
```bash
# Background monitor process (launched alongside STAR)
while STAR is running:
    parse Log.progress.out
    if processed_reads > 10% of total AND mapping_rate < 30%:
        kill STAR process
        mark sample as "low_quality" in DynamoDB
        break
    sleep 30
```

This optimization saves approximately **23% of total STAR execution time** across the full dataset (validated on 7216 files). Samples terminated early are predominantly single-cell data that passed SRA metadata filters as false positives.

### 3.3 Stage 3: DESeq2 Normalization

**Tool**: R with DESeq2 and tximport libraries

**What happens:**
1. Triggered after all samples for a given tissue type have completed alignment
2. Collects `ReadsPerGene.out.tab` files from S3 for all passing samples of that tissue
3. Imports gene-level counts into DESeq2
4. Estimates size factors for cross-sample normalization
5. Exports normalized count matrix as TSV

**Adapted from the original R script** (`DESeq2/salmon_deseq_tximport_export_atlas.R`):
```r
# Original used Salmon/tximport path; STAR GeneCounts path is simpler:
library(DESeq2)

# Read STAR ReadsPerGene.out.tab files for all samples of this tissue
count_files <- list.files("/data/star_counts/", pattern="*_ReadsPerGene.out.tab", full.names=TRUE)
# Build count matrix from column 2 (unstranded) or column 3/4 (stranded)
count_matrix <- build_count_matrix(count_files)

# Create DESeq2 dataset and normalize
sample_info <- data.frame(tissue=rep(tissue_name, ncol(count_matrix)))
dds <- DESeqDataSetFromMatrix(countData=count_matrix, colData=sample_info, design=~1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized=TRUE)
write.table(normalized_counts,
            file=paste0(tissue_name, "_normalized_counts.tsv"),
            sep="\t", quote=FALSE, col.names=NA)
```

**Resource profile:**
- CPU: Low-moderate (single-threaded R)
- Memory: Moderate (~4–16 GiB depending on number of samples × genes)
- Duration: 5–30 minutes per tissue type
- Runs only 20 times total (once per tissue), negligible overall cost

**Execution**: Run on a single m6a.large or similar instance after all alignment jobs complete. Can also run as a Lambda function or local script since it only reads small count files from S3.

---

## 4. Pipeline Orchestration

### 4.1 Job Scheduling and Dependencies

```
Phase 1-2 (per-sample, parallel):     Phase 3 (per-tissue, sequential after Phase 2):
┌─────────────────────────────┐        ┌──────────────────────────┐
│  SQS Queue (7,250 SRA IDs)  │        │  Tissue completion gate  │
│         │                    │        │  (DynamoDB counter)       │
│    ┌────▼────┐               │        │         │                │
│    │Worker N │               │        │    ┌────▼────┐           │
│    │ prefetch│               │        │    │ DESeq2  │           │
│    │ fasterq │               │        │    │ per     │           │
│    │ STAR    │               │        │    │ tissue  │           │
│    │ upload  │               │        │    └─────────┘           │
│    └─────────┘               │        └──────────────────────────┘
└─────────────────────────────┘
```

**Worker loop** (each EC2 instance runs continuously):
1. **Initialize** (once): Mount NFS, load STAR index into shared memory (~5–10 min)
2. **Poll SQS** for next SRA ID
3. **Process**: prefetch → fasterq-dump → STAR (with early stopping monitor) → upload results to S3
4. **Record**: Write metadata (status, mapping rate, timings) to DynamoDB
5. **Cleanup**: Delete local intermediates (SRA, FASTQ, BAM files)
6. **Repeat** from step 2 until queue is empty
7. **Self-terminate** when no messages received for 10 minutes (Auto Scaling scales in)

**Dependency model:**
- Stages 1 and 2 are chained per-sample on the same worker (no cross-network transfer of large FASTQ files)
- Stage 3 is triggered when DynamoDB shows all samples for a tissue type have completed
- A Lambda function monitors DynamoDB and triggers DESeq2 when tissue completion thresholds are met

### 4.2 Per-Sample Parallelism

Each worker processes **one sample at a time** sequentially. This is deliberate:
- STAR uses all 8 vCPUs during alignment (optimal thread count per benchmarks)
- Processing two samples simultaneously would cause memory contention (64 GiB is sized for one STAR run + index)
- Sequential processing on a long-running instance amortizes the one-time index load cost across many samples

With 50 workers processing samples averaging ~11 minutes each (including download/conversion):
- Throughput: ~270 samples/hour
- Time to complete 7,250 samples: **~27 hours wall clock**
- With early stopping reducing mean time: **~22 hours wall clock**

### 4.3 Queue Management

**SQS Configuration:**
- Visibility timeout: 7200 seconds (2 hours) — covers the slowest samples (30 GB files can take >1 hour)
- Message retention: 14 days
- Dead-letter queue (DLQ): after 3 receive attempts, messages move to DLQ for manual review
- Messages contain: `{ "sra_id": "SRR...", "tissue": "liver tissues", "expected_size_gb": 2.5 }`

**Deduplication:**
- Before starting processing, each worker checks DynamoDB for the SRA ID
- If already processed (or in-progress by another worker), the message is deleted and the next one is fetched
- This prevents duplicate processing after spot interruptions

---

## 5. Resource Management

### 5.1 Compute: EC2 Instance Selection

| Attribute | Value | Justification |
|---|---|---|
| **Instance type** | r7a.2xlarge | Best cost-efficiency for STAR (Kica et al. ICCS 2025, Table 1): fastest and cheapest among tested types |
| **vCPU** | 8 | Optimal thread count — beyond 8 threads, STAR efficiency drops significantly (84% → 72% at 16 threads) |
| **RAM** | 64 GiB | 29.5 GiB for index + up to 20 GiB for BAM sorting + OS/tools overhead |
| **CPU architecture** | AMD EPYC 9R14 (Genoa) | 7th gen, fastest available for STAR |
| **Pricing model** | Spot (50–60% discount) | $0.24–0.30/h vs. $0.6086/h on-demand |
| **AMI** | Custom (Amazon Linux 2023 + SRA Toolkit + STAR + pipeline scripts) | Pre-baked to minimize startup time |

**Why not smaller instances?**
- r7a.xlarge (4 vCPU, 32 GiB): Insufficient RAM for index (29.5 GiB) + BAM sort headroom
- r7a.large (2 vCPU, 16 GiB): Cannot hold index at all

**Why not larger instances?**
- r7a.4xlarge (16 vCPU, 128 GiB): Wastes CPU (STAR efficiency drops) and RAM (only 1.7% of runs need >60% of 64 GiB)
- Processing two samples in parallel on a larger instance has diminishing returns vs. two separate instances polling the same queue

### 5.2 Storage: EBS Volumes

| Attribute | Value | Justification |
|---|---|---|
| **Volume type** | GP3 | Cost-effective with configurable throughput/IOPS |
| **Size** | 550 GiB | Handles worst-case: 30 GB SRA + 510 GB FASTQ (17× expansion) + temp space |
| **Throughput** | 500 MiB/s | Sufficient for concurrent read/write during `fasterq-dump` and STAR |
| **IOPS** | 3,000 | Adequate for sequential I/O patterns of bioinformatics tools |

**Lifecycle**: EBS volumes are created with each instance and terminated with it. No persistent block storage.

### 5.3 Storage: S3 (Results)

**Bucket structure:**
```
s3://transcriptomics-atlas-results/
├── gene_counts/
│   ├── adipose_tissue/
│   │   ├── SRR13696760_ReadsPerGene.out.tab
│   │   └── ...
│   ├── breast_cells/
│   └── ... (20 tissue directories)
├── alignment_logs/
│   ├── SRR13696760_Log.final.out
│   └── ...
├── normalized_matrices/
│   ├── adipose_tissue_normalized_counts.tsv
│   └── ... (20 tissue files)
└── pipeline_metadata/
    └── processing_summary.json
```

**Storage class**: S3 Standard (frequent access during pipeline run), lifecycle policy to transition to S3 Intelligent-Tiering after 30 days.

**Estimated S3 volume**: Gene count files are small (~1 MB each). Total results: ~10 GB. Cost: negligible.

### 5.4 Network Placement

All resources **must be in us-east-1** (same region as NCBI SRA data on AWS):
- Minimizes data transfer costs and latency for `prefetch`
- NFS server and workers should be in the **same Availability Zone** to avoid cross-AZ transfer fees ($0.01/GB)
- With 50 workers loading 29.5 GiB index: cross-AZ cost would be $14.75 vs. $0 same-AZ

---

## 6. STAR Genome Index Distribution

### 6.1 The Problem

STAR requires its entire genome index (29.5 GiB for GRCh38 release 111) loaded into RAM before any alignment can begin. With 50 workers spinning up simultaneously, distributing this index efficiently is critical.

### 6.2 Solution: NFS Server on EC2

**Configuration:**
- Instance: c6in.xlarge (4 vCPU, 8 GiB RAM, up to 25 Gbps network)
- Storage: EBS volume with pre-built STAR index
- NFS export: `/mnt/star_index` exported read-only to the VPC subnet

**Worker initialization sequence:**
1. Mount NFS share: `mount -t nfs nfs-server:/mnt/star_index /mnt/nfs/star_index`
2. Load index into shared memory: `STAR --genomeDir /mnt/nfs/star_index --genomeLoad LoadAndKeep`
3. This takes **~8–14 minutes** for 50 workers to all complete initialization
4. After loading, the NFS mount can handle occasional access but is not on the critical path

**Why NFS over alternatives:**

| Approach | Pros | Cons |
|---|---|---|
| **NFS (chosen)** | Simple, mount + direct memory load, no local copy needed | Cross-AZ cost, single point of failure |
| **S3 download to EBS** | No NFS infrastructure | Each worker downloads 29.5 GiB to disk first, slower startup, wastes disk |
| **EFS (Elastic File System)** | Managed, multi-AZ | Higher latency for initial load, more expensive at scale |
| **Pre-baked in AMI** | Fastest startup, no network transfer | AMI size limit issues, inflexible for index updates |
| **S3 Express One-Zone** | High throughput, single-AZ | Newer service, not yet benchmarked for this workload |

**Validated performance**: A single c6in.xlarge distributes the 29.5 GiB index to 50 workers in ~14 minutes (Kica et al. ICCS 2025). The c6in.xlarge costs $0.2016/h — running it for the full experiment duration (~24h) costs ~$5, negligible.

### 6.3 Resilience

- The NFS server is only critical during worker initialization
- If the NFS server fails mid-experiment, running workers continue (index is already in RAM)
- New workers cannot start until NFS is restored — use a CloudWatch alarm to auto-recover the instance

---

## 7. Error Handling and Quality Filtering

### 7.1 Error Categories and Responses

| Error | Detection | Response | Frequency (observed) |
|---|---|---|---|
| **Download failure** (`prefetch` fails) | Non-zero exit code | Retry up to 3×, then send to DLQ | Rare (<1%) |
| **FASTQ conversion failure** | `fasterq-dump` non-zero exit | Log error, mark as failed in DynamoDB, skip | Rare |
| **Low mapping rate** | Early stopping monitor reads `Log.progress.out` | Kill STAR at 10% reads if mapping < 30% | ~3.8% of samples (38/1000 in benchmark) |
| **STAR out-of-memory** (BAM sort) | STAR exit code / OOM killer | Log error, mark as failed, continue to next sample | ~1% of samples |
| **Spot interruption** | EC2 2-minute warning via instance metadata | Message returns to SQS (visibility timeout expires), another worker picks it up | ~5 per 1000 files at small scale; 138 interruptions in full-scale run (2.9% of instance time lost) |
| **Corrupt SRA file** | `fasterq-dump` failure | Mark as failed, skip | Rare |
| **Non-human data** (false positive from SRA metadata) | Very low mapping rate (<10%) caught by early stopping | Discard sample | Included in low-mapping-rate category |

### 7.2 Early Stopping Implementation Detail

The early stopping optimization is the most impactful quality filter. Based on analysis of 1000 `Log.progress.out` files:

- **Threshold**: Mapping rate < 30% after processing ≥ 10% of total reads
- **Savings**: ~23% reduction in total STAR execution time (30.4h saved out of 155.8h in the 7216-file experiment)
- **False termination risk**: Near zero — samples terminated early are predominantly single-cell data or non-human contamination
- **Implementation**: A background shell script polls `Log.progress.out` every 30 seconds, parses the current mapping rate, and sends SIGTERM to the STAR process if the threshold is breached

### 7.3 Spot Interruption Handling

- Workers receive 2-minute warning via EC2 metadata endpoint
- On warning: kill current STAR process, do NOT delete the SQS message (it will become visible again after visibility timeout)
- The SRA ID re-enters the queue and another worker picks it up
- DynamoDB records the interruption for observability
- Net impact: **2.9% of total instance run time wasted** in the large-scale experiment (138 interruptions across 50 instances over ~22 hours)

### 7.4 Post-Processing Quality Gate

After all alignment jobs complete, before DESeq2 normalization:
1. Query DynamoDB for all samples of each tissue type
2. Filter: keep only samples with final mapping rate ≥ 30% (from `Log.final.out`)
3. Verify at least 100 passing samples per tissue (target: 100–200)
4. If a tissue has < 100 passing samples, flag for manual review and potential re-querying of SRA metadata for additional candidates
5. Expected pass rate: 57–87% mapping rate on average per tissue (from large-scale experiment)

---

## 8. Data Flow and Storage Lifecycle

### 8.1 Per-Sample Data Flow

```
NCBI SRA (S3, us-east-1)
    │
    │  prefetch (~2.5 GB avg SRA file)
    ▼
Local EBS: /data/sra/SRR*/SRR*.sra
    │
    │  fasterq-dump (7.5× expansion avg)
    │  Delete SRA file after conversion
    ▼
Local EBS: /data/fastq/SRR*_1.fastq, SRR*_2.fastq (~18.75 GB avg)
    │
    │  STAR alignment (8 threads, GeneCounts mode)
    │  Delete FASTQ files after alignment starts reading
    ▼
Local EBS: /data/star_out/SRR*_Aligned.sortedByCoord.out.bam
           /data/star_out/SRR*_ReadsPerGene.out.tab  (~1 MB)
           /data/star_out/SRR*_Log.final.out          (~2 KB)
    │
    │  Upload gene counts + logs to S3
    │  Delete ALL local files (BAM not needed for atlas)
    ▼
S3: gene_counts/{tissue}/SRR*_ReadsPerGene.out.tab
    alignment_logs/SRR*_Log.final.out
```

### 8.2 Key Insight: BAM Files Are Not Retained

The Transcriptomics Atlas only needs gene-level counts, not full alignments. BAM files (which can be 5–50 GB each) are deleted after `ReadsPerGene.out.tab` is extracted. This is critical:
- Without deletion: 7,250 BAM files × ~10 GB avg = **~72 TB** of storage
- With deletion: only gene count tables (~7 GB total) and logs are retained
- EBS disk is recycled for the next sample

### 8.3 Disk Utilization Timeline (Single Sample)

```
Disk Usage (GiB)
550 ┤
    │          ┌── fasterq-dump temp + FASTQ
400 ┤      ┌───┤
    │      │   │   ┌── STAR BAM writing
200 ┤  ┌───┤   └───┤
    │  │SRA│       │
 50 ┤──┤   │       └── Upload + cleanup
    │  └───┘
  0 ┤──────────────────────────────────── Time
    0   2   4   6   8  10  12  14 min
       DL   Convert    STAR      Clean
```

Peak disk usage occurs during `fasterq-dump` when both the SRA file and expanding FASTQ output coexist with temporary files. The 550 GiB EBS volume is sized for the worst case (30 GB SRA file with 17× expansion).

### 8.4 Aggregate Data Volumes

| Data type | Per sample (avg) | Total (7,250 samples) | Persistent? |
|---|---|---|---|
| SRA file (compressed) | 2.5 GB | 17 TB (not stored locally) | No — streamed from NCBI |
| FASTQ pair | 18.75 GB | 136 TB (peak, on worker disk) | No — deleted after alignment |
| BAM file | ~10 GB | ~72 TB (peak, on worker disk) | No — deleted after count extraction |
| Gene count table | ~1 MB | ~7 GB | Yes — S3 |
| Alignment log | ~2 KB | ~15 MB | Yes — S3 |
| Normalized matrix | ~5 MB | ~100 MB (20 tissues) | Yes — S3 |

---

## 9. Performance Analysis and Bottleneck Assessment

### 9.1 Time Behavior

**Per-sample processing time breakdown** (from large-scale benchmarks):

| Stage | Mean Time | % of Total | Variance |
|---|---|---|---|
| prefetch (download) | ~1.5 min | ~14% | High (depends on file size and NCBI load) |
| fasterq-dump (convert) | ~1.5 min | ~14% | Moderate |
| STAR (alignment) | ~8 min | ~71% | Very high (1 min for 1 GiB to 120+ min for 80 GiB FASTQ) |
| Upload + cleanup | ~0.1 min | ~1% | Low |
| **Total per sample** | **~11 min** | **100%** | |

**Wall-clock time projections:**

| Scenario | Workers | Samples/hour | Total time |
|---|---|---|---|
| Conservative (no early stopping) | 50 | ~270 | ~27 hours |
| With early stopping (23% STAR savings) | 50 | ~330 | ~22 hours |
| Aggressive scale-out | 100 | ~660 | ~11 hours |
| Minimum viable | 20 | ~110 | ~66 hours |

**Tail latency risk**: The largest SRA files (25–30 GB, ~3% of dataset) can take 1–2 hours each. Near the end of the run, when most small files are done, a few workers may be processing these long-tail files while others idle. The SQS queue naturally handles this (fast workers pick up more messages), but the last ~50 samples determine the final wall-clock time.

### 9.2 Resource Utilization (Observed Metrics from Large-Scale Experiment)

| Metric | Value | Assessment |
|---|---|---|
| **Avg CPU utilization (full pipeline)** | 58% | Moderate — download/convert phases are I/O-bound, not CPU-bound |
| **Avg CPU utilization (STAR only)** | 78% | Good — close to practical maximum for 8-thread STAR |
| **RAM utilization** | 45–55% for 93% of runs | Index (29.5 GiB) is the baseline; headroom used for BAM sorting |
| **RAM > 60% of 64 GiB** | 1.7% of runs | Occasional large BAM sorts; 1% result in OOM |
| **Disk throughput** | ~300–500 MiB/s during STAR | GP3 at 500 MiB/s is adequate |
| **Spot interruption rate** | ~2.9% of instance time | Acceptable; messages return to queue |

### 9.3 Identified Bottlenecks

#### Bottleneck 1: CPU Underutilization During I/O Phases (Severity: Medium)
- **Problem**: During `prefetch` and `fasterq-dump`, CPU utilization drops to <10% while all 8 vCPUs sit idle. These phases account for ~28% of per-sample time.
- **Impact**: 42% of total CPU capacity is wasted across the full pipeline (58% avg utilization vs. 100% theoretical).
- **Mitigation options**:
  - Pipeline `prefetch` of the *next* sample while the current sample is being aligned (overlap I/O and compute). This requires careful disk space management but could increase throughput by ~20%.
  - Use instances with fewer vCPUs for a pure cost reduction (but r7a.xlarge with 4 vCPU only has 32 GiB RAM — insufficient).

#### Bottleneck 2: STAR Memory Cliff for Large BAM Sorts (Severity: Low)
- **Problem**: 1% of samples cause OOM during BAM sorting when `--limitBAMsortRAM` is exceeded.
- **Impact**: ~72 samples fail out of 7,250. Most can be identified by SRA file size (>20 GB).
- **Mitigation**:
  - Route large files (>10 GiB SRA) to a separate SQS queue processed by r7a.4xlarge instances (128 GiB RAM). This "double queue" architecture (proposed as future work by Kica et al.) would handle ~3% of files on bigger instances.
  - Alternatively, skip BAM sorting entirely (`--outSAMtype BAM Unsorted`) since the atlas only needs gene counts. However, sorted BAM may be useful for QC.

#### Bottleneck 3: Long-Tail File Processing (Severity: Medium)
- **Problem**: 3% of files are 20–30 GB compressed, taking 1–2 hours each. Near the end of the run, workers idle while a few process large files.
- **Impact**: Last 2–3 hours of the run have declining parallelism (from 50 active workers down to ~5).
- **Mitigation**: Process large files first (sort SQS messages by expected size descending). SQS doesn't natively support priority, but messages can be enqueued in size order, or use two queues (large-first, small-second).

#### Bottleneck 4: NFS Index Distribution at Scale (Severity: Low at 50 workers, Medium at 100+)
- **Problem**: A single c6in.xlarge NFS server distributes 29.5 GiB to all workers simultaneously during initialization. At 50 workers this takes ~14 minutes. At 100+ workers, network bandwidth becomes a bottleneck.
- **Impact**: Initialization phase lengthens linearly with worker count, or workers start at staggered times.
- **Mitigation for scale-out beyond 50**:
  - Use Amazon EFS (managed NFS, scales bandwidth automatically)
  - Pre-bake the index into the AMI (eliminates network transfer but increases AMI size)
  - Use S3 Express One-Zone for high-throughput parallel reads

#### Bottleneck 5: NCBI SRA Download Throttling (Severity: Unknown — Missing Benchmark)
- **Problem**: 50 workers simultaneously calling `prefetch` may hit NCBI rate limits or bandwidth caps. The papers do not report on download-specific throttling.
- **Impact**: Could slow the download phase, increasing per-sample time and reducing throughput.
- **Mitigation**:
  - Add exponential backoff to `prefetch` retries
  - Stagger worker startup to avoid 50 simultaneous initial downloads
  - Monitor download times via CloudWatch custom metrics; if degradation is detected, reduce concurrency

### 9.4 Scalability Ceiling Analysis

| Dimension | Current Design (50 workers) | Scaling Limit | Limiting Factor |
|---|---|---|---|
| **Worker count** | 50 | ~100–150 | NFS bandwidth for index distribution; EC2 spot capacity for r7a.2xlarge in a single AZ |
| **Dataset size** | 7,250 files / 17 TB | ~100,000 files | SQS scales automatically; DynamoDB scales automatically; S3 scales automatically |
| **Per-sample size** | Up to 30 GB SRA | ~50 GB SRA | EBS volume size (550 GiB); would need 1 TB disk for 50 GB files with 17× expansion |
| **Concurrent tissues** | 20 (all in parallel) | ~50+ | No tissue-specific resource contention in current design |

### 9.5 Missing Benchmarks

The following performance-critical parameters lack empirical data and should be measured during the testing phase:

1. **NCBI download throughput at 50-worker concurrency**: No data on whether NCBI throttles parallel `prefetch` from the same VPC.
2. **NFS server behavior under sustained load**: The 14-minute figure is for initial burst; no data on NFS performance if workers restart mid-experiment.
3. **Spot interruption rate for r7a.2xlarge over 24h in us-east-1**: The 2.9% figure was from a specific time window; rates vary by market conditions.
4. **fasterq-dump memory and temp disk usage**: The 550 GiB disk is sized conservatively; actual peak disk usage should be profiled per-sample.
5. **DynamoDB write throughput under 50 concurrent writers**: Should be fine with on-demand mode, but verify no hot-partition issues.
6. **End-to-end pipeline latency for the 95th and 99th percentile sample**: The mean is ~11 minutes, but the tail distribution matters for capacity planning.

---

## 10. Cost Estimation

### 10.1 Compute Costs

**EC2 Spot instances (r7a.2xlarge):**
- On-demand price: $0.6086/h
- Spot price (estimated 50–60% discount): ~$0.27/h
- 50 instances × 24 hours = 1,200 instance-hours
- **Spot cost: 1,200 × $0.27 = $324**
- With early stopping reducing wall clock to ~22h: 50 × 22 = 1,100 instance-hours → **$297**

**NFS server (c6in.xlarge):**
- On-demand: $0.2016/h × 26h (entire experiment + buffer) = **$5.24**

**DESeq2 instance (m6a.large):**
- On-demand: $0.0864/h × 2h = **$0.17**

### 10.2 Storage Costs

**EBS (GP3, 550 GiB per worker):**
- GP3 base: $0.08/GB-month → 550 GiB × $0.08/30 × 1 day = $1.47/worker/day
- GP3 throughput (500 MiB/s, 375 MiB/s free): 125 MiB/s extra × $0.04/MiB/s-month / 30 = $0.17/worker/day
- GP3 IOPS (3,000, all free): $0
- 50 workers × 1 day: **$82**

**S3 (results):**
- Storage: ~10 GB × $0.023/GB = $0.23
- PUT requests: ~15,000 × $0.005/1000 = $0.08
- **Total S3: ~$1**

### 10.3 Data Transfer Costs

**Cross-AZ transfer (NFS index to workers):**
- If same AZ: $0
- If cross-AZ: 50 workers × 29.5 GiB × $0.01/GB = $14.75
- **Budget $0 (same-AZ deployment) to $15 (worst case)**

**NCBI SRA downloads:**
- Data is in us-east-1 S3; transfer within region is free for the requestor (NCBI pays the S3 egress)
- `prefetch` accesses data via HTTPS; no additional transfer cost

**S3 uploads (results):**
- Intra-region: free

### 10.4 Other Services

| Service | Estimated Cost |
|---|---|
| DynamoDB (on-demand, ~15K writes + reads) | ~$1 |
| CloudWatch (custom metrics, 50 instances) | ~$5 |
| SQS (7,250 messages, low throughput) | ~$0.01 |

### 10.5 Total Cost Summary

| Category | Cost (Spot) | Cost (On-demand) |
|---|---|---|
| EC2 compute (workers) | $297 | $670 |
| EC2 compute (NFS + DESeq2) | $5 | $5 |
| EBS storage | $82 | $82 |
| Data transfer | $0–15 | $0–15 |
| Other services | $6 | $6 |
| **Total** | **~$390–405** | **~$763–778** |
| **Per sample** | **~$0.055** | **~$0.107** |

These estimates align with the $477 reported by Kica et al. (ICCS 2025) for the full-scale experiment (which included some on-demand fallback and unoptimized EBS sizing). With the optimizations described here (same-AZ placement, early stopping, spot-only), the cost is ~$390–405.

---

## 11. Infrastructure as Code (Terraform)

### 11.1 Key Terraform Resources

```hcl
# Conceptual structure — not production-ready

module "vpc" {
  # VPC in us-east-1, single AZ for same-AZ NFS access
  availability_zone = "us-east-1a"
}

resource "aws_sqs_queue" "sra_jobs" {
  name                       = "transcriptomics-atlas-jobs"
  visibility_timeout_seconds = 7200
  message_retention_seconds  = 1209600  # 14 days
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.sra_dlq.arn
    maxReceiveCount     = 3
  })
}

resource "aws_launch_template" "worker" {
  instance_type = "r7a.2xlarge"
  image_id      = var.worker_ami_id  # Custom AMI with STAR, SRA Toolkit
  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size = 550
      volume_type = "gp3"
      throughput  = 500
      iops        = 3000
    }
  }
  user_data = base64encode(templatefile("worker_init.sh", {
    nfs_server_ip = aws_instance.nfs_server.private_ip
    sqs_queue_url = aws_sqs_queue.sra_jobs.url
    s3_bucket     = aws_s3_bucket.results.id
    dynamodb_table = aws_dynamodb_table.metadata.name
  }))
  instance_market_options {
    market_type = "spot"
    spot_options {
      max_price                      = "0.35"
      instance_interruption_behavior = "terminate"
    }
  }
}

resource "aws_autoscaling_group" "workers" {
  desired_capacity = var.worker_count  # 50
  max_size         = var.worker_count
  min_size         = 0
  launch_template {
    id      = aws_launch_template.worker.id
    version = "$Latest"
  }
  availability_zones = ["us-east-1a"]  # Same AZ as NFS
}

resource "aws_instance" "nfs_server" {
  instance_type     = "c6in.xlarge"
  availability_zone = "us-east-1a"
  ami               = var.nfs_ami_id  # AMI with pre-built STAR index
}

resource "aws_dynamodb_table" "metadata" {
  name         = "transcriptomics-atlas-metadata"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "sra_id"
  attribute {
    name = "sra_id"
    type = "S"
  }
}

resource "aws_s3_bucket" "results" {
  bucket = "transcriptomics-atlas-results"
}
```

### 11.2 Custom AMI Contents

The worker AMI should include:
- Amazon Linux 2023 (or Ubuntu 22.04)
- SRA Toolkit 3.0+ (`prefetch`, `fasterq-dump`)
- STAR 2.7.10b
- AWS CLI v2
- NFS client (`nfs-utils`)
- Pipeline worker script (`worker.sh`)
- CloudWatch agent (configured for custom metrics)

Build with Packer or EC2 Image Builder. The AMI does NOT include the STAR index (too large, less flexible).

---

## 12. Testing Approach

### 12.1 Phase 1: Single-Sample Smoke Test (1 hour)

**Goal**: Verify all pipeline components work end-to-end.

**Steps:**
1. Deploy Terraform infrastructure with `worker_count = 1`
2. Enqueue 1 known-good SRA ID (e.g., `SRR13696760` from the original scripts)
3. Verify: SRA download → FASTQ conversion → STAR alignment → gene counts uploaded to S3 → metadata in DynamoDB
4. Check: `Log.final.out` for reasonable mapping rate, `ReadsPerGene.out.tab` for non-empty counts

**Pass criteria**: Sample processes successfully, gene count file appears in S3, DynamoDB entry shows "completed" status.

### 12.2 Phase 2: Small-Scale Functional Test (4–6 hours)

**Goal**: Validate error handling, early stopping, and multi-worker coordination.

**Steps:**
1. Set `worker_count = 5`
2. Enqueue 50 SRA IDs from 3–4 different tissues, including:
   - Known good samples (bulk RNA-seq, high mapping rate)
   - Known problematic samples (single-cell data that should trigger early stopping)
   - A very large sample (>15 GB SRA) to test disk usage
   - A non-existent SRA ID to test download failure handling
3. Monitor CloudWatch metrics, check DynamoDB for correct status tracking
4. Verify early stopping triggers for low-mapping-rate samples
5. Run DESeq2 normalization on the completed tissue subset

**Pass criteria**:
- Good samples complete successfully
- Bad samples are correctly identified and logged
- No worker crashes
- DESeq2 produces a normalized matrix
- All intermediate files cleaned up from EBS

### 12.3 Phase 3: Medium-Scale Performance Test (12–18 hours)

**Goal**: Validate performance at scale, measure actual throughput, identify bottlenecks.

**Steps:**
1. Set `worker_count = 20`
2. Enqueue 1,000 SRA IDs across all 20 tissue types (50 per tissue)
3. Measure:
   - Per-sample processing time distribution
   - Download throughput (any NCBI throttling?)
   - CPU/RAM/disk utilization via CloudWatch
   - Spot interruption rate
   - NFS server load during initialization
   - Early stopping trigger rate
4. Compare metrics against published benchmarks (Kica et al.)

**Pass criteria**:
- Mean per-sample time within 50% of expected (~11 min)
- No systematic failures (error rate < 5%)
- Resource utilization within expected ranges
- Cost per sample within 2× of estimate ($0.055 × 2 = $0.11)

**Collect missing benchmarks:**
- NCBI download throughput at 20 concurrent workers
- Actual disk peak usage distribution
- DynamoDB latency under concurrent writes

### 12.4 Phase 4: Full-Scale Production Run (24–30 hours)

**Goal**: Process the complete dataset of ~7,250 SRA files.

**Steps:**
1. Set `worker_count = 50`
2. Enqueue all 7,250 SRA IDs (organized by tissue type)
3. Monitor dashboard (CloudWatch) throughout
4. After alignment completes: run DESeq2 for all 20 tissues
5. Validate output: 100–200 passing samples per tissue, normalized matrices

**Success criteria**:
- ≥ 99% of samples processed (either successfully or correctly identified as low-quality)
- ≥ 100 passing samples per tissue type for at least 18/20 tissues
- Total cost within 20% of estimate (~$390–$490)
- Total wall-clock time within 30% of estimate (~22–32 hours)

---

## 13. Monitoring and Observability

### 13.1 CloudWatch Dashboard

Create a unified dashboard with:
- **Active instances** (ASG desired vs. running count)
- **SQS queue depth** (messages visible + in-flight) — shows remaining work
- **Samples processed per hour** (DynamoDB write rate) — shows throughput
- **Per-instance CPU utilization** (average and p95)
- **Per-instance memory utilization**
- **Spot interruption count** (from instance state change events)
- **Error count by type** (from DynamoDB query)

### 13.2 Alarms

| Alarm | Condition | Action |
|---|---|---|
| Queue stalled | No messages processed in 30 min | SNS notification |
| High error rate | > 10% of samples failing in last hour | SNS notification |
| NFS server down | Instance status check failed | Auto-recover instance |
| Disk space critical | EBS usage > 90% on any worker | SNS notification (indicates cleanup failure) |
| All workers terminated | ASG running count = 0 while queue non-empty | SNS notification |

### 13.3 DynamoDB Metadata Schema

```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "status": "completed | failed | low_quality | in_progress",
  "worker_instance_id": "i-0abc123...",
  "download_time_sec": 85,
  "conversion_time_sec": 92,
  "alignment_time_sec": 480,
  "mapping_rate": 0.73,
  "total_reads": 45000000,
  "sra_size_gb": 2.1,
  "fastq_size_gb": 15.8,
  "error_message": null,
  "early_stopped": false,
  "started_at": "2026-03-19T10:00:00Z",
  "completed_at": "2026-03-19T10:11:37Z"
}
```

---

## 14. Operational Runbook

### 14.1 Deployment Sequence

```
1. terraform apply                     # Create VPC, SQS, S3, DynamoDB, NFS server
2. packer build worker-ami.pkr.hcl     # Build custom AMI (if not already built)
3. python enqueue_sra_ids.py           # Load 7,250 SRA IDs into SQS
4. terraform apply -var worker_count=50 # Launch ASG with 50 spot workers
5. # Monitor dashboard for ~22 hours
6. python run_deseq2.py                # Trigger DESeq2 normalization for each tissue
7. terraform apply -var worker_count=0  # Scale down workers
8. terraform destroy                    # Clean up all infrastructure
```

### 14.2 Recovery from Common Issues

**Queue stalled (no progress):**
1. Check ASG — are instances running?
2. Check SQS — are messages visible (not all in-flight)?
3. SSH to a worker — check `worker.sh` logs for errors
4. Common cause: NFS mount failure → restart NFS server, restart workers

**Mass spot termination:**
1. ASG will automatically request replacement instances
2. If replacement requests fail (capacity shortage), switch to on-demand:
   ```bash
   terraform apply -var use_spot=false
   ```
3. Cost increases ~2× but processing continues

**DESeq2 fails for a tissue:**
1. Check sample count — need sufficient passing samples
2. Check for outlier samples with abnormal count distributions
3. Remove outliers and re-run

---

## 15. Summary of Key Design Decisions

| Decision | Choice | Alternative Considered | Rationale |
|---|---|---|---|
| Compute service | EC2 Spot (ASG) | ECS Fargate, AWS Batch | 49% faster and 25% cheaper than Fargate (benchmarked); better control than Batch |
| Instance type | r7a.2xlarge | r6a.2xlarge, r6i.2xlarge, r7i.2xlarge | Fastest and cheapest for STAR alignment (benchmarked on 50 files) |
| Thread count | 8 (all vCPUs) | 4, 12, 16 | Optimal cost-efficiency; diminishing returns beyond 8 (benchmarked) |
| Index distribution | NFS on c6in.xlarge | S3 download, EFS, AMI-baked | Simple, proven at 50-worker scale, $5 total cost |
| Genome release | Ensembl 111 (toplevel) | Ensembl 108 | 12× faster alignment, 3× smaller index (85→29.5 GiB), <1% mapping rate difference |
| Job queue | SQS | Redis, database polling | Managed, scales automatically, native visibility timeout for retry |
| Worker model | Long-running (process many files) | Per-job (one instance per file) | Amortizes 5–10 min index load across many samples |
| Quality filter | Early stopping at 30% / 10% reads | Post-hoc filtering only | Saves 23% of STAR compute time |
| Pricing model | Spot with on-demand fallback | On-demand only, Reserved | 50–60% savings; pipeline tolerates interruptions (stateless workers, SQS retry) |

---

## Appendix A: Tissue Types

The 20 target tissues (from `tissues_list.txt`), each requiring 100–200 passing samples:

1. Adipose tissue
2. Breast cells
3. Endometrium
4. Endothelium
5. Epithelium
6. Fibrocytes
7. Heart muscle
8. Intestine
9. Kidney cells
10. Liver tissues
11. Lymphocytes
12. Lymphoid tissue
13. Nervous cells
14. Neutrophiles
15. Ovarian cells
16. Prostate tissue
17. Retina
18. Smooth muscle
19. Thyroid cells
20. Urinary bladder

## Appendix B: STAR Command Reference

**Index generation** (one-time, adapted from `star/star_index.slurm`):
```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir /mnt/star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 60000000000
```
- Input: GRCh38 toplevel FASTA (Ensembl release 111) + GTF annotations
- Output: 29.5 GiB genome index
- Time: ~30–60 minutes on r7a.2xlarge
- Run once, store on NFS server's EBS volume

**Alignment** (per sample):
```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --genomeLoad LoadAndKeep \
     --readFilesIn ${SRA_ID}_1.fastq ${SRA_ID}_2.fastq \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix ${SRA_ID}_ \
     --limitBAMsortRAM 20000000000
```

## Appendix C: References

1. Kica, P., Lichołai, S., Orzechowski, M., Malawski, M. "Optimizing STAR Aligner for High Throughput Computing in the Cloud." IEEE CLUSTER Workshops, 2024. pp. 162–163.
2. Kica, P., Lichołai, S., Orzechowski, M., Malawski, M. "Accelerating Cloud-Based Transcriptomics: Performance Analysis and Optimization of the STAR Aligner Workflow." ICCS 2025.
3. Kica, P., Orzechowski, M., Malawski, M. "Serverless Approach to Running Resource-Intensive STAR Aligner." CCGrid 2025.
4. SanoScience/NearData project: https://github.com/SanoScience/NearData
