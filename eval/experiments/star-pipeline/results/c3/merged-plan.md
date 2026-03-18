# Merged Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas
### Synthesized Migration Plan — Security · Maintainability · Correctness

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Critical Corrections to HPC Reference Scripts](#2-critical-corrections-to-hpc-reference-scripts)
3. [Target Dataset and Tissue Types](#3-target-dataset-and-tissue-types)
4. [Pipeline Overview](#4-pipeline-overview)
5. [AWS Architecture](#5-aws-architecture)
6. [Resource Configuration](#6-resource-configuration)
7. [Pipeline Orchestration](#7-pipeline-orchestration)
8. [Detailed Stage Implementation](#8-detailed-stage-implementation)
9. [STAR Genome Index: Build and Distribution](#9-star-genome-index-build-and-distribution)
10. [Quality Filtering](#10-quality-filtering)
11. [Error Handling](#11-error-handling)
12. [Data Flow and Storage Lifecycle](#12-data-flow-and-storage-lifecycle)
13. [Infrastructure as Code](#13-infrastructure-as-code)
14. [IAM Roles and Least-Privilege Access](#14-iam-roles-and-least-privilege-access)
15. [Network Security](#15-network-security)
16. [Monitoring and Observability](#16-monitoring-and-observability)
17. [Cost Estimation](#17-cost-estimation)
18. [Testing Approach](#18-testing-approach)
19. [Security Analysis](#19-security-analysis)
20. [Output Artifacts](#20-output-artifacts)
21. [Pre-Run Checklist](#21-pre-run-checklist)
22. [Summary of Key Design Decisions](#22-summary-of-key-design-decisions)
23. [Appendix: Configuration Reference](#23-appendix-configuration-reference)

---

## 1. Executive Summary

This plan describes the migration and scale-out of a bulk RNA-seq alignment pipeline from a SLURM HPC cluster to AWS, targeting approximately 7,250 SRA files (~17 TB compressed) across 20 human tissue types to produce a Transcriptomics Atlas. The architecture is cloud-native: two AutoScaling Groups of EC2 Spot instances (download workers and alignment workers) pulling work from SQS queues, with the STAR genome index served over Amazon EFS (One Zone, same AZ), results stored in S3, job state tracked in DynamoDB, and per-tissue normalization executed via AWS Batch with DESeq2.

**This merged plan integrates three complementary perspectives:**
- **Security focus**: Threat modeling, least-privilege IAM, encryption at rest and in transit, audit trail, network isolation.
- **Maintainability focus**: Modular Docker containers per stage, SSM-driven configuration, two-table DynamoDB design, four-tier testing strategy.
- **Critical correctness focus**: Identification and resolution of fundamental incompatibilities in the HPC reference scripts that would produce scientifically invalid output.

### Key Design Choices

| Decision | Choice | Rationale |
|---|---|---|
| Alignment instance | **r7a.2xlarge** (8 vCPU, 64 GB RAM) | Benchmark-validated; 8 AMD EPYC physical cores optimal for STAR threading |
| Download instance | **c7a.2xlarge** (8 vCPU, 16 GB RAM) | I/O-bound stage; memory-optimized instances wasteful |
| Genome index | **Ensembl GRCh38 Release 111** | 29.5 GB vs. 85 GB for Release 108; 12× faster alignment; <1% mapping rate difference |
| STAR mode | **`--quantMode GeneCounts --outSAMtype None`** | Produces gene count table; disabling BAM saves 30–60 GB disk per sample |
| Index distribution | **EFS One Zone** (same AZ as compute) | Eliminates NFS SPOF; avoids $2,138 cross-AZ transfer risk |
| Execution layer | **Docker + CIS-hardened AMI** | Containers guarantee tool reproducibility; AMI provides security hardening |
| Orchestration | **SQS + AutoScaling + SQS heartbeat renewal** | Handles worst-case 8-hour samples without message re-delivery |
| Normalization | **Per-tissue DESeq2** (`DESeqDataSetFromMatrix`) | Correct for bulk RNA-seq count data; must be rewritten from scratch |
| Early stopping | **30% mapping rate after 10% of reads** | Saves ~23% STAR compute; rejects non-human and single-cell contamination |
| Credentials | **IMDSv2 + EC2 instance profiles only** | No long-lived credentials anywhere in the pipeline |
| **Estimated total cost** | **~$500–$700** | Includes compute, storage, testing, security overhead, and contingency |

### Critical Pre-Conditions

**Before any infrastructure work begins**, the following issues in the HPC reference scripts must be resolved (see §2):

1. The `star.slurm` script uses STARsolo (single-cell mode) — incompatible with bulk RNA-seq atlas building.
2. The `star_index.slurm` script omits `--sjdbGTFfile` — produces empty/incorrect gene counts silently.
3. The DESeq2 R script expects Salmon `quant.sf` input — incompatible with STAR `ReadsPerGene.out.tab`.

All three stages must be authored from scratch using this plan as the specification.

---

## 2. Critical Corrections to HPC Reference Scripts

> **The HPC SLURM scripts cannot be used as reference for STAR alignment, index generation, or DESeq2 normalization parameters. This section documents each incompatibility and its required resolution.**

### 2.1 STAR Mode: STARsolo vs. Bulk `--quantMode GeneCounts`

The existing `star.slurm` invokes STAR in STARsolo mode for single-cell RNA-seq:

```bash
# HPC script (WRONG for this pipeline)
STAR --soloType CB_UMI_Simple \
     --soloCBwhitelist None \
     --outSAMattributes CR UR CY UY CB UB \
     ...
```

`--soloType CB_UMI_Simple` is the STARsolo flag for 10x Chromium cell-barcode/UMI single-cell data. It produces a `Solo.out/` cell × gene matrix — not `ReadsPerGene.out.tab`. Using these parameters for bulk RNA-seq would produce scientifically meaningless output with no error message.

**Required**: The STAR alignment invocation must be authored from scratch using `--quantMode GeneCounts` and `--outSAMtype None` as specified in §8.2.

### 2.2 STAR Index: Missing GTF Annotation

The existing `star_index.slurm` omits `--sjdbGTFfile`:

```bash
# HPC script (WRONG — produces empty gene counts)
STAR --runMode genomeGenerate \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --limitGenomeGenerateRAM 168632691637
     # ← No --sjdbGTFfile
```

When `--quantMode GeneCounts` is used during alignment against an index built without a GTF, the `ReadsPerGene.out.tab` output contains only summary rows (`N_unmapped`, `N_multimapping`, etc.) — no gene-level counts. STAR does not emit an error. DESeq2 downstream would receive an all-zero count matrix.

**Required**: The index build must include `--sjdbGTFfile Homo_sapiens.GRCh38.111.gtf`. See §9.1 for the correct command. This requires a high-memory instance (r6a.8xlarge, 256 GB RAM) for the one-time index generation step.

### 2.3 DESeq2 Script: Salmon Input vs. STAR Count Format

The HPC normalization script uses `tximport` designed for Salmon pseudo-alignment output:

```r
# HPC script (WRONG for this pipeline)
txi = tximport(files, type="salmon", tx2gene=tx2gene)
```

This expects `quant.sf` files from Salmon. Pointing it at STAR's `ReadsPerGene.out.tab` will throw an error or produce empty results. Additionally, the HPC script contains a line break mid-function (`dds = estimate\nSizeFactors(dds)`) and a Windows-style hardcoded path — indicating it was never tested on Linux.

**Required**: The DESeq2 normalization step must be authored from scratch using `DESeqDataSetFromMatrix()`. See §8.3 for the correct implementation.

### 2.4 STAR Count Column: Strandedness Must Be Specified

`ReadsPerGene.out.tab` produces four columns:
- Column 1: gene ID
- Column 2: count for unstranded protocol
- Column 3: count for first-strand protocol (e.g., dUTP, NSR)
- Column 4: count for second-strand protocol (e.g., Ligation, Standard)

**Picking the wrong column is a silent error** — the file is created, counts appear plausible, but they are incorrect. Before processing, determine the dominant library strandedness from SRA metadata (`LIBRARY_SELECTION`, `LIBRARY_STRATEGY`) or from the distribution of column totals across a test sample (the correct column will have substantially higher totals than the others). Record the chosen column in SSM Parameter Store as `STAR_COUNT_COLUMN` (default: `2` for unstranded; validate per tissue group).

### 2.5 Download Tool: Use `fasterq-dump`, Not `fastq-dump`

The HPC `sra.slurm` uses the legacy single-threaded `fastq-dump`. The AWS pipeline must use `fasterq-dump --threads 8` for 4× faster FASTQ conversion. This is a performance correction, not a correctness issue, but failing to make this change undermines the cost model.

---

## 3. Target Dataset and Tissue Types

**20 tissue types** from `tissues_list.txt`:

| # | Tissue | # | Tissue |
|---|---|---|---|
| 1 | adipose tissue | 11 | lymphocytes |
| 2 | breast cells | 12 | lymphoid tissue |
| 3 | endometrium | 13 | nervous cells |
| 4 | endothelium | 14 | neutrophils |
| 5 | epithelium | 15 | ovarian cells |
| 6 | fibrocytes | 16 | prostate tissue |
| 7 | heart muscle | 17 | retina |
| 8 | intestine | 18 | smooth muscle |
| 9 | kidney cells | 19 | thyroid cells |
| 10 | liver tissues | 20 | urinary bladder |

**Input**: Up to 400 SRA IDs sampled per tissue; 100–200 high-quality files retained per tissue after quality filtering. Total: ~7,250 files, ~17 TB compressed. NCBI SRA data is hosted on AWS in us-east-1 (same region as compute), accessed via the NCBI open data program S3 mirror (`s3://sra-pub-run-odp`) — no egress charges.

**Selection criteria**: human origin (Homo sapiens), Illumina platform, paired-end reads, compressed file size 200 MB–30 GB, library strategy RNA-Seq.

**Known tissue-specific challenges**:
- **Lymphocytes/lymphoid tissue**: V(D)J recombination creates sequences absent from GRCh38; expect mapping rates 50–70% even for high-quality samples.
- **Retina**: Lower SRA representation; fewer than 400 qualifying paired-end human retina samples may exist — run the SRA query before queuing.
- **Neutrophils**: Many SRA entries labeled "neutrophil" are ATAC-seq or ChIP-seq; apply strict `LIBRARY_STRATEGY=RNA-Seq` filter.

**Tissue quota policy**: If a tissue reaches fewer than 50 good-quality aligned samples out of 400 queued, set `normalization_status = SKIPPED_INSUFFICIENT_SAMPLES` in DynamoDB, emit a CloudWatch alarm, and exclude the tissue from the atlas. Do not normalize fewer than 50 samples — DESeq2 size factor estimation is unreliable at very low N. Document which tissues were excluded and the reason.

**Data security**: NCBI SRA data is publicly available and derived from human RNA sequencing. Samples are not individually identifiable (gene expression patterns are not directly re-identifying). The pipeline handles no personally identifiable information (PII). FASTQ intermediates must not persist beyond alignment completion; see §12.2 for mandatory cleanup enforcement.

---

## 4. Pipeline Overview

The pipeline has three sequential stages:

```
NCBI SRA (public S3, us-east-1, accessed via SRA Toolkit S3-direct)
        │
        ▼  Stage 1: Download & Convert (download-workers: c7a.2xlarge)
   prefetch  →  {sra_id}.sra
   fasterq-dump --threads 8 --split-files  →  {sra_id}_1.fastq + {sra_id}_2.fastq
   validate read count (≥5M reads required)
   →  Upload FASTQ to S3 staging (7-day lifecycle)
   →  Enqueue to align-queue
        │
        ▼  Stage 2: Alignment + Early Stopping (align-workers: r7a.2xlarge)
   STAR 2.7.10b (--quantMode GeneCounts, --outSAMtype None, --runThreadN 8)
   ├── Log.progress.out  ──►  monitored by background process
   │                          (early stop: mapping rate < 30% after 10% of reads)
   ├── {sra_id}_ReadsPerGene.out.tab  →  uploaded to S3 if mapping rate ≥ 30%
   └── {sra_id}_Log.final.out         →  always uploaded to S3
        │
        ▼  Stage 3: Per-tissue Normalization (AWS Batch, r7a.xlarge)
   Triggered when tissue reaches ≥50 success records OR 72h deadline
   DESeq2 (R 4.x): collect ReadsPerGene.out.tab for tissue from S3
   DESeqDataSetFromMatrix() → estimateSizeFactors() → counts(dds, normalized=TRUE)
   → normalized_counts_{tissue}.tsv  →  uploaded to S3
   → sample_manifest_{tissue}.tsv   →  uploaded to S3 (provenance record)
```

Stage 3 runs independently per tissue and does not wait for all tissues to complete. The pipeline is designed for exactly one full run producing a point-in-time atlas. If new samples are later discovered for a tissue, the entire DESeq2 step for that tissue must be re-run with all samples combined (a known limitation of batch-level size factor normalization — documented in output metadata).

---

## 5. AWS Architecture

### 5.1 Services Used

| AWS Service | Role |
|---|---|
| **EC2 AutoScaling Group** (download) | c7a.2xlarge Spot workers: download, convert, validate FASTQ |
| **EC2 AutoScaling Group** (align) | r7a.2xlarge Spot workers: STAR alignment, early stopping, upload counts |
| **Amazon SQS** | One queue per stage; decouples producers from consumers; DLQ per queue |
| **Amazon EFS** (One Zone) | Shared, read-only STAR genome index; single AZ eliminates cross-AZ transfer cost |
| **Amazon S3** | FASTQ staging (ephemeral), count outputs, logs, reference genome, normalized results |
| **Amazon EBS** (gp3) | Worker local scratch: 300 GB (download) / 700 GB (align) per instance |
| **Amazon DynamoDB** | Two tables: `atlas-samples` (per-sample state) and `atlas-tissues` (per-tissue aggregates) |
| **AWS Batch** | Managed DESeq2 normalization jobs per tissue |
| **Amazon ECR** | Container image registry for all pipeline stage images |
| **AWS CloudWatch** | Logs, custom metrics, alarms, operational dashboard |
| **AWS CloudTrail** | API-level audit log (management + S3 data events) |
| **AWS Systems Manager** | Parameter Store for all configuration; Session Manager for instance access (no SSH) |
| **AWS Secrets Manager** | NCBI API key (if used for rate limit increases) |
| **IAM** | Least-privilege roles per component (worker, DESeq2 job, coordinator, admin) |
| **VPC** | Private subnets only; NAT Gateway for outbound; VPC endpoints for S3, SQS, DynamoDB, CloudWatch |
| **Terraform** | Infrastructure as code for reproducible deployment and full teardown |
| **Custom AMI** (CIS-hardened, AL2023) | Host OS for workers: CIS Level 1 hardened; Docker runtime installed; no SSH key pairs |

### 5.2 Architecture Diagram

```
NCBI SRA (public S3, us-east-1)
   │  (S3-direct via SRA Toolkit; no egress cost; VPC S3 endpoint)
   ▼
[SQS: atlas-download-queue]  ◄─── Coordinator (Lambda/t3.micro)
   │  SRA IDs + tissue labels
   ▼
┌──────────────────────────────────────────────────────────────────────┐
│                   us-east-1a VPC (Private)                           │
│                   (ALL compute pinned to 1a for EFS One Zone)        │
│                                                                      │
│  ┌────────────────────────────────────────────────────────────────┐  │
│  │  Download AutoScaling Group (c7a.2xlarge Spot, private subnet) │  │
│  │  Docker: atlas-download:v1                                     │  │
│  │  prefetch → fasterq-dump → validate → S3 upload → SQS enqueue │  │
│  └────────────────────────────────────────────────────────────────┘  │
│                         │ SQS: atlas-align-queue                    │
│                         ▼                                           │
│  ┌────────────────────────────────────────────────────────────────┐  │
│  │  Align AutoScaling Group (r7a.2xlarge Spot, private subnet)   │  │
│  │  Docker: atlas-align:v1                                        │  │
│  │  EFS mount: /star-index (read-only)  ◄──── EFS One Zone       │  │
│  │  STAR --quantMode GeneCounts --outSAMtype None                 │  │
│  │  Early stopping monitor (background process)                   │  │
│  │  → S3 upload counts + logs → DynamoDB update                  │  │
│  └────────────────────────────────────────────────────────────────┘  │
│                                                                      │
│  ┌─────────────┐  ┌────────────────┐  ┌──────────────────────────┐  │
│  │ DynamoDB    │  │ S3 (private,   │  │ CloudWatch Logs + Metrics │  │
│  │ atlas-      │  │ encrypted,     │  │ + CloudTrail + VPC Flow  │  │
│  │ samples     │  │ VPC endpoint)  │  │ Logs                     │  │
│  │ atlas-      │  └────────────────┘  └──────────────────────────┘  │
│  │ tissues     │                                                     │
│  └─────────────┘                                                     │
│                                                                      │
│  [AWS Batch: deseq2-jobs]  (one per tissue, triggered by Lambda)    │
│  Docker: atlas-deseq2:v1 → S3 results                              │
└──────────────────────────────────────────────────────────────────────┘
   │ NAT Gateway (outbound only; NCBI API metadata calls)
   ▼ Internet
```

> **AZ Pinning is mandatory**: EFS One Zone (`us-east-1a`) incurs $0.00 intra-AZ data transfer. Cross-AZ NFS/EFS reads cost $0.01/GB. At 29.5 GB × 7,250 worker activations, failure to pin AZs would cost **$2,138** in unexpected transfer fees — exceeding total compute cost. All AutoScaling Groups, subnets, and EFS mount targets must be restricted to `us-east-1a`.

---

## 6. Resource Configuration

### 6.1 Download Workers (Stage 1)

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | **c7a.2xlarge** | 8 vCPU / 16 GB RAM; download/convert is I/O-bound; memory-optimized instances wasteful |
| EBS scratch | **300 GB gp3**, 500 MiB/s, 3000 IOPS | 30 GB SRA × ~7.5× expansion = ~225 GB FASTQ + OS margin |
| EBS encryption | AES-256 (AWS-managed CMK) | Encrypted at rest; zero performance impact |
| Purchasing model | Spot (On-Demand fallback) | ~60-65% cost reduction; download stage is interruptible |
| vCPU / fasterq-dump threads | 8 | Matches physical core count |
| Public IP | None | Private subnet only; NAT Gateway for outbound |
| IMDSv2 | Required (`http_tokens = "required"`, hop limit = 1) | Blocks SSRF credential theft |
| Docker image | `atlas-download:v1` (pinned by ECR digest) | Ensures tool reproducibility |
| NCBI S3-direct config | `/repository/remote/main/AWS/root = s3://sra-pub-run-odp` | Required in SRA Toolkit config; without it, downloads use slower HTTPS NCBI servers |

### 6.2 Alignment Workers (Stage 2)

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | **r7a.2xlarge** | 8 vCPU / 64 GB RAM; benchmark-validated optimal for STAR with Release 111 index |
| EFS mount | `/star-index` (read-only, One Zone, `us-east-1a`) | Shared index; no SPOF; no cross-AZ costs |
| EBS scratch | **700 GB gp3**, 500 MiB/s, 3000 IOPS | 30 GB SRA × 17× outlier expansion = ~510 GB FASTQ max; 700 GB provides safe margin |
| EBS encryption | AES-256 (AWS-managed CMK) | Encrypted human RNA sequences at rest |
| Purchasing model | Spot (70%) + On-Demand (30%) | Interruption resilience; large samples can run 4–8h |
| Spot fleet | r7a.2xlarge primary, r6a.2xlarge + r7i.2xlarge fallback | Capacity resilience without performance cliff |
| vCPU / STAR threads | 8 | Matches physical core count; diminishing returns beyond 8 threads |
| RAM budget | Index: 29.5 GB + STAR working: 15–20 GB + OS: 5 GB = **~50–55 GB** | Fits within 64 GB with margin; no BAM sort needed |
| Public IP | None | Private subnet only |
| IMDSv2 | Required | Same as download workers |
| Docker image | `atlas-align:v1` (pinned by ECR digest) | Ensures STAR version reproducibility |

**Memory budget note**: The HPC scripts requested 180 GB because they used Release 108 (85 GB index). Release 111 reduces the index to 29.5 GB, enabling the much cheaper r7a.2xlarge vs. the r7a.4xlarge or r7a.8xlarge that Release 108 required.

### 6.3 DESeq2 Normalization Workers (Stage 3)

| Parameter | Value |
|---|---|
| Execution | AWS Batch managed jobs (one per tissue) |
| Instance type | r7a.xlarge (4 vCPU, 32 GB RAM), On-Demand |
| Docker image | `atlas-deseq2:v1` (ECR, digest-pinned) |
| EBS | 150 GB gp3 (download all count files for one tissue) |
| Trigger | Lambda function invoked by DynamoDB stream or CloudWatch Events polling |

---

## 7. Pipeline Orchestration

### 7.1 SQS Queue Design

Two independent SQS queues with dedicated DLQs:

| Property | `atlas-download-queue` | `atlas-align-queue` |
|---|---|---|
| Type | Standard (at-least-once) | Standard |
| **Visibility timeout** | **12 hours** | **12 hours** |
| Message retention | 14 days | 14 days |
| DLQ maxReceiveCount | 3 | 3 |
| Encryption | SSE-KMS | SSE-KMS |

> **Why 12-hour visibility timeout**: A 30 GB SRA file can require up to 8 hours of total processing (5 min download + 30 min conversion + 7 hours STAR alignment for 225 GB FASTQ). A 90-minute timeout causes SQS to re-deliver the message to a second worker before the first completes, producing duplicate processing and DynamoDB race conditions. Workers additionally implement heartbeat renewal (§7.4) to handle variability beyond 12 hours.

**Message format** (JSON, UTF-8):
```json
{
  "srr_id": "SRR13696760",
  "tissue": "liver tissues",
  "sra_s3_path": "s3://sra-pub-run-odp/sra/SRR13696760/SRR13696760",
  "attempt": 1,
  "receipt_handle": "<sqs-receipt-handle-for-heartbeat>"
}
```

**SRA ID validation**: Workers validate that `srr_id` matches the regex `^[A-Z]{3}[0-9]{6,10}$` before use. Any message not matching is sent to the DLQ without processing. The SRA ID is always shell-quoted (`"$SRR_ID"`) to prevent injection.

### 7.2 Pipeline Coordinator

A lightweight coordinator (Python, runs once from a t3.micro EC2 instance or Lambda) queries NCBI Entrez API and populates the download queue. Requires an NCBI API key (free registration at [ncbi.nlm.nih.gov/account](https://ncbi.nlm.nih.gov/account)) to avoid 3-request/second rate limiting (authenticated limit is 10/second).

```python
# Pseudocode — coordinator logic
ncbi_api_key = get_ssm_parameter("/atlas/ncbi_api_key")

for tissue, srr_ids in tissue_manifest.items():
    for srr_id in srr_ids:
        # Idempotent: skip already-processed samples on restart
        state = dynamodb.get_item("atlas-samples", srr_id)
        if state and state["status"] not in ["QUEUED", "DOWNLOAD_FAILED"]:
            continue
        sqs_download.send_message(srr_id=srr_id, tissue=tissue)
        dynamodb.put_item(srr_id=srr_id, status="QUEUED", tissue=tissue,
                          created_at=utcnow())
```

### 7.3 Worker Lifecycle (Both Stage Types)

```
1. Pull Docker image from ECR (digest-pinned version)
2. Enforce IMDSv2 (confirm metadata endpoint requires session token)
3. Poll SQS queue (long polling, 20-second wait)
4. Validate srr_id format against regex
5. Atomic DynamoDB claim:
   - Conditional write: status QUEUED → IN_PROGRESS (condition: status = "QUEUED")
   - If ConditionCheckFailedException → another worker claimed it; discard message; poll again
6. Start SQS heartbeat renewal process (background; extends visibility every 30 min)
7. Execute stage script (§8.1 or §8.2)
8. On success: write results to S3, update DynamoDB to SUCCESS, delete SQS message, stop heartbeat
9. On failure: update DynamoDB with error details; let message return to queue (heartbeat stop)
10. Mandatory cleanup: rm -rf /mnt/scratch/${SRR_ID}/ (verify EBS usage drops via CloudWatch)
11. Poll again (next sample)
```

### 7.4 SQS Heartbeat Renewal

```bash
# Background heartbeat process — started before stage script, killed after
heartbeat() {
    while kill -0 $MAIN_PID 2>/dev/null; do
        aws sqs change-message-visibility \
            --queue-url "$QUEUE_URL" \
            --receipt-handle "$RECEIPT_HANDLE" \
            --visibility-timeout 43200  # extend to 12 hours
        sleep 1800  # renew every 30 minutes
    done
}
heartbeat &
HEARTBEAT_PID=$!
# ... run main processing ...
kill $HEARTBEAT_PID 2>/dev/null
```

### 7.5 AutoScaling Configuration

**Download AutoScaling Group:**
- Min: 0, Max: 50, Desired: 20
- Scaling policy: target tracking on `ApproximateNumberOfMessagesVisible > 5 per instance`
- Launch template: `associate_public_ip_address = false`, `http_tokens = required`
- Instance types: c7a.2xlarge (primary), c6a.2xlarge (fallback)
- Subnet: `us-east-1a` private subnet only

**Alignment AutoScaling Group:**
- Min: 0, Max: 100, Desired: 50
- Scaling policy: same SQS-based target tracking on align-queue
- Launch template: same security settings
- Mixed instances: r7a.2xlarge (primary), r6a.2xlarge + r7i.2xlarge (fallback)
- Subnet: `us-east-1a` private subnet only (same AZ as EFS)

**Scale-in**: Terminate instances that received no SQS message in 10 minutes after completing their current job.

### 7.6 Spot Interruption Handling

Workers poll the EC2 metadata endpoint every 10 seconds:

```bash
check_interruption() {
    STATUS=$(curl -sf -H "X-aws-ec2-metadata-token: $TOKEN" \
        http://169.254.169.254/latest/meta-data/spot/interruption-notice 2>/dev/null)
    if [ ! -z "$STATUS" ]; then
        echo "SPOT_INTERRUPTION: $STATUS" | aws logs put-log-events ...
        # Stop heartbeat → SQS visibility expires → message re-delivered to another worker
        kill $HEARTBEAT_PID 2>/dev/null
        # Update DynamoDB: INTERRUPTED (with timestamp)
        update_dynamo_status "$SRR_ID" "INTERRUPTED"
        # Kill main process gracefully
        kill -TERM $MAIN_PID
        exit 0
    fi
}
```

After interruption, the SQS message becomes visible after the current visibility window expires (max 12h; in practice, the heartbeat stops so the most recent extended window applies — up to 30 minutes of wait before retry). DynamoDB `INTERRUPTED` status allows the next worker to claim and restart the sample.

### 7.7 DESeq2 Normalization Trigger

A Lambda function polls DynamoDB every 10 minutes for tissues meeting the normalization threshold:

```python
def check_tissue_ready(tissue):
    # Count samples with status = "ALIGNED" and mapping_rate >= 60%
    count = dynamodb.query(
        TableName="atlas-tissues",
        Key={"tissue": tissue}
    )["Item"]["samples_aligned"]

    deadline_exceeded = (now() - tissue_created_at) > timedelta(hours=72)

    if count >= 50 and (count >= MIN_SAMPLES or deadline_exceeded):
        # Atomic trigger: exactly-once per tissue
        try:
            dynamodb.update_item(
                Key={"tissue": tissue},
                UpdateExpression="SET normalization_triggered = :true",
                ConditionExpression="attribute_not_exists(normalization_triggered)"
            )
            submit_batch_job(tissue)
        except ConditionCheckFailedException:
            pass  # Already triggered by another Lambda invocation
```

---

## 8. Detailed Stage Implementation

### 8.1 Stage 1: Download and Convert

```bash
#!/bin/bash
# atlas-download container entrypoint
# Receives: SRR_ID, TISSUE, SRA_S3_PATH from environment (from SQS message)
set -euo pipefail

SRR_ID=$(validate_srr_id "$SRR_ID")  # Validate regex; exit 1 if invalid
SCRATCH=/mnt/scratch/${SRR_ID}
mkdir -p ${SCRATCH}/tmp

echo "[$(date -u)] Stage1 START srr_id=${SRR_ID} tissue=${TISSUE}"

# Download SRA file via S3-direct (requires ~/.ncbi/user-settings.mkfg with S3 config)
prefetch \
    --output-directory ${SCRATCH} \
    --max-size 35g \
    --progress \
    ${SRR_ID}

if [ $? -ne 0 ]; then
    update_dynamo_status "${SRR_ID}" "DOWNLOAD_FAILED" "prefetch_error"
    exit 1
fi

# Convert to paired FASTQ (multi-threaded)
fasterq-dump \
    --outdir ${SCRATCH} \
    --temp ${SCRATCH}/tmp \
    --threads 8 \
    --split-files \
    --skip-technical \
    ${SCRATCH}/${SRR_ID}/${SRR_ID}.sra

# Remove SRA file immediately to free EBS
rm -rf ${SCRATCH}/${SRR_ID}/
rm -rf ${SCRATCH}/tmp/

# Validate read count: reject shallow samples early
READ_COUNT=$(( $(wc -l < ${SCRATCH}/${SRR_ID}_1.fastq) / 4 ))
if [ ${READ_COUNT} -lt 5000000 ]; then
    echo "Insufficient reads: ${READ_COUNT} < 5,000,000"
    update_dynamo_status "${SRR_ID}" "INSUFFICIENT_READS" "reads=${READ_COUNT}"
    rm -rf ${SCRATCH}/
    exit 0  # Not a transient error; do not retry
fi

# Upload FASTQ to S3 staging (7-day lifecycle policy applied at bucket level)
aws s3 cp ${SCRATCH}/${SRR_ID}_1.fastq \
    s3://atlas-staging/fastq/${SRR_ID}/${SRR_ID}_1.fastq \
    --sse aws:kms
aws s3 cp ${SCRATCH}/${SRR_ID}_2.fastq \
    s3://atlas-staging/fastq/${SRR_ID}/${SRR_ID}_2.fastq \
    --sse aws:kms

# Update DynamoDB and enqueue for alignment
update_dynamo_status "${SRR_ID}" "DOWNLOAD_DONE" \
    "reads=${READ_COUNT} fastq_s3=s3://atlas-staging/fastq/${SRR_ID}/"
aws sqs send-message \
    --queue-url "${ALIGN_QUEUE_URL}" \
    --message-body "{\"srr_id\":\"${SRR_ID}\",\"tissue\":\"${TISSUE}\",\"attempt\":1}"

# Cleanup local scratch
rm -rf ${SCRATCH}/
echo "[$(date -u)] Stage1 DONE srr_id=${SRR_ID}"
```

### 8.2 Stage 2: STAR Alignment with Early Stopping

```bash
#!/bin/bash
# atlas-align container entrypoint
set -euo pipefail

SRR_ID=$(validate_srr_id "$SRR_ID")
TISSUE="$TISSUE"
SCRATCH=/mnt/scratch/${SRR_ID}
INDEX=/star-index  # EFS read-only mount
OUT_DIR=${SCRATCH}/star_out
FASTQ_DIR=${SCRATCH}/fastq
STAR_COUNT_COLUMN=${STAR_COUNT_COLUMN:-2}  # From SSM; 2=unstranded, 3=fwd, 4=rev

mkdir -p ${OUT_DIR} ${FASTQ_DIR}

# Download FASTQ from S3 staging
aws s3 cp s3://atlas-staging/fastq/${SRR_ID}/${SRR_ID}_1.fastq ${FASTQ_DIR}/
aws s3 cp s3://atlas-staging/fastq/${SRR_ID}/${SRR_ID}_2.fastq ${FASTQ_DIR}/

# Verify EFS index is accessible and checksums match
if ! sha256sum -c ${INDEX}/SHA256SUMS --quiet 2>/dev/null; then
    echo "EFS index checksum failure — aborting"
    update_dynamo_status "${SRR_ID}" "ALIGN_FAILED" "index_checksum_error"
    exit 1
fi

# Launch STAR in background
# NOTE: --outSAMtype None eliminates BAM output (saves 30-60 GB disk and BAM sort RAM)
# NOTE: No --solo* flags — this is BULK RNA-seq, not single-cell
# NOTE: --quantMode GeneCounts requires the index to have been built with --sjdbGTFfile
STAR \
    --runThreadN 8 \
    --genomeDir ${INDEX} \
    --readFilesIn ${FASTQ_DIR}/${SRR_ID}_1.fastq ${FASTQ_DIR}/${SRR_ID}_2.fastq \
    --outSAMtype None \
    --quantMode GeneCounts \
    --outFileNamePrefix ${OUT_DIR}/${SRR_ID}_ \
    --outTmpDir ${SCRATCH}/star_tmp \
    --outFilterType BySJout \
    --alignSJoverhangMin 8 \
    --alignSJDBoverhangMin 1 \
    --outFilterMismatchNmax 999 \
    --outFilterMismatchNoverReadLmax 0.04 \
    --alignIntronMin 20 \
    --alignIntronMax 1000000 \
    --alignMatesGapMax 1000000 \
    --runRNGseed 42 &

STAR_PID=$!
EARLY_STOP=false

# Early stopping monitor: check mapping rate after 10% of reads
PROGRESS_LOG="${OUT_DIR}/${SRR_ID}_Log.progress.out"
while kill -0 $STAR_PID 2>/dev/null; do
    sleep 30
    if [ -f "$PROGRESS_LOG" ]; then
        PCT_DONE=$(grep "% of reads processed" "$PROGRESS_LOG" 2>/dev/null | \
                   tail -1 | awk '{print $1}' | tr -d '%')
        MAP_RATE=$(grep "Mapped" "$PROGRESS_LOG" 2>/dev/null | \
                   tail -1 | awk '{print $NF}' | tr -d '%')
        if [ -n "$PCT_DONE" ] && [ -n "$MAP_RATE" ]; then
            if (( $(echo "$PCT_DONE >= 10" | bc -l) )); then
                if (( $(echo "$MAP_RATE < 30" | bc -l) )); then
                    echo "Early stopping: ${SRR_ID} mapping_rate=${MAP_RATE}%"
                    kill $STAR_PID
                    EARLY_STOP=true
                    break
                fi
            fi
        fi
    fi
done

wait $STAR_PID
STAR_EXIT=$?

if [ "$EARLY_STOP" = "true" ]; then
    update_dynamo_status "${SRR_ID}" "LOW_QUALITY" "mapping_rate=${MAP_RATE}"
else
    # Parse final mapping rate from column specified by STAR_COUNT_COLUMN parameter
    FINAL_MAP=$(grep "Uniquely mapped reads %" \
        "${OUT_DIR}/${SRR_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')
    TOTAL_READS=$(grep "Number of input reads" \
        "${OUT_DIR}/${SRR_ID}_Log.final.out" | awk '{print $NF}')

    # Extract the correct count column (2=unstranded, 3=fwd-stranded, 4=rev-stranded)
    awk -v col=$((STAR_COUNT_COLUMN + 1)) \
        'NR>4 {print $1"\t"$col}' \
        "${OUT_DIR}/${SRR_ID}_ReadsPerGene.out.tab" \
        > "${OUT_DIR}/${SRR_ID}_counts_selected.tab"

    if (( $(echo "$FINAL_MAP >= 30" | bc -l) )); then
        aws s3 cp "${OUT_DIR}/${SRR_ID}_counts_selected.tab" \
            s3://atlas-results/GRCh38_r111/counts/${TISSUE}/${SRR_ID}_counts.tab \
            --sse aws:kms
        update_dynamo_status "${SRR_ID}" "ALIGNED" \
            "mapping_rate=${FINAL_MAP} total_reads=${TOTAL_READS}"
    else
        update_dynamo_status "${SRR_ID}" "LOW_QUALITY" \
            "mapping_rate=${FINAL_MAP} total_reads=${TOTAL_READS}"
    fi

    # Always upload alignment log for diagnostics
    aws s3 cp "${OUT_DIR}/${SRR_ID}_Log.final.out" \
        s3://atlas-logs/GRCh38_r111/${SRR_ID}_Log.final.out \
        --sse aws:kms
fi

# MANDATORY cleanup — scrubs human FASTQ/alignment data from EBS
rm -rf ${SCRATCH}/
```

> **Column selection note**: `STAR_COUNT_COLUMN` is loaded from SSM Parameter Store at worker startup. Default is `2` (unstranded). Verify the correct column for your library mix before the full run by checking that column totals across 10 test samples are substantially higher in one column than the others.

### 8.3 Stage 3: DESeq2 Per-Tissue Normalization

```r
#!/usr/bin/env Rscript
# atlas-deseq2 container entrypoint
# Environment: TISSUE_NAME, COUNTS_DIR, GENOME_RELEASE, STAR_COUNT_COLUMN

library(DESeq2)
library(dplyr)

tissue       <- Sys.getenv("TISSUE_NAME",       stop("TISSUE_NAME required"))
counts_dir   <- Sys.getenv("COUNTS_DIR",        stop("COUNTS_DIR required"))
genome_rel   <- Sys.getenv("GENOME_RELEASE",    "111")
count_col    <- as.integer(Sys.getenv("STAR_COUNT_COLUMN", "2"))

message(sprintf("Normalizing tissue='%s', genome_release=%s, count_column=%d",
                tissue, genome_rel, count_col))

# Load count files (already filtered to accepted samples via sample_manifest.tsv)
manifest_file <- file.path(counts_dir, "sample_manifest.tsv")
if (!file.exists(manifest_file)) stop("sample_manifest.tsv not found")
manifest <- read.table(manifest_file, header = TRUE, sep = "\t", stringsAsFactors = FALSE)

count_files  <- file.path(counts_dir, paste0(manifest$srr_id, "_counts.tab"))
sample_ids   <- manifest$srr_id

# Validate all files exist
missing <- count_files[!file.exists(count_files)]
if (length(missing) > 0) stop(paste("Missing count files:", paste(missing, collapse=", ")))

read_counts <- function(f) {
    d <- read.table(f, header = FALSE, sep = "\t", stringsAsFactors = FALSE)
    # File already has gene_id and selected count column extracted by align stage
    setNames(d[, 1:2], c("gene_id", "count"))
}

count_list   <- lapply(count_files, read_counts)
names(count_list) <- sample_ids

# Merge all count tables on gene_id
count_matrix <- Reduce(function(a, b) merge(a, b, by = "gene_id", all = TRUE), count_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix <- count_matrix[, -1]
count_matrix[is.na(count_matrix)] <- 0

# Validate minimum sample count
if (ncol(count_matrix) < 3) {
    stop(sprintf("Insufficient samples for normalization: %d (minimum 3)", ncol(count_matrix)))
}

col_data <- data.frame(
    sample = sample_ids,
    mapping_rate = manifest$mapping_rate,
    total_reads = manifest$total_reads,
    row.names = sample_ids
)

dds <- DESeqDataSetFromMatrix(
    countData = as.matrix(count_matrix),
    colData   = col_data,
    design    = ~ 1  # No covariate model; normalization only
)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Write output with metadata header
out_file <- file.path(counts_dir, paste0("normalized_counts_", tissue, ".tsv"))
header_lines <- c(
    sprintf("# Transcriptomics Atlas — Normalized Gene Counts"),
    sprintf("# Tissue: %s", tissue),
    sprintf("# Genome: GRCh38, Ensembl Release %s", genome_rel),
    sprintf("# GTF: Homo_sapiens.GRCh38.%s.gtf", genome_rel),
    sprintf("# STAR: 2.7.10b, quantMode: GeneCounts, count_column: %d", count_col),
    sprintf("# Normalization: DESeq2 estimateSizeFactors, design: ~1"),
    sprintf("# Samples: %d, Genes: %d", ncol(normalized_counts), nrow(normalized_counts)),
    sprintf("# Generated: %s", format(Sys.time(), "%Y-%m-%dT%H:%M:%SZ", tz = "UTC"))
)
writeLines(header_lines, out_file)
write.table(normalized_counts, file = out_file, sep = "\t",
            quote = FALSE, col.names = NA, append = TRUE)

message(sprintf("Normalization complete: %d samples, %d genes",
                ncol(normalized_counts), nrow(normalized_counts)))
```

**Scientific validation check** (run by DESeq2 container before uploading results):

```r
# Tissue-specific marker gene sanity checks
validate_tissue_markers <- function(tissue, normalized_counts) {
    markers <- list(
        "liver tissues"  = c("ALB", "APOB", "CYP3A4"),
        "heart muscle"   = c("MYH7", "TNNT2", "ACTC1"),
        "kidney cells"   = c("UMOD", "SLC12A1", "AQP2")
    )
    if (!tissue %in% names(markers)) return(invisible(NULL))
    gene_names <- rownames(normalized_counts)
    for (marker in markers[[tissue]]) {
        idx <- grep(marker, gene_names, ignore.case = TRUE)
        if (length(idx) == 0) {
            warning(sprintf("Marker gene %s not found in output", marker))
            next
        }
        median_expr <- median(normalized_counts[idx[1], ])
        if (median_expr < 10) {
            warning(sprintf("Low expression for tissue marker %s: median=%.2f",
                            marker, median_expr))
        }
    }
}
validate_tissue_markers(tissue, normalized_counts)
```

---

## 9. STAR Genome Index: Build and Distribution

### 9.1 Index Generation (One-Time, Pre-Pipeline)

Run on a dedicated r6a.8xlarge (256 GB RAM, 32 vCPU) — not used for production alignment:

```bash
#!/bin/bash
# One-time index build — run BEFORE any pipeline infrastructure is provisioned
INDEX_DIR=/data/star-index-GRCh38-r111
REF_FASTA=/data/ref/Homo_sapiens.GRCh38.dna.toplevel.fa  # Ensembl Release 111
GTF=/data/ref/Homo_sapiens.GRCh38.111.gtf

mkdir -p ${INDEX_DIR}

# Verify reference downloads against published Ensembl checksums (HTTPS)
sha256sum -c Homo_sapiens.GRCh38.dna.toplevel.fa.sha256 || exit 1
sha256sum -c Homo_sapiens.GRCh38.111.gtf.sha256 || exit 1

# Build index — MUST include --sjdbGTFfile for --quantMode GeneCounts to work
STAR \
    --runMode genomeGenerate \
    --runThreadN 32 \
    --genomeDir ${INDEX_DIR} \
    --genomeFastaFiles ${REF_FASTA} \
    --sjdbGTFfile ${GTF} \              # REQUIRED: without this, gene counts are empty
    --limitGenomeGenerateRAM 200000000000

# Record checksums for integrity verification by workers
sha256sum ${INDEX_DIR}/* > ${INDEX_DIR}/SHA256SUMS

# Upload to S3 (SSE-KMS) as canonical backup
aws s3 sync ${INDEX_DIR}/ s3://atlas-reference/GRCh38_r111/star-index/ \
    --sse aws:kms

echo "Index build complete. Size: $(du -sh ${INDEX_DIR})"
# Expected: ~29.5 GB
```

**STAR version note**: The index is specific to the STAR binary version (2.7.10b). Loading this index into STAR 2.7.11a or later may produce errors or silently degraded alignment. The STAR version in `atlas-align:v1` must match the version used to build the index. Both must be bumped together if either is updated.

### 9.2 EFS Distribution to Workers

**EFS configuration** (Terraform):
```hcl
resource "aws_efs_file_system" "star_index" {
  creation_token   = "atlas-star-index-GRCh38-r111"
  performance_mode = "generalPurpose"
  throughput_mode  = "bursting"   # Adequate for staggered worker startup
  encrypted        = true
  kms_key_id       = aws_kms_key.efs.arn

  tags = { Name = "atlas-star-index", GenomeRelease = "GRCh38_r111" }
}

# ONE ZONE ONLY — must match worker subnet AZ
resource "aws_efs_mount_target" "star_index_1a" {
  file_system_id  = aws_efs_file_system.star_index.id
  subnet_id       = aws_subnet.private_1a.id   # us-east-1a ONLY
  security_groups = [aws_security_group.efs.id]
}
```

**EFS security group** (`sg-efs`):
- Inbound: TCP 2049 from `sg-align-workers` only
- Outbound: None

**Worker EFS mount** (in container startup / EC2 user-data):
```bash
# Mount EFS One Zone — workers pinned to same AZ as mount target
mkdir -p /star-index
mount -t nfs4 -o nfsvers=4.1,rsize=1048576,wsize=1048576,ro,hard,timeo=600 \
    ${EFS_DNS}:/ /star-index

# Verify index integrity after mount
cd /star-index && sha256sum -c SHA256SUMS --quiet || {
    echo "EFS index checksum failure"
    exit 1
}
```

**EFS One Zone vs. Provisioned Throughput**: At 50 concurrent workers each loading 29.5 GB at EFS burst rate (~100–300 MB/s aggregate), initial loading takes 5–15 minutes per worker. To avoid thundering-herd, stagger worker launches (10 workers/5-minute batch). After the first sample, the EFS content is in worker page cache — subsequent STAR invocations on the same instance do not re-load from EFS. **Keep workers alive for multiple samples** to amortize index loading cost.

**S3 as canonical backup**: The index is immutably stored in `s3://atlas-reference/GRCh38_r111/star-index/` with versioning enabled. If the EFS volume is ever rebuilt, the canonical index is restored from S3 and checksums re-verified.

---

## 10. Quality Filtering

### 10.1 Pre-Alignment: Metadata Filtering (SRA Query)

Applied during SRA ID selection by the coordinator:
- **Organism**: Homo sapiens
- **Platform**: ILLUMINA
- **Library layout**: PAIRED
- **Library strategy**: RNA-Seq (explicitly exclude WGS, WXS, AMPLICON, ATAC-seq, ChIP-seq)
- **File size**: 200 MB–30 GB compressed
- Record for each SRA ID: `INSTRUMENT_MODEL`, `LIBRARY_SELECTION`, `READ_LENGTH` from SRA metadata — stored in DynamoDB `atlas-samples` table as provenance

### 10.2 Post-Download: Read Count Validation

After `fasterq-dump`, before uploading FASTQ to S3:
- **Minimum reads**: ≥5 million read pairs (reads in `_1.fastq`)
- Status if failed: `INSUFFICIENT_READS` (terminal — no retry; not a transient error)

### 10.3 During Alignment: Early Stopping

- **Checkpoint**: After STAR processes ≥10% of total reads
- **Threshold**: Mapping rate <30% → SIGTERM sent to STAR
- **Effect**: Saves ~23% of total STAR compute; rejects non-human and single-cell contamination
- **Status**: `LOW_QUALITY` in DynamoDB; SQS message deleted (not retried)
- All thresholds stored in SSM Parameter Store (`/atlas/early_stop_threshold`, `/atlas/early_stop_checkpoint`) — not hardcoded

**Tissue-specific calibration note**: Lymphocytes and lymphoid tissue may legitimately map at 50–70% due to V(D)J recombination. The 30% threshold is conservative enough to retain these. If a tissue shows unexpectedly high `LOW_QUALITY` rates (>40% of samples), investigate the per-tissue mapping rate distribution before concluding the data is poor.

### 10.4 Post-Alignment: Final Quality Check

Applied to `Log.final.out` before uploading counts to S3:

| Filter | Threshold | Applied in |
|---|---|---|
| Uniquely mapped reads % | ≥ 30% | Alignment worker (§8.2) |
| Total input reads | ≥ 5M | Download worker (§8.1) |
| Multi-mapper rate | ≤ 50% | DESeq2 trigger Lambda (sample manifest construction) |

The DESeq2 trigger Lambda further filters to samples with ≥60% unique mapping rate when constructing the `sample_manifest.tsv` for normalization. The lower 30% threshold at the alignment stage retains borderline samples in DynamoDB for operator review; the stricter 60% threshold is applied at normalization time.

### 10.5 Per-Tissue Sample Count

- **Minimum for normalization**: 50 samples (terminal skip if not reached)
- **Target**: 100–200 per tissue
- **Maximum queue**: 400 SRA IDs per tissue
- Once 200 successful samples are confirmed via DynamoDB GSI query, workers skip remaining messages for that tissue (checked at message receipt, before any processing)

---

## 11. Error Handling

### 11.1 Download Failures

| Failure | DynamoDB Status | SQS Action |
|---|---|---|
| `prefetch` network timeout | `DOWNLOAD_FAILED` | Let message reappear (max 3 attempts → DLQ) |
| SRA file not found (invalid ID) | `DOWNLOAD_FAILED_INVALID` | Delete message; no retry |
| Insufficient reads after conversion | `INSUFFICIENT_READS` | Delete message; no retry (data property) |
| Spot interruption during download | `INTERRUPTED` | Heartbeat stops; message reappears on next visibility window |
| Disk full | `DOWNLOAD_FAILED_DISK` | CloudWatch alarm; instance self-terminates; message reappears |

### 11.2 Alignment Failures

| Failure | DynamoDB Status | SQS Action |
|---|---|---|
| Early stopping (mapping rate <30%) | `LOW_QUALITY` | Delete message; no retry |
| STAR crash (non-zero exit) | `ALIGN_FAILED` | Retry up to 2× before DLQ |
| EFS checksum failure | `ALIGN_FAILED_INDEX` | CloudWatch alarm; instance terminates; DLQ after 3 attempts |
| FASTQ not found in S3 (deleted by lifecycle) | `NEEDS_REDOWNLOAD` | Re-enqueue to download-queue |
| Spot interruption | `INTERRUPTED` | Heartbeat stops; message reappears |

### 11.3 DynamoDB Race Condition Prevention

```python
# Atomic claim — only one worker can claim a sample
try:
    dynamodb.update_item(
        TableName="atlas-samples",
        Key={"srr_id": srr_id},
        UpdateExpression="SET #status = :in_progress, instance_id = :iid, start_time = :ts",
        ConditionExpression="#status = :queued",
        ExpressionAttributeNames={"#status": "status"},
        ExpressionAttributeValues={
            ":in_progress": "IN_PROGRESS",
            ":queued": "QUEUED",
            ":iid": instance_id,
            ":ts": utcnow()
        }
    )
except ConditionalCheckFailedException:
    # Another worker claimed this sample; discard SQS message and poll again
    sqs.delete_message(QueueUrl=queue_url, ReceiptHandle=receipt_handle)
    return
```

### 11.4 Stale `IN_PROGRESS` Records

If a worker crashes without updating DynamoDB (OS panic, power loss), the record remains `IN_PROGRESS` indefinitely. A background Lambda (runs every 30 minutes) identifies records where `status = IN_PROGRESS` and `start_time` is >120 minutes ago with no heartbeat update, and resets them to `QUEUED` for retry.

### 11.5 Dead-Letter Queue Monitoring

DLQ for each stage triggers a CloudWatch alarm when depth > 5. DLQ messages are inspected manually; root cause is classified (data error, transient infrastructure, code bug) and either re-queued or permanently excluded.

**Separately monitor biological failures in DynamoDB** (not visible in DLQ): count of `status IN (LOW_QUALITY, INSUFFICIENT_READS, ALIGN_FAILED)` per tissue. Alert if any tissue has >40% of queued samples in a failed state.

---

## 12. Data Flow and Storage Lifecycle

### 12.1 S3 Bucket Structure

```
s3://atlas-reference/                        (private, versioned, SSE-KMS, Object Lock)
    GRCh38_r111/
        genome/
            Homo_sapiens.GRCh38.dna.toplevel.fa
            Homo_sapiens.GRCh38.111.gtf
            SHA256SUMS
        star-index/
            <index files>
            SHA256SUMS

s3://atlas-staging/                          (private, SSE-KMS, lifecycle: delete after 7 days)
    fastq/{srr_id}/{srr_id}_1.fastq
    fastq/{srr_id}/{srr_id}_2.fastq

s3://atlas-results/                          (private, versioned, SSE-KMS)
    GRCh38_r111/
        counts/{tissue}/{srr_id}_counts.tab
        normalized/{tissue}/
            normalized_counts_{tissue}.tsv   # Includes metadata header (see §8.3)
            sample_manifest_{tissue}.tsv     # Provenance: srr_id, mapping_rate, lib_prep, instrument

s3://atlas-logs/                             (private, SSE-KMS, lifecycle: expire after 90 days)
    GRCh38_r111/
        {srr_id}_Log.final.out
        {srr_id}_pipeline.log
    deseq2/{tissue}/
        deseq2_{tissue}.log

s3://atlas-audit/                            (private, SSE-KMS, Object Lock governance 90d, MFA delete)
    CloudTrail/
    VPCFlowLogs/
```

**All buckets**: Block Public Access enabled on all four settings. Bucket policies deny `s3:*` unless `aws:SecureTransport = true` (enforces TLS). No cross-account access.

**S3 path versioning**: Results stored under `GRCh38_r111/` path prefix, enabling future genome releases to coexist without overwriting existing atlas data. All normalized count files include the genome release in their metadata header (see §8.3).

### 12.2 Temporary Storage Lifecycle (Per Worker, EBS)

```
Start of sample:
/mnt/scratch/{srr_id}/
    {srr_id}.sra                 (~2.5 GB avg, up to 30 GB) → deleted after fasterq-dump
    tmp/                          (fasterq-dump internal temp, ~1× FASTQ output)
    {srr_id}_1.fastq              (~7.5× SRA size avg, up to 17× outlier)
    {srr_id}_2.fastq

After FASTQ upload to S3:
    (all local FASTQ files deleted → EBS restored to ~5 GB usage)

During alignment (if restarted from S3 FASTQ):
    fastq/                        (re-downloaded FASTQ from S3 staging)
    star_out/                     (Log.final.out, ReadsPerGene.out.tab, Log.progress.out)
    star_tmp/                     (STAR internal temp during run)

After alignment:
    ReadsPerGene.out.tab          → uploaded to S3 (SSE-KMS), then deleted
    Log.final.out                 → uploaded to S3 (SSE-KMS), then deleted
    All remaining scratch         → rm -rf /mnt/scratch/{srr_id}/

End of sample:
    EBS usage returns to ~5 GB (OS + tools)
```

CloudWatch alarm fires if `/mnt/scratch` usage does not drop below 50 GB within 120 minutes of job completion (possible data leak indicator).

### 12.3 DynamoDB Schema

**Table: `atlas-samples`** (partition key: `srr_id`)

| Attribute | Type | Description |
|---|---|---|
| `srr_id` (PK) | String | SRA accession number |
| `tissue` | String | Tissue type label |
| `status` | String | `QUEUED`, `IN_PROGRESS`, `DOWNLOAD_DONE`, `ALIGNED`, `LOW_QUALITY`, `INSUFFICIENT_READS`, `DOWNLOAD_FAILED`, `ALIGN_FAILED`, `INTERRUPTED`, `NEEDS_REDOWNLOAD` |
| `mapping_rate` | Number | Final or early-stopping mapping rate (%) |
| `total_reads` | Number | Total read count from STAR `Log.final.out` |
| `instance_id` | String | EC2 instance ID that processed this sample |
| `start_time` | String | ISO 8601 UTC |
| `end_time` | String | ISO 8601 UTC |
| `star_runtime_sec` | Number | STAR wall-clock time |
| `file_size_bytes` | Number | SRA file size |
| `lib_prep_protocol` | String | SRA metadata `LIBRARY_SELECTION` |
| `instrument_model` | String | SRA metadata `INSTRUMENT_MODEL` |
| `read_length` | Number | Sequencing read length (bp) |
| `counts_s3_path` | String | S3 path to `_counts.tab` if ALIGNED |
| `error_message` | String | Error detail if failed |

GSI on `(tissue, status)` for per-tissue success counting.

**Table: `atlas-tissues`** (partition key: `tissue`)

| Attribute | Type | Description |
|---|---|---|
| `tissue` (PK) | String | Tissue type label |
| `total_queued` | Number | Total SRA IDs queued for this tissue |
| `samples_aligned` | Number | Count with `status = ALIGNED` and mapping rate ≥ 60% |
| `samples_failed` | Number | Count with any failed status |
| `normalization_triggered` | Boolean | Prevents duplicate DESeq2 job submission |
| `normalization_status` | String | `PENDING`, `RUNNING`, `COMPLETE`, `SKIPPED_INSUFFICIENT_SAMPLES`, `FAILED` |
| `result_s3_path` | String | S3 path to `normalized_counts.tsv` |
| `created_at` | String | ISO 8601; used for 72h deadline calculation |

Both tables: encrypted with AWS-managed KMS key, Point-in-Time Recovery (PITR) enabled, on-demand billing.

---

## 13. Infrastructure as Code (Terraform)

### 13.1 Stack Decomposition

Separate Terraform modules (or CloudFormation stacks) to allow independent teardown and redeployment:

```
atlas-network/          VPC, subnets (us-east-1a only), NAT gateway, VPC endpoints
atlas-storage/          S3 buckets, lifecycle policies, EFS, EBS defaults
atlas-data/             DynamoDB tables (atlas-samples, atlas-tissues), SQS queues + DLQs
atlas-iam/              IAM roles (worker, deseq2, coordinator, admin)
atlas-compute/          Launch templates, AutoScaling groups, AMI reference
atlas-containers/       ECR repositories, image build pipeline
atlas-monitoring/       CloudWatch dashboards, alarms, log groups, CloudTrail, VPC flow logs
atlas-batch/            AWS Batch compute environment + job queue for DESeq2
```

### 13.2 Key Terraform Enforcement Points

```hcl
# AZ pinning — CRITICAL for EFS One Zone cost control
resource "aws_autoscaling_group" "align_workers" {
  availability_zones  = ["us-east-1a"]  # Explicit; do NOT use multi-AZ
  vpc_zone_identifier = [aws_subnet.private_1a.id]  # Only 1a subnet
  ...
}

# Worker launch template — security enforcement
resource "aws_launch_template" "align_worker" {
  metadata_options {
    http_tokens                 = "required"  # IMDSv2 mandatory
    http_put_response_hop_limit = 1           # Blocks container SSRF
    http_endpoint               = "enabled"
  }
  instance_market_options {
    market_type = "spot"
    spot_options {
      instance_interruption_behavior = "terminate"
    }
  }
  network_interfaces {
    associate_public_ip_address = false       # No public IPs
    security_groups             = [aws_security_group.align_workers.id]
  }
  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = 700             # See §6.2; not 550
      volume_type           = "gp3"
      throughput            = 500
      iops                  = 3000
      encrypted             = true
      kms_key_id            = aws_kms_key.ebs.arn
      delete_on_termination = true
    }
  }
}

# S3 bucket — security baseline
resource "aws_s3_bucket_public_access_block" "all_buckets" {
  for_each = toset([
    aws_s3_bucket.reference.id,
    aws_s3_bucket.staging.id,
    aws_s3_bucket.results.id,
    aws_s3_bucket.logs.id,
    aws_s3_bucket.audit.id,
  ])
  bucket                  = each.value
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
```

**Remote state** (required — do not use local state):
```hcl
terraform {
  backend "s3" {
    bucket         = "atlas-terraform-state"
    key            = "star-pipeline/terraform.tfstate"
    region         = "us-east-1"
    dynamodb_table = "atlas-terraform-lock"
    encrypt        = true
  }
}
```

### 13.3 Docker Images

**`atlas-download:v1`** (base: `ubuntu:22.04`):
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget awscli
# SRA Toolkit 3.1.x — pinned version, SHA-256 verified
RUN wget https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.1.0/sratoolkit.3.1.0-ubuntu64.tar.gz \
    && echo "<SHA256> sratoolkit.3.1.0-ubuntu64.tar.gz" | sha256sum -c \
    && tar -xzf sratoolkit.3.1.0-ubuntu64.tar.gz -C /opt/
# Configure SRA Toolkit for S3-direct access (eliminates HTTPS download fallback)
RUN mkdir -p ~/.ncbi && cat > ~/.ncbi/user-settings.mkfg << 'EOF'
/repository/remote/main/AWS/access = "enabled"
/repository/remote/main/AWS/root = "s3://sra-pub-run-odp"
EOF
COPY download_worker.sh /opt/pipeline/
ENTRYPOINT ["/opt/pipeline/download_worker.sh"]
```

**`atlas-align:v1`** (base: `ubuntu:22.04`):
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y bc awscli nfs-common
# STAR 2.7.10b — pinned version, SHA-256 verified
RUN wget https://github.com/alexdobin/STAR/releases/download/2.7.10b/STAR_2.7.10b.zip \
    && echo "<SHA256> STAR_2.7.10b.zip" | sha256sum -c \
    && unzip STAR_2.7.10b.zip && mv STAR_2.7.10b/Linux_x86_64/STAR /usr/local/bin/
COPY align_worker.sh /opt/pipeline/
ENTRYPOINT ["/opt/pipeline/align_worker.sh"]
```

**`atlas-deseq2:v1`** (base: `rocker/r-ver:4.3.2`):
```dockerfile
FROM rocker/r-ver:4.3.2
RUN R -e "install.packages('BiocManager'); BiocManager::install('DESeq2', version='3.18')"
RUN R -e "install.packages(c('dplyr', 'readr'))"
RUN pip3 install awscli
COPY deseq2_normalize.R /opt/pipeline/
ENTRYPOINT ["Rscript", "/opt/pipeline/deseq2_normalize.R"]
```

All images pinned by ECR digest in launch templates. AMI rebuilds (for OS patches) do not require Docker image rebuilds — the two versioning dimensions are independent.

---

## 14. IAM Roles and Least-Privilege Access

### 14.1 Download Worker Role (`atlas-download-role`)

```json
{
  "Statement": [
    { "Sid": "SQSDownloadConsume",
      "Effect": "Allow",
      "Action": ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"],
      "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:atlas-download-queue" },
    { "Sid": "SQSAlignProduce",
      "Effect": "Allow",
      "Action": ["sqs:SendMessage"],
      "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:atlas-align-queue" },
    { "Sid": "S3WriteFASTQ",
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": "arn:aws:s3:::atlas-staging/fastq/*" },
    { "Sid": "DynamoDBSampleState",
      "Effect": "Allow",
      "Action": ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query"],
      "Resource": ["arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-samples",
                   "arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-samples/index/*"] },
    { "Sid": "SSMReadConfig",
      "Effect": "Allow",
      "Action": ["ssm:GetParameter", "ssm:GetParametersByPath"],
      "Resource": "arn:aws:ssm:us-east-1:ACCOUNT:parameter/atlas/*" },
    { "Sid": "CloudWatchLogs",
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents", "cloudwatch:PutMetricData"],
      "Resource": "*" }
  ]
}
```

### 14.2 Alignment Worker Role (`atlas-align-role`)

```json
{
  "Statement": [
    { "Sid": "SQSAlignConsume",
      "Effect": "Allow",
      "Action": ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"],
      "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:atlas-align-queue" },
    { "Sid": "S3ReadFASTQ",
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": "arn:aws:s3:::atlas-staging/fastq/*" },
    { "Sid": "S3ReadReference",
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": "arn:aws:s3:::atlas-reference/GRCh38_r111/*" },
    { "Sid": "S3WriteCounts",
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": ["arn:aws:s3:::atlas-results/GRCh38_r111/counts/*",
                   "arn:aws:s3:::atlas-logs/GRCh38_r111/*"] },
    { "Sid": "DynamoDBSampleAndTissue",
      "Effect": "Allow",
      "Action": ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query"],
      "Resource": [
        "arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-samples",
        "arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-samples/index/*",
        "arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-tissues"
      ] },
    { "Sid": "SSMReadConfig",
      "Effect": "Allow",
      "Action": ["ssm:GetParameter", "ssm:GetParametersByPath"],
      "Resource": "arn:aws:ssm:us-east-1:ACCOUNT:parameter/atlas/*" },
    { "Sid": "CloudWatchLogs",
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents", "cloudwatch:PutMetricData"],
      "Resource": "*" }
  ]
}
```

**What workers cannot do**: `s3:DeleteObject`, `iam:*`, `ec2:RunInstances`, `ec2:*`, `sqs:SendMessage` on download queue (no injection), `dynamodb:DeleteItem`.

### 14.3 DESeq2 Job Role (`atlas-deseq2-role`)

```json
{
  "Statement": [
    { "Sid": "S3ReadCounts",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:ListBucket"],
      "Resource": ["arn:aws:s3:::atlas-results", "arn:aws:s3:::atlas-results/GRCh38_r111/counts/*"] },
    { "Sid": "S3WriteResults",
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": "arn:aws:s3:::atlas-results/GRCh38_r111/normalized/*" },
    { "Sid": "DynamoDBUpdateTissue",
      "Effect": "Allow",
      "Action": ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:Query"],
      "Resource": ["arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-tissues",
                   "arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-samples/index/*"] },
    { "Sid": "CloudWatchLogs",
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "*" }
  ]
}
```

### 14.4 Pipeline Administrator Role

- MFA required; access via AWS IAM Identity Center
- Session duration: 8 hours
- Full access to all atlas S3 buckets, DynamoDB, SQS, EC2, AutoScaling
- All API calls logged by CloudTrail

### 14.5 No Long-Lived Credentials

Workers authenticate exclusively via EC2 instance profile (short-lived STS credentials, auto-rotated). No `~/.aws/credentials` files on any instance. No access keys in scripts, AMIs, environment variables, or SQS messages. Secrets Manager stores NCBI API key only if used; fetched at runtime via VPC endpoint.

---

## 15. Network Security

### 15.1 VPC Architecture

```
VPC: 10.0.0.0/16 (us-east-1)
    Private Subnet 1a: 10.0.1.0/24 (us-east-1a) — ALL compute (workers, EFS)
    Public Subnet 1a: 10.0.0.0/24 — NAT Gateway only

VPC Endpoints (Gateway — no data transfer cost):
    S3: routes S3 traffic within AWS backbone
    DynamoDB: same

VPC Endpoints (Interface — stays within VPC):
    SQS
    CloudWatch Logs
    Secrets Manager
    SSM (Systems Manager)
    ECR (for Docker image pulls)
```

### 15.2 Security Groups

**`sg-download-workers`**:
- Inbound: None
- Outbound: HTTPS 443 to VPC endpoints; TCP 443 to NAT (for NCBI API metadata calls)

**`sg-align-workers`**:
- Inbound: None
- Outbound: TCP 2049 to `sg-efs`; HTTPS 443 to VPC endpoints

**`sg-efs`**:
- Inbound: TCP 2049 from `sg-align-workers` only
- Outbound: None

### 15.3 Instance Access (No SSH)

Workers have no SSH port open and no key pairs. Interactive access only via **AWS Systems Manager Session Manager** (requires IAM `ssm:StartSession` with MFA-enforced policy). All SSM sessions logged to CloudWatch Logs and S3.

### 15.4 IMDSv2 Enforcement

All launch templates: `http_tokens = "required"`, `http_put_response_hop_limit = 1`. This blocks SSRF-based IMDS credential theft — a critical control given that workers process externally-sourced binary data (SRA files) through tools with complex parsers.

---

## 16. Monitoring and Observability

### 16.1 Custom CloudWatch Metrics (per worker, via EMF)

| Metric Name | Dimension | Description |
|---|---|---|
| `SamplesCompleted` | tissue | Cumulative successful alignments |
| `SamplesLowQuality` | tissue | Early-stopped or post-alignment low mapping rate |
| `MappingRate` | srr_id, tissue | Per-sample unique mapping rate (%) |
| `STARRuntimeSeconds` | srr_id | STAR wall-clock time per sample |
| `EBSUsageGB` | instance_id | Scratch disk usage (alarm trigger if <50 GB free) |
| `SpotInterruptions` | — | Count of 2-minute termination warnings received |
| `ScratchNotCleared` | instance_id | Alarm metric when scratch >50 GB 120 min after last job |

### 16.2 Operational Alarms

| Alarm | Threshold | Action |
|---|---|---|
| Download DLQ depth > 5 | Immediate | SNS notification |
| Align DLQ depth > 5 | Immediate | SNS notification |
| Average mapping rate < 40% (rolling 1h) | 2 consecutive periods | SNS — investigate tissue type |
| Any tissue with >40% failed samples | Per-tissue Lambda check | SNS |
| EBS available < 50 GB per instance | Immediate | Log warning; instance self-terminates |
| Scratch not cleared after 120 min post-job | Per-instance | SNS (data hygiene alert) |
| EFS throughput > 80% of burst limit | Sustained 30 min | Review worker staggering |
| Queue empty but success count < 6,500 | End-of-run check | SNS — pipeline ended early |

### 16.3 CloudTrail Configuration

- Enabled in all regions (prevents shadow activity)
- **S3 data event logging**: `s3:GetObject` and `s3:PutObject` on all atlas buckets
- Multi-region trail: records IAM, EC2, SQS, DynamoDB, KMS, EFS API calls
- **Log integrity validation** enabled (SHA-256 digest files)
- Stored in `s3://atlas-audit/CloudTrail/` with Object Lock (governance mode, 90-day retention)
- VPC Flow Logs stored in CloudWatch Logs (30-day retention)

---

## 17. Cost Estimation

All costs for AWS us-east-1. Spot prices are estimated at 60–70% discount; volatile ±30%.

### 17.1 Compute

| Component | Instance | Hours | Rate | Cost |
|---|---|---|---|---|
| Alignment workers | r7a.2xlarge Spot (70%/OD 30%) | ~5,438 node-hours | ~$0.07/h blended | **~$381** |
| Download workers | c7a.2xlarge Spot | ~1,813 node-hours | ~$0.04/h | **~$73** |
| DESeq2 (AWS Batch) | r7a.xlarge On-Demand | 20 × 0.5h | $0.14/h | **~$1** |
| Index build (one-time) | r6a.8xlarge On-Demand | 2h | $1.25/h | **~$3** |
| Coordinator | t3.micro | 1h | $0.01 | **< $1** |
| **Compute subtotal** | | | | **~$458** |

### 17.2 Storage

| Item | Size | Duration | Cost |
|---|---|---|---|
| EBS: align workers (700 GB × 50 avg × 22h) | 700 GB × 50 instances | 22h | ~$84 |
| EBS: download workers (300 GB × 20 avg × 22h) | 300 GB × 20 instances | 22h | ~$14 |
| S3: FASTQ staging (7-day lifecycle, peak ~2 TB) | Peak 2 TB | 1 month | ~$46 |
| S3: count files (7 GB) | 7 GB | Ongoing | ~$0.16/mo |
| S3: reference + index (50 GB) | 50 GB | Ongoing | ~$1.15/mo |
| S3: results + logs (8 GB) | 8 GB | Ongoing | ~$0.18/mo |
| EFS One Zone (29.5 GB × 1 month) | 29.5 GB | 1 month | ~$4.72 |
| **Storage subtotal** | | | **~$150** |

### 17.3 Data Transfer

| Item | Cost |
|---|---|
| NCBI SRA S3 downloads (same region, VPC endpoint) | $0 |
| EFS intra-AZ reads (workers pinned same AZ as EFS) | $0 |
| **Cross-AZ if AZ pinning fails** (29.5 GB × 7,250 × $0.01/GB) | **$2,138** |
| S3 uploads (results, via VPC endpoint) | ~$2 |
| NAT Gateway (NCBI API calls, ~1 GB) | ~$1 |
| **Transfer subtotal (with AZ pinning)** | **~$3** |

> **Warning**: Cross-AZ EFS/NFS traffic is the single highest financial risk in this architecture. The $2,138 figure would exceed total compute cost. AZ pinning (all workers to `us-east-1a` matching the EFS One Zone mount target) is mandatory and must be enforced in Terraform by restricting `vpc_zone_identifier` to the single 1a subnet.

### 17.4 Security and Operations Overhead

| Item | Cost |
|---|---|
| KMS key usage (~200,000 requests) | ~$2 |
| CloudTrail (management + S3 data events) | ~$5 |
| VPC interface endpoints (SQS, CloudWatch, Secrets Manager, SSM, ECR) × 22h | ~$5 |
| VPC Flow Logs storage (30-day) | ~$2 |
| CloudWatch Logs + Metrics | ~$10 |
| **Security/ops subtotal** | **~$24** |

### 17.5 Testing Budget (Tiered)

| Tier | Samples | Cost |
|---|---|---|
| Tier 1: Smoke test (5 samples, 1 tissue) | 5 | ~$5 |
| Tier 2: Per-stage validation (50 samples, 5 tissues) | 50 | ~$25 |
| Tier 3: Single-tissue scale (400 samples, 1 tissue) | 400 | ~$80 |
| **Testing subtotal** | | **~$110** |

### 17.6 Total Cost Summary

| Category | Cost |
|---|---|
| Compute | ~$458 |
| Storage | ~$150 |
| Data transfer (with AZ pinning) | ~$3 |
| Security and operations | ~$24 |
| Testing (3 tiers before production) | ~$110 |
| **Grand total** | **~$745** |
| Conservative range (spot price +30%) | **~$500–$800** |
| Cost per sample | **~$0.07–$0.11** |

**If AZ pinning is not enforced**: Add ~$2,138. Total becomes ~$2,638–$2,938.
**If BAM output is accidentally enabled** (not disabled with `--outSAMtype None`): Add $834/month ongoing S3 storage + risk of EBS overflow at 550 GB.

---

## 18. Testing Approach

Testing is mandatory before production. Each tier gates entry to the next. Run all tests in the same AWS environment (same VPC, same instance types, same S3 buckets with `/test/` prefix) to ensure environmental equivalence. **Do not use LocalStack as a substitute for AWS integration tests** — EFS and EC2 AutoScaling behavior cannot be replicated locally.

### 18.1 Tier 0: Script Correctness (Pre-AWS, No Cost)

**Before any AWS infrastructure is provisioned:**

- [ ] Run the STAR command (`--quantMode GeneCounts --outSAMtype None`) on a downloaded test FASTQ pair (1M reads) locally or on a spot instance. Confirm `ReadsPerGene.out.tab` contains gene-level counts (rows like `ENSG00000000003`, not just `N_unmapped`).
- [ ] Run the DESeq2 R script on a 5-sample synthetic count matrix. Confirm output has gene-level rows and sample columns.
- [ ] Validate the strandedness column: for a known-stranded liver sample, confirm column 3 or 4 total is 3–10× higher than the other. Set `STAR_COUNT_COLUMN` in SSM accordingly.
- [ ] Run `aws iam simulate-principal-policy` for the worker roles to confirm they cannot call `iam:CreateRole`, `s3:DeleteObject`, or `ec2:RunInstances`.
- [ ] Lint Terraform modules with `terraform validate` and `terraform plan` (dry-run against staging).

**Cost: $0**

### 18.2 Tier 1: Smoke Test (5 Samples, 1 Tissue)

**Goal**: End-to-end pipeline path with no configuration errors.

**Procedure**: Select 5 SRR IDs from liver tissues spanning the size range (200 MB, 1 GB, 5 GB, 15 GB, 29 GB). Run coordinator with `--tissue "liver tissues" --limit 5`. Use 2 download workers and 2 alignment workers.

**Acceptance criteria**:
- [ ] All 5 samples reach terminal status (ALIGNED or LOW_QUALITY) — no ALIGN_FAILED
- [ ] At least 4/5 samples reach ALIGNED (liver is well-characterized; expect ≥70% mapping)
- [ ] `ReadsPerGene.out.tab` contains gene-level rows (not just N_unmapped summary rows)
- [ ] DESeq2 produces normalized TSV with 5 sample columns and ~60,000 gene rows
- [ ] No SQS messages in either DLQ
- [ ] EBS cleanup confirmed: worker scratch directory empty after each sample
- [ ] CloudTrail shows no unexpected IAM or EC2 actions
- [ ] VPC Flow Logs show no unexpected outbound connections
- [ ] Total wall time < 3 hours; cost < $8

**Golden set validation** (add to this tier): Process one sample from a GTEx-published study (known SRR ID with published TPM values). Confirm correlation of STAR-counted, DESeq2-normalized values vs. GTEx published medians is r > 0.80 for the top 1,000 expressed genes.

**Cost: ~$5–$8**

### 18.3 Tier 2: Per-Stage Error Handling (50 Samples, 5 Tissues)

**Goal**: Validate error handling, quality filtering, retry behavior, and spot interruption recovery.

**Procedure**: 10 samples per tissue across adipose, liver, kidney, lymphocytes, heart muscle. Intentionally include ≥2 known-problematic SRR IDs (non-human organisms mislabeled in SRA metadata; expect early stopping). Enable spot interruptions by running with max_price near current spot price.

**Acceptance criteria**:
- [ ] Known-problematic samples trigger early stopping (STAR terminated at 10% reads checkpoint), classified as `LOW_QUALITY` in DynamoDB — not retried
- [ ] Spot interruption test: manually terminate 2 alignment workers mid-run. Confirm interrupted samples are re-claimed and re-processed by replacement workers within 35 minutes (30-min heartbeat window + scheduling latency)
- [ ] FASTQ deleted by 7-day lifecycle test: simulate by manually deleting a staging FASTQ mid-queue; confirm worker detects missing FASTQ, re-enqueues to download queue, and sample completes successfully
- [ ] DLQ remains empty for all non-injected failures
- [ ] DESeq2 produces output for all 5 tissues (with ≥8/10 samples per tissue)
- [ ] Strandedness column sanity check: liver samples show appropriate marker gene expression in top 100 genes

**Cost: ~$25**

### 18.4 Tier 3: Single-Tissue Scale Test (400 Samples, 1 Tissue)

**Goal**: Validate AutoScaling behavior, EFS throughput under load, and per-tissue completion at near-production scale.

**Procedure**: Full 400-sample candidate list for liver tissues. Monitor AutoScaling events, EFS throughput metrics (CloudWatch `ClientReadIOBytes`), SQS queue depth, spot interruption events.

**Acceptance criteria**:
- [ ] 100–200 samples reach ALIGNED status; 30% early-stopping rate expected from non-liver contamination
- [ ] AutoScaling correctly reaches ~20 instances and scales back in as queue drains
- [ ] EFS throughput < 80% of burst capacity sustained (check for thundering-herd at launch)
- [ ] Per-instance throughput: ≥6 samples/instance-day (validates multi-sample instance reuse)
- [ ] No cross-AZ data transfer charges in AWS Cost Explorer (verify AZ pinning works)
- [ ] DESeq2 outputs normalized matrix; marker genes ALB, APOB, CYP3A4 in top 1% expressed
- [ ] Cost < $100 (extrapolate to validate full-scale estimate)

**Cost: ~$80**

### 18.5 Tier 4: Full Production Run

Proceed only after Tier 3 passes all acceptance criteria.

```bash
# Populate all 20 tissue queues
python coordinator.py \
    --tissues-file tissues_list.txt \
    --limit 400 \
    --ncbi-api-key $(aws ssm get-parameter --name /atlas/ncbi_api_key --with-decryption --query Parameter.Value --output text)

# Apply full-scale infrastructure
terraform apply \
    -var="download_worker_max=50" \
    -var="align_worker_max=100" \
    -var="align_worker_desired=50"
```

**Expected wall-clock time**: ~22–28 hours for 7,250 samples at 50 alignment workers.
**Monitoring**: Check CloudWatch dashboard every 2 hours for first 12 hours. Key metrics: SQS queue depth trend (should decay monotonically), per-tissue ALIGNED count, DLQ depth (must remain 0), EFS throughput.

**Cost guardrails**: Set AWS Budget alerts at $200, $500, $800. If $500 threshold is hit before queue empties, investigate and pause (`terraform apply -var="align_worker_desired=0"`) before resuming.

---

## 19. Security Analysis

### 19.1 Threat Model

**Threat actors considered**:
- External attacker (no cloud credentials): phishing, supply chain compromise, exploit of pipeline tools
- Compromised worker instance: lateral movement, credential theft via IMDS, data exfiltration
- Insider threat: privilege escalation, data tampering, DynamoDB poisoning
- Accidental misconfiguration: public S3 bucket, cross-AZ placement, wrong STAR parameters

**Pipeline data sensitivity**: NCBI SRA data is publicly available. FASTQ intermediates contain human RNA sequences — not directly re-identifying, but should be treated with care. No PII is processed. The pipeline does not trigger HIPAA or GDPR obligations based on the publicly consented SRA data processed.

### 19.2 IMDSv2 and SSRF Risk

**Risk**: Without IMDSv2, any SSRF vulnerability in `fasterq-dump`, STAR, or pipeline scripts could exfiltrate IAM credentials from `http://169.254.169.254/`.

**Controls**:
- `http_tokens = "required"` in all launch templates: requires PUT request for session token before credential retrieval — cannot be exploited by simple curl-based SSRF
- `http_put_response_hop_limit = 1`: blocks container-to-host IMDS access even if a container escapes
- Least-privilege IAM: even if credentials are stolen, the attacker can only write to specific S3 prefixes and update DynamoDB — cannot launch instances, escalate privileges, or delete data

### 19.3 Malicious Input Data (SRA Files)

**Risk**: Maliciously crafted SRA or FASTQ files could trigger buffer overflow in `fasterq-dump` or STAR, enabling arbitrary code execution.

**Controls**:
- SRA ID sanitized to regex `^[A-Z]{3}[0-9]{6,10}$` before use; shell-quoted throughout
- `prefetch --max-size 35g`: rejects oversized files before processing
- 700 GB EBS bounds runaway FASTQ expansion; CloudWatch alarm at <50 GB free
- Worker outbound network limited to VPC endpoints + NAT (no direct internet egress from align workers) — limits blast radius of any compromise
- Tool versions pinned and SHA-256 verified at Docker image build time
- STAR 2.7.10b has no known active exploitable CVEs (verify before production)

### 19.4 SQS Message Injection

**Risk**: Injected SQS messages with malicious `srr_id` values (e.g., shell metacharacters) could execute arbitrary commands.

**Controls**:
- SQS `SendMessage` permission restricted to coordinator role only — workers cannot inject new jobs
- SRA ID validated against regex before use in any shell command
- SRA ID always double-quoted in shell scripts

### 19.5 EFS Index Integrity

**Risk**: If an attacker gains access to the EFS mount, they could tamper with the STAR index to alter alignment results, corrupting the atlas.

**Controls**:
- EFS security group (`sg-efs`): allows TCP 2049 from `sg-align-workers` only — no other access
- Workers mount EFS read-only (`-o ro`)
- SHA-256 checksum verification on every worker mount; checksum failure causes worker abort + CloudWatch alarm
- Canonical index stored in S3 with versioning + Object Lock — can always rebuild EFS from immutable S3 backup

### 19.6 S3 Data Protection

**Controls**:
- All four Block Public Access settings enabled at account and bucket level
- Bucket policies deny all actions where `aws:SecureTransport = false` (enforces TLS)
- SSE-KMS on all objects in all buckets
- Versioning + Object Lock on `atlas-reference` and `atlas-results`
- Workers write to `counts/*` but cannot read other workers' results (`s3:GetObject` on `atlas-results` is not granted to worker role)

### 19.7 DynamoDB State Poisoning

**Controls**:
- Write access restricted to worker roles and admin role
- Workers use conditional writes (`ConditionExpression`) scoped to their own `instance_id` — prevents a compromised worker from updating records belonging to other workers
- DynamoDB PITR enabled — can restore to any point in last 35 days if bulk poisoning occurs

### 19.8 Audit Trail

| Action | Logged By | Retention |
|---|---|---|
| S3 object put/get | CloudTrail data events | 90 days (Object Lock) |
| IAM role assumption | CloudTrail management events | 90 days |
| EC2 instance launch/terminate | CloudTrail management events | 90 days |
| SQS message send/receive | CloudTrail management events | 90 days |
| Per-sample pipeline events | CloudWatch Logs | 30 days |
| Network flows | VPC Flow Logs | 30 days |
| Interactive access (SSM sessions) | SSM Session History + S3 | 90 days |

### 19.9 Residual Risks

| Risk | Severity | Mitigation | Accepted? |
|---|---|---|---|
| Zero-day in STAR/fasterq-dump | Medium | Outbound network restrictions; least-privilege IAM limits blast radius | Yes |
| EFS single-mount-target (One Zone) | Low (availability) | S3 backup for full rebuild; pipeline is batch — 15-min rebuild acceptable | Yes |
| SQS Standard Queue message duplication | Low | DynamoDB conditional write prevents double-processing | Yes |
| Spot interruption mid-large-sample (>6h) | Low | Heartbeat renewal; SQS re-delivery after heartbeat stops | Yes |
| DESeq2 rerun required when new samples added | Structural | Documented as known constraint; output files versioned by run date | Accepted |

---

## 20. Output Artifacts

Upon completion of the full pipeline:

```
s3://atlas-results/GRCh38_r111/
    counts/{tissue}/{srr_id}_counts.tab              # 7,250 per-sample count files (SSE-KMS)
    normalized/{tissue}/
        normalized_counts_{tissue}.tsv               # 20 tissue-level normalized matrices (SSE-KMS)
        sample_manifest_{tissue}.tsv                 # Provenance: srr_id, mapping_rate,
                                                     #   total_reads, lib_prep, instrument_model

s3://atlas-logs/GRCh38_r111/
    {srr_id}_Log.final.out                           # STAR alignment metrics per sample
    {srr_id}_pipeline.log                            # Download + alignment log per sample

DynamoDB: atlas-samples                              # Complete per-sample state history
DynamoDB: atlas-tissues                              # Per-tissue aggregate status
```

**`sample_manifest_{tissue}.tsv` columns**:
`srr_id | tissue | status | mapping_rate | total_reads | lib_prep_protocol | instrument_model | read_length | star_runtime_sec | genome_release | star_version | count_column | counts_s3_path | start_time | end_time`

**Normalized count file metadata header** (see §8.3): Each TSV file includes 8 comment lines identifying genome version, STAR version, count column, normalization method, sample count, and generation timestamp. This enables downstream users to reproduce the normalization step and cross-reference with future genome releases.

**Atlas validation summary** (generated post-run by a one-off script):
- PCA plot of tissue centroids (expect 20 well-separated clusters)
- Per-tissue Spearman correlation with GTEx v10 median TPM values (target r > 0.80)
- Tissue marker gene expression ranks for known markers per tissue

---

## 21. Pre-Run Checklist

### 21.1 Before Any AWS Infrastructure Is Provisioned

- [ ] **HPC scripts reviewed**: Confirm STAR invocation uses `--quantMode GeneCounts --outSAMtype None` (NOT `--soloType CB_UMI_Simple`)
- [ ] **Index build includes `--sjdbGTFfile`** (see §9.1)
- [ ] **DESeq2 script uses `DESeqDataSetFromMatrix`**, not `tximport(..., type="salmon")`
- [ ] **Strandedness column determined**: `STAR_COUNT_COLUMN` set in SSM and validated on a test sample
- [ ] **SRA Toolkit S3-direct configured** in Docker image (`/repository/remote/main/AWS/root = s3://sra-pub-run-odp`)
- [ ] **NCBI API key registered** and stored in Secrets Manager for rate limit increase
- [ ] **EC2 Spot vCPU quota verified** for r7a.2xlarge in us-east-1 (target: 800 vCPUs); request increase 3 business days before run if needed
- [ ] **Terraform remote state configured** (S3 backend + DynamoDB locking)
- [ ] **IAM policy simulation passed**: `aws iam simulate-principal-policy` confirms workers cannot call `iam:CreateRole`, `s3:DeleteObject`, `ec2:RunInstances`

### 21.2 Infrastructure Deployment

- [ ] **EFS mount target in `us-east-1a` only** — verified in Terraform; no multi-AZ mount targets
- [ ] **All AutoScaling Groups restricted to `us-east-1a`** — `vpc_zone_identifier` includes only the 1a subnet
- [ ] **Cross-AZ check**: Run 1 sample; verify AWS Cost Explorer shows $0 in "EC2-Other: Data Transfer" before full-scale run
- [ ] **STAR index uploaded to EFS** with SHA-256 checksums; checksum verification confirmed on a test worker
- [ ] **All EBS volumes**: `encrypted = true` in launch templates
- [ ] **All S3 buckets**: Block Public Access enabled (all 4 settings); `aws:SecureTransport` bucket policy applied
- [ ] **IMDSv2 enforced**: test from instance — `curl http://169.254.169.254/latest/meta-data/` without session token must return HTTP 401
- [ ] **EFS security group**: confirms only TCP 2049 from `sg-align-workers`
- [ ] **CloudTrail enabled** with S3 data event logging on all atlas buckets; log integrity validation on
- [ ] **VPC Flow Logs enabled**
- [ ] **SQS visibility timeout**: both queues set to 43200 (12 hours)
- [ ] **DLQ configured** on both queues with `maxReceiveCount = 3`
- [ ] **AWS Budget alerts**: $200, $500, $800 thresholds set
- [ ] **`BAM output disabled`**: Confirm `--outSAMtype None` in STAR command (not `BAM SortedByCoordinate`)

### 21.3 Testing Gates

- [ ] **Tier 0 (script correctness)** passed — no AWS cost
- [ ] **Tier 1 smoke test** passed ($5–$8) — especially: gene-level rows in count file, DESeq2 output correct, golden-set correlation r > 0.80
- [ ] **Tier 2 error handling** passed (~$25) — spot interruption recovery, early stopping, FASTQ re-download path
- [ ] **Tier 3 single-tissue scale** passed (~$80) — AutoScaling validated, no cross-AZ charges confirmed, EFS throughput within limits
- [ ] **Tissue-specific retina and neutrophil SRA query run** before queuing to confirm ≥100 qualifying paired-end RNA-seq samples exist in SRA

### 21.4 Full Production Run

- [ ] **`terraform plan` reviewed** by at least two team members before `terraform apply`
- [ ] Monitoring dashboard open in CloudWatch before workers start
- [ ] On-call engineer designated for the 22–28 hour run window

---

## 22. Summary of Key Design Decisions

| Decision | Choice | Rationale | Source |
|---|---|---|---|
| **HPC scripts** | Do not use as reference for STAR or DESeq2 | STARsolo mode + missing GTF + Salmon-format DESeq2 are all incorrect for bulk RNA-seq atlas | [Source: critical-review] |
| **Alignment instance** | r7a.2xlarge (8 vCPU, 64 GB RAM) | Benchmark-validated; 8 physical AMD EPYC cores optimal for STAR threading | [Source: security] |
| **Download instance** | c7a.2xlarge (8 vCPU, 16 GB RAM) | I/O-bound stage; memory-optimized instances wasteful for FASTQ conversion | [Source: maintainability] |
| **STAR mode** | `--quantMode GeneCounts --outSAMtype None` | Gene-level bulk counts; BAM output disabled to save 30–60 GB disk and prevent cost catastrophe | [Source: critical-review] |
| **STAR index** | Ensembl GRCh38 Release 111 with `--sjdbGTFfile` | 29.5 GB index (vs. 85 GB for Release 108); 12× faster alignment; GTF required for gene counts | [Source: security + critical-review] |
| **Index distribution** | EFS One Zone (us-east-1a) | Eliminates NFS SPOF; same-AZ avoids $2,138 cross-AZ cost catastrophe | [Source: maintainability + critical-review] |
| **AZ pinning** | All compute to us-east-1a | Mandatory for EFS One Zone cost control | [Source: critical-review] |
| **SQS visibility timeout** | 12 hours + heartbeat renewal | Worst-case STAR alignment of 225 GB FASTQ can exceed 8 hours; 90-min timeout causes duplicate processing | [Source: critical-review] |
| **Execution layer** | Docker containers per stage + CIS-hardened AMI host | Containers guarantee tool reproducibility; AMI provides security hardening | [Source: maintainability + security] |
| **DynamoDB design** | Two tables (atlas-samples + atlas-tissues) | Cleaner separation of per-sample and per-tissue state | [Source: maintainability] |
| **DynamoDB atomic claim** | Conditional write (`status = QUEUED` → `IN_PROGRESS`) | Prevents duplicate processing when SQS delivers the same message to two workers | [Source: maintainability + critical-review] |
| **Strandedness** | `STAR_COUNT_COLUMN` from SSM, validated per tissue | Picking wrong column (2 vs 3 vs 4) is a silent correctness error | [Source: critical-review] |
| **Early stopping** | 30% mapping rate after 10% of reads | Saves ~23% STAR compute; rejects non-human/single-cell contamination | [Source: security] |
| **Normalization** | Per-tissue DESeq2 with `DESeqDataSetFromMatrix` | Correct for bulk RNA-seq; within-tissue normalization; cross-tissue comparison not supported | [Source: critical-review] |
| **EBS size** | 700 GB align workers | 550 GB has <5 GB margin for 17× FASTQ expansion outliers | [Source: critical-review] |
| **Spot fleet** | r7a.2xlarge + r6a.2xlarge + r7i.2xlarge | Diversified pool for sustained 22h availability | [Source: critical-review] |
| **No SSH access** | SSM Session Manager only | No key pairs; interactive access requires MFA-enforced IAM | [Source: security] |
| **Credentials** | IMDSv2 + instance profiles only | No long-lived credentials anywhere | [Source: security] |
| **Configuration** | SSM Parameter Store | All thresholds and paths externalized; no hardcoded values | [Source: maintainability] |
| **Terraform state** | Remote S3 backend + DynamoDB locking | Local state risks loss and concurrent apply conflicts | [Source: critical-review] |
| **NCBI API key** | Secrets Manager | Required for 10-request/second rate limit; free NCBI registration | [Source: critical-review] |
| **vCPU quota** | Pre-check + 3-day advance request | 100 × r7a.2xlarge × 8 vCPU = 800 vCPUs; verify against account quota | [Source: critical-review] |

---

## 23. Appendix: Configuration Reference

### 23.1 SSM Parameter Store Keys

```
/atlas/genome_release              = "111"
/atlas/genome_fasta_s3             = "s3://atlas-reference/GRCh38_r111/genome/Homo_sapiens.GRCh38.dna.toplevel.fa"
/atlas/gtf_s3                      = "s3://atlas-reference/GRCh38_r111/genome/Homo_sapiens.GRCh38.111.gtf"
/atlas/star_index_efs_path         = "/star-index"
/atlas/star_version                = "2.7.10b"
/atlas/staging_bucket              = "atlas-staging"
/atlas/results_bucket              = "atlas-results"
/atlas/logs_bucket                 = "atlas-logs"
/atlas/sqs_download_url            = "https://sqs.us-east-1.amazonaws.com/ACCOUNT/atlas-download-queue"
/atlas/sqs_align_url               = "https://sqs.us-east-1.amazonaws.com/ACCOUNT/atlas-align-queue"
/atlas/dynamodb_samples_table      = "atlas-samples"
/atlas/dynamodb_tissues_table      = "atlas-tissues"
/atlas/star_threads                = "8"
/atlas/star_count_column           = "2"            # 2=unstranded, 3=fwd-stranded, 4=rev-stranded
/atlas/early_stop_threshold        = "0.30"         # Abort STAR if mapping rate below this
/atlas/early_stop_checkpoint       = "0.10"         # Check after this fraction of reads processed
/atlas/min_mapping_rate_counts     = "0.30"         # Upload counts if above this
/atlas/min_mapping_rate_deseq2     = "0.60"         # Include in DESeq2 if above this
/atlas/min_reads_download          = "5000000"      # Min reads to pass Stage 1
/atlas/min_samples_normalization   = "50"           # Min aligned samples to run DESeq2
/atlas/tissue_deadline_hours       = "72"           # Trigger DESeq2 after this even if under target
/atlas/ncbi_api_key                = (SecureString, in Secrets Manager)
```

### 23.2 SLURM-to-AWS Parameter Mapping

| HPC (SLURM) | AWS Equivalent | Notes |
|---|---|---|
| `#SBATCH --ntasks-per-node=12` | `--runThreadN 8` in STAR | 8 vCPU on r7a.2xlarge (physical cores) |
| `#SBATCH --mem=180GB` | 64 GB RAM (r7a.2xlarge) | Release 111 index = 29.5 GB; 180 GB was for Release 108 (85 GB) |
| `fastq-dump --split-files` | `fasterq-dump --split-files --threads 8` | Multi-threaded replacement; 4× faster |
| SLURM `--soloType CB_UMI_Simple` | **NOT USED** | STARsolo single-cell mode; incompatible with bulk RNA-seq atlas |
| SLURM `sbatch` job submission | SQS message + EC2 worker polling | Decoupled; retryable; handles spot interruptions |
| SLURM `--time=01:00:00` | SQS visibility timeout 12h + heartbeat | Covers largest samples (worst-case: 8h) |
| `/net/ascratch/.../index_hg38` | EFS One Zone `/star-index` | Managed; no SPOF; same-AZ pinned |
| SLURM logs in `logs/$i/` | S3 `GRCh38_r111/{srr_id}_*.out` + CloudWatch | Centralized; queryable; structured |
| `salmon` quantification | **NOT USED** | STAR `--quantMode GeneCounts` produces gene-level counts directly |
| `tximport(..., type="salmon")` | `DESeqDataSetFromMatrix()` | Incompatible formats; R script rewritten from scratch |

### 23.3 CloudFormation Stack Dependency Order

Deploy in this order; tear down in reverse:
1. `atlas-network` (VPC, subnets, NAT, VPC endpoints)
2. `atlas-iam` (IAM roles — no dependencies except account)
3. `atlas-storage` (S3 buckets, EFS, lifecycle policies)
4. `atlas-data` (DynamoDB tables, SQS queues + DLQs)
5. `atlas-containers` (ECR repos; build and push Docker images)
6. `atlas-monitoring` (CloudWatch, CloudTrail, VPC Flow Logs)
7. `atlas-compute` (Launch templates, AutoScaling groups)
8. `atlas-batch` (AWS Batch compute environment + job queue for DESeq2)

---

## Phase 3 — Constitutional Review

The following principles were verified against this merged plan:

**Principle 1: Cost projections must account for both compute and data transfer costs.**
✅ §17 provides itemized compute, storage, and transfer costs. Critically, the cross-AZ EFS transfer risk ($2,138 if AZ pinning fails) is prominently highlighted as the single largest financial risk, exceeding total compute cost. NAT Gateway costs and S3 transfer costs are also itemized.

**Principle 2: Spot instance strategies must include interruption handling.**
✅ §7.4 specifies SQS heartbeat renewal (extends visibility every 30 minutes). §7.6 specifies the spot interruption SIGTERM handler that stops the heartbeat, writes `INTERRUPTED` to DynamoDB, and allows message re-delivery. §11.4 addresses stale `IN_PROGRESS` records from hard instance terminations. The diversified spot fleet (§6.2) adds capacity resilience.

**Principle 3: Containerization must guarantee reproducibility against HPC baselines.**
✅ §13.3 defines three Docker images with exact base image versions, tool versions, and SHA-256 verification at build time. Images are pinned by ECR digest in launch templates. §2 explicitly documents that the HPC scripts cannot be used as reference and explains why the AWS pipeline must be authored from scratch. §23.2 provides a direct SLURM-to-AWS parameter mapping for cross-reference.

**Principle 4: Hybrid execution must specify how results from HPC and AWS are merged.**
✅ This is a full HPC-to-cloud migration, not a hybrid execution scenario. Results are produced entirely in AWS. No HPC-to-AWS result merging is required. The output format is documented in §20 with genome release versioning in S3 path prefixes (`GRCh38_r111/`) to enable future comparisons.

**Principle 5: Serverless recommendations must justify which stages are compatible.**
✅ §7.7 and §6.3 specify that Stage 3 (DESeq2 normalization) runs via AWS Batch because: (a) it is per-tissue, not per-sample, so scheduling latency is negligible; (b) it requires managed container execution with controlled R environment; (c) it does not require STAR index pre-loading or long-lived state. Stages 1 and 2 use EC2 ASGs rather than Lambda/Fargate because STAR requires a 29.5 GB RAM index, exceeding Lambda memory limits (10 GB max), and because the published benchmarks demonstrate EC2 outperforms ECS Fargate by 50% for this workload.

All five principles are satisfied. No revisions required.
