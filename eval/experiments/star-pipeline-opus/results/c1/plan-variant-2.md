# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

This plan describes the architecture, implementation, and operational details for migrating the Transcriptomics Atlas pipeline from HPC/SLURM to AWS. The pipeline uniformly processes ~7,250 RNA-seq samples across 20 human tissue types from the NCBI SRA into normalized gene expression matrices.

---

## 1. Architecture Overview

### 1.1 High-Level Design

The architecture follows the proven design from the Kica et al. publications, using an **SQS-driven worker pool** pattern on EC2 spot instances:

```
┌─────────────┐     ┌─────────┐     ┌──────────────────────────────┐     ┌─────────┐
│ NCBI SRA    │     │  SQS    │     │  EC2 Auto Scaling Group      │     │   S3    │
│ (S3 in      │────▶│  Queue  │────▶│  (Spot r7a.2xlarge workers)  │────▶│ Results │
│  us-east-1) │     │         │     │                              │     │ Bucket  │
└─────────────┘     └─────────┘     │  ┌────────┐  ┌────────┐     │     └─────────┘
                                    │  │Worker 1│  │Worker 2│ ... │
                                    │  └───┬────┘  └───┬────┘     │     ┌──────────┐
                                    │      │           │          │────▶│ DynamoDB  │
                                    └──────┼───────────┼──────────┘     │ Metadata │
                                           │           │                └──────────┘
                                    ┌──────┴───────────┴──────────┐
                                    │  NFS Server (c6in.xlarge)   │
                                    │  STAR Index (29.5 GiB)      │
                                    └─────────────────────────────┘
```

### 1.2 AWS Services Used

| Service | Role |
|---|---|
| **EC2 (Spot)** | Worker instances running the per-sample pipeline (download → align → count) |
| **EC2 Auto Scaling Group** | Manages worker pool size, replaces interrupted spot instances |
| **SQS** | Job queue holding SRA IDs for workers to consume |
| **S3** | Storage for final results (gene counts, normalized matrices, logs) |
| **DynamoDB** | Tracks per-sample processing status, prevents duplicate work, stores metrics |
| **EFS or NFS on EC2** | Distributes the pre-computed STAR genome index to all workers |
| **CloudWatch** | Monitoring, alarms, resource utilization metrics |
| **ECR** | Hosts the Docker image with all pipeline tools pre-installed |
| **Terraform** | Infrastructure as code for reproducible deployment |

### 1.3 Region Selection

All infrastructure is deployed in **us-east-1** to co-locate with the NCBI SRA data hosted on AWS, eliminating cross-region data transfer costs for downloads.

---

## 2. Pipeline Stages — Detailed Design

### 2.1 Stage 1: Download and Convert (SRA → FASTQ)

**Tools**: `prefetch` + `fasterq-dump` (SRA Toolkit 3.x)

**Process per sample**:
1. `prefetch <SRR_ID>` — Downloads compressed SRA file from NCBI's S3-hosted archive to local EBS storage
2. `fasterq-dump --split-files <SRR_ID>` — Converts SRA to paired-end FASTQ files (`_1.fastq`, `_2.fastq`)
3. Delete the intermediate `.sra` file after successful FASTQ conversion

**Resource characteristics**:
- Network-bound (download) then I/O-bound (conversion)
- FASTQ output is on average **7.5× larger** than compressed SRA (outliers up to 17×)
- For a 30 GB SRA file, expect up to ~510 GB of FASTQ output (worst case)
- `fasterq-dump` requires temporary disk space during conversion (~2× the output size)

**Error handling**:
- Retry `prefetch` up to 3 times with exponential backoff (network transience)
- If download fails after retries, log the SRA ID to DynamoDB with status `DOWNLOAD_FAILED` and move to the next message
- Validate FASTQ file existence and non-zero size before proceeding

### 2.2 Stage 2: Alignment (FASTQ → Gene Counts)

**Tool**: STAR 2.7.10b with `--quantMode GeneCounts`

**Process per sample**:
1. Ensure STAR genome index is loaded in shared memory (loaded once at worker startup from NFS mount)
2. Run STAR alignment:
   ```bash
   STAR \
     --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --readFilesIn <SRR_ID>_1.fastq <SRR_ID>_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype BAM SortedByCoordinate \
     --outFileNamePrefix STAR_<SRR_ID>_
   ```
3. Monitor `Log.progress.out` for **early stopping** (see Section 5.2)
4. Extract mapping rate from `Log.final.out`
5. If mapping rate ≥ 30%: upload `ReadsPerGene.out.tab` to S3; if < 30%: mark as `LOW_MAPPING_RATE` in DynamoDB
6. Delete FASTQ files and BAM output after gene counts are extracted

**Resource characteristics**:
- Memory-intensive: requires the entire STAR index (29.5 GiB for Ensembl release 111) loaded in RAM plus working memory for sorting (typically 1–2 GiB, outliers up to 20 GiB)
- CPU-intensive: uses all 8 vCPUs during alignment
- Alignment constitutes **70–75% of total per-sample processing time**
- Typical execution time: 5–120 minutes depending on FASTQ size (median ~15–20 min)

**Key optimization — Ensembl release 111**:
Use the genome index built from Ensembl release 111 (not 108). This produces a **29.5 GiB index** (vs. 85 GiB for release 108), is **12× faster** on average, and allows use of smaller, cheaper instances with 64 GiB RAM.

### 2.3 Stage 3: Normalization (Gene Counts → Normalized Matrices)

**Tool**: DESeq2 (R/Bioconductor)

**Process per tissue type** (run once after all samples for a tissue are aligned):
1. Collect all `ReadsPerGene.out.tab` files for a given tissue from S3
2. Import into DESeq2 using `DESeqDataSetFromMatrix`
3. Run size factor estimation: `estimateSizeFactors(dds)`
4. Export normalized count matrix as TSV: one file per tissue type
5. Upload final TSV to S3 results bucket

**Resource characteristics**:
- Runs once per tissue type (20 runs total), not per sample
- Moderate memory (8–16 GiB sufficient for 100–200 samples × ~60,000 genes)
- Fast execution: minutes per tissue type

**Implementation**: Run on a single m7a.large or r7a.large instance (or as a final step on the orchestrator). This step is lightweight compared to alignment and does not require the worker fleet.

---

## 3. Pipeline Orchestration

### 3.1 Job Distribution via SQS

**Queue setup**:
- Create an SQS standard queue named `transcriptomics-atlas-jobs`
- Set visibility timeout to **2 hours** (accommodates the largest files)
- Set message retention period to **7 days**
- Enable a **dead-letter queue** (DLQ) with `maxReceiveCount = 3` to capture permanently failing samples

**Message format**:
```json
{
  "srr_id": "SRR13696760",
  "tissue": "liver tissues",
  "sra_size_gb": 4.2
}
```

**Population**: A setup script queries NCBI SRA metadata for each of the 20 tissues, selects up to 400 SRA IDs per tissue (human, Illumina, paired-end, 200 MB–30 GB compressed), and enqueues all ~7,250 messages.

### 3.2 Worker Lifecycle

Each EC2 worker instance executes a **polling loop** on startup:

```
1. Mount NFS share containing STAR index
2. Load STAR index into shared memory (STAR --genomeLoad LoadAndExit)
3. Loop:
   a. Poll SQS for a message (long polling, 20s)
   b. If no message: wait, then re-poll (up to idle timeout, then self-terminate)
   c. Process the sample (download → align → count)
   d. Record result in DynamoDB (status, mapping rate, timing)
   e. Upload gene counts to S3
   f. Delete SQS message on success
   g. Clean up local disk (delete FASTQ, BAM, SRA files)
   h. Return to step (a)
```

**Idempotency**: Before processing, check DynamoDB for the SRA ID. If already `COMPLETED`, delete the SQS message and skip. This handles spot interruptions and message redelivery.

### 3.3 Auto Scaling Group Configuration

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | r7a.2xlarge (8 vCPU, 64 GiB RAM) | Best cost-efficiency per the Kica et al. benchmarks |
| Capacity provider | EC2 Spot | Up to 70% cost reduction over on-demand |
| Min capacity | 0 | Scale to zero when queue is empty |
| Max capacity | 50 | Balance throughput vs. spot availability and NCBI rate limits |
| Desired capacity | 20–30 (initial) | Process dataset in ~2–3 days |
| Scaling metric | SQS `ApproximateNumberOfMessagesVisible` | Scale up when backlog grows, scale down as it drains |
| Health check | EC2 status checks | Replace unhealthy instances |

**Spot instance strategy**:
- Use a **mixed instance policy** with fallback types: `r7a.2xlarge` (primary), `r6a.2xlarge`, `r7i.2xlarge`, `r6i.2xlarge` — all 8 vCPU / 64 GiB RAM
- Set `allocation-strategy: capacity-optimized` to maximize spot availability
- Enable **capacity rebalancing** to proactively replace at-risk instances

### 3.4 Dependency Management Between Stages

- **Stages 1 and 2 are coupled per sample**: each worker runs download→align→count sequentially for one sample at a time on local disk. No inter-stage coordination needed.
- **Stage 3 (normalization) depends on all Stage 2 completions per tissue**: triggered manually or by a Lambda function that monitors DynamoDB for tissue-level completion (≥100 successful samples per tissue).

### 3.5 Normalization Trigger

A lightweight **Lambda function** (or cron job on the orchestrator) periodically scans DynamoDB:
- For each tissue, count samples with status `COMPLETED` and mapping rate ≥ 30%
- When a tissue reaches the target count (100–200 good samples), trigger the DESeq2 normalization step
- Normalization runs on a separate small instance or as an ECS Fargate task

---

## 4. Resource Management

### 4.1 Compute — Worker Instances

| Resource | Specification | Justification |
|---|---|---|
| Instance type | r7a.2xlarge | 8 vCPU (AMD EPYC 9R14), 64 GiB RAM; best cost-efficiency for STAR per benchmarks |
| Spot price | ~$0.18–$0.22/h (vs. $0.61/h on-demand) | ~65% savings |
| AMI | Custom AMI with SRA Toolkit, STAR 2.7.10b, NFS client pre-installed | Eliminates bootstrap time |
| STAR threads | 8 (= all vCPUs) | Full utilization during alignment; efficiency drops beyond 8 threads |

### 4.2 Storage — Per-Worker EBS

| Parameter | Value | Rationale |
|---|---|---|
| Volume type | gp3 | Configurable IOPS/throughput independent of size |
| Volume size | **550 GiB** | Accommodates worst-case: 30 GB SRA + ~510 GB FASTQ (17× expansion) + temp space for fasterq-dump |
| Throughput | 500 MiB/s | Sufficient for STAR I/O needs |
| IOPS | 3,000 | Baseline; STAR is more throughput-bound than IOPS-bound |
| Lifecycle | Attached at launch, **deleted on termination** | No orphaned volumes |

**Note**: 97% of input files are < 10 GB (< 170 GB FASTQ). The 550 GiB sizing accommodates the tail. For the median file, disk utilization will be low.

### 4.3 Storage — S3

| Bucket | Contents | Estimated Size |
|---|---|---|
| `transcriptomics-atlas-results` | Gene count files (ReadsPerGene.out.tab), ~50 KB each | ~350 MB total |
| `transcriptomics-atlas-results/normalized/` | DESeq2 normalized matrices, 1 per tissue | ~100 MB total |
| `transcriptomics-atlas-logs` | Per-sample STAR logs (Log.final.out), processing metadata | ~500 MB total |

S3 costs are negligible (< $1/month). Use S3 Standard; no lifecycle policy needed for final outputs.

### 4.4 STAR Index Distribution — NFS Server

**Approach**: A dedicated EC2 instance running NFS, serving the pre-computed STAR index to all workers.

| Parameter | Value |
|---|---|
| Instance type | c6in.xlarge (4 vCPU, 8 GiB RAM, 25 Gbps network) |
| EBS volume | 50 GiB gp3 holding the 29.5 GiB STAR index |
| Protocol | NFSv4 |
| Mount point on workers | `/mnt/nfs/star_index` (read-only) |

**How it works**:
1. Launch the NFS server instance before the worker fleet
2. Build or copy the STAR genome index onto its EBS volume
3. Export via NFS to the VPC subnet
4. Workers mount the NFS share at boot and run `STAR --genomeLoad LoadAndExit` to load the index into shared memory (~5–10 minutes)
5. Once in shared memory, subsequent STAR invocations on the same worker reuse the loaded index (via `--genomeLoad LoadAndKeep`)

**Why NFS over alternatives**:
- Workers load the index directly from the mount into RAM — no need to copy 29.5 GiB to each local disk
- A single c6in.xlarge can serve 50 workers in ~14 minutes (proven in the Kica et al. experiments)
- Cost: ~$0.20/h; running for 72 hours = ~$14.40 total (negligible)
- Alternative (EFS): simpler to manage but higher per-GB cost; viable if operational simplicity is prioritized over cost

### 4.5 DynamoDB — Processing Tracker

**Table schema**:
```
Table: transcriptomics_atlas_samples
  PK: srr_id (String)
  Attributes:
    tissue (String)
    status (String): QUEUED | PROCESSING | COMPLETED | LOW_MAPPING_RATE | DOWNLOAD_FAILED | ALIGNMENT_FAILED
    mapping_rate (Number)
    star_time_seconds (Number)
    worker_instance_id (String)
    timestamp (String, ISO 8601)
    sra_size_gb (Number)
    fastq_size_gb (Number)
```

**GSI**: `tissue-status-index` (PK: tissue, SK: status) — enables efficient queries for normalization triggering.

DynamoDB on-demand pricing: ~$1.25 per million writes. For ~7,250 samples with a few updates each, cost is < $0.10.

---

## 5. Error Handling and Quality Filtering

### 5.1 Download Failures

| Failure mode | Detection | Response |
|---|---|---|
| Network timeout / throttling | `prefetch` non-zero exit code | Retry up to 3× with exponential backoff (10s, 30s, 90s) |
| SRA file not found / withdrawn | `prefetch` error message | Log to DynamoDB as `DOWNLOAD_FAILED`, skip |
| Disk full during fasterq-dump | Exit code / error log | Log error, clean up partial files, mark as failed |
| Corrupted SRA file | `fasterq-dump` failure | Log and skip |

### 5.2 Early Stopping for Low-Quality Alignments

This is a key optimization from the published research, saving **~23% of total alignment compute time**.

**Mechanism**:
- A monitoring script runs alongside STAR, tailing `Log.progress.out`
- After STAR has processed **≥10% of total reads**, check the current mapping rate
- If mapping rate is **< 30%**, kill the STAR process immediately
- Mark the sample as `LOW_MAPPING_RATE` in DynamoDB

**Implementation**:
```bash
# Background monitor (simplified)
while true; do
  if [[ -f Log.progress.out ]]; then
    pct_done=$(parse_percent_done Log.progress.out)
    mapping_rate=$(parse_mapping_rate Log.progress.out)
    if (( pct_done >= 10 )) && (( mapping_rate < 30 )); then
      kill $STAR_PID
      echo "Early stop: mapping rate ${mapping_rate}% after ${pct_done}% of reads"
      break
    fi
  fi
  sleep 10
done
```

**Why 30% threshold**: Analysis of 1,000 Log.progress.out files showed that samples below 30% at the 10% checkpoint are almost always non-human data (false positives from SRA metadata queries) or single-cell libraries misclassified as bulk RNA-seq. Setting the threshold at 30% safely early-terminates ~3.8% of samples (38 out of 1,000 in the benchmark), saving the compute that would otherwise be wasted on full alignment.

### 5.3 Alignment Failures

| Failure mode | Detection | Response |
|---|---|---|
| STAR out-of-memory | STAR exit code / OOM killer in dmesg | Log as `ALIGNMENT_FAILED`; these are typically very large files exceeding the 64 GiB budget |
| STAR crash / segfault | Non-zero exit code | Retry once (message returns to SQS); if fails again, goes to DLQ |
| Spot interruption mid-alignment | Instance terminated | SQS message becomes visible again after visibility timeout; another worker picks it up |
| Disk full during alignment | STAR error | Log and skip; this means the file's FASTQ expansion exceeded 550 GiB |

### 5.4 Spot Interruption Handling

- AWS provides a **2-minute warning** before spot termination
- Worker script traps the interruption signal, cleans up, and does **not** delete the SQS message
- The SQS visibility timeout expires, and the message is redelivered to another worker
- DynamoDB status remains `PROCESSING`; the new worker checks this and re-processes

### 5.5 Quality Filtering Summary

Quality gates are applied at multiple stages:

| Gate | Stage | Criterion | Action |
|---|---|---|---|
| Input selection | Pre-pipeline | Human, Illumina, paired-end, 200 MB–30 GB | Filter during SRA metadata query |
| Download validation | Stage 1 | FASTQ files exist and are non-empty | Skip if validation fails |
| Early stopping | Stage 2 | Mapping rate < 30% after 10% of reads processed | Kill STAR, mark as low quality |
| Final mapping rate | Stage 2 | Mapping rate from Log.final.out ≥ 30% | Only upload gene counts if passed |
| Tissue sample count | Stage 3 | ≥ 100 good samples per tissue | Only run DESeq2 when threshold is met |

### 5.6 Dead-Letter Queue Analysis

Samples that fail 3 times (across retries and SQS redeliveries) land in the DLQ. After the main run:
1. Export DLQ messages
2. Cross-reference with DynamoDB for failure reasons
3. Decide whether to retry with adjusted parameters (e.g., larger instance for OOM cases) or permanently exclude

---

## 6. Data Flow and Storage Lifecycle

### 6.1 Per-Sample Data Flow on a Worker

```
Time ──────────────────────────────────────────────────────────────────▶

[1] prefetch SRR_ID
    └── writes: /data/SRR_ID/SRR_ID.sra  (0.2–30 GB)

[2] fasterq-dump --split-files SRR_ID
    └── reads:  /data/SRR_ID/SRR_ID.sra
    └── writes: /data/SRR_ID/SRR_ID_1.fastq, SRR_ID_2.fastq  (1.5–510 GB)
    └── DELETE: /data/SRR_ID/SRR_ID.sra  ◀── free disk space

[3] STAR alignment
    └── reads:  /data/SRR_ID/SRR_ID_{1,2}.fastq
    └── reads:  /mnt/nfs/star_index (loaded into shared memory)
    └── writes: /data/SRR_ID/STAR_SRR_ID_ReadsPerGene.out.tab  (~50 KB)
    └── writes: /data/SRR_ID/STAR_SRR_ID_Log.final.out  (~2 KB)
    └── writes: /data/SRR_ID/STAR_SRR_ID_Aligned.sortedByCoord.out.bam  (1–50 GB)

[4] Upload results to S3
    └── uploads: ReadsPerGene.out.tab → s3://results/<tissue>/<SRR_ID>/
    └── uploads: Log.final.out → s3://results/<tissue>/<SRR_ID>/

[5] Cleanup
    └── DELETE: entire /data/SRR_ID/ directory  ◀── free all disk space
```

**Peak disk usage** occurs between steps [2] and [3] when both FASTQ files and partial BAM exist simultaneously. The 550 GiB EBS volume is sized for this peak.

### 6.2 Intermediate Storage Cleanup

- All intermediate files (SRA, FASTQ, BAM) are **deleted immediately** after gene counts are extracted
- Workers process one sample at a time, ensuring disk is clean before the next sample
- On spot interruption, orphaned files are automatically destroyed with the instance (EBS `deleteOnTermination = true`)

### 6.3 Final Output in S3

```
s3://transcriptomics-atlas-results/
├── gene_counts/
│   ├── adipose_tissue/
│   │   ├── SRR.../ReadsPerGene.out.tab
│   │   ├── SRR.../Log.final.out
│   │   └── ...
│   ├── liver_tissues/
│   │   └── ...
│   └── ... (20 tissue directories)
├── normalized/
│   ├── adipose_tissue_normalized_counts.tsv
│   ├── liver_tissues_normalized_counts.tsv
│   └── ... (20 files)
└── logs/
    └── pipeline_summary.json
```

---

## 7. Infrastructure as Code (Terraform)

### 7.1 Terraform Module Structure

```
terraform/
├── main.tf              # Provider config, backend (S3 + DynamoDB for state)
├── variables.tf         # Configurable parameters (instance type, fleet size, etc.)
├── vpc.tf               # VPC, subnet, security groups (all in us-east-1)
├── sqs.tf               # Job queue + dead-letter queue
├── dynamodb.tf          # Processing tracker table
├── s3.tf                # Results bucket
├── nfs_server.tf        # NFS EC2 instance for STAR index
├── ami.tf               # Packer-built AMI reference
├── asg.tf               # Auto Scaling Group + Launch Template
├── iam.tf               # Instance profile (SQS, S3, DynamoDB, CloudWatch access)
├── cloudwatch.tf        # Dashboards, alarms
└── outputs.tf           # Queue URL, bucket name, NFS IP
```

### 7.2 Custom AMI (Built with Packer)

The AMI pre-installs all software to minimize instance startup time:

- **Base**: Amazon Linux 2023 (ARM not available for r7a; use x86_64)
- **Software**: SRA Toolkit 3.x, STAR 2.7.10b, NFS client utilities, AWS CLI v2, Python 3 (for the worker script), jq
- **Worker script**: `/opt/pipeline/worker.sh` — the main polling loop
- **Systemd service**: `transcriptomics-worker.service` — starts the worker script on boot
- **CloudWatch agent**: Pre-configured for custom metrics (samples processed, queue depth)

---

## 8. Cost Estimation

### 8.1 Compute Cost

**Benchmarks** (from Kica et al.): Processing 1,000 SRA files (2.35 TB) on 20 × r7a.2xlarge EC2 instances took **138.6 hours** of wall-clock time, costing **$96** (on-demand).

**Extrapolation to 7,250 files (~17 TB)**:

| Component | Calculation | Cost |
|---|---|---|
| Worker compute (on-demand) | 7,250/1,000 × $96 = ~$696 | $696 |
| Worker compute (spot, ~65% discount) | $696 × 0.35 | **~$244** |
| Early stopping savings (~23%) | $244 × 0.77 | **~$188** |
| NFS server (c6in.xlarge, 72h) | $0.446/h × 72 | ~$32 |
| Normalization instance (r7a.large, 4h) | $0.30/h × 4 | ~$1 |
| **Total compute** | | **~$221** |

### 8.2 Storage Cost

| Component | Size | Duration | Cost |
|---|---|---|---|
| EBS volumes (20–30 workers × 550 GiB gp3) | ~13.8 TiB peak | ~72h | ~$30 |
| S3 results | ~1 GB | Ongoing | < $0.03/mo |
| NFS EBS (50 GiB) | 50 GiB | ~72h | < $0.50 |
| **Total storage** | | | **~$31** |

### 8.3 Other AWS Costs

| Service | Estimated Cost |
|---|---|
| SQS (7,250 messages × ~10 API calls each) | < $0.01 |
| DynamoDB (on-demand, ~50K read/write units) | < $0.10 |
| CloudWatch (metrics, logs) | ~$5 |
| Data transfer (cross-AZ for NFS) | ~$9 (30 workers × $0.30 each) |
| **Total other** | **~$15** |

### 8.4 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (spot + early stopping) | ~$221 |
| Storage (EBS + S3) | ~$31 |
| Other services | ~$15 |
| **Grand total** | **~$267** |

**Wall-clock time**: With 25 workers in parallel, the full dataset processes in approximately **2–3 days**. Scaling to 50 workers halves this to ~1.5 days but may encounter spot availability limitations.

### 8.5 Cost Optimization Levers

- **Spot instances**: Already assumed; provides the largest single savings (~65%)
- **Early stopping**: Saves ~23% of alignment compute by killing low-quality samples early
- **Ensembl release 111 index**: 12× faster alignment and 3× smaller index than release 108, enabling use of cheaper 64 GiB instances instead of 128+ GiB
- **Right-sized EBS**: gp3 with configured throughput avoids paying for unnecessary IOPS
- **Auto-scaling to zero**: Workers self-terminate when the queue is empty

---

## 9. Testing Approach

### 9.1 Phase 1: Single-Sample Smoke Test

**Goal**: Validate end-to-end correctness on one sample.

**Steps**:
1. Deploy infrastructure with Terraform (min capacity = 1, max = 1)
2. Enqueue a single known-good SRA ID (e.g., `SRR13696760` from the original scripts)
3. Verify:
   - SRA download completes successfully
   - FASTQ files are generated with correct paired-end format
   - STAR alignment runs to completion with reasonable mapping rate (>50%)
   - `ReadsPerGene.out.tab` is uploaded to S3
   - DynamoDB record shows `COMPLETED` with valid metrics
   - Local disk is cleaned up after processing
4. Compare gene counts against results from the original HPC pipeline for the same sample

**Duration**: ~30 minutes

### 9.2 Phase 2: Small Batch Test (50 Samples)

**Goal**: Test parallelism, queue mechanics, error handling, and early stopping.

**Steps**:
1. Select 50 samples: 40 known-good + 5 known-low-quality + 5 edge cases (very large/small files)
2. Scale to 5 workers
3. Verify:
   - All 40 good samples produce gene counts
   - Early stopping correctly terminates the 5 low-quality samples
   - Edge cases are handled gracefully (large files don't exceed disk, small files process quickly)
   - SQS messages are properly deleted on success
   - No duplicate processing (check DynamoDB)
   - Spot interruption simulation: terminate one instance mid-processing, verify re-processing by another worker
4. Run DESeq2 normalization on the completed samples to test Stage 3

**Duration**: ~2 hours

### 9.3 Phase 3: Single-Tissue Pilot (400 Samples)

**Goal**: Validate at realistic scale for one complete tissue type.

**Steps**:
1. Enqueue 400 SRA IDs for one tissue (e.g., `liver tissues`)
2. Scale to 10–15 workers
3. Run to completion; expect ~100–200 samples passing quality filters
4. Run DESeq2 normalization
5. Validate the normalized count matrix:
   - Check gene count distribution is biologically plausible
   - Compare median expression levels against published references (e.g., GTEx)
   - Verify all expected housekeeping genes (ACTB, GAPDH) show consistent high expression
6. Review cost and timing metrics against estimates

**Duration**: ~6–8 hours

### 9.4 Phase 4: Full-Scale Production Run

**Goal**: Process all 7,250 samples across 20 tissues.

**Steps**:
1. Enqueue all SRA IDs (organized by tissue)
2. Scale to 20–30 workers
3. Monitor via CloudWatch dashboard:
   - Queue depth over time
   - Worker count and utilization
   - Samples processed per hour
   - Failure rate
4. After completion:
   - Analyze DLQ for systematic failure patterns
   - Run DESeq2 for all 20 tissues
   - Generate summary report: samples per tissue, mapping rate distributions, total cost

---

## 10. Monitoring and Observability

### 10.1 CloudWatch Dashboard

Key metrics displayed:
- **SQS**: `ApproximateNumberOfMessagesVisible` (backlog), `NumberOfMessagesReceived` (throughput)
- **ASG**: `GroupInServiceInstances`, `GroupTerminatingInstances`
- **Custom metrics** (published by worker script):
  - `SamplesProcessed` (count)
  - `SamplesFailedMapping` (count)
  - `AlignmentDurationSeconds` (per-sample timing)
  - `DiskUtilizationPercent` (per-worker)

### 10.2 Alarms

| Alarm | Condition | Action |
|---|---|---|
| High failure rate | > 20% of samples in last hour failed | SNS notification |
| Queue stalled | Queue depth unchanged for 30 min with workers active | SNS notification |
| Disk usage critical | > 90% on any worker | SNS notification (investigate oversized file) |
| DLQ non-empty | Messages appear in DLQ | SNS notification for manual review |

### 10.3 Processing Logs

Each worker writes structured JSON logs to CloudWatch Logs:
```json
{
  "srr_id": "SRR13696760",
  "stage": "alignment",
  "status": "completed",
  "mapping_rate": 87.3,
  "star_time_s": 842,
  "fastq_size_gb": 12.4,
  "worker_id": "i-0abc123def456"
}
```

---

## 11. Security and Networking

### 11.1 VPC Configuration

- Single VPC in us-east-1 with a public subnet (workers need internet access for NCBI SRA downloads)
- Alternatively, use a private subnet with a NAT gateway (more secure, adds ~$0.045/h + data processing charges)
- Security group for workers: outbound only (HTTPS to SRA, NFS to index server, AWS API endpoints)
- Security group for NFS server: inbound NFS (port 2049) from worker security group only

### 11.2 IAM

Worker instance profile with least-privilege policies:
- `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility` on the job queue
- `s3:PutObject` on the results bucket
- `dynamodb:PutItem`, `dynamodb:UpdateItem`, `dynamodb:GetItem` on the tracker table
- `cloudwatch:PutMetricData`, `logs:PutLogEvents`

---

## 12. Operational Runbook

### 12.1 Deployment Sequence

1. `terraform apply` — creates VPC, SQS, DynamoDB, S3, NFS server, ASG (desired=0)
2. Build STAR index on the NFS server (one-time, ~45 min):
   ```bash
   STAR --runThreadN 8 --runMode genomeGenerate \
     --genomeDir /export/star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 60000000000
   ```
3. Run the SRA ID population script to fill the SQS queue
4. Set ASG desired capacity to start workers
5. Monitor dashboard; adjust capacity as needed
6. When queue drains, ASG scales to 0 automatically
7. Run DESeq2 normalization for each tissue
8. `terraform destroy` (after confirming results are in S3)

### 12.2 Restarting After Failure

- Pipeline is fully idempotent: re-running `terraform apply` and re-enqueueing failed samples is safe
- DynamoDB prevents duplicate processing of already-completed samples
- To retry DLQ samples: move messages from DLQ back to main queue (available via AWS Console or CLI)

### 12.3 Scaling Adjustments

- If spot capacity is limited for r7a.2xlarge, the ASG mixed instance policy automatically falls back to r6a.2xlarge, r7i.2xlarge, or r6i.2xlarge
- If NCBI throttles downloads, reduce worker count or add delays between download retries
- For faster completion, increase max capacity (but diminishing returns beyond ~50 due to NFS contention during initial index loading; stagger worker launches in batches of 10–15)
