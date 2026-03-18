# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### Performance-Focused Implementation Plan

---

## 1. Architecture Overview

The pipeline processes ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three sequential stages: download/convert, STAR alignment, and DESeq2 normalization. The architecture is based on validated experimental results from Kica et al. (IEEE Cluster 2024, ICCS 2025, CCGrid 2025), which ran the full dataset on AWS and measured performance, costs, and resource utilization in detail.

### Core Architecture Components

| Component | AWS Service | Role |
|---|---|---|
| Job queue | Amazon SQS | Distributes SRA IDs to workers |
| Workers | EC2 Spot instances (AutoScaling Group) | Run the per-sample pipeline (download → align → count) |
| STAR index distribution | NFS server on EC2 (c6in.xlarge) | Serves the 29.5 GiB STAR genome index to all workers |
| Results storage | Amazon S3 | Stores gene count files, normalized matrices, logs |
| Metadata & tracking | Amazon DynamoDB | Tracks processing status, prevents duplicate work, stores metrics |
| Monitoring | Amazon CloudWatch | Live resource utilization metrics per instance |
| Infrastructure-as-code | Terraform | Automated, reproducible deployment of all resources |
| Container image | Custom AMI | Pre-installed SRA Toolkit, STAR 2.7.10b, R + DESeq2 |

### Data Flow Diagram

```
NCBI SRA (S3, us-east-1)
        │
        ▼
   ┌─────────┐    SRA IDs     ┌──────────────────────────────┐
   │ Metadata │──────────────▶│    Amazon SQS Queue(s)       │
   │  Query   │               └──────────┬───────────────────┘
   └─────────┘                           │
                                         ▼
                              ┌───────────────────────┐
                              │  EC2 Spot Workers (ASG)│
                              │  r7a.2xlarge × 50      │
                              │                         │
                              │  1. prefetch (SRA→local)│
                              │  2. fasterq-dump (→FASTQ│
                              │  3. STAR alignment      │◀── NFS mount (STAR index)
                              │  4. Upload results      │        from c6in.xlarge
                              └───────┬─────────────────┘
                                      │
                          ┌───────────┼───────────────┐
                          ▼           ▼               ▼
                     S3 Bucket   DynamoDB        CloudWatch
                  (gene counts,  (metadata,     (CPU, RAM,
                   logs, BAMs)   status)         disk metrics)
                          │
                          ▼
                  ┌───────────────┐
                  │ DESeq2 norm.  │  (single instance, per-tissue)
                  │ R script      │
                  └───────┬───────┘
                          ▼
                   S3 Bucket
                (normalized TSVs)
```

---

## 2. Pipeline Orchestration

### 2.1 Job Distribution via SQS

Each SRA accession ID is enqueued as a message in an SQS queue. Workers poll the queue in a loop, processing one sample at a time. SQS provides:

- **At-least-once delivery** with visibility timeout (set to 30 minutes, matching the maximum expected per-sample runtime for the largest files)
- **Automatic retry**: if a worker is interrupted (spot termination) or crashes, the message becomes visible again after the visibility timeout expires
- **No central coordinator needed**: workers are self-scheduling and stateless

**Queue configuration:**
- Visibility timeout: 1800 seconds (30 min)
- Message retention: 14 days
- Dead-letter queue (DLQ): after 3 failed processing attempts, messages move to DLQ for manual inspection

### 2.2 Dual-Queue Architecture for Large and Small Files

Based on the input size distribution (97% of SRA files < 10 GB, maximum ~30 GB), a dual-queue architecture improves resource utilization:

| Queue | SRA file size | Worker EBS size | Rationale |
|---|---|---|---|
| Standard queue | < 10 GB | 300 GB GP3 | Covers 97% of files; smaller disk reduces cost |
| Large-file queue | 10–30 GB | 550 GB GP3 | FASTQ expansion up to 17× requires more disk; larger files are more costly to lose on spot interruption |

Workers for the large-file queue can optionally use On-Demand instances to avoid reprocessing expensive files after spot interruptions.

### 2.3 Per-Sample Processing Sequence

Each worker executes the following steps per SRA ID, sequentially on-instance:

```
1. Receive SRA ID from SQS
2. prefetch <SRA_ID>                          → downloads .sra file to local EBS
3. fasterq-dump --split-files <SRA_ID>        → converts to paired FASTQ files
4. Delete .sra file (reclaim disk space)
5. STAR --genomeDir /mnt/nfs/star_index \
        --readFilesIn sample_1.fastq sample_2.fastq \
        --runThreadN 8 \
        --quantMode GeneCounts \
        --outSAMtype BAM SortedByCoordinate \
        --outFileNamePrefix STAR_<SRA_ID>_   → produces ReadsPerGene.out.tab + sorted BAM
6. Parse Log.final.out for mapping rate; record in DynamoDB
7. Upload ReadsPerGene.out.tab + Log.final.out to S3
8. Delete all local intermediate files (FASTQ, BAM, STAR temp)
9. Delete SQS message (acknowledge completion)
10. Poll for next message
```

### 2.4 DESeq2 Normalization (Stage 3 — Batch)

Normalization is a batch operation that runs **after** all per-tissue samples have completed alignment. It is triggered manually or via a Lambda function that monitors DynamoDB for tissue completion.

- A single `r7a.2xlarge` instance (or even smaller) runs the R script per tissue type
- Reads all `ReadsPerGene.out.tab` files for that tissue from S3
- Applies DESeq2 `estimateSizeFactors()` normalization
- Exports normalized count matrix as TSV to S3
- 20 tissues × ~200 samples each → lightweight, completes in minutes per tissue

### 2.5 Dependency Graph

```
[Index build] ──────────────────────────────────────────────┐
                                                             ▼
[SQS populated] ──▶ [Workers: download → align → count] ──▶ [S3: gene counts]
                         (7,250 parallel-capable tasks)          │
                                                                 ▼
                                                     [DESeq2 normalization]
                                                     (20 sequential batches)
                                                                 │
                                                                 ▼
                                                     [S3: normalized matrices]
```

---

## 3. Resource Management

### 3.1 Compute: EC2 Instance Selection

Based on extensive benchmarking (Kica et al., ICCS 2025, Table 1):

| Instance | vCPU | Physical Cores | RAM | On-Demand $/h | STAR time (50 files) | Total cost (50 files) |
|---|---|---|---|---|---|---|
| r6a.2xlarge | 8 | 4 (SMT) | 64 GiB | $0.4536 | 8.00 h | $3.63 |
| r7a.2xlarge | 8 | 8 (no SMT) | 64 GiB | $0.6086 | 5.48 h | **$3.33** |
| r6i.2xlarge | 8 | 4 (SMT) | 64 GiB | $0.5040 | 8.04 h | $4.05 |
| r7i.2xlarge | 8 | 4 (SMT) | 64 GiB | $0.5292 | 7.66 h | $4.05 |

**Selected: `r7a.2xlarge`** — best cost-efficiency with AMD EPYC 9R14 processors (8 physical cores, no SMT overhead). The 8-thread configuration maximizes STAR per-core efficiency; exceeding 8 threads on SMT instances drops efficiency to 72–84%.

**Spot pricing:** r7a.2xlarge spot instances offer 50–60% discount (~$0.24–0.30/h). In the validated large-scale experiment, only 5 interruptions occurred per 1000 files on this instance type (low interruption rate), wasting <1% of total runtime.

### 3.2 Memory Budget (64 GiB per worker)

| Component | Memory | Notes |
|---|---|---|
| STAR genome index (release 111) | 29.5 GiB | Loaded into shared memory from NFS mount |
| STAR runtime working memory | ~6 GiB | Increases with file size; 93% of samples stay within 45–55% total RAM utilization |
| BAM sort buffer | 1–20 GiB | Outlier large files can require up to 20 GiB; 1.7% of samples exceed 60% RAM |
| OS + SRA Toolkit + overhead | ~4 GiB | |
| **Headroom** | **~4 GiB** | Safety margin for outlier files |

**Observation from production data:** 93% of alignments keep RAM between 45–55% of 64 GiB. The 1% failure rate (OOM during BAM sorting) is acceptable given the retry mechanism.

### 3.3 Storage: EBS Configuration

| Parameter | Standard worker | Large-file worker |
|---|---|---|
| Volume size | 300 GB GP3 | 550 GB GP3 |
| Throughput | 500 MiB/s | 500 MiB/s |
| IOPS | 3,000 | 3,000 |
| Cost | ~$0.08/GB-month | ~$0.08/GB-month |

**Disk space reasoning:** FASTQ files are on average 7.5× larger than the compressed SRA file, with outliers up to 17×. For a 30 GB SRA file, worst-case FASTQ expansion requires ~510 GB. The 550 GB allocation covers this plus STAR temporary files. For the 97% of files under 10 GB, 300 GB is sufficient.

**Lifecycle:** EBS volumes are created with the instance and destroyed on termination. No persistent block storage is needed beyond the experiment.

### 3.4 NFS Server for STAR Index Distribution

| Parameter | Value |
|---|---|
| Instance type | c6in.xlarge (4 vCPU, 8 GiB RAM, 25 Gbps network) |
| Index size | 29.5 GiB (Ensembl release 111, toplevel genome) |
| Distribution time to 50 workers | ~14 minutes |
| Cost | ~$0.18/h (negligible over full experiment) |

Workers mount the NFS share and load the index into shared memory (`--genomeLoad LoadAndKeep`). This avoids copying 29.5 GiB to each worker's local disk. The NFS server runs for the duration of the experiment.

**Scalability ceiling:** A single c6in.xlarge can serve ~50 concurrent workers. For higher parallelism (100+ workers), either:
- Upgrade to c6in.2xlarge or higher (50 Gbps+)
- Use Amazon EFS (Elastic File System) which scales automatically but costs more
- Pre-bake the index into the AMI (adds ~30 GiB to AMI size, eliminates NFS dependency)

### 3.5 AutoScaling Group Configuration

```
Min instances:  0
Desired:       50
Max instances: 60    (headroom for replacement of interrupted spots)
Health check:  EC2 status checks
Scaling policy: Target tracking on SQS ApproximateNumberOfMessagesVisible
                → scale to 0 when queue is empty
```

---

## 4. Application-Specific Optimizations

### 4.1 Ensembl Release 111 Genome Index

Using the newer Ensembl release 111 instead of release 108 provides:

| Metric | Release 108 | Release 111 | Improvement |
|---|---|---|---|
| Index size | 85 GiB | 29.5 GiB | **2.9× smaller** |
| Alignment speed | Baseline | 12× faster (avg, weighted by FASTQ size) | **12× faster** |
| Mapping rate difference | Baseline | <1% mean difference | Negligible |

The smaller index enables using 64 GiB instances instead of 128+ GiB, cutting instance cost roughly in half. Between releases 109–111, unlocalized scaffolds were assigned to specific chromosomes, dramatically reducing the index complexity.

**Index generation:** One-time job on a single r7a.2xlarge instance:
```bash
STAR --runMode genomeGenerate \
     --runThreadN 8 \
     --genomeDir /star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 60000000000
```
Estimated time: ~30–60 minutes. The resulting index is stored on the NFS server and on S3 as a backup.

### 4.2 Early Stopping for Low-Quality Samples

STAR writes intermediate mapping statistics to `Log.progress.out` during alignment. A monitoring process on each worker checks this file:

- **Trigger condition:** After 10% of total reads have been processed, if the current mapping rate is below 30%, terminate the STAR process
- **Measured impact:** Saves ~23% of total STAR execution time across the full dataset (reduced from 155.8h to 124.5h of STAR-only time on 1000 files)
- **False positive rate:** Analysis of 1000 samples showed that all 38 early terminations were correctly identified as low-quality (primarily single-cell sequencing data misclassified in SRA metadata)

**Implementation:** A background shell script monitors `Log.progress.out`:
```bash
while STAR is running:
    sleep 30
    parse Log.progress.out for mapped_reads / total_reads
    if total_reads > 10% of expected AND mapping_rate < 0.30:
        kill STAR process
        mark sample as "failed:low_mapping_rate" in DynamoDB
        clean up and proceed to next sample
```

### 4.3 STAR Thread Allocation

STAR scalability testing (Kica et al., ICCS 2025, Figs. 5–7) shows:

- Linear speedup from 1 to 8 threads on r7a.2xlarge (8 physical cores, no SMT)
- On SMT instances (e.g., m6a.4xlarge), efficiency drops significantly beyond 8 threads: 84% at 16 threads for small files, 72% for large files
- **Recommendation:** `--runThreadN 8` on r7a.2xlarge for maximum throughput per dollar

### 4.4 STAR Alignment Parameters

Based on the existing HPC scripts and pipeline configuration:
```bash
STAR --genomeDir /mnt/nfs/star_index \
     --readFilesIn ${SAMPLE}_1.fastq ${SAMPLE}_2.fastq \
     --runThreadN 8 \
     --quantMode GeneCounts \
     --outSAMtype BAM SortedByCoordinate \
     --genomeLoad LoadAndKeep \
     --outFileNamePrefix STAR_${SAMPLE}_
```

Key parameter choices:
- `--quantMode GeneCounts`: produces `ReadsPerGene.out.tab` directly, eliminating the need for separate counting tools
- `--outSAMtype BAM SortedByCoordinate`: enables downstream use; sorted BAM requires additional RAM for sort buffer
- `--genomeLoad LoadAndKeep`: loads index into shared memory once, reused across sequential samples on the same worker

---

## 5. Error Handling

### 5.1 Error Classification and Response

| Error type | Detection | Response | Frequency (observed) |
|---|---|---|---|
| **Download failure** (network timeout, SRA unavailable) | Non-zero exit from `prefetch` | Retry up to 3× with exponential backoff; on 3rd failure, send to DLQ | ~1–2% of attempts |
| **FASTQ conversion failure** | Non-zero exit from `fasterq-dump` | Retry once (may be disk space issue); mark failed if repeated | Rare (<0.5%) |
| **Low mapping rate** | Early stopping monitor detects <30% rate after 10% reads | Kill STAR, mark sample as "failed:low_mapping_rate", skip | ~3.8% of samples (38/1000) |
| **OOM during alignment** | STAR exits with memory error / OOM killer | Mark as "failed:oom", requeue to large-file queue with bigger instance | ~1% of samples |
| **Spot interruption** | 2-minute warning from EC2 metadata service | Best-effort: upload partial logs to S3, message returns to SQS queue automatically | 138 interruptions across 7216 files with 50 instances (2.9% runtime waste) |
| **Disk full** | STAR or fasterq-dump I/O error | Mark failed, clean disk, continue with next sample | Rare with proper sizing |
| **Corrupted SRA file** | Validation failure in `vdb-validate` | Mark as "failed:corrupt", skip | Rare |

### 5.2 Spot Interruption Handling

When a spot instance receives a 2-minute termination notice:
1. A daemon polls the EC2 metadata endpoint (`http://169.254.169.254/latest/meta-data/spot/instance-action`) every 5 seconds
2. On notice: upload any completed results and current logs to S3
3. The SQS message's visibility timeout will expire, making the current sample available for another worker
4. Mean per-sample processing time is ~8 minutes, so most interruptions lose less than 8 minutes of work

**Observed impact:** In the full-scale experiment (7216 files, 50 spot instances), 138 interruptions occurred over ~22 hours, wasting 2.9% of total instance runtime. Given the 50–60% cost savings from spot, this is highly cost-effective.

### 5.3 Retry and Dead-Letter Queue Policy

```
SQS Main Queue
  ├── maxReceiveCount: 3
  └── deadLetterTargetArn: <DLQ ARN>

SQS Dead-Letter Queue
  └── messageRetentionPeriod: 14 days
```

Samples in the DLQ are reviewed manually. Common reasons: persistent download failures (SRA file withdrawn), repeated OOM (unusually large file), or non-human data.

---

## 6. Quality Filtering

### 6.1 Pre-alignment Filtering (Metadata-Based)

Before populating the SQS queue, filter SRA accessions via NCBI metadata queries:
- **Organism:** Homo sapiens
- **Platform:** Illumina
- **Library strategy:** RNA-Seq
- **Library layout:** Paired-end
- **Compressed size:** 200 MB – 30 GB
- **Sample up to 400 per tissue** (expecting 50% pass rate to reach 100–200 good samples)

**Known limitation:** SRA metadata queries return false positives (non-human data, single-cell data mislabeled as bulk RNA-seq). These are caught by downstream quality checks.

### 6.2 During-Alignment Filtering (Early Stopping)

- Monitor `Log.progress.out` for mapping rate
- Terminate if mapping rate < 30% after processing ≥10% of reads
- Saves ~23% of STAR compute time

### 6.3 Post-alignment Filtering

After STAR completes, parse `Log.final.out`:
- **Uniquely mapped reads %:** reject if < 30%
- **Total mapped reads:** reject if absolute count is anomalously low
- **Multi-mapping rate:** flag but do not reject (informational)

Record all metrics in DynamoDB for each sample. Only samples passing quality thresholds proceed to DESeq2 normalization.

### 6.4 Expected Yield

| Metric | Value |
|---|---|
| Input SRA files per tissue | ~400 |
| Expected pass rate | 50–75% (varies by tissue: 57–87% average mapping rate observed) |
| Target good samples per tissue | 100–200 |
| Total input files | ~7,250 (20 tissues × ~362 avg) |
| Expected final good samples | ~4,000–5,400 |

---

## 7. Data Flow and Storage Lifecycle

### 7.1 Per-Sample Data Flow on Worker

```
Time ──────────────────────────────────────────────────────────▶

Step 1: prefetch
  [SRA file: 0.2–30 GB on EBS]

Step 2: fasterq-dump
  [SRA file + FASTQ files: SRA × 8.5 avg on EBS]
  → Delete SRA file after FASTQ conversion

Step 3: STAR alignment
  [FASTQ files + BAM + STAR temp on EBS]
  [STAR index: 29.5 GiB in shared memory via NFS]
  → Produces: ReadsPerGene.out.tab (~2 MB), Log.final.out (~2 KB), sorted BAM (~1–20 GB)

Step 4: Upload & cleanup
  → Upload ReadsPerGene.out.tab + Log.final.out to S3
  → Delete ALL local files (FASTQ, BAM, STAR temp)
  → Record metadata in DynamoDB
```

### 7.2 Peak Disk Usage per Worker

| Phase | Files on disk | Size estimate (10 GB SRA) |
|---|---|---|
| After prefetch | SRA | 10 GB |
| After fasterq-dump | SRA + FASTQ pair | 10 + 75 = 85 GB |
| After SRA delete | FASTQ pair | 75 GB |
| During STAR | FASTQ + BAM + temp | 75 + 30 + 20 = 125 GB |
| After cleanup | 0 | 0 |

Peak for a 30 GB SRA file (worst case 17× expansion): 30 + 510 + ~100 ≈ 550 GB → justifies the 550 GB EBS for the large-file queue.

### 7.3 S3 Storage Structure

```
s3://transcriptomics-atlas/
├── star_index/
│   └── release_111/          # Backup of STAR index (~30 GB)
├── gene_counts/
│   └── {tissue_type}/
│       └── {SRA_ID}/
│           ├── ReadsPerGene.out.tab
│           └── Log.final.out
├── normalized/
│   └── {tissue_type}/
│       └── normalized_counts.tsv
└── logs/
    └── pipeline_run_{timestamp}/
        └── summary.json
```

**S3 storage estimate:**
- Gene count files: ~7,250 × 2 MB ≈ 15 GB
- Logs: ~7,250 × 5 KB ≈ 36 MB
- Normalized matrices: 20 × ~50 MB ≈ 1 GB
- STAR index backup: 30 GB
- **Total S3: ~46 GB** (negligible cost)

BAM files are **not** retained by default (they are large and can be regenerated). If needed for downstream analysis, add an upload step before cleanup.

### 7.4 DynamoDB Schema

```
Table: SampleProcessing
  Partition key: SRA_ID (String)
  Attributes:
    - tissue_type (String)
    - status (String): "queued" | "processing" | "completed" | "failed:{reason}"
    - worker_instance_id (String)
    - sra_file_size_gb (Number)
    - fastq_file_size_gb (Number)
    - star_execution_time_s (Number)
    - total_pipeline_time_s (Number)
    - mapping_rate (Number)
    - uniquely_mapped_pct (Number)
    - early_stopped (Boolean)
    - timestamp_start (String)
    - timestamp_end (String)
    - error_message (String, optional)
```

---

## 8. Performance Analysis and Bottleneck Identification

### 8.1 Time Breakdown per Sample

Based on the large-scale experiment (7216 files, 50 r7a.2xlarge spot instances):

| Phase | % of total time | Avg. duration (typical 2.5 GB SRA) | Notes |
|---|---|---|---|
| prefetch (download) | ~10–15% | ~1 min | Depends on NCBI/S3 throughput; can spike under load |
| fasterq-dump (conversion) | ~10–15% | ~1 min | I/O bound; benefits from GP3 throughput |
| STAR alignment | **~70–75%** | ~5–6 min | CPU + memory bound; dominant cost |
| Upload results + cleanup | ~2–5% | ~15 sec | Small files to S3 |
| **Total per sample** | 100% | **~8 min (mean)** | Range: 1 min (tiny files) to 2+ hours (30 GB SRA files) |

### 8.2 Aggregate Time and Throughput

| Metric | Value |
|---|---|
| Total node-hours (validated) | 1,102.5 h |
| Wall-clock time with 50 workers | ~22 hours |
| Files processed per hour (aggregate) | ~328 files/h |
| Files per worker per hour | ~6.5 files/h |
| STAR-only time (all samples) | ~780 h (71% of total) |
| Early stopping savings on STAR time | ~23% → saves ~180 h |

### 8.3 CPU Utilization Analysis

| Metric | Observed value | Assessment |
|---|---|---|
| Average CPU utilization (whole pipeline) | 58% | Moderate — download and conversion phases are I/O-bound, leaving CPU underutilized |
| Average CPU utilization (STAR only) | 78% | Good — close to expected for 8-thread alignment with I/O waits |
| CPU idle during prefetch/fasterq-dump | ~80–90% idle | **Bottleneck:** CPU is wasted during I/O-heavy phases |

**Potential optimization:** Pipeline the download of the *next* sample while the current sample is being aligned. This would overlap I/O-bound download with CPU-bound alignment, potentially raising average CPU utilization to 70–80%. However, this doubles peak disk usage and increases implementation complexity.

### 8.4 Memory Utilization Analysis

| Metric | Observed value | Assessment |
|---|---|---|
| RAM utilization during STAR | 45–55% of 64 GiB (29–35 GiB) | Index (29.5 GiB) dominates; working set adds 1–6 GiB |
| Samples exceeding 60% RAM | 1.7% | BAM sort buffer for large files |
| OOM failures | ~1% | Acceptable; handled by retry to larger instance |

**Assessment:** 64 GiB is slightly overprovisioned for 93% of samples (they need <40 GiB effective). However, no 48 GiB instance type in the r7a family exists, and the ECS Fargate experiment showed that using 48 GB RAM led to 11/1000 OOM failures. The 64 GiB allocation is the pragmatic minimum.

### 8.5 I/O and Disk Performance

| Metric | Requirement | GP3 500 MiB/s, 3000 IOPS | Assessment |
|---|---|---|---|
| fasterq-dump write throughput | Sequential writes, 100–300 MiB/s | ✅ Sufficient | Not a bottleneck |
| STAR read (FASTQ) | Sequential reads, 200–500 MiB/s | ✅ Sufficient | STAR is compute-bound, not I/O-bound at this throughput |
| STAR write (BAM) | Sequential writes, 50–200 MiB/s | ✅ Sufficient | |
| STAR temp files | Random I/O | ✅ 3000 IOPS sufficient | |

**Assessment:** GP3 with 500 MiB/s and 3000 IOPS is adequate. Upgrading to io2 or higher IOPS would not meaningfully improve performance since STAR is CPU-bound. The EBS configuration is well-matched to the workload.

### 8.6 Network and Data Transfer

| Path | Volume | Bandwidth | Assessment |
|---|---|---|---|
| NCBI SRA → Worker (prefetch) | ~17 TB total, ~2.5 GB per file avg | Limited by SRA service rate | **Potential bottleneck** under high concurrency; 50 workers downloading simultaneously may saturate NCBI throttling |
| NFS → Workers (index load) | 29.5 GiB × 50 workers = ~1.5 TB burst | c6in.xlarge: 25 Gbps | Loads in ~14 min for 50 workers; acceptable |
| Workers → S3 (results upload) | ~15 GB total (tiny) | Effectively unlimited | Not a bottleneck |
| Cross-AZ data transfer (NFS) | 29.5 GiB per worker | $0.01/GB ≈ $0.30/worker | Costs ~$15 for 50 workers |

**SRA download throttling risk:** NCBI may throttle concurrent downloads from the same IP range or AWS region. Mitigation:
- Stagger worker initialization over a few minutes
- Use `prefetch --max-size 35G` with retry logic
- The SRA data is hosted on S3 in us-east-1; direct S3 access via cloud-native SRA Toolkit configuration bypasses HTTP throttling

### 8.7 Scalability Ceilings

| Dimension | Current design (50 workers) | Scaling limit | Bottleneck at limit |
|---|---|---|---|
| Worker count | 50 r7a.2xlarge spot | ~100–200 spot instances | Spot capacity in AZ; NFS server bandwidth for index distribution |
| NFS index server | c6in.xlarge (25 Gbps) | ~50 concurrent index loads | Upgrade to c6in.4xlarge (50 Gbps) or use EFS/S3 Express for 100+ workers |
| SQS throughput | ~328 messages/h | 3,000 messages/s (SQS limit) | Never reached; SQS is not a bottleneck |
| SRA download concurrency | 50 parallel downloads | Unknown NCBI throttle | May need to use SRA files directly from NCBI's S3 bucket (`s3://sra-pub-run-odp/`) |
| DynamoDB writes | 50 writes/min | 25,000 WCU on-demand | Never reached |

### 8.8 Tail Latency and Stragglers

The large-scale experiment (Fig. 9 in ICCS 2025) shows a characteristic "long tail" where the last ~10% of files take disproportionately longer due to:
- Large SRA files (20–30 GB) taking 1–2 hours vs. 5 minutes for typical files
- Workers finishing small files sit idle while a few workers process giants

**Mitigation strategies:**
1. **Dual-queue architecture** (described above) — process large files first or in parallel on dedicated workers
2. **Sort queue by file size descending** — ensures large files start early, reducing tail latency
3. **Overprovisioning workers slightly** — the ASG can run up to 60 instances; late-stage workers processing the last large files finish while others have already terminated

### 8.9 Missing Benchmarks and Measurement Gaps

| Gap | Impact | Recommendation |
|---|---|---|
| No per-step timing breakdown for download phase at 50-worker concurrency | Cannot quantify SRA download throttling | Instrument prefetch duration per worker; log download throughput |
| No measurement of fasterq-dump memory usage | Could be overprovisioning disk I/O | Profile fasterq-dump with `--threads` to assess parallelism |
| No correlation between SRA metadata size and actual FASTQ expansion ratio | Cannot pre-predict disk needs | Build a regression model from DynamoDB metrics after first run |
| AMI build time not measured | Affects cold-start and iteration speed | Track AMI build pipeline duration |
| DESeq2 normalization time not benchmarked at scale | Unknown if it scales to 200+ samples per tissue | Benchmark with 200 count files before full run |
| Cross-AZ vs. same-AZ NFS performance not compared | Cost vs. latency tradeoff unknown | Test single-AZ deployment to eliminate cross-AZ transfer costs |

---

## 9. Cost Estimation

### 9.1 Compute Costs

Based on the validated large-scale experiment (Kica et al., ICCS 2025):

| Component | Calculation | Cost |
|---|---|---|
| EC2 Spot (r7a.2xlarge, ~$0.24/h) | 1,102.5 node-hours × $0.24/h | **$264.60** |
| NFS server (c6in.xlarge, $0.18/h) | 24 h × $0.18/h | **$4.32** |
| DESeq2 instance (r7a.2xlarge, on-demand) | 2 h × $0.61/h | **$1.22** |
| Index generation (one-time) | 1 h × $0.61/h | **$0.61** |
| **Subtotal compute** | | **$270.75** |

### 9.2 Storage Costs

| Component | Calculation | Cost |
|---|---|---|
| EBS GP3 (300 GB × 50 workers × 22 h) | 15,000 GB × 22/720 month × $0.08/GB-month | **$36.67** |
| S3 results storage (46 GB, 1 month) | 46 GB × $0.023/GB-month | **$1.06** |
| S3 requests (7,250 PUTs + GETs) | ~$0.05 | **$0.05** |
| **Subtotal storage** | | **$37.78** |

### 9.3 Data Transfer Costs

| Component | Calculation | Cost |
|---|---|---|
| Cross-AZ NFS transfer | 29.5 GiB × 50 workers × $0.01/GB | **$14.75** |
| SRA download (same region, S3→EC2) | Free (same region) | **$0.00** |
| S3 upload (results) | Free (inbound) | **$0.00** |
| **Subtotal transfer** | | **$14.75** |

### 9.4 Other Costs

| Component | Calculation | Cost |
|---|---|---|
| DynamoDB (on-demand, ~7,250 items) | ~$1.25 per 1M write units | **$0.01** |
| CloudWatch (custom metrics, logs) | ~50 instances × $0.30/metric/month | **$15.00** |
| SQS (7,250 messages) | Free tier covers this | **$0.00** |
| **Subtotal other** | | **$15.01** |

### 9.5 Total Cost Summary

| Category | Cost | % of total |
|---|---|---|
| Compute | $270.75 | 80.0% |
| Storage (EBS) | $37.78 | 11.2% |
| Data transfer | $14.75 | 4.4% |
| Other (monitoring, DB) | $15.01 | 4.4% |
| **Total** | **$338.29** | 100% |

**Per-sample cost:** $338.29 / 7,250 ≈ **$0.047 per SRA file**

**Comparison with validated experiment:** The ICCS 2025 paper reported $477 total cost for the same dataset. The difference is attributable to:
- The paper included CloudWatch at a higher logging granularity (~$88)
- Slightly higher spot prices at experiment time
- 138 spot interruptions adding ~2.9% overhead ($14)
- EBS sizing at 550 GB for all workers (vs. dual-queue optimization here)

**Cost reduction opportunities:**
- Single-AZ deployment: eliminates $14.75 cross-AZ transfer
- AMI-baked index: eliminates NFS server ($4.32) and cross-AZ transfer ($14.75)
- Reduced EBS for standard queue (300 GB vs. 550 GB): saves ~$15 on EBS
- **Potential optimized total: ~$300**

### 9.6 Cost at Different Parallelism Levels

| Workers | Wall-clock time | Total cost | Notes |
|---|---|---|---|
| 25 | ~44 hours | ~$330 | Lower spot interruption exposure |
| 50 | ~22 hours | ~$338 | Validated configuration |
| 100 | ~11 hours | ~$360 | Higher NFS cost; may need EFS; more spot interruptions |
| 200 | ~6 hours | ~$400 | Requires EFS/S3 Express for index; spot capacity uncertain |

Cost scales sub-linearly with parallelism because per-worker overhead (NFS load, spot interruption waste) increases with more workers.

---

## 10. Testing Approach

### 10.1 Phase 1: Single-Sample Smoke Test (1 hour)

**Goal:** Validate that the AMI, tools, and end-to-end data flow work correctly.

**Setup:**
- 1× r7a.2xlarge On-Demand instance
- Manual execution (SSH into instance)
- 1 known-good SRA accession (e.g., SRR13696760 from the existing scripts)

**Checklist:**
- [ ] `prefetch` downloads SRA file successfully
- [ ] `fasterq-dump --split-files` produces paired FASTQ files
- [ ] STAR loads index from NFS mount into shared memory
- [ ] STAR alignment completes with `--quantMode GeneCounts`
- [ ] `ReadsPerGene.out.tab` contains expected gene count format
- [ ] `Log.final.out` shows reasonable mapping rate (>50%)
- [ ] Results upload to S3 works
- [ ] DynamoDB write succeeds
- [ ] Disk cleanup removes all intermediate files
- **Estimated cost:** ~$1

### 10.2 Phase 2: Small Batch Validation (2–3 hours)

**Goal:** Validate queue-based orchestration, early stopping, and error handling with diverse inputs.

**Setup:**
- 3× r7a.2xlarge Spot instances
- SQS queue with 20 carefully selected SRA IDs:
  - 10 known-good bulk RNA-seq samples (variety of sizes: 0.5 GB, 2 GB, 5 GB, 10 GB, 20 GB)
  - 5 known single-cell samples (should trigger early stopping)
  - 3 known problematic IDs (withdrawn, corrupt, or non-human)
  - 2 very large files (25–30 GB) to test disk limits

**Validation criteria:**
- [ ] All 10 good samples produce valid gene counts
- [ ] All 5 single-cell samples are early-stopped (<30% mapping rate)
- [ ] 3 problematic IDs are correctly sent to DLQ after 3 retries
- [ ] 2 large files complete without OOM or disk-full errors
- [ ] Spot interruption handling: manually trigger a spot interruption (via AWS Fault Injection Simulator or instance termination) and verify message returns to queue
- [ ] No SQS messages are lost
- [ ] DynamoDB contains correct metadata for all 20 samples
- **Estimated cost:** ~$5

### 10.3 Phase 3: Medium-Scale Tissue Pilot (4–6 hours)

**Goal:** Process one complete tissue type end-to-end including DESeq2 normalization.

**Setup:**
- 10× r7a.2xlarge Spot instances
- SQS queue with ~400 SRA IDs for one tissue type (e.g., "liver tissues")
- Full pipeline including DESeq2 normalization at the end

**Validation criteria:**
- [ ] 100–200 samples pass quality filtering (mapping rate >30%)
- [ ] DESeq2 normalization runs successfully on passed samples
- [ ] Normalized count matrix has expected dimensions (genes × samples)
- [ ] Per-sample processing times match expectations (mean ~8 min)
- [ ] Resource utilization (CPU, RAM, disk) is within expected ranges
- [ ] Total cost matches estimate (~$25–30 for 400 files)
- **Estimated cost:** ~$30

### 10.4 Phase 4: Full-Scale Execution

**Goal:** Process all 7,250 files across 20 tissue types.

**Setup:**
- 50× r7a.2xlarge Spot instances
- All SRA IDs queued (can be loaded per-tissue or all at once)
- 24/7 monitoring via CloudWatch dashboard

**Execution plan:**
1. Populate SQS queue with all 7,250 SRA IDs (sorted by file size descending to minimize tail latency)
2. Launch ASG with 50 desired instances
3. Monitor CloudWatch dashboard for: active instances, queue depth, error rates
4. After queue drains, run DESeq2 normalization for all 20 tissues
5. Validate final output: 20 normalized count matrices
6. Generate summary report from DynamoDB: per-tissue yield, mapping rate distributions, failure analysis

**Expected duration:** ~22 hours wall-clock
**Expected cost:** ~$340

### 10.5 Validation of Final Output

After full-scale execution:
- Verify each tissue has 100–200 samples passing quality filters
- Cross-check gene count distributions across tissues for biological plausibility
- Compare a subset of results with publicly available expression databases (GTEx) for consistency
- Ensure no duplicate samples (DynamoDB deduplication check)
- Archive all raw metrics from DynamoDB for reproducibility

---

## 11. Infrastructure Deployment

### 11.1 Terraform Resources

```
terraform/
├── main.tf              # Provider, backend config
├── variables.tf         # Configurable parameters (instance count, queue names, etc.)
├── vpc.tf               # VPC, subnets (single-AZ for cost optimization)
├── sqs.tf               # Main queue, large-file queue, DLQ
├── ec2_asg.tf           # Launch template, ASG, spot config
├── nfs_server.tf        # c6in.xlarge NFS instance + EBS for index
├── s3.tf                # Results bucket
├── dynamodb.tf          # Processing metadata table
├── iam.tf               # Instance roles (S3, SQS, DynamoDB, CloudWatch)
├── cloudwatch.tf        # Dashboard, alarms
└── ami/
    └── packer.json      # AMI build: Ubuntu + STAR + SRA Toolkit + R + DESeq2
```

### 11.2 AMI Contents

| Component | Version | Size |
|---|---|---|
| Ubuntu 22.04 LTS | Base | ~8 GB |
| STAR | 2.7.10b | ~30 MB |
| SRA Toolkit | 3.0+ (prefetch, fasterq-dump) | ~200 MB |
| R + DESeq2 + tximport | R 4.3+, Bioconductor | ~1 GB |
| Pipeline worker script | Custom bash/Python | ~10 KB |
| NFS client tools | nfs-common | ~5 MB |
| CloudWatch agent | Latest | ~50 MB |

### 11.3 Worker Initialization Sequence

```
1. Boot from AMI (all software pre-installed)           ~30 sec
2. Mount NFS share from NFS server                       ~5 sec
3. Load STAR index into shared memory                    ~5-10 min
   (STAR --genomeLoad LoadAndKeep with a dummy run)
4. Begin polling SQS queue                               immediately
5. Process samples until queue is empty
6. ASG scales down to 0 when queue is empty
```

---

## 12. Monitoring and Observability

### 12.1 CloudWatch Dashboard

| Widget | Metric | Purpose |
|---|---|---|
| Queue depth | SQS ApproximateNumberOfMessagesVisible | Track progress; estimate time remaining |
| Active instances | ASG GroupInServiceInstances | Verify scaling; detect spot capacity issues |
| CPU utilization (avg) | EC2 CPUUtilization | Should be ~58% whole pipeline, ~78% during STAR |
| Memory utilization (avg) | CloudWatch Agent MemoryUtilization | Alert if >80% sustained |
| Processed samples/hour | Custom metric from DynamoDB | Track throughput; detect degradation |
| Error rate | Custom metric (failures / total) | Alert if >5% |
| DLQ depth | SQS ApproximateNumberOfMessagesVisible (DLQ) | Detect systematic failures |

### 12.2 Alerts

| Condition | Action |
|---|---|
| DLQ depth > 10 | SNS notification — investigate systematic failures |
| Active instances < 40 for > 30 min (during processing) | SNS notification — spot capacity issue, consider switching AZ or instance type |
| Error rate > 10% in any 1-hour window | SNS notification — possible NCBI outage, tool bug, or resource issue |
| Queue empty + all instances idle | SNS notification — processing complete, trigger DESeq2 |

---

## 13. Summary of Key Design Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Compute service | EC2 Spot (not Fargate, not Lambda) | Best cost-efficiency for memory-intensive STAR; validated experimentally. Fargate was 32% more expensive per file ($127 vs $96 per 1000 files). Lambda cannot run STAR (30 GB index > 10 GB RAM limit). |
| Instance type | r7a.2xlarge (8 vCPU, 64 GiB) | Best $/alignment-hour; 8 physical cores without SMT maximize STAR efficiency |
| Genome release | Ensembl 111 (not 108) | 2.9× smaller index (29.5 vs 85 GiB), 12× faster alignment, enables 64 GiB instances |
| Index distribution | NFS on c6in.xlarge | Proven at 50-worker scale; $0.30/worker initialization cost; avoids 30 GB AMI bloat |
| Job queue | SQS (not Step Functions, not AWS Batch) | Simple, scalable, no orchestrator state to manage; built-in retry via visibility timeout |
| Early stopping | 30% mapping rate threshold at 10% reads | Saves 23% of STAR time; catches single-cell and non-human contamination |
| Thread count | 8 threads (= physical cores) | Linear scaling up to 8 on r7a; diminishing returns beyond |
| BAM retention | Do not retain (gene counts only) | Saves ~100 TB+ of S3 storage; BAMs can be regenerated from SRA |
