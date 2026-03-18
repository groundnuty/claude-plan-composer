# Plan

## AWS-Based RNA-seq Transcriptomics Atlas Pipeline
### Maintainability Lens: Modularity, Reusability, Analyzability, Testability

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Architecture Overview](#2-architecture-overview)
3. [Pipeline Orchestration](#3-pipeline-orchestration)
4. [Resource Management and Instance Sizing](#4-resource-management-and-instance-sizing)
5. [STAR Index Distribution](#5-star-index-distribution)
6. [Data Flow and Storage Lifecycle](#6-data-flow-and-storage-lifecycle)
7. [Error Handling](#7-error-handling)
8. [Quality Filtering](#8-quality-filtering)
9. [Cost Estimation](#9-cost-estimation)
10. [Testing Approach](#10-testing-approach)
11. [Maintainability Assessment](#11-maintainability-assessment)
12. [Appendix: Infrastructure Sketch](#12-appendix-infrastructure-sketch)

---

## 1. Executive Summary

This plan describes a cloud-native, AWS-based implementation of the Transcriptomics Atlas pipeline: a system that downloads ~7,250 RNA-seq samples from the NCBI Sequence Read Archive, aligns them to the human reference genome using STAR, and produces per-tissue normalized gene expression matrices via DESeq2. The target scale is ~17 TB of compressed SRA data covering 20 human tissue types.

The pipeline has three sequential stages per sample — download/convert, STAR alignment, and DESeq2 normalization — with an inter-stage handoff mediated by S3 and SQS. The core compute pattern is an EC2 AutoScaling Group of memory-optimized instances pulling work from SQS queues, with DynamoDB tracking per-sample state and CloudWatch capturing metrics and logs.

This plan is assessed through a **maintainability lens**: modularity (stages are independently deployable and independently retryable), reusability (parameterized Docker containers and IaC templates that work for any tissue or SRA list), analyzability (every sample outcome is recorded with full metrics in DynamoDB and S3), and testability (tiered test strategy from 5-sample smoke tests to per-tissue validation runs before full-scale execution).

Key architectural choices grounded in published experiments on this exact pipeline (Kica et al., 2024–2025):
- **EC2 r7a.2xlarge** (8 vCPU, 64 GB RAM) as the primary compute unit — sufficient for STAR with the Ensembl Release 111 GRCh38 index (29.5 GB, vs. 85 GB for Release 108), and 12× faster than Release 108.
- **SQS standard queue** per pipeline stage for decoupled, retryable work distribution.
- **EFS** for shared STAR index access, eliminating per-instance index download overhead.
- **Early stopping**: abort STAR alignment after 10% of reads if mapping rate < 30%, saving ~20% of total alignment compute.
- **Spot instances** for up to 70% cost reduction, with SQS visibility timeout and graceful interruption handling.

---

## 2. Architecture Overview

### 2.1 AWS Services

| Service | Role |
|---|---|
| **EC2 AutoScaling Group** | Primary compute for download/align workers |
| **Amazon SQS** | Work queue per pipeline stage; decouples producers from consumers |
| **Amazon S3** | Persistent storage for SRA files, FASTQ intermediates, STAR outputs, results |
| **Amazon EFS** | Shared, read-only mount for the precomputed STAR genome index |
| **Amazon DynamoDB** | Per-sample state machine and alignment metrics store |
| **Amazon CloudWatch** | Instance-level metrics, alignment timing, queue depth alarms |
| **AWS Systems Manager (SSM)** | Parameter Store for configuration; Session Manager for instance access |
| **AWS Batch** (optional, DESeq2 stage) | Managed job scheduling for the R normalization step per tissue |
| **Amazon ECR** | Container image registry for all pipeline stage images |

### 2.2 High-Level Architecture Diagram

```
NCBI SRA (S3, us-east-1)
       │
       ▼
[SQS: download-queue]
       │  (SRA accession IDs)
       ▼
[EC2 AutoScaling: download-workers]
   prefetch + fasterq-dump
       │
       ├─► S3: fastq-staging/{srr_id}/*.fastq.gz   (ephemeral, 7-day lifecycle)
       └─► DynamoDB: status = DOWNLOAD_DONE
       │
[SQS: align-queue]
       │  (SRA accession IDs)
       ▼
[EC2 AutoScaling: align-workers]   ◄─── EFS: /star-index (shared, read-only)
   STAR --quantMode GeneCounts
   + early stopping monitor
       │
       ├─► S3: star-output/{srr_id}/ReadsPerGene.out.tab
       ├─► S3: logs/{srr_id}/Log.final.out
       └─► DynamoDB: status = ALIGNED | FAILED_LOW_MAPPING | FAILED_ERROR
       │
[per-tissue trigger: all samples done or deadline reached]
       │
[AWS Batch / EC2: deseq2-jobs (one per tissue)]
   DESeq2 R script
       │
       └─► S3: atlas-results/{tissue}/normalized_counts.tsv
           S3: atlas-results/{tissue}/sample_manifest.tsv
```

### 2.3 Rationale for EC2 over ECS/Fargate

Published experiments on this exact pipeline (Kica et al., "Serverless Approach...", CCGrid 2025) show EC2 completes the same 1,000-sample workload in 138.6 h versus 207 h for ECS Fargate, at a cost of $96 versus $127. The performance gap stems from EC2's access to 7th-generation AMD EPYC 9R14 processors, while ECS Fargate allocated older generation hardware. At the full scale of 7,250 samples, the gap translates to roughly $230 in savings and several days of wall-clock time. EC2 with AutoScaling also provides full control over instance lifecycle, STAR thread count, and EBS volume parameters — all critical for maintainability.

---

## 3. Pipeline Orchestration

### 3.1 Stage Separation and Queue Design

The pipeline is split into three independently scalable stages, each with its own SQS queue. This is the primary modularity mechanism: each stage can be developed, tested, deployed, restarted, and scaled without affecting the others.

```
Stage 1: download-queue  →  download-workers
Stage 2: align-queue     →  align-workers
Stage 3: (per-tissue trigger, no queue needed at this scale)
```

**Queue configuration:**
- Type: SQS Standard (at-least-once delivery; idempotency enforced by DynamoDB state checks)
- Visibility timeout: 90 minutes for download workers; 3 hours for align workers (covers the longest realistic STAR run)
- Message retention: 14 days
- Dead-letter queue (DLQ) per stage: messages that fail `maxReceiveCount` (3) are moved to a DLQ for manual inspection and replay
- Redrive policy: messages moved to DLQ trigger a CloudWatch alarm

**Message format** (JSON, sent by the pipeline coordinator):
```json
{
  "srr_id": "SRR13696760",
  "tissue": "liver tissues",
  "sra_s3_path": "s3://sra-pub-run-odp/sra/SRR13696760/SRR13696760",
  "attempt": 1
}
```

### 3.2 Pipeline Coordinator

A lightweight coordinator script (Python, run once at pipeline start from a small EC2 instance or Lambda) reads the tissue-to-SRA-ID mapping and enqueues all accession IDs to the download queue. The coordinator first checks DynamoDB for any existing state and skips already-processed samples, making the full pipeline restart-safe.

```python
# Pseudocode for coordinator
for tissue, srr_ids in tissue_manifest.items():
    for srr_id in srr_ids:
        state = dynamodb.get_item(srr_id)
        if state and state['status'] not in ['PENDING', 'DOWNLOAD_FAILED']:
            continue  # skip already processed or in-progress
        sqs_download.send_message(srr_id=srr_id, tissue=tissue)
        dynamodb.put_item(srr_id=srr_id, status='QUEUED', tissue=tissue)
```

### 3.3 Worker Lifecycle

Each worker (download or align) is an EC2 instance running a polling loop:

1. **Poll** SQS for a message (long polling, 20 s)
2. **Check DynamoDB** — if this sample is already done (idempotency guard), delete message and poll again
3. **Execute** the stage-specific script
4. **On success**: write result to S3, update DynamoDB, enqueue next stage, delete SQS message
5. **On failure**: update DynamoDB with error details, increment attempt counter; SQS message becomes visible again after visibility timeout expires, or is explicitly sent to DLQ after `maxReceiveCount` attempts

Workers are launched from an AMI that includes all pipeline tools pre-installed (STAR 2.7.10b, SRA Toolkit 3.x, R with DESeq2). This eliminates per-job installation overhead and makes tool versions explicit and auditable.

### 3.4 AutoScaling Configuration

**Download AutoScaling Group:**
- Min: 0, Max: 50, Desired: 20 (one per tissue in parallel)
- Scaling policy: target tracking on `ApproximateNumberOfMessagesVisible` (SQS metric); scale out when queue depth > 5 messages per instance
- Instance type: c7a.2xlarge (8 vCPU, 16 GB RAM) — download/convert is I/O-bound, not memory-bound

**Alignment AutoScaling Group:**
- Min: 0, Max: 50, Desired: 20
- Scaling policy: same SQS-based target tracking on align-queue
- Instance type: r7a.2xlarge (8 vCPU, 64 GB RAM) — STAR requires ~30 GB for the Release 111 index in RAM
- Mixed instances policy: 70% Spot, 30% On-Demand for interruption resilience

### 3.5 Stage 3: DESeq2 Normalization Trigger

Stage 3 is triggered per tissue when all samples for that tissue reach a terminal state (ALIGNED, FAILED_LOW_MAPPING, or FAILED_ERROR). A CloudWatch Events rule invokes a Lambda that queries DynamoDB and, if the condition is met, submits an AWS Batch job for the tissue.

This design has an important maintainability implication: DESeq2 requires a minimum number of samples per tissue (typically ≥ 3; practically ≥ 10 for meaningful normalization). The trigger Lambda checks this threshold and skips normalization if too few samples passed quality filtering, writing a structured record to S3 and DynamoDB.

---

## 4. Resource Management and Instance Sizing

### 4.1 Download Workers (Stage 1)

| Parameter | Value |
|---|---|
| Instance type | c7a.2xlarge |
| vCPU | 8 |
| RAM | 16 GB |
| EBS (OS + tools) | 50 GB gp3 |
| EBS (working) | 600 GB gp3, 500 MiB/s, 3000 IOPS |
| Spot discount | ~65% |

`fasterq-dump` creates temporary scratch files during FASTQ conversion that can be 5-10× the SRA file size. For an input SRA of up to 30 GB, this requires up to 300 GB of scratch. The 600 GB working EBS is sized to handle the 99th percentile input.

The working EBS volume is attached at instance launch and formatted as ext4. It is used as the `$TMPDIR` for `fasterq-dump`. After FASTQ files are uploaded to S3, the volume is wiped and reused for the next sample processed by the same instance.

`fasterq-dump` flags:
```bash
fasterq-dump --split-files --threads 8 --temp $TMPDIR \
  --outdir $TMPDIR/fastq "$SRR_ID"
gzip $TMPDIR/fastq/*.fastq
aws s3 cp $TMPDIR/fastq/ s3://atlas-staging/fastq/$SRR_ID/ --recursive
```

Note: The HPC scripts used `fastq-dump --split-files` (older, single-threaded). AWS workers should use `fasterq-dump` (multi-threaded) with `--threads 8` for throughput.

### 4.2 Alignment Workers (Stage 2)

| Parameter | Value |
|---|---|
| Instance type | r7a.2xlarge |
| vCPU | 8 |
| RAM | 64 GB |
| EFS mount | /star-index (STAR genome index, read-only) |
| EBS (OS + tools) | 50 GB gp3 |
| EBS (working) | 550 GB gp3, 500 MiB/s, 3000 IOPS |
| Spot discount | ~60-70% |

Memory budget:
- STAR index (Release 111 toplevel): ~29.5 GB in RAM
- FASTQ read buffers + alignment state: ~15-20 GB
- OS + STAR process overhead: ~5 GB
- Total: ~50-55 GB → 64 GB is sufficient with margin

The SLURM reference scripts request 180 GB; this was sized for the Release 108 index (85 GB). Switching to Release 111 reduces the index to 29.5 GB — a 12× improvement in alignment speed and the ability to use substantially cheaper instances.

STAR command (based on HPC scripts, adapted for AWS and `--quantMode GeneCounts`):
```bash
STAR \
  --runThreadN 8 \
  --genomeDir /star-index \
  --readFilesIn $FASTQ_DIR/${SRR_ID}_1.fastq.gz $FASTQ_DIR/${SRR_ID}_2.fastq.gz \
  --readFilesCommand zcat \
  --quantMode GeneCounts \
  --outSAMtype BAM SortedByCoordinate \
  --outFileNamePrefix $OUTDIR/STAR_${SRR_ID}/ \
  --outSAMattributes NH HI AS NM \
  --sjdbGTFfile /star-index/Homo_sapiens.GRCh38.111.gtf \
  --outSAMunmapped Within \
  --outFilterType BySJout \
  --alignSJoverhangMin 8 \
  --alignSJDBoverhangMin 1 \
  --outFilterMismatchNmax 999 \
  --outFilterMismatchNoverReadLmax 0.04 \
  --alignIntronMin 20 \
  --alignIntronMax 1000000 \
  --alignMatesGapMax 1000000
```

Output of interest: `STAR_${SRR_ID}/ReadsPerGene.out.tab` and `STAR_${SRR_ID}/Log.final.out`.

### 4.3 DESeq2 Workers (Stage 3)

| Parameter | Value |
|---|---|
| Instance type | r7a.xlarge |
| vCPU | 4 |
| RAM | 32 GB |
| EBS | 100 GB gp3 |
| Run mode | AWS Batch Managed, On-Demand |

DESeq2 runs once per tissue using all accepted STAR count files for that tissue. Input count files are downloaded from S3 at job start. The R script is adapted from the HPC `salmon_deseq_tximport_export_atlas.R` to use STAR `ReadsPerGene.out.tab` directly via `DESeqDataSetFromMatrix` rather than `tximport` (which is for transcript-level counts from Salmon).

---

## 5. STAR Index Distribution

### 5.1 Problem

The STAR genome index (Ensembl GRCh38 Release 111 toplevel) is ~29.5 GB on disk and must be **fully loaded into RAM** before the first alignment begins. Loading from S3 per instance would take 3–5 minutes of network-bound overhead per instance startup, and concurrent loading from S3 by 50 instances would compete for bandwidth.

### 5.2 Recommended Solution: Amazon EFS

The index is stored on an EFS file system in the same VPC as the compute instances. Each alignment worker mounts EFS at `/star-index` during boot using an NFS4.1 mount. STAR loads the index from EFS into RAM once at startup.

**EFS provisioned throughput** is set to 500 MiB/s (Provisioned Throughput mode). With 50 concurrent workers each loading a 30 GB index at startup, 500 MiB/s shared across them gives each worker ~10 MiB/s → ~50 min to load. To avoid this bottleneck, instances should be launched in a staggered fashion (e.g., 5 at a time, spaced 10 minutes apart) or workers should load the index at instance start and keep processing multiple samples per instance lifecycle.

**Preferred approach: instance-level batching.** Each alignment worker processes multiple samples without restarting STAR (not directly possible with the standard STAR CLI, but achievable by keeping the instance alive and re-invoking STAR for each sample after the EFS mount is warm). The index remains in the Linux page cache after first access, so subsequent STAR invocations on the same instance benefit from warm cache. This is the key reason to keep workers alive across multiple samples rather than running one job per instance.

**Alternative: S3 + per-instance cache.** Store the index as a tar.gz on S3 (compressed to ~15 GB) and have each instance extract it to its EBS local disk at startup. This eliminates EFS costs (~$0.30/GB/month) and NFS complexity, but adds ~3 min download + ~2 min extraction per instance. For a fleet of 20–50 instances with typical 4-hour lifetimes processing many samples, this is a one-time cost per instance. EFS is simpler operationally and recommended unless EFS costs become significant.

**Index build instructions** (run once, from `star_index.slurm`):
```bash
STAR \
  --runThreadN 8 \
  --runMode genomeGenerate \
  --genomeDir /star-index \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
  --limitGenomeGenerateRAM 60000000000
```
This requires a temporary r7a.4xlarge (128 GB RAM) or larger. The output is then uploaded to S3 and/or copied to EFS. This step runs **once** before the main pipeline and its output is treated as an immutable artifact versioned by genome release number.

### 5.3 Index Versioning

The genome index is tightly coupled to the genome reference version. Changing from Release 111 to Release 112 requires rebuilding the index and re-aligning all samples. To make this manageable:
- Store the index under a versioned path: `s3://atlas-reference/star-index/release-111/`
- Mount EFS at `/star-index/release-111/`
- Pass the genome version as a pipeline parameter (environment variable `GENOME_RELEASE=111`)
- Record the genome release in DynamoDB per sample and in the DESeq2 output metadata

This means a future genome upgrade is a configuration change, not a code change.

---

## 6. Data Flow and Storage Lifecycle

### 6.1 S3 Bucket Structure

```
s3://atlas-pipeline/
├── reference/
│   ├── star-index/release-111.tar.gz       # archived index for bootstrap
│   └── gtf/Homo_sapiens.GRCh38.111.gtf
├── fastq-staging/
│   └── {srr_id}/
│       ├── {srr_id}_1.fastq.gz
│       └── {srr_id}_2.fastq.gz
├── star-output/
│   └── {srr_id}/
│       ├── ReadsPerGene.out.tab
│       ├── Log.final.out
│       └── Log.progress.out              # for early stopping monitoring
├── logs/
│   └── {srr_id}/
│       ├── download.log
│       └── align.log
└── atlas-results/
    └── {tissue}/
        ├── normalized_counts.tsv
        └── sample_manifest.tsv
```

### 6.2 S3 Lifecycle Policies

| Prefix | Action | Trigger |
|---|---|---|
| `fastq-staging/` | Delete objects | 7 days after creation |
| `star-output/*/Log.progress.out` | Delete | 30 days after creation |
| `star-output/*/ReadsPerGene.out.tab` | Transition to S3 Glacier | 90 days after creation |

The FASTQ files are the largest intermediate (up to 220 GB uncompressed per sample). They are deleted 7 days after creation — long enough to allow alignment retries, short enough to avoid storage costs accumulating. Once a sample's `ReadsPerGene.out.tab` is confirmed uploaded and recorded in DynamoDB, the FASTQ staging files can be deleted immediately (the lifecycle policy is the safety net; the worker also deletes local copies explicitly).

### 6.3 Data Flow Per Sample

```
Stage 1 (download worker):
  NCBI SRA (S3) → prefetch → local EBS ($SRR.sra)
               → fasterq-dump → local EBS ($SRR_1.fastq, $SRR_2.fastq)
               → gzip → local EBS ($SRR_1.fastq.gz, $SRR_2.fastq.gz)
               → aws s3 cp → s3://atlas-pipeline/fastq-staging/$SRR/
               → delete local EBS files
               → DynamoDB: status = DOWNLOAD_DONE
               → SQS align-queue: send message

Stage 2 (align worker):
  s3://atlas-pipeline/fastq-staging/$SRR/ → local EBS
  EFS /star-index → RAM (page cache, warm on subsequent samples)
  STAR → local EBS ($OUTDIR/STAR_$SRR/)
  → early-stop monitor (background process on Log.progress.out)
  → on completion: aws s3 cp $OUTDIR/STAR_$SRR/ s3://atlas-pipeline/star-output/$SRR/ --recursive
  → delete local EBS files
  → DynamoDB: status = ALIGNED, mapping_rate = %, total_reads = N
  → delete SQS message

Stage 3 (DESeq2 job, per tissue):
  s3://atlas-pipeline/star-output/ → local EBS (all accepted samples for tissue)
  DESeq2 R script → normalized_counts.tsv
  → s3://atlas-pipeline/atlas-results/{tissue}/
  → DynamoDB: tissue_status = NORMALIZED
```

### 6.4 DynamoDB Schema

Table: `atlas-samples`
- Partition key: `srr_id` (String)
- Sort key: none
- Attributes: `tissue`, `status`, `attempt_count`, `mapping_rate`, `total_reads`, `uniquely_mapped_reads`, `download_start_ts`, `download_end_ts`, `align_start_ts`, `align_end_ts`, `genome_release`, `error_message`, `fastq_s3_path`, `counts_s3_path`

Table: `atlas-tissues`
- Partition key: `tissue` (String)
- Attributes: `total_samples_queued`, `samples_aligned`, `samples_failed`, `normalization_status`, `result_s3_path`

DynamoDB provides a single queryable source of truth for the entire pipeline state. This is central to analyzability: at any point, operators can query the table to see how many samples per tissue are complete, failed, or in-flight, without parsing log files.

---

## 7. Error Handling

### 7.1 Download Failures

**Network interruption / transient S3 error:**
- `prefetch` and `aws s3 cp` both support automatic retry with exponential backoff.
- If the worker itself crashes mid-download (EC2 spot interruption, OOM), the SQS message becomes visible again after the visibility timeout (90 min) and is re-processed by another instance.
- DynamoDB idempotency check at message receipt prevents duplicate processing: if `status == DOWNLOAD_DONE`, the message is discarded immediately.

**Persistent download failure (e.g., SRA file not found, corrupted):**
- After 3 SQS delivery attempts, the message is moved to the DLQ.
- DynamoDB records `status = DOWNLOAD_FAILED, error_message = <stderr>`.
- A CloudWatch alarm fires when DLQ depth > 10 (configurable threshold).
- Operator action: inspect DLQ messages, decide whether to re-enqueue or mark as permanently excluded.

**False positive SRA (non-human data despite metadata filter):**
- Detected at alignment stage (very low mapping rate), not at download stage.
- No special handling needed at download: download the file, let alignment catch the quality issue.

### 7.2 Alignment Failures

**Low mapping rate (< 30% after 10% of reads processed — early stopping):**
- A background monitor process tails `Log.progress.out` and checks the current percent-mapped after approximately every 10% of reads.
- If `% Mapped < 30%` at that checkpoint, STAR is sent SIGTERM.
- DynamoDB: `status = FAILED_LOW_MAPPING, mapping_rate = <rate at termination>`.
- The sample is excluded from DESeq2 normalization.
- No retry — this is an expected, intentional outcome (non-human data or poor-quality library).
- The 10%/30% thresholds are pipeline parameters stored in SSM Parameter Store, not hardcoded.

**STAR crash (segfault, OOM):**
- Worker catches non-zero exit code.
- If `attempt_count < 3`: update DynamoDB to `status = ALIGN_RETRY, attempt_count += 1`, re-enqueue to align-queue with incremented attempt number.
- If `attempt_count == 3`: `status = FAILED_ERROR`, message sent to DLQ.
- OOM is unlikely with 64 GB RAM and Release 111 index (29.5 GB), but guard against it.

**EC2 Spot interruption:**
- AWS sends a 2-minute warning via EC2 instance metadata (`/latest/meta-data/spot/interruption-notice`).
- Worker polls this endpoint every 30 seconds. On interruption notice: stop STAR, release the SQS message (change visibility timeout to 0), update DynamoDB to `status = INTERRUPTED`.
- The message becomes visible immediately and another worker picks it up.
- Partial STAR outputs on local EBS are discarded (the next worker starts fresh from S3 FASTQ files).

**FASTQ files not found in S3:**
- Alignment worker checks S3 for FASTQ presence before starting STAR.
- If missing (download failed but DLQ routing hadn't happened yet, or lifecycle policy deleted too early): update DynamoDB to `status = ALIGN_WAITING, needs_redownload = true`, re-enqueue to download queue with `attempt += 1`.

### 7.3 Normalization Failures

**Insufficient samples per tissue (< 3 samples passed QC):**
- DESeq2 normalization is skipped.
- DynamoDB `atlas-tissues`: `normalization_status = SKIPPED_INSUFFICIENT_SAMPLES`.
- CloudWatch alarm for this condition allows operator review.

**DESeq2 R error (e.g., all-zero genes, singular matrix):**
- AWS Batch captures stdout/stderr, uploads to S3 under `logs/{tissue}/deseq2.log`.
- Job is marked FAILED in Batch; manual re-run after fixing the input sample list.
- DESeq2 errors are uncommon if at least 10 samples with reasonable coverage are included.

---

## 8. Quality Filtering

### 8.1 Early Stopping During Alignment

Based on Kica et al. (2024) analysis of 1,000 samples: checking mapping rate after processing 10% of total reads is sufficient to identify low-quality alignments. Terminating alignments with < 30% mapping rate at this checkpoint avoids wasting 90% of alignment time on samples that will ultimately be rejected.

**Implementation:**
```bash
# Monitor script runs as background process alongside STAR
TOTAL_READS=$(grep "Number of input reads" $LOG_PROGRESS | awk '{print $NF}')
while true; do
    MAPPED=$(grep "Uniquely mapped reads %" $LOG_PROGRESS | awk '{print $NF}' | tr -d %)
    PROCESSED=$(grep "%" $LOG_PROGRESS_OUT | ... )  # current read count
    if (( PROCESSED * 10 >= TOTAL_READS )) && (( $(echo "$MAPPED < 30" | bc) )); then
        kill $STAR_PID
        echo "EARLY_STOP: mapping_rate=$MAPPED" >> $ALIGN_LOG
        exit 2  # special exit code for early-stop vs error
    fi
    sleep 30
done
```

Exit code 2 is mapped to `FAILED_LOW_MAPPING` in DynamoDB. Exit code 0 is `ALIGNED`. Any other exit code is `FAILED_ERROR`.

### 8.2 Post-Alignment Quality Filters Applied at DESeq2 Stage

Before including a sample in DESeq2 normalization, the trigger Lambda applies these filters to `Log.final.out`:

| Filter | Threshold | Rationale |
|---|---|---|
| Uniquely mapped reads % | ≥ 60% | Standard bulk RNA-seq quality threshold |
| Total input reads | ≥ 1,000,000 | Avoids very shallow coverage |
| % reads mapped to multiple loci | ≤ 30% | High multi-mapping suggests repeat-rich or wrong tissue |

These thresholds are stored in SSM Parameter Store (not hardcoded) and applied by a Lambda that builds the per-tissue sample manifest. The sample manifest (a TSV listing accepted `srr_id`s and their S3 count paths) is uploaded to `s3://atlas-pipeline/atlas-results/{tissue}/sample_manifest.tsv` before the DESeq2 job reads it.

### 8.3 Per-Tissue Completion Criteria

The DESeq2 job runs when either:
(a) All queued samples for the tissue have reached a terminal state (`ALIGNED`, `FAILED_*`), **and** at least 10 samples have `status = ALIGNED` with mapping rate ≥ 60%, or
(b) A per-tissue deadline is reached (default: 72 hours after the first sample was queued for that tissue) and condition (a) is not yet met but at least 10 accepted samples exist.

Condition (b) prevents indefinitely holding a tissue's normalization waiting for a handful of stuck or slow samples.

---

## 9. Cost Estimation

### 9.1 Data Scale

| Item | Value |
|---|---|
| SRA files | ~7,250 |
| Total compressed SRA | ~17 TB |
| Avg SRA file size | ~2.3 GB |
| FASTQ expansion factor | ~7.4× (based on papers: 2.35 TB SRA → 17.3 TB FASTQ for 1,000 files) |
| Total FASTQ data | ~125 TB (not stored simultaneously; pipeline streams through) |
| STAR count outputs | ~7,250 × ~1 MB = ~7 GB |
| Result TSV files | 20 tissues × ~50 MB = ~1 GB |

### 9.2 Compute Costs (EC2, us-east-1)

**Alignment Workers (dominant cost):**
- Instance: r7a.2xlarge ($0.1512/hr on-demand; ~$0.06/hr spot at 60% discount)
- Time per sample: ~45 min average (from papers, Release 111 is 12× faster than 108, and with early stopping ~20% savings)
- Total alignment time: 7,250 samples × 45 min × (1/8 parallelism per instance) = effective machine-hours with 30 concurrent instances: 7,250 × 45 min / 60 = 5,438 instance-hours
- At spot ($0.06/hr) + 30% on-demand blended: ~$0.07/hr effective
- Alignment compute: 5,438 × $0.07 ≈ **$380**

**Download Workers:**
- Instance: c7a.2xlarge (~$0.04/hr spot)
- ~15 min per sample average
- 7,250 × 15 min / 60 = 1,813 instance-hours
- 1,813 × $0.04 ≈ **$73**

**DESeq2 Jobs:**
- r7a.xlarge ($0.07/hr on-demand, ~30 min per tissue)
- 20 tissues × 0.5 hr × $0.07 ≈ **$1**

**EC2 index build (one-time):**
- r7a.4xlarge × 4 hrs ≈ $2.50

**Compute subtotal: ~$455**

### 9.3 Storage Costs

| Item | Size | Duration | Cost |
|---|---|---|---|
| S3: FASTQ staging (lifecycle 7 days) | Peak ~2 TB at any time | 1 month | ~$46 |
| S3: STAR outputs (count files) | ~7 GB | Ongoing | ~$0.16/month |
| S3: Reference data | ~50 GB | Ongoing | ~$1.15/month |
| S3: Results | ~1 GB | Ongoing | ~$0.02/month |
| EFS: STAR index (29.5 GB) | 29.5 GB | ~1 week of active use | ~$0.50 |
| EBS: per worker (550 GB × 30 workers avg) | Billed per GB-month | ~2 weeks total | ~$80 |

**Storage subtotal (one-time run): ~$128**

### 9.4 Other Services

| Service | Estimated Cost |
|---|---|
| SQS (7,250 × 2 messages × 2 stages) | < $1 |
| DynamoDB (on-demand, 7,250 items) | < $1 |
| CloudWatch (logs + metrics) | ~$5 |
| Data transfer (SRA from NCBI S3 in us-east-1: free within region) | $0 |
| NAT Gateway (for instances in private subnet) | ~$15 |

**Other subtotal: ~$22**

### 9.5 Total Cost Estimate

| Category | Cost |
|---|---|
| Compute | ~$455 |
| Storage | ~$128 |
| Other services | ~$22 |
| **Total** | **~$605** |

This aligns with linear extrapolation from the published EC2 experiment ($96 for 1,000 files → $696 for 7,250 files on-demand; our spot blended estimate of $605 reflects the ~15% blended discount and index efficiency gains from Release 111).

**With aggressive spot use (80% spot):** ~$420–450 total.

**Cost driver to watch:** EBS volumes (550 GB × 30 instances = 16.5 TB of provisioned EBS). Keep worker lifetimes reasonable (aim for 4–8 hours per worker, processing multiple samples) to amortize fixed EBS costs.

---

## 10. Testing Approach

A tiered testing strategy is essential for a pipeline of this complexity. Each tier gates entry to the next. Tests are run in the same AWS environment as production (same VPC, same instance types, same S3 buckets) to ensure environmental equivalence.

### 10.1 Tier 1: Smoke Test (5 samples, 1 tissue)

**Goal:** Verify the full end-to-end pipeline path works with no tooling or configuration errors.

**Procedure:**
- Select 5 SRR IDs from a single well-characterized tissue (e.g., liver: SRR13696760–SRR13696764)
- Run the coordinator with `--max-samples 5 --tissue "liver tissues"`
- Expected: 5 samples progress through all three stages; normalized counts TSV appears in S3; DynamoDB shows 5 rows with `status = ALIGNED`

**Acceptance criteria:**
- All 5 samples complete without FAILED_ERROR status
- Mapping rate ≥ 60% for ≥ 4/5 samples (liver is well-studied; expect high mapping rates)
- DESeq2 output has 5 sample columns and ~60,000 gene rows (Ensembl Release 111 GRCh38)
- No SQS messages in DLQ
- Total wall time < 2 hours

**Cost:** ~$5

### 10.2 Tier 2: Per-Stage Validation (50 samples, 5 tissues)

**Goal:** Validate each stage's error handling, quality filtering, and retry behavior.

**Procedure:**
- Select 10 samples per tissue across 5 diverse tissue types (adipose, liver, kidney, lymphocytes, heart muscle)
- Intentionally include 2–3 known-problematic SRR IDs (non-human or single-cell data) to verify early stopping and FAILED_LOW_MAPPING handling
- Run with spot instances enabled

**Acceptance criteria:**
- Problematic samples are correctly classified as `FAILED_LOW_MAPPING` without consuming full alignment time
- Spot interruption simulation: manually terminate 2 instances mid-alignment and verify samples are re-processed correctly
- DESeq2 produces output for all 5 tissues with at least 8/10 samples included
- DLQ remains empty (no unexplained failures)

**Cost:** ~$25

### 10.3 Tier 3: Single-Tissue Scale Test (400 samples, 1 tissue)

**Goal:** Validate AutoScaling behavior, EFS throughput under load, and DLQ alarm thresholds at near-production scale.

**Procedure:**
- Run the full 400-sample candidate list for one tissue (e.g., liver)
- Monitor AutoScaling events, EFS throughput metrics, SQS queue depth over time
- Verify worker lifecycle: each instance processes multiple samples, EFS index cache remains warm

**Acceptance criteria:**
- 100–200 samples reach `ALIGNED` status with mapping rate ≥ 60%
- AutoScaling correctly scales out to ~20 instances and scales back in as queue drains
- Per-instance throughput: ≥ 8 samples/instance-day
- EFS throughput does not become a bottleneck (< 80% of provisioned 500 MiB/s sustained)
- CloudWatch alarms fire correctly (test by intentionally lowering DLQ threshold to 1)

**Cost:** ~$80

### 10.4 Tier 4: Full-Scale Production Run

Only proceed after Tier 3 passes. Monitor the first 24 hours closely: check CloudWatch dashboards for queue depth trends, mapping rate distribution, and DLQ depth.

**Monitoring dashboard metrics:**
- SQS: `ApproximateNumberOfMessagesVisible` per queue
- DynamoDB: per-status counts (query via Lambda-backed CloudWatch custom metric, updated every 10 min)
- EC2: aggregate CPU utilization and instance count per AutoScaling Group
- EFS: `ClientReadIOBytes`, `DataReadIOBytes`, `PermittedThroughput`
- Custom: `atlas.mapping_rate.p50`, `atlas.mapping_rate.p10` (from CloudWatch embedded metrics in worker logs)

---

## 11. Maintainability Assessment

This section assesses the plan against the four maintainability dimensions: modularity, reusability, analyzability, and testability. It also calls out tight couplings, unclear boundaries, and decisions that will make future changes disproportionately expensive.

### 11.1 Modularity

**Strengths:**
- The three pipeline stages (download, align, normalize) are independently deployable Docker containers with well-defined inputs (SQS message + S3 paths) and outputs (S3 artifacts + DynamoDB updates). Replacing the alignment tool from STAR to HISAT2 or Salmon requires changing Stage 2's container image and the count format handler in Stage 3's R script — no other stage is affected.
- SQS decouples stages: if the alignment fleet falls behind, the download queue simply fills up. No cascading failures or blocking between stages.
- The per-tissue normalization (Stage 3) is entirely independent of all other tissues. Adding a 21st tissue is a data change (new SRR IDs in the manifest), not a code change.

**Weaknesses and risks:**
- **Tight coupling: STAR index version and genome reference.** The STAR index must be consistent with the GTF annotations used for counting. If someone updates the GTF (e.g., for a newer Ensembl gene annotation) without rebuilding the index, `ReadsPerGene.out.tab` will have mismatched gene IDs. Mitigation: store `GENOME_RELEASE` and `GTF_VERSION` as a single versioned artifact label and validate at pipeline start.
- **Tight coupling: DESeq2 stage and all upstream samples.** DESeq2 normalization is a batch operation across all samples for a tissue — it cannot be partially redone. If 10 new samples are discovered for a tissue after normalization has run, the entire DESeq2 job must be rerun with all samples combined. There is no incremental normalization path. This is a fundamental limitation of DESeq2's size-factor estimation approach, not an architectural choice. Document this clearly as a known constraint: the Transcriptomics Atlas is a point-in-time dataset, not a rolling one.
- **Unclear boundary: FASTQ file ownership.** FASTQ files are written by Stage 1 and consumed by Stage 2, but neither stage holds a lock on them. The S3 lifecycle policy deletes them after 7 days. If Stage 2 is delayed beyond 7 days for a sample (e.g., stuck in queue), the FASTQ files will be deleted before alignment can proceed. Mitigation: the alignment worker checks for FASTQ existence before starting STAR and re-queues to the download stage if missing. This re-download path should be explicitly tested (Tier 2 test: delete a FASTQ file mid-queue and verify recovery).

### 11.2 Reusability

**Strengths:**
- All stage-specific parameters (SQS queue URLs, S3 prefixes, genome release, mapping rate thresholds, thread counts) are passed via environment variables loaded from SSM Parameter Store. No paths or configuration are hardcoded in container images. This means the same container image can be used for a liver tissue run and a kidney tissue run without modification.
- The pipeline coordinator accepts a tissue manifest CSV as input. Running the pipeline for a different set of tissues or for a completely different organism (with a different genome reference and STAR index) requires only changing the manifest and SSM parameters — not the pipeline code.
- The Docker images are versioned in ECR and pinned by digest in the launch template. Repeating an earlier run (e.g., to verify reproducibility) uses the exact same tool versions.

**Weaknesses and risks:**
- **The DESeq2 R script is adapted from a Salmon-based workflow** (the HPC `salmon_deseq_tximport_export_atlas.R` uses `tximport` for Salmon `quant.sf` files, not STAR `ReadsPerGene.out.tab`). The AWS version must use `DESeqDataSetFromMatrix` with raw counts. This is a non-trivial adaptation: the import path, the sample metadata structure, and the output format all differ. The adaptation must be explicitly documented and the HPC script should not be assumed to "just work" on STAR outputs. This is the most error-prone manual porting task in the entire migration.
- **The SLURM `star.slurm` script uses single-cell STAR options** (`--soloCBwhitelist None --soloType CB_UMI_Simple`). These are for 10x Chromium single-cell data, not bulk RNA-seq. The AWS pipeline should use bulk RNA-seq mode (no `--solo*` flags, with `--quantMode GeneCounts`). The HPC scripts are reference material for tool invocations, not drop-in replacements. This must be caught in Tier 1 testing.

### 11.3 Analyzability

**Strengths:**
- DynamoDB stores the complete lifecycle of every sample: timestamps, mapping rates, read counts, error messages, S3 paths, attempt counts. Any question about pipeline behavior — "how many liver samples failed quality filtering?", "what was the average mapping rate for kidney samples?", "which samples exceeded 3 hours of alignment time?" — can be answered with a DynamoDB query in seconds.
- CloudWatch Embedded Metrics Format (EMF) in worker logs enables structured metrics (mapping rate, alignment duration, FASTQ size) that can be queried in CloudWatch Insights without a separate metrics pipeline.
- STAR's `Log.final.out` is uploaded to S3 for every sample that completes or fails. These logs contain the full STAR statistics (total reads, uniquely mapped, multi-mapped, unmapped). Post-hoc analysis of alignment quality is always possible by querying S3.
- The DESeq2 `sample_manifest.tsv` records which samples were included in normalization and their S3 paths, making it possible to reproduce the normalization step from scratch for any tissue at any time.

**Weaknesses and risks:**
- **CloudWatch Logs costs at scale.** At 7,250 samples × ~50 KB of logs each, CloudWatch Log storage is ~360 MB — trivial. But CloudWatch Logs ingestion pricing ($0.50/GB) and CloudWatch Insights query pricing ($0.005/GB scanned) become relevant if log verbosity is high. Mitigation: set log retention to 90 days; ship only structured (JSON) log lines to CloudWatch, not full STAR output (which is uploaded to S3).
- **DynamoDB eventually consistent reads.** The pipeline coordinator and workers use eventual consistency reads for idempotency checks. A race condition is possible: two workers pick up the same SQS message simultaneously (SQS at-least-once delivery), both pass the DynamoDB idempotency check, and both attempt alignment. Mitigation: use a DynamoDB conditional write (`status = QUEUED → ALIGN_IN_PROGRESS`) as an atomic claim mechanism before starting STAR. Only one writer can succeed.

### 11.4 Testability

**Strengths:**
- The tiered test strategy (Section 10) provides clear pass/fail criteria for each tier.
- Because all configuration is externalized to SSM Parameter Store, a test environment can be created simply by pointing the pipeline at a different SSM path prefix (`/atlas/test/` vs. `/atlas/prod/`) with reduced thresholds, smaller instance types, and test-specific S3 prefixes.
- The DynamoDB state machine enables test replay: clear all records for a tissue, re-enqueue those SRR IDs, and the pipeline re-runs that tissue from scratch while other tissues remain untouched.
- The early stopping mechanism is unit-testable: the monitor script takes a log file and thresholds as inputs and produces a pass/stop decision. This can be tested locally with synthetic log files without running STAR.

**Weaknesses and risks:**
- **No unit tests for infrastructure code.** Launch templates, AutoScaling policies, and SQS configurations are typically defined in CloudFormation or Terraform. Without automated infrastructure tests (e.g., using Terratest or cfn-lint), a configuration regression (e.g., wrong EBS size in the launch template) would not be caught until Tier 1 execution. Mitigation: add `cfn-lint` to CI for CloudFormation templates and schema validation for SSM parameters.
- **Integration tests require real AWS resources.** Unlike application code, pipeline stages cannot be fully unit-tested locally because they interact with SQS, S3, DynamoDB, and EFS. The Tier 1 smoke test *is* the integration test and requires real AWS resources and real costs (~$5). Document this clearly: the pipeline does not have a local-only test mode. Consider using LocalStack for a subset of integration tests (S3, SQS, DynamoDB are well-supported; EFS and EC2 AutoScaling are not).

### 11.5 Summary of Architectural Risks

| Risk | Severity | Mitigation |
|---|---|---|
| STAR single-cell flags in HPC scripts copied to AWS pipeline | High | Explicit code review gate; caught in Tier 1 smoke test |
| DESeq2 R script incompatible with STAR count format | High | Port and test R script separately before Tier 1 |
| FASTQ deleted before alignment (7-day lifecycle) | Medium | Re-download path implemented and tested (Tier 2) |
| Genome reference version inconsistency | High | Single versioned index artifact; validate at pipeline start |
| Spot interruption mid-alignment on large sample | Medium | 2-min warning handler; SQS visibility reset; tested in Tier 2 |
| DynamoDB race condition on concurrent SQS delivery | Low | Conditional write atomic claim |
| EFS throughput bottleneck on fleet scale-out | Medium | Provisioned throughput; staggered instance launch; warm cache reuse |
| DESeq2 rerun required when new samples added | Structural | Document as known constraint; version output files by run date |
| Low-quality samples not caught until STAR stage | Accepted | SRA metadata filtering reduces false positives; early stopping limits cost |

---

## 12. Appendix: Infrastructure Sketch

### 12.1 SSM Parameter Store Keys

```
/atlas/genome_release          = "111"
/atlas/star_index_s3           = "s3://atlas-pipeline/reference/star-index/release-111.tar.gz"
/atlas/star_index_efs_path     = "/star-index/release-111"
/atlas/gtf_s3                  = "s3://atlas-pipeline/reference/gtf/Homo_sapiens.GRCh38.111.gtf"
/atlas/fastq_staging_bucket    = "atlas-pipeline"
/atlas/fastq_staging_prefix    = "fastq-staging"
/atlas/results_bucket          = "atlas-pipeline"
/atlas/results_prefix          = "atlas-results"
/atlas/sqs_download_url        = "https://sqs.us-east-1.amazonaws.com/..."
/atlas/sqs_align_url           = "https://sqs.us-east-1.amazonaws.com/..."
/atlas/dynamodb_samples_table  = "atlas-samples"
/atlas/dynamodb_tissues_table  = "atlas-tissues"
/atlas/star_threads            = "8"
/atlas/early_stop_threshold    = "0.30"
/atlas/early_stop_checkpoint   = "0.10"
/atlas/min_mapping_rate        = "0.60"
/atlas/min_total_reads         = "1000000"
/atlas/min_samples_per_tissue  = "10"
```

### 12.2 Docker Image Structure

**Image: `atlas-download:v1`** (based on `ubuntu:22.04`)
```
Tools: SRA Toolkit 3.1.x (prefetch, fasterq-dump), AWS CLI v2
Entry: /opt/pipeline/download_worker.sh
```

**Image: `atlas-align:v1`** (based on `ubuntu:22.04`)
```
Tools: STAR 2.7.10b, AWS CLI v2, bc (for early-stop math)
Entry: /opt/pipeline/align_worker.sh
```

**Image: `atlas-deseq2:v1`** (based on `rocker/r-ver:4.3.2`)
```
R packages: DESeq2 1.42.x, readr, dplyr, BiocManager
Entry: Rscript /opt/pipeline/deseq2_normalize.R
```

### 12.3 CloudFormation Stack Structure (suggested decomposition)

```
atlas-network-stack       # VPC, subnets, security groups, NAT gateway
atlas-storage-stack       # S3 buckets, EFS, lifecycle policies
atlas-data-stack          # DynamoDB tables, SQS queues + DLQs
atlas-iam-stack           # IAM roles for EC2, Batch, Lambda
atlas-compute-stack       # Launch templates, AutoScaling groups
atlas-monitoring-stack    # CloudWatch dashboards, alarms, log groups
atlas-batch-stack         # AWS Batch compute environment + job queue for DESeq2
```

Separating networking and IAM from compute allows the network and permissions to be deployed once and reused across test and production environments. The compute stack is the only one that differs between environments (instance types, min/max counts).

### 12.4 Reference: SLURM-to-AWS Tool Parameter Mapping

| HPC (SLURM) | AWS Equivalent | Notes |
|---|---|---|
| `#SBATCH --ntasks-per-node=12` | `--runThreadN 8` in STAR command | 8 vCPU on r7a.2xlarge |
| `#SBATCH --mem=180GB` | 64 GB RAM (r7a.2xlarge) | Release 111 index is 29.5 GB |
| `fastq-dump --split-files` | `fasterq-dump --split-files --threads 8` | Multi-threaded replacement |
| `/net/ascratch/.../index_hg38` | EFS `/star-index/release-111` | Network filesystem for shared index |
| SLURM `sbatch` job submission | SQS message + EC2 worker poll | Decoupled, retryable |
| SLURM `--time=01:00:00` | SQS visibility timeout 3 hrs | Covers largest samples |
| SLURM logs in `logs/$i/` | S3 `logs/{srr_id}/`, CloudWatch Logs | Centralized, queryable |
