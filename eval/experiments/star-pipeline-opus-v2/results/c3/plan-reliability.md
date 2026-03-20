# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas — Implementation Plan with Reliability Analysis

---

## 1. Architecture Overview

The pipeline processes ~7,250 SRA files across 20 human tissue types through three sequential stages (download/convert → alignment → normalization) to produce per-tissue normalized gene expression matrices. The architecture is based on the proven cloud-native design from Kica et al. (2024, 2025), adapted with enhanced fault tolerance.

### High-Level Architecture

```
┌─────────────┐     ┌──────────┐     ┌───────────────────────────────────────────┐
│ NCBI SRA    │     │ Metadata │     │          AWS us-east-1                    │
│ (S3 public) │     │ Query    │     │                                           │
│             │     │ System   │──▶  │  ┌─────────┐   ┌───────────────────────┐  │
└─────────────┘     └──────────┘     │  │ SQS     │   │ NFS (c6in.xlarge)    │  │
                                     │  │ Queues  │   │ STAR Index (29.5 GiB)│  │
                                     │  └────┬────┘   └───────────┬───────────┘  │
                                     │       │                    │              │
                                     │       ▼                    │              │
                                     │  ┌─────────────────────────┴───────┐      │
                                     │  │  EC2 Spot Auto Scaling Group    │      │
                                     │  │  r7a.2xlarge (8 vCPU, 64 GiB)  │      │
                                     │  │  50 workers, 550 GB EBS each   │      │
                                     │  └────────────┬───────────────────┘      │
                                     │               │                          │
                                     │       ┌───────┼───────┐                  │
                                     │       ▼       ▼       ▼                  │
                                     │  ┌────────┐┌───────┐┌──────────┐         │
                                     │  │   S3   ││DynamoDB││CloudWatch│         │
                                     │  │Results ││Metadata││ Metrics  │         │
                                     │  └────────┘└───────┘└──────────┘         │
                                     └───────────────────────────────────────────┘
```

### Key Design Decisions (Informed by Published Experiments)

- **Instance type**: r7a.2xlarge (8 vCPU, 8 physical cores, 64 GiB RAM) — identified as the fastest and cheapest option for STAR alignment at $0.6086/hr on-demand, $0.066/sample total cost (Kica et al. 2025).
- **STAR index**: Ensembl release 111 "toplevel" genome — 29.5 GiB index, 12× faster alignment than release 108 (85 GiB), with <1% mapping rate difference.
- **Thread count**: 8 threads per STAR invocation — optimal cost-efficiency on 8-vCPU instances; higher thread counts show diminishing returns due to SMT overhead.
- **Early stopping**: Abort alignment when mapping rate < 30% after 10% of reads processed — saves ~23% of total STAR compute time.
- **Spot instances**: r7a.2xlarge spots offer 50–60% discount; observed interruption rate is low (<1% time lost in 1000-sample experiments).

---

## 2. Pipeline Orchestration

### 2.1 Job Scheduling and Dependencies

The pipeline uses a **pull-based work queue** pattern with Amazon SQS:

1. **Pre-processing phase** (one-time): A metadata query system queries the NCBI SRA database for each of the 20 tissue types, filters by selection criteria (human, Illumina, paired-end, 200 MB–30 GB), and populates SQS with SRA IDs. Up to 400 IDs are enqueued per tissue (8,000 total) to account for quality filtering, targeting 100–200 good-quality results per tissue.

2. **Per-sample processing** (embarrassingly parallel): Each EC2 worker pulls an SRA ID from SQS and executes the three-step pipeline sequentially:
   - `prefetch` → `fasterq-dump` → STAR alignment (with `--quantMode GeneCounts`)
   - Each step must complete before the next begins for a given sample
   - Different samples are fully independent and processed in parallel across 50 workers

3. **Normalization phase** (per-tissue aggregation): After all samples for a tissue are processed, a separate job collects STAR gene count files from S3 and runs DESeq2 normalization. This is triggered when a tissue reaches its target sample count (100–200 passing QC).

### 2.2 SQS Queue Configuration

| Parameter | Value | Rationale |
|---|---|---|
| Visibility timeout | 120 minutes | Largest SRA files (30 GB) can take up to ~90 min end-to-end |
| Message retention | 14 days | Maximum; allows re-processing after extended outages |
| Receive count before DLQ | 3 | Samples failing 3 times move to Dead Letter Queue for manual review |
| Long polling wait | 20 seconds | Reduces empty responses and API costs |

**Double queue architecture** (future optimization from Kica et al. 2025): Separate queues for small (<10 GiB SRA) and large (≥10 GiB) files. Since 97% of files are <10 GB, the small-file queue handles the bulk. Large files are more vulnerable to spot interruptions and may benefit from on-demand instances or instances with larger EBS volumes.

### 2.3 Worker Lifecycle

Each EC2 spot instance follows this lifecycle:

```
Boot from custom AMI
  → Mount NFS share (STAR index)
  → Load STAR index into shared memory (~5-10 min)
  → Loop:
      Pull SRA ID from SQS
      Process sample (download → convert → align → upload results)
      Record metrics to DynamoDB
      Delete SQS message on success
  → Terminate when queue is empty (or spot reclaimed)
```

The STAR index is loaded into memory via `--genomeLoad LoadAndKeep` on the first alignment. Subsequent alignments on the same worker reuse the loaded index via `--genomeLoad LoadAndExit` / `--genomeLoad LoadAndKeep`, avoiding the 5–10 minute load penalty per sample.

---

## 3. Resource Management

### 3.1 Compute Sizing

| Resource | Specification | Justification |
|---|---|---|
| Instance type | r7a.2xlarge | 8 vCPU, 64 GiB RAM; best cost/performance for STAR (Table 1, Kica et al. 2025) |
| Fleet size | 50 spot instances | Processes ~7,250 files in ~22 hours at ~145 files/worker |
| AMI | Custom image with SRA Toolkit 3.x, STAR 2.7.10b, R + DESeq2 | Eliminates per-boot software installation |
| Auto Scaling Group | Min: 0, Desired: 50, Max: 60 | Allows scaling; extra capacity for spot replacement |

### 3.2 Memory Allocation

| Component | Memory Budget |
|---|---|
| STAR genome index (release 111) | ~29.5 GiB (loaded into shared memory) |
| STAR alignment working memory | ~2–20 GiB (BAM sorting; most files need 1–2 GiB, outliers up to 20 GiB) |
| OS + SRA Toolkit + overhead | ~4 GiB |
| Safety margin | ~10 GiB |
| **Total (64 GiB instance)** | **Sufficient for >98% of files** |

For the ~1.7% of files that exceed 60% of instance memory during BAM sorting (observed in large-scale experiments), the alignment will fail with an out-of-memory error. These are retried (see Section 5) and, if they fail repeatedly, flagged for manual review.

### 3.3 Storage Provisioning

| Storage | Type | Size | Throughput | Purpose |
|---|---|---|---|---|
| Worker EBS | gp3 | 550 GiB per worker | 500 MiB/s, 3000 IOPS | Local scratch for SRA, FASTQ, BAM intermediates |
| NFS server | c6in.xlarge + EBS | 100 GiB | High network bandwidth | Serves STAR index to 50 workers |
| S3 results bucket | Standard | ~500 GiB | Unlimited | Gene count files, logs, normalized matrices |
| S3 archive bucket | Intelligent-Tiering | ~2 TB | Unlimited | BAM files if retention is desired |

**EBS sizing rationale**: The fasterq-dump tool expands SRA files by 7.5× on average (up to 17× for outliers). A 30 GB SRA file could expand to ~510 GB of FASTQ. The 550 GiB EBS covers the worst case. For the 97% of files under 10 GB, disk usage peaks at ~75–170 GiB.

### 3.4 NFS Server for STAR Index Distribution

A single c6in.xlarge instance (optimized for network throughput) hosts the 29.5 GiB STAR index via NFS:

- **Distribution time**: ~14 minutes to serve index to 50 workers simultaneously
- **Cost**: Negligible (~$0.18/hr on-demand for entire experiment duration)
- **Cross-AZ data transfer**: ~$0.30 per worker initialization ($0.01/GB × 29.5 GiB)
- Workers mount the NFS share and STAR loads the index directly from the mount into RAM — no local copy needed

**Alternative approaches** (for future optimization):
- Amazon EFS (Elastic File System) — managed NFS, higher cost but zero operational overhead
- S3 Express One Zone — eliminates cross-AZ charges, sub-millisecond latency
- Pre-baked AMI with index on root EBS — eliminates NFS dependency but increases AMI size and boot time

---

## 4. Data Flow

### 4.1 Per-Sample Data Flow

```
Step 1: Download & Convert
  NCBI SRA (S3 public) ──prefetch──▶ /scratch/sra/{SRR_ID}.sra  (0.2–30 GB)
  /scratch/sra/{SRR_ID}.sra ──fasterq-dump──▶ /scratch/fastq/{SRR_ID}_1.fastq
                                                /scratch/fastq/{SRR_ID}_2.fastq
                                                (1.5–510 GB total)
  → Delete SRA file after successful FASTQ conversion

Step 2: Alignment
  STAR --genomeDir /mnt/nfs/star_index \
       --readFilesIn /scratch/fastq/{SRR_ID}_1.fastq /scratch/fastq/{SRR_ID}_2.fastq \
       --runThreadN 8 \
       --quantMode GeneCounts \
       --outSAMtype BAM SortedByCoordinate \
       --outFileNamePrefix /scratch/star/{SRR_ID}_ \
       --genomeLoad LoadAndKeep
  → Output: /scratch/star/{SRR_ID}_ReadsPerGene.out.tab  (gene counts, ~1 MB)
            /scratch/star/{SRR_ID}_Aligned.sortedByCoord.out.bam
            /scratch/star/{SRR_ID}_Log.final.out  (alignment metrics)
  → Delete FASTQ files after successful alignment

Step 3: Upload & Cleanup
  Upload to S3:
    s3://atlas-results/{tissue}/counts/{SRR_ID}_ReadsPerGene.out.tab
    s3://atlas-results/{tissue}/logs/{SRR_ID}_Log.final.out
    s3://atlas-results/{tissue}/bam/{SRR_ID}.bam  (optional, for archival)
  → Delete all local scratch files for this sample
  → Record completion in DynamoDB
```

### 4.2 Temporary Storage Lifecycle

| File type | Created by | Consumed by | Deleted after | Peak size |
|---|---|---|---|---|
| .sra | prefetch | fasterq-dump | FASTQ conversion succeeds | 30 GB |
| _1.fastq, _2.fastq | fasterq-dump | STAR | Alignment succeeds | 510 GB |
| .bam | STAR | S3 upload | Upload succeeds | 50 GB |
| ReadsPerGene.out.tab | STAR | S3 upload / DESeq2 | Upload succeeds | 1 MB |
| Log.final.out | STAR | S3 upload / QC check | Upload succeeds | 10 KB |

**Cleanup discipline**: Each intermediate file is deleted immediately after the next stage confirms success. This is critical because EBS at 550 GiB cannot hold intermediates from multiple concurrent samples on the same worker. Workers process **one sample at a time**.

### 4.3 Normalization Data Flow (Per Tissue)

```
Triggered when: tissue reaches target good-quality sample count (100–200)

S3: s3://atlas-results/{tissue}/counts/*.out.tab
  → Download all count files to a normalization instance
  → R script:
      1. Import all ReadsPerGene.out.tab files
      2. Build DESeqDataSet from count matrix
      3. estimateSizeFactors()
      4. counts(dds, normalized=TRUE)
      5. Export: s3://atlas-results/{tissue}/{tissue}_normalized_counts.tsv
```

The normalization step is lightweight (minutes, not hours) and runs on a single small instance (e.g., r7a.large, 2 vCPU, 16 GiB). It requires all per-tissue count files to be available, making it a synchronization barrier.

---

## 5. Error Handling

### 5.1 Download Failures

| Failure mode | Detection | Response |
|---|---|---|
| NCBI server timeout | Non-zero exit code from `prefetch` | Retry up to 3 times with exponential backoff (30s, 120s, 480s) |
| Corrupted SRA file | `fasterq-dump` returns error or truncated FASTQ | Delete partial files, return message to SQS for retry on different worker |
| SRA file not found (404) | `prefetch` exit code | Log to DynamoDB as "unavailable", delete SQS message, skip sample |
| Network interruption mid-download | Partial file on disk | `prefetch` supports resume; on full failure, delete and retry |
| Disk full during fasterq-dump | Exit code / errno ENOSPC | Log error, clean scratch, move message to DLQ after 3 failures (likely file too large for disk) |

### 5.2 Alignment Failures

| Failure mode | Detection | Response |
|---|---|---|
| Low mapping rate (<30%) | **Early stopping**: monitor `Log.progress.out` after 10% of reads | Kill STAR process immediately, log as "low_mapping_rate", skip sample |
| Out of memory (BAM sorting) | STAR exit code / OOM killer | Log in DynamoDB, retry once; if repeated, flag for large-memory instance |
| STAR crash / segfault | Non-zero exit code | Retry on different worker (may be instance-specific); after 3 failures → DLQ |
| Index not loaded / NFS failure | STAR error at startup | Worker self-terminates and ASG replaces it |
| Non-human data (false positive from SRA metadata) | Very low mapping rate (<5%) after early stopping check | Log as "non_human_suspected", discard |

**Early stopping implementation** (from Kica et al. 2024, 2025):
- A monitoring thread reads STAR's `Log.progress.out` file every 30 seconds
- After ≥10% of total reads are mapped, the current mapping rate is evaluated
- If mapping rate < 30%, the STAR process is sent SIGTERM
- This optimization saved 19.5% of total STAR execution time in a 1000-sample experiment and an estimated 23% in the full 7,216-sample run

### 5.3 Spot Instance Interruptions

| Scenario | Detection | Response |
|---|---|---|
| 2-minute warning received | EC2 metadata endpoint / CloudWatch event | Stop processing current sample; SQS message becomes visible again after visibility timeout expires; another worker picks it up |
| Instance terminated without warning | SQS visibility timeout expires | Message automatically re-appears in queue; another worker processes it |
| Mass spot interruption (capacity) | ASG unable to maintain desired count | ASG configured with multiple AZs and instance type fallbacks (r7a.2xlarge → r6a.2xlarge → r7i.2xlarge); if sustained, consider partial on-demand fleet |

**Key resilience property**: Because workers pull from SQS with visibility timeouts, a terminated worker's in-progress sample is automatically re-queued. No work coordination or external failure detector is needed.

### 5.4 Infrastructure Failures

| Component | Failure mode | Impact | Mitigation |
|---|---|---|---|
| NFS server crash | Workers cannot load STAR index | New workers cannot start; existing workers with loaded index continue | Auto-restart NFS instance; consider EFS for managed HA |
| SQS unavailable | Workers cannot pull new work | Workers idle but do not crash; resume when SQS recovers | SQS is multi-AZ by default; extremely rare |
| DynamoDB unavailable | Metrics not recorded | Processing continues; metrics buffered locally and flushed on recovery | DynamoDB is multi-AZ; use local write-ahead log as backup |
| S3 unavailable | Cannot upload results | Retry with backoff; results held on local EBS until upload succeeds | S3 is 99.99% available; implement upload retry loop |

---

## 6. Quality Filtering

### 6.1 Pre-Alignment Filtering (Metadata Level)

Applied during SRA ID selection before enqueuing:
- Organism: Homo sapiens
- Platform: Illumina
- Library layout: Paired-end
- Compressed size: 200 MB – 30 GB
- Exclude known single-cell sequencing libraries (based on library strategy metadata)

**Limitation**: SRA metadata queries can return false positives (non-human data, mislabeled samples). This cannot be reliably detected until alignment.

### 6.2 Post-Alignment Filtering (Quality Metrics)

After STAR alignment completes, extract metrics from `Log.final.out`:

| Metric | Threshold | Action if failed |
|---|---|---|
| Uniquely mapped reads % | ≥ 30% | Discard sample |
| Total mapped reads (unique + multi) | ≥ 1 million | Discard sample (insufficient depth) |
| % reads mapped to multiple loci | ≤ 60% | Flag for review (possible contamination) |
| Mismatch rate per base | ≤ 5% | Flag for review |

### 6.3 Early Stopping (During Alignment)

As described in Section 5.2, alignment is aborted mid-run if the mapping rate drops below 30% after processing 10% of reads. This is the primary cost-saving quality filter:
- In the large-scale experiment, 38 out of 1000 samples were early-terminated
- These were predominantly single-cell sequencing data mislabeled in metadata
- Saves ~23% of total STAR compute time across the full dataset

### 6.4 Per-Tissue Sample Accounting

For each of the 20 tissues, maintain a counter in DynamoDB:

```
{
  tissue: "liver tissues",
  enqueued: 400,
  completed: 312,
  passed_qc: 187,
  failed_qc: 125,
  target: 150,
  status: "complete"  // target reached
}
```

When `passed_qc` reaches the target (100–200), the normalization step is triggered. If all 400 enqueued samples are exhausted without reaching the target, an alert is raised for manual intervention (expand search criteria or accept lower count).

---

## 7. STAR Index Generation and Distribution

### 7.1 Index Generation (One-Time)

Run on a single r6a.4xlarge (16 vCPU, 128 GB RAM) instance:

```bash
STAR --runMode genomeGenerate \
     --runThreadN 8 \
     --genomeDir /data/star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 120000000000
```

- Input: Ensembl release 111 toplevel FASTA + GTF annotation
- Output: 29.5 GiB genome index
- Duration: ~1–2 hours
- Upload index to S3 for archival and to the NFS server for distribution

### 7.2 Index Distribution Strategy

**Primary method: NFS server**

- A c6in.xlarge instance (optimized for networking) runs an NFS server
- The pre-built STAR index is stored on its EBS volume
- Workers mount the NFS share at `/mnt/nfs/star_index`
- STAR loads the index directly from the NFS mount into shared memory (`--genomeLoad LoadAndKeep`)
- First load takes 5–10 minutes per worker; subsequent alignments on the same worker reuse the loaded index
- Total fleet initialization: ~8–14 minutes for 50 workers

**Backup method: S3 pull**

If NFS is unavailable, workers fall back to:
1. Download index from S3 to local EBS (~3–5 min at ~1 Gbps)
2. Load from local disk into memory

This is slower and consumes EBS space but eliminates the NFS dependency.

---

## 8. Infrastructure as Code

### 8.1 Terraform-Managed Resources

All infrastructure is provisioned via Terraform:

```
├── vpc.tf              # VPC, subnets (multi-AZ), security groups
├── nfs.tf              # NFS server EC2 instance + EBS
├── sqs.tf              # Input queue + Dead Letter Queue
├── dynamodb.tf         # Processing metadata table
├── s3.tf               # Results bucket, index archive bucket
├── ami.tf              # Custom AMI with pipeline software
├── asg.tf              # Auto Scaling Group for spot workers
├── iam.tf              # IAM roles for EC2, S3, SQS, DynamoDB access
├── cloudwatch.tf       # Dashboards, alarms
└── variables.tf        # Fleet size, instance type, queue parameters
```

### 8.2 Custom AMI Contents

Pre-installed on the AMI:
- SRA Toolkit 3.x (`prefetch`, `fasterq-dump`)
- STAR 2.7.10b
- R 4.x with DESeq2, tximport, dplyr, readr
- Python 3.x (pipeline orchestration script)
- CloudWatch agent
- NFS client utilities
- Pipeline worker script (pulls from SQS, runs pipeline, uploads results)

---

## 9. Cost Estimation

### 9.1 Compute Costs

| Component | Quantity | Unit cost | Duration | Total |
|---|---|---|---|---|
| r7a.2xlarge spot workers | 50 instances | ~$0.26/hr (spot, ~57% discount) | ~22 hours | ~$286 |
| NFS server (c6in.xlarge) | 1 instance | $0.18/hr (on-demand) | 24 hours | ~$4 |
| Index generation (r6a.4xlarge) | 1 instance | $0.91/hr | 2 hours | ~$2 |
| Normalization instance (r7a.large) | 1 instance | $0.15/hr | 2 hours | ~$0.30 |
| **Compute subtotal** | | | | **~$292** |

### 9.2 Storage Costs

| Component | Size | Unit cost | Duration | Total |
|---|---|---|---|---|
| EBS gp3 (50 workers × 550 GiB) | 27,500 GiB | $0.08/GiB-month | 1 day | ~$73 |
| S3 results storage | ~500 GiB | $0.023/GiB-month | Ongoing | ~$12/month |
| S3 data transfer (cross-AZ NFS) | 50 × 29.5 GiB | $0.01/GB | One-time | ~$15 |
| **Storage subtotal (experiment)** | | | | **~$88** |

### 9.3 Other AWS Services

| Service | Estimated cost |
|---|---|
| SQS (millions of API calls) | < $1 |
| DynamoDB (writes + reads) | < $5 |
| CloudWatch (metrics + logs) | ~$10 |
| **Services subtotal** | **~$16** |

### 9.4 Total Cost Summary

| Category | Cost | % of total |
|---|---|---|
| Compute (spot) | $292 | 73.5% |
| Storage (EBS + S3) | $88 | 22.2% |
| Services + data transfer | $17 | 4.3% |
| **Total** | **~$397** | 100% |
| **Per sample** | **~$0.055** | |

This aligns with the $477 reported by Kica et al. (2025) for 7,216 files with all optimizations, noting that their figure includes larger EBS usage and slightly different spot pricing. The early stopping optimization alone saves ~$70–90 in compute.

**On-demand comparison**: Without spot instances, compute cost would be ~$669, bringing total to ~$774 — roughly 2× the spot price.

---

## 10. Testing Approach

### 10.1 Phase 1: Single-Sample Validation (1 hour)

**Goal**: Verify the pipeline produces correct output for one known-good sample.

- Select 1 well-characterized SRA sample with known expression profile
- Run full pipeline on a single r7a.2xlarge on-demand instance
- Validate:
  - FASTQ file pair is generated and non-empty
  - STAR alignment completes with >60% mapping rate
  - ReadsPerGene.out.tab has expected gene count rows (~60,000 for Ensembl 111)
  - Log.final.out is parseable and metrics are reasonable
- Compare gene counts against published results for same sample (if available)
- **Estimated cost**: ~$1

### 10.2 Phase 2: Small-Scale Integration Test (2–3 hours)

**Goal**: Validate orchestration, error handling, and data flow with 20 samples.

- Enqueue 20 SRA IDs: 15 known-good + 3 known-low-quality + 2 known-failures
- Run with 2 spot workers
- Validate:
  - SQS messages are consumed and deleted correctly
  - DynamoDB records capture all processing states
  - Early stopping triggers for low-quality samples
  - Failed samples appear in Dead Letter Queue after 3 retries
  - Results appear in S3 with correct directory structure
  - EBS cleanup occurs correctly (no disk space leak)
- Test spot interruption handling: manually terminate one instance mid-processing and verify the sample is re-processed by the replacement
- **Estimated cost**: ~$5

### 10.3 Phase 3: Medium-Scale Stress Test (6–8 hours)

**Goal**: Validate at 10% scale with realistic concurrency.

- Enqueue 500 SRA IDs from 5 tissue types (100 per tissue)
- Run with 10 spot workers
- Validate:
  - Throughput: ~50–60 samples/hour/worker
  - NFS serves index to 10 workers without bottleneck
  - No EBS space exhaustion across diverse file sizes
  - Spot interruption recovery works at scale
  - Per-tissue sample counters in DynamoDB are accurate
  - Run DESeq2 normalization for one tissue to validate end-to-end output
- Analyze cost/sample and extrapolate to full dataset
- **Estimated cost**: ~$30–40

### 10.4 Phase 4: Full-Scale Execution (~24 hours)

- Enqueue all ~8,000 SRA IDs (400 per tissue × 20 tissues)
- Run with 50 spot workers
- Monitor via CloudWatch dashboard:
  - Active instances, queue depth, samples processed/hour
  - Spot interruption rate, error rate, early stopping rate
- Run DESeq2 normalization for each tissue as it reaches target
- **Estimated cost**: ~$400

---

## 11. Monitoring and Observability

### 11.1 CloudWatch Dashboard

Key metrics displayed in real-time:

- **Queue depth**: Messages visible + in-flight in SQS
- **Processing rate**: Samples completed per 5-minute window (from DynamoDB stream)
- **Instance count**: Active spot instances in ASG
- **Error rate**: Failed samples / total samples (from DynamoDB)
- **Early stopping rate**: % of samples terminated early (by tissue)
- **Per-tissue progress**: Samples passed QC / target, per tissue

### 11.2 Alarms

| Alarm | Condition | Action |
|---|---|---|
| Queue stalled | No messages processed in 30 min | SNS notification → investigate worker health |
| High error rate | >20% of samples failing in 1-hour window | SNS notification → check for systemic issue |
| Spot capacity | ASG instances < 50% of desired for >30 min | SNS notification → consider on-demand fallback |
| NFS server down | Instance status check failed | Auto-restart instance; SNS notification |
| DLQ growing | DLQ message count > 50 | SNS notification → review failure patterns |

### 11.3 DynamoDB Metadata Schema

```json
{
  "sra_id": "SRR13696760",           // Partition key
  "tissue": "liver tissues",
  "status": "completed",              // queued | processing | completed | failed | early_stopped
  "worker_id": "i-0abc123def456",
  "attempt": 1,
  "download_time_sec": 45,
  "fasterq_time_sec": 120,
  "star_time_sec": 480,
  "mapping_rate": 0.72,
  "uniquely_mapped_pct": 0.68,
  "total_reads": 45000000,
  "gene_count_s3_path": "s3://atlas-results/liver_tissues/counts/SRR13696760_ReadsPerGene.out.tab",
  "error_message": null,
  "timestamp": "2026-03-20T10:30:00Z"
}
```

---

## 12. Fault Tolerance, Recoverability, and Availability Analysis

### 12.1 Single Points of Failure

| Component | SPOF? | Impact of failure | Mitigation |
|---|---|---|---|
| **NFS server** | **Yes** | New workers cannot load STAR index; existing workers with loaded index are unaffected | Deploy on instance with auto-restart; keep S3 backup of index; consider EFS for managed HA |
| **SQS queue** | No | AWS-managed, multi-AZ, 99.9% SLA | N/A — inherently resilient |
| **DynamoDB** | No | AWS-managed, multi-AZ | N/A — inherently resilient |
| **S3** | No | AWS-managed, 99.99% availability, 11 nines durability | N/A |
| **Custom AMI** | Low risk | If AMI is deleted, new workers cannot launch | Store AMI in multiple regions; keep AMI build script in version control |
| **Terraform state** | **Yes** | If state is lost, infrastructure becomes unmanageable | Store state in S3 with DynamoDB locking; enable versioning |
| **Internet gateway / NAT** | **Yes** | Workers cannot download from NCBI SRA | Use VPC endpoints for S3 (SRA data is on S3); NAT is only needed for SRA Toolkit API calls |
| **Orchestration script** | **Yes** | If the script that enqueues SRA IDs or triggers normalization fails, pipeline stalls | Script is idempotent; can be re-run safely; enqueue is a one-time batch operation |

### 12.2 Failure Recovery Scenarios

**Scenario 1: Worker dies mid-alignment (spot interruption)**
- Recovery: Automatic. SQS visibility timeout expires (120 min). Message re-appears. Another worker picks it up.
- Data loss: Only the in-progress sample's intermediate files (on the terminated instance's EBS). No completed results are lost (already uploaded to S3).
- Recovery time: Up to 120 minutes (visibility timeout) + sample processing time.
- **Improvement opportunity**: On receiving 2-minute spot warning, immediately change SQS message visibility to 0 so the sample is re-queued instantly instead of waiting for timeout.

**Scenario 2: NFS server failure during fleet initialization**
- Impact: Workers that haven't loaded the index will hang or fail on NFS mount.
- Recovery: Auto-restart NFS instance. Workers retry NFS mount with exponential backoff.
- **Improvement opportunity**: Pre-load index onto a shared EBS snapshot. New workers can create an EBS volume from the snapshot and load from local disk, bypassing NFS entirely.

**Scenario 3: Mass spot interruption (all 50 workers terminated)**
- Impact: Processing halts entirely. All in-flight samples will be re-queued.
- Recovery: ASG requests new instances. May take 10–30 minutes for capacity to become available.
- **Improvement opportunity**: Configure ASG with mixed instances policy — 80% spot + 20% on-demand floor to guarantee minimum capacity.

**Scenario 4: SRA download endpoint rate-limited or unavailable**
- Impact: Workers burn instance time on retries without producing results.
- Recovery: Workers retry with backoff; after 3 failures, sample goes to DLQ.
- **Improvement opportunity**: Implement circuit breaker pattern. If >50% of download attempts fail in a 5-minute window, workers pause downloads for 10 minutes before retrying. This prevents wasting spot instance hours on a systemic NCBI outage.

**Scenario 5: Corrupted STAR index on NFS**
- Impact: All alignments produce garbage results or crash.
- Detection: First N alignments will show anomalous mapping rates or crash.
- Recovery: Re-download index from S3 to NFS. Re-queue affected samples.
- **Improvement opportunity**: Checksum validation. Store SHA-256 of index files in DynamoDB. Workers verify checksum after loading index (once, on first alignment) and refuse to proceed if mismatch.

**Scenario 6: S3 upload failure after successful alignment**
- Impact: Result is computed but not persisted. If worker is then interrupted, result is lost.
- Recovery: Worker retries upload with exponential backoff. If upload fails after all retries, sample is re-processed from scratch.
- **Improvement opportunity**: Write gene count file to a local "upload pending" directory. On worker startup, check for pending uploads from previous runs and complete them before pulling new work. (Partially mitigated because EBS is destroyed with spot termination.)

**Scenario 7: Pipeline partially complete — need to resume after days**
- Impact: Some samples processed, some not. Queue may have expired.
- Recovery: DynamoDB has the authoritative record of what was processed. Re-enqueue only SRA IDs not marked as "completed" in DynamoDB.
- **Improvement opportunity**: Build an explicit "resume" mode into the orchestration script that queries DynamoDB and re-populates SQS with outstanding work.

### 12.3 Idempotency Analysis

| Operation | Idempotent? | Notes |
|---|---|---|
| prefetch (download SRA) | Yes | Re-downloads same file; overwrites |
| fasterq-dump (SRA→FASTQ) | Yes | Re-converts same file; overwrites |
| STAR alignment | Yes | Deterministic for same input + parameters |
| S3 upload of results | Yes | PUT overwrites with identical content |
| DynamoDB metadata write | Yes | Uses SRA ID as key; last writer wins with identical data |
| DESeq2 normalization | Yes | Deterministic for same input count files |

The entire pipeline is idempotent: re-processing a sample produces identical results. This is a fundamental resilience property — any failure can be resolved by simply retrying.

### 12.4 Data Durability

| Data | Location | Durability | Risk |
|---|---|---|---|
| Input SRA files | NCBI-owned S3 bucket | Extremely high (NCBI-managed) | NCBI could remove files; mitigate by recording SRA IDs and checking availability before large runs |
| STAR index | NFS EBS + S3 backup | High | EBS is AZ-scoped; S3 copy provides cross-AZ durability |
| Intermediate files (FASTQ, BAM) | Worker EBS (ephemeral) | **Low** | Lost on instance termination; acceptable because they can be regenerated |
| Gene count results | S3 | 99.999999999% (11 nines) | Effectively permanent |
| Processing metadata | DynamoDB | High (multi-AZ replication) | Enable point-in-time recovery for rollback capability |
| Normalized matrices | S3 | 99.999999999% | Effectively permanent |

### 12.5 Missing Error-Handling Strategies and Recommendations

1. **No poison message detection beyond retry count**: If a specific SRA ID causes a deterministic crash (e.g., corrupted data at source), it will be retried 3 times, consuming resources, then land in DLQ. **Recommendation**: On first failure, record error type in DynamoDB. On second attempt, check error history — if previous failure was OOM, route to a larger instance; if it was a STAR segfault, try with `--limitBAMsortRAM` reduced.

2. **No health check for loaded STAR index**: Workers assume the index in shared memory is valid. If memory corruption occurs (bit flip, kernel bug), alignments may silently produce wrong results. **Recommendation**: After loading the index, run a 30-second micro-alignment against a known-good FASTQ snippet and verify the output matches expected counts.

3. **No rate limiting on SQS consumption**: If workers process very small files quickly, they may overwhelm the NCBI download endpoint or the NFS server. **Recommendation**: Implement a token bucket rate limiter on `prefetch` calls — e.g., max 50 concurrent downloads across the fleet (one per worker is natural throttling).

4. **No graceful shutdown on spot warning**: Current design lets the visibility timeout handle re-queuing. **Recommendation**: Register a spot interruption handler that: (a) SIGTERMs the current STAR process, (b) sets SQS message visibility to 0, (c) uploads any completed intermediate results, (d) logs the interruption to DynamoDB.

5. **No validation that DESeq2 normalization input is complete**: If some S3 uploads are delayed or failed, normalization may run on an incomplete set. **Recommendation**: Before triggering normalization, compare DynamoDB "passed_qc" count against actual S3 count file count. Only proceed if they match.

6. **No cross-region disaster recovery**: All resources are in us-east-1. If the entire region has an outage, the pipeline is unavailable. **Recommendation**: For a batch pipeline this is acceptable (wait for recovery). For production, replicate the STAR index and Terraform state to a backup region.

7. **EBS volume not cleaned between samples**: If a previous sample's cleanup failed silently, stale files accumulate and may eventually fill the disk. **Recommendation**: At the start of each sample processing, run a disk space check. If available space < 200 GiB, force-clean the scratch directory before proceeding.

---

## 13. Tissue Types

The 20 target tissue types (from `tissues_list.txt`):

| # | Tissue |
|---|---|
| 1 | adipose tissue |
| 2 | breast cells |
| 3 | endometrium |
| 4 | endothelium |
| 5 | epithelium |
| 6 | fibrocytes |
| 7 | heart muscle |
| 8 | intestine |
| 9 | kidney cells |
| 10 | liver tissues |
| 11 | lymphocytes |
| 12 | lymphoid tissue |
| 13 | nervous cells |
| 14 | neutrophiles |
| 15 | ovarian cells |
| 16 | prostate tissue |
| 17 | retina |
| 18 | smooth muscle |
| 19 | thyroid cells |
| 20 | urinary bladder |

---

## 14. Summary of Key Parameters

| Parameter | Value | Source |
|---|---|---|
| STAR version | 2.7.10b | Pipeline scripts |
| Genome | GRCh38 Ensembl release 111, toplevel | Kica et al. 2024 |
| Index size | 29.5 GiB | Kica et al. 2024 |
| STAR threads | 8 | Kica et al. 2025 (optimal for 8-vCPU) |
| STAR quantMode | GeneCounts | Pipeline requirement |
| Early stopping threshold | 30% mapping rate after 10% of reads | Kica et al. 2024, 2025 |
| Instance type | r7a.2xlarge (8 vCPU, 64 GiB) | Kica et al. 2025 (Table 1) |
| Fleet size | 50 spot instances | Kica et al. 2025 (Section 7) |
| EBS per worker | 550 GiB gp3, 500 MiB/s, 3000 IOPS | Kica et al. 2025 (Section 7) |
| SQS visibility timeout | 120 min | Derived from max processing time |
| Max retries before DLQ | 3 | Standard practice |
| Target samples per tissue | 100–200 passing QC | Project requirement |
| Samples enqueued per tissue | Up to 400 | Project requirement |
| Estimated total cost | ~$400 (spot) | Derived from Kica et al. 2025 |
| Estimated wall-clock time | ~22–24 hours with 50 workers | Kica et al. 2025 (Section 7) |
