# Plan

## AWS RNA-seq Pipeline for Human Transcriptomics Atlas — Security-Focused Implementation Plan

**Perspective**: Security, Confidentiality, Integrity, Authentication & Accountability
**Date**: 2026-03-18
**Scale**: ~7,250 SRA files, ~17 TB compressed, 20 tissue types

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Architecture Overview](#2-architecture-overview)
3. [Pipeline Orchestration](#3-pipeline-orchestration)
4. [Resource Management & Instance Sizing](#4-resource-management--instance-sizing)
5. [STAR Genome Index Distribution](#5-star-genome-index-distribution)
6. [Data Flow & Storage Lifecycle](#6-data-flow--storage-lifecycle)
7. [Quality Filtering](#7-quality-filtering)
8. [Error Handling](#8-error-handling)
9. [Cost Estimation](#9-cost-estimation)
10. [Testing Approach](#10-testing-approach)
11. [Security Architecture](#11-security-architecture)
    - 11.1 [Threat Model & Attack Surface Analysis](#111-threat-model--attack-surface-analysis)
    - 11.2 [Identity & Access Management](#112-identity--access-management)
    - 11.3 [Network Security](#113-network-security)
    - 11.4 [Supply Chain Security](#114-supply-chain-security)
    - 11.5 [Data Protection](#115-data-protection)
    - 11.6 [Secrets Management](#116-secrets-management)
    - 11.7 [Data Integrity & Provenance](#117-data-integrity--provenance)
    - 11.8 [Audit & Accountability](#118-audit--accountability)
    - 11.9 [Compliance Considerations](#119-compliance-considerations)
    - 11.10 [Incident Response Posture](#1110-incident-response-posture)
12. [Self-Assessment](#12-self-assessment)

---

## 1. Executive Summary

This plan describes a production-grade, AWS-native RNA-seq processing pipeline that converts ~7,250 publicly available NCBI SRA files into a uniformly normalized human Transcriptomics Atlas covering 20 tissue types. Each sample passes through three stages: (1) SRA download and FASTQ conversion, (2) STAR alignment to GRCh38 with gene counting, and (3) DESeq2 normalization per tissue type.

**Security is the primary analytical focus of this plan.** While the pipeline processes only publicly available data, the security posture must be production-grade for several reasons:

- The **outputs** (normalized expression matrices) represent significant scientific and commercial value and must be protected against unauthorized modification or access.
- The **compute environment** processes external data (from NCBI SRA) that has not been vetted — malformed or adversarially crafted files could exploit tool vulnerabilities.
- **IAM overpermission** in AWS Batch environments creates a blast radius that could extend far beyond the pipeline itself.
- **Accountability** requirements (reproducibility, audit trails) are inherent to published scientific datasets.
- **Cost integrity** — without controls, a compromised job could spin up arbitrary compute in the same AWS account.

The recommended AWS architecture uses **AWS Batch** for compute orchestration, **AWS Step Functions** for pipeline state management, **Amazon S3** for all persistent storage, **Amazon EFS** for shared genome index access, and **DynamoDB** for per-sample state tracking. All compute runs in a **VPC with private subnets**; no compute instances have public IP addresses.

---

## 2. Architecture Overview

```
┌──────────────────────────────────────────────────────────────────────┐
│  AWS Account: rna-seq-atlas (dedicated, isolated)                    │
│                                                                      │
│  ┌─────────────────────────────────────────────────────────────┐    │
│  │  VPC: 10.0.0.0/16                                           │    │
│  │                                                             │    │
│  │  Private Subnet A (us-east-1a)  ┌──────────────────────┐   │    │
│  │  ┌──────────────────────────┐   │  AWS Batch           │   │    │
│  │  │  EFS: STAR genome index  │   │  Compute Environments│   │    │
│  │  │  (30 GB, shared)         │◄──│  (EC2 Spot/OD)       │   │    │
│  │  └──────────────────────────┘   └──────────────────────┘   │    │
│  │                                          │                  │    │
│  │  Private Subnet B (us-east-1b)           │                  │    │
│  │  ┌──────────────────────────┐            │                  │    │
│  │  │  NAT Gateway             │◄───────────┘                  │    │
│  │  └──────────────────────────┘    (outbound only)            │    │
│  └─────────────────────────────────────────────────────────────┘    │
│                                                                      │
│  S3 Buckets (encrypted, versioned, no public access):               │
│  ├── atlas-staging-{acct}/fastq/         (FASTQ intermediates)      │
│  ├── atlas-staging-{acct}/counts/        (STAR count files)         │
│  ├── atlas-results-{acct}/              (DESeq2 TSV outputs)        │
│  ├── atlas-reference-{acct}/            (genome FASTA, GTF, index)  │
│  └── atlas-logs-{acct}/                 (CloudTrail, job logs)      │
│                                                                      │
│  DynamoDB: atlas-pipeline-state          (per-sample tracking)      │
│  Step Functions: atlas-orchestrator      (workflow state machine)   │
│  Secrets Manager: /atlas/ncbi-api-key   (NCBI credentials)         │
│  ECR: atlas-tools/{download,align,normalize}  (container images)    │
│  KMS: atlas-data-key                    (envelope encryption)       │
│  CloudTrail + CloudWatch Logs           (audit)                     │
└──────────────────────────────────────────────────────────────────────┘
```

**AWS Region**: `us-east-1` — co-located with NCBI SRA's AWS Open Data bucket (`s3://sra-pub-run-odp/`), eliminating inter-region data transfer charges and significantly reducing download latency for ~17 TB of source data.

---

## 3. Pipeline Orchestration

### 3.1 Orchestration Choice: AWS Batch + Step Functions

**AWS Batch** handles per-sample job scheduling, instance provisioning, retry logic, and queue management. **AWS Step Functions** provides the workflow state machine that coordinates the three pipeline stages, enforces stage dependencies, and handles failure escalation.

This combination is preferred over:
- **AWS Fargate only**: insufficient memory for STAR (requires instance types with ≥64 GB RAM, not available on Fargate)
- **EKS/Kubernetes**: operational overhead not justified for a one-time or infrequent batch workload
- **Custom orchestrator on EC2**: reinvents retry, monitoring, and state management already provided by managed services

### 3.2 Stage Dependencies

```
For each SRA accession:
    Stage 1 [Download + Convert]  →  Stage 2 [STAR Alignment]
                                            ↓
                    (per tissue, after all samples complete)
                            Stage 3 [DESeq2 Normalization]
```

Stage 3 is a **fan-in**: it cannot begin for a tissue until all Stage 2 jobs for that tissue have completed (or been explicitly discarded as low quality). Stage 3 runs once per tissue type (20 jobs total).

### 3.3 Step Functions State Machine

```
Atlas Orchestrator (Step Functions Express Workflow):
├── SubmitDownloadJobs        (Map: submit Batch jobs for all SRA IDs)
├── WaitForDownloadCompletion (Wait: poll Batch job status)
├── SubmitAlignmentJobs       (Map: submit STAR jobs for completed downloads)
├── WaitForAlignmentCompletion(Wait: poll, apply quality filter)
├── CheckTissueReadiness      (Lambda: are ≥100 good-quality samples available?)
├── SubmitNormalizationJobs   (Map over tissue types)
└── WaitForNormalizationCompletion
```

The Step Functions state machine state is persisted in AWS. If the orchestrator Lambda is interrupted, Step Functions resumes from the last successful state. This provides durability without custom checkpointing.

### 3.4 Per-Sample Parallelism

- Stage 1 and Stage 2 are independent per sample — up to **500 concurrent Batch jobs** recommended (limited by NAT Gateway bandwidth and NCBI API rate limits, not compute).
- Per-tissue Stage 3 jobs run after all samples for that tissue complete; 20 tissue jobs run in parallel.
- Batch job queues:
  - `download-queue`: mapped to a compute environment of `c5.2xlarge` Spot instances
  - `alignment-queue`: mapped to a compute environment of `r5.2xlarge` or `r5.4xlarge` Spot instances
  - `normalize-queue`: mapped to a compute environment of `r5.xlarge` On-Demand instances

### 3.5 DynamoDB State Table

Each SRA accession has a record in `atlas-pipeline-state`:

```
PK: sra_accession (e.g., SRR12345678)
SK: "STATE"
Attributes:
  tissue_type: string
  stage: ENUM {PENDING, DOWNLOADING, DOWNLOADED, ALIGNING, ALIGNED, DISCARDED, FAILED, NORMALIZED}
  download_batch_job_id: string
  alignment_batch_job_id: string
  mapping_rate: decimal
  star_version: string
  sra_checksum_verified: boolean
  fastq_s3_path: string (null after cleanup)
  counts_s3_path: string
  counts_sha256: string
  failure_reason: string (if FAILED)
  updated_at: ISO8601 timestamp
```

This table drives Stage 3 readiness checks and provides the audit trail for each sample's processing journey.

---

## 4. Resource Management & Instance Sizing

### 4.1 Stage 1 — Download + Convert

**Tool**: SRA Toolkit `prefetch` + `fasterq-dump`

**Memory**: 8–16 GB (fasterq-dump buffers decompressed reads in RAM)
**CPU**: 4–8 cores (fasterq-dump parallelizes thread decomposition)
**Disk**: 200 GB local NVMe (raw SRA + FASTQ intermediates, worst case 30 GB SRA → ~90 GB FASTQ)
**Network**: high bandwidth required — instance must sustain S3 → S3 transfer without throttling

**Recommended instance**: `c5.2xlarge` (8 vCPU, 16 GB RAM) + 200 GB `gp3` EBS
**Spot discount**: ~65% off On-Demand
**Estimated duration per sample**: 15–45 min (varies by file size)

After FASTQ upload to S3, the job script deletes local FASTQ files. The FASTQ files on S3 in `atlas-staging-{acct}/fastq/` have a **7-day S3 Lifecycle rule** for automatic deletion (belt-and-suspenders cleanup).

### 4.2 Stage 2 — STAR Alignment

**Tool**: STAR aligner with `--quantMode GeneCounts`

**Memory**: 32–35 GB for genome index + 4–8 GB per concurrent thread
**CPU**: 8–12 cores (STAR parallelizes read mapping; diminishing returns above ~12)
**Disk**: 50 GB local (FASTQ input from S3 + STAR temporary files)

**STAR GRCh38 genome index size**: ~28–30 GB in RAM

**Recommended instance**: `r5.2xlarge` (8 vCPU, 64 GB RAM) + 100 GB `gp3` EBS
- 64 GB RAM provides comfortable headroom above 30 GB index + 8 GB working memory
- If the unlocalized scaffold genome (`toplevel`) creates an index approaching 35 GB, upgrade to `r5.4xlarge` (16 vCPU, 128 GB RAM)

**Spot discount**: ~65% off On-Demand
**Estimated duration per sample**: 30–90 min (depends on read depth)

The STAR genome index is loaded from **EFS** (see Section 5) rather than re-downloaded per job.

### 4.3 Stage 3 — DESeq2 Normalization

**Tool**: DESeq2 in R

**Memory**: 16–32 GB (DESeq2 fits count matrix for ~400 samples × ~60,000 genes in memory)
**CPU**: 4 cores (DESeq2 is largely single-threaded; parallelism is per-tissue, not within a tissue)
**Disk**: 10 GB (count file inputs are small, ~1–10 MB each)

**Recommended instance**: `r5.xlarge` (4 vCPU, 32 GB RAM) — On-Demand (normalization step is fast and low-cost; Spot interruption here would require re-running from scratch)
**Estimated duration per tissue**: 15–45 min

### 4.4 Batch Compute Environment Configuration

```yaml
# Alignment compute environment
computeEnvironmentName: atlas-alignment-ce
type: MANAGED
computeResources:
  type: SPOT
  bidPercentage: 60          # bid up to 60% of On-Demand; adjust per budget
  instanceTypes:
    - r5.2xlarge
    - r5.4xlarge             # fallback if r5.2xlarge unavailable
  minvCpus: 0
  maxvCpus: 4096             # caps at ~256 concurrent r5.2xlarge jobs
  subnets:
    - subnet-private-1a
    - subnet-private-1b
  securityGroupIds:
    - sg-alignment-workers
  instanceRole: arn:aws:iam::ACCOUNT:instance-profile/AtlasBatchInstanceRole
  spotIamFleetRole: arn:aws:iam::ACCOUNT:role/AmazonEC2SpotFleetRole
  tags:
    Project: TranscriptomicsAtlas
    Stage: Alignment
```

---

## 5. STAR Genome Index Distribution

### 5.1 The Problem

STAR requires a precomputed genome index of ~28–30 GB loaded into RAM before alignment begins. With 7,250 alignment jobs, re-downloading this index from S3 per job (at ~15 min per download on a typical EC2 instance) would waste ~1,800 compute-hours and cost ~$100 in wasted instance time.

### 5.2 Recommended Approach: Amazon EFS

Store the prebuilt STAR genome index on **Amazon EFS** (Elastic File System), mounted to all alignment Batch worker instances at job startup.

**Setup**:
1. Create EFS file system `atlas-star-index` with:
   - Encryption at rest (AWS-managed KMS key)
   - Performance mode: `General Purpose`
   - Throughput mode: `Bursting` (index reads are sequential and burst well)
2. Mount target in each VPC private subnet
3. Build STAR genome index once from `Homo_sapiens.GRCh38.dna.toplevel.fa` + Ensembl GTF:
   ```bash
   STAR --runMode genomeGenerate \
        --genomeDir /mnt/efs/star-index/GRCh38-ensembl/ \
        --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
        --sjdbGTFfile Homo_sapiens.GRCh38.{version}.gtf \
        --runThreadN 16 \
        --genomeSAindexNbases 14
   ```
4. Index build is done on a single `r5.4xlarge` instance; output (30 GB) is uploaded to EFS.
5. STAR genome index version and build parameters are recorded in S3 (`atlas-reference-{acct}/star-index-manifest.json`).

**EFS access in Batch jobs**: Add the EFS mount to the Batch job definition:
```json
"mountPoints": [{"containerPath": "/mnt/efs", "readOnly": true, "sourceVolume": "star-index"}],
"volumes": [{"name": "star-index", "efsVolumeConfiguration": {"fileSystemId": "fs-XXXXXXXX", "rootDirectory": "/star-index"}}]
```

The mount is **read-only** at the job level, preventing any alignment job from corrupting the shared index.

### 5.3 Alternative: Custom AMI with Index Pre-baked

If EFS read performance becomes a bottleneck (unlikely for sequential genome index reads), an alternative is baking the STAR index into an AMI. This eliminates NFS overhead but requires AMI maintenance across regions and is harder to version-control. EFS is strongly preferred for operational simplicity.

### 5.4 Reference Data Versioning

All reference data (FASTA, GTF, STAR index) is stored in `atlas-reference-{acct}/` with versioned paths:

```
atlas-reference-{acct}/
  GRCh38/
    ensembl-{release}/
      Homo_sapiens.GRCh38.dna.toplevel.fa
      Homo_sapiens.GRCh38.{release}.gtf
      star-index/           ← also synced to EFS
      manifest.json         ← checksums, versions, build date
```

All alignment jobs embed the exact reference version in their DynamoDB record and STAR output log.

---

## 6. Data Flow & Storage Lifecycle

### 6.1 Bucket Structure and Data Flow

```
[NCBI SRA: s3://sra-pub-run-odp/] ──prefetch──► [atlas-staging/sra/]  (optional cache)
                                                          │
                                                  fasterq-dump
                                                          │
                                                          ▼
                                               [atlas-staging/fastq/]
                                                    {accession}/
                                                      _1.fastq.gz
                                                      _2.fastq.gz
                                                          │
                                                    STAR align
                                                          │
                                                          ▼
                                             [atlas-staging/counts/]
                                               {accession}/
                                                 ReadsPerGene.out.tab
                                                 Log.final.out
                                                          │
                                              [quality filter check]
                                                          │
                                              ┌───────────┴──────────┐
                                         PASS (mapping ≥50%)    FAIL (discard)
                                              │                       │
                                              ▼                       ▼
                                   [atlas-staging/counts/]    [atlas-logs/discarded/]
                                              │
                                      DESeq2 per tissue
                                              │
                                              ▼
                                    [atlas-results/]
                                      {tissue}/
                                        normalized_counts.tsv
                                        sample_metadata.tsv
                                        deseq2_summary.txt
```

### 6.2 S3 Lifecycle Rules

| Bucket/Prefix | Lifecycle Action | Trigger |
|---|---|---|
| `atlas-staging/fastq/` | Delete | 7 days after creation |
| `atlas-staging/sra/` | Delete | 3 days after creation |
| `atlas-staging/counts/` | Transition to S3-IA | 30 days; delete after 1 year |
| `atlas-results/` | No auto-delete; Versioning enabled | — |
| `atlas-logs/` | Transition to S3-Glacier | 90 days |

The 7-day FASTQ lifecycle rule is a **safety net** — the primary cleanup happens at the end of each successful alignment job (the job script deletes local files and calls `aws s3 rm` on the FASTQ S3 prefix). Double deletion is idempotent.

### 6.3 S3 Cross-Region Considerations

All buckets are in `us-east-1`, co-located with the NCBI SRA Open Data bucket. When `prefetch` accesses `s3://sra-pub-run-odp/`, no inter-region data transfer occurs (both source and destination are us-east-1). This avoids data transfer costs on ~17 TB of downloads.

### 6.4 Temporary File Handling

Each Batch worker uses an attached EBS volume (`gp3`, provisioned IOPS) as scratch space. The EBS volume is deleted when the instance terminates (set `deleteOnTermination: true` in launch template). No residual data remains on the underlying EC2 host after termination — a key security property for genomic data, even if public.

---

## 7. Quality Filtering

### 7.1 When to Filter

Quality filtering occurs **after STAR alignment** (Stage 2), not before. The reason: it is not possible to reliably assess sample quality from SRA metadata alone. Some samples labeled as human origin with the correct sequencing parameters will produce unexpectedly low mapping rates due to:

- Contamination with non-human sequences
- Misannotated species in NCBI SRA metadata
- Degraded RNA (low RIN samples)
- Library preparation artifacts

### 7.2 Quality Threshold

**Primary criterion**: STAR `Uniquely mapped reads %` from `Log.final.out`.

| Mapping Rate | Action |
|---|---|
| ≥ 60% | Accept |
| 50–60% | Accept with warning flag in metadata |
| < 50% | Discard; log reason; notify operator |

The 50% threshold is widely used in published RNA-seq pipelines (e.g., GTEx). A 50% lower bound accommodates challenging samples (degraded RNA, divergent strains) while rejecting clearly non-human or severely contaminated data.

**Secondary criteria** (checked but not auto-discarding):
- Total mapped reads < 5 million: flag as potentially under-sequenced
- Multimapped reads > 25%: flag for review

### 7.3 Per-Tissue Sample Count Check

Before submitting Stage 3 (DESeq2), a Lambda function checks whether a tissue has **at least 100 accepted samples**. If fewer than 100 samples passed quality filtering, the pipeline:
1. Logs a warning to CloudWatch
2. Sends an SNS notification to the operator
3. Proceeds with normalization only if `force_proceed=true` is set (manual override)
4. Otherwise marks the tissue as `INSUFFICIENT_SAMPLES` in DynamoDB and skips DESeq2

This prevents downstream statistical problems in DESeq2 (which requires sufficient replication for reliable dispersion estimation) and protects result quality.

### 7.4 Discard Audit Trail

Discarded samples are not silently dropped. For each discarded sample, the pipeline writes a record to `atlas-logs-{acct}/discarded/{accession}.json` containing:
- SRA accession number
- Tissue type
- STAR mapping statistics
- Failure reason
- Timestamp and pipeline run ID

This audit trail is essential for scientific reproducibility and for identifying systematic problems (e.g., if an entire batch of a tissue type fails, suggesting a metadata issue in SRA).

---

## 8. Error Handling

### 8.1 Stage 1: Download Failures

| Failure Mode | Handling |
|---|---|
| Network timeout / S3 connection reset | Batch automatic retry (3 attempts, exponential backoff) |
| SRA accession not found (404) | Mark `FAILED: ACCESSION_NOT_FOUND` in DynamoDB; skip |
| Checksum verification failed by SRA Toolkit | Mark `FAILED: CHECKSUM_MISMATCH`; retry once; if persistent, escalate |
| fasterq-dump OOM (sample larger than expected) | Retry on `r5.xlarge` (larger memory); if still fails, mark `FAILED: OOM` |
| Disk full (FASTQ larger than 200 GB) | Job fails; Batch marks failed; DynamoDB records size; operator reviews |

SRA Toolkit's `prefetch` performs built-in checksum verification. The pipeline asserts this verification passed by checking the exit code and `prefetch` log output before proceeding to `fasterq-dump`.

### 8.2 Stage 2: Alignment Failures

| Failure Mode | Handling |
|---|---|
| Spot instance interrupted | Batch automatically retries on a new instance (idempotent: S3 FASTQ still present) |
| STAR memory error (OOM) | Retry on `r5.4xlarge`; if still fails, mark `FAILED: OOM_ALIGNMENT` |
| STAR exits non-zero | Capture stderr; mark `FAILED: STAR_ERROR`; log to S3 |
| Low mapping rate < 50% | Mark `DISCARDED: LOW_MAPPING_RATE`; do not delete FASTQ immediately (keep 7 days for investigation) |
| FASTQ not found in S3 | Stage 1 may have failed silently; mark `FAILED: MISSING_INPUT`; trigger Stage 1 re-run |

**Spot interruption safety**: Alignment jobs are fully idempotent. STAR does not write partial output that would corrupt results — if interrupted, STAR output is incomplete and the job is retried from scratch.

### 8.3 Stage 3: Normalization Failures

| Failure Mode | Handling |
|---|---|
| R/DESeq2 script error | Capture stderr; write to `atlas-logs/deseq2-errors/`; notify operator via SNS |
| Insufficient samples for dispersion estimation | Detected in pre-check (Section 7.3); tissue skipped |
| Count matrix load error (malformed file) | Script identifies bad file from error; log offending count file S3 path; re-run remaining samples without it |

DESeq2 normalization uses **On-Demand instances** to avoid Spot interruption adding latency to the final output step.

### 8.4 Global Dead-Letter Queue

All failed Batch jobs publish their final status to an **SQS dead-letter queue** (`atlas-failed-jobs-dlq`). A daily Lambda aggregates the DLQ and sends a summary report via SNS to the operator, enabling batch remediation of systematic failures.

### 8.5 Idempotency Guarantee

Each pipeline stage checks DynamoDB state before starting. If a sample is already in a terminal state (`ALIGNED`, `DISCARDED`, `NORMALIZED`, or `FAILED`), the job exits immediately without re-processing. This allows safe re-submission of batch arrays after partial failures without risk of duplicate processing.

---

## 9. Cost Estimation

### 9.1 Compute Costs

Assumptions: us-east-1 Spot pricing (approximate, 2026); 7,250 samples; processing time as estimated.

| Stage | Instance | Spot Price/hr | Avg Duration | Cost/Sample | Total |
|---|---|---|---|---|---|
| Download (Stage 1) | c5.2xlarge | ~$0.10 | 30 min | $0.05 | ~$360 |
| Alignment (Stage 2) | r5.2xlarge | ~$0.12 | 60 min | $0.12 | ~$870 |
| Normalization (Stage 3) | r5.xlarge OD | ~$0.25 | 30 min × 20 tissues | — | ~$25 |

**Total compute estimate**: ~$1,255 (Spot, best case) to ~$3,500 (On-Demand fallback for alignment)

Index build (one-time): ~$1 (r5.4xlarge, ~2 hours)

### 9.2 Storage Costs

| Item | Size | Cost |
|---|---|---|
| FASTQ intermediates (peak, 2 TB × $0.023/GB/month) | ~2 TB peak, transient | ~$46/month while active (~1 month) |
| STAR count files (all 7,250 samples, ~1 MB each) | ~7 GB | ~$0.16/month |
| DESeq2 results (TSV, 20 tissues) | ~5 GB | ~$0.12/month |
| EFS (STAR index, 30 GB, ~$0.30/GB/month) | 30 GB | ~$9/month while running |
| S3 logs and audit | ~100 GB | ~$2.30/month |
| Reference data (FASTA + GTF + index in S3) | ~60 GB | ~$1.40/month |

**Total storage (during active processing, ~2 months)**: ~$60/month → ~$120 total

### 9.3 Data Transfer

SRA data access from `s3://sra-pub-run-odp/` within `us-east-1`: **$0** (AWS Open Data, same-region access)

S3 API requests (7,250 × multiple PUT/GET per stage): ~$15

### 9.4 Supporting Services

- NAT Gateway: ~$0.045/GB × 17 TB compressed = ~$765 (download egress via NAT)
  - **Optimization**: Use S3 VPC Gateway Endpoint for all S3 traffic — eliminates NAT Gateway charges for S3 access, reducing NAT costs to near zero.
- Step Functions: negligible for this workflow scale
- DynamoDB: < $5 (7,250 records × small payload)
- CloudWatch Logs: ~$10
- Secrets Manager: < $1

**Total estimated cost**: ~$1,400–$2,000 (with VPC Gateway Endpoint for S3), up to ~$3,500 with On-Demand alignment instances.

---

## 10. Testing Approach

### 10.1 Smoke Test (3–5 samples)

Before any full-scale run:
1. Select 1 sample per stage from 3 different tissue types (small files, ~200–500 MB compressed).
2. Run all three pipeline stages end-to-end.
3. Verify: FASTQ conversion produces paired-end files, STAR log shows >60% mapping, count files contain expected gene IDs, DESeq2 produces a TSV with non-zero values for known housekeeping genes (ACTB, GAPDH).
4. Verify DynamoDB state transitions are correct.
5. Verify S3 lifecycle cleanup fires (or simulate by manually deleting FASTQ and confirming alignment stage notices the deletion).

### 10.2 Tissue Pilot (50 samples, 1 tissue)

1. Select one well-characterized tissue (e.g., liver) with 50 SRA accessions.
2. Run full pipeline including DESeq2.
3. Compare STAR mapping rates against published GTEx quality benchmarks for the same tissue.
4. Verify output TSV matches expected range for known tissue-specific marker genes (e.g., ALB for liver).
5. Measure actual compute times and costs against estimates in Section 9 — calibrate before full run.

### 10.3 Security Validation

Before full-scale execution:
1. **IAM least-privilege audit**: Use IAM Access Analyzer to confirm no policy allows actions beyond what each role needs. Specifically verify Batch job roles cannot call `iam:*`, `ec2:*` outside defined needs, or access buckets outside the atlas prefix.
2. **Network reachability test**: Confirm Batch worker instances cannot receive inbound connections (security group audit). Confirm S3 access uses VPC Gateway Endpoint (not NAT).
3. **Container image scan**: Confirm ECR Image Scanning reports no Critical/High CVEs in the three pipeline containers before proceeding.
4. **Encryption verification**: Confirm all S3 objects are created with `x-amz-server-side-encryption: aws:kms` header.
5. **Secrets rotation test**: Rotate NCBI API key in Secrets Manager; verify the next job retrieves the new key.

### 10.4 Scale Test (500 samples, 5 tissues)

1. Run 500 samples across 5 tissue types (100 each).
2. Monitor Batch job throughput, Spot interruption rate, EFS read performance, and NAT Gateway bandwidth.
3. Tune `maxvCpus` in Batch compute environment, Spot bid percentage, and concurrent job limits.
4. Validate DLQ dead-letter queue captures failures correctly.
5. Verify per-sample cost aligns with Section 9 estimates.

---

## 11. Security Architecture

This section is the primary analytical focus of this plan. It examines confidentiality, integrity, authentication, and accountability across the entire pipeline surface.

### 11.1 Threat Model & Attack Surface Analysis

#### Trust Boundaries

```
[NCBI SRA (untrusted external data)] → [Download container] → [S3 staging]
[ECR (trusted internal images)]       → [Batch workers]      → [S3 results]
[Operator/CI (trusted)             ]  → [Step Functions]     → [DynamoDB]
```

The central security assumption: **NCBI SRA data is externally-sourced and must be treated as untrusted input**. Although it is publicly available and generally benign, the pipeline must not assume that SRA files are safe to process without isolation.

#### Attack Surface Inventory

| Attack Surface | Threat | Severity |
|---|---|---|
| **SRA data (malicious files)** | Crafted SRA file exploits fasterq-dump or STAR buffer overflow | High |
| **SRA metadata injection** | Attacker modifies SRA accession list (e.g., via supply chain in upstream metadata query) to include non-human or harmful accessions | Medium |
| **Docker image supply chain** | Compromised base image in ECR (e.g., pulled from Docker Hub) introduces backdoor | High |
| **IAM overpermission** | Batch job role allows `s3:*` or `iam:*`; compromised worker escalates privileges | Critical |
| **S3 bucket misconfiguration** | Public access block removed accidentally; intermediate FASTQ files exposed | High |
| **Credentials in environment variables** | NCBI API key set as Batch job environment variable instead of Secrets Manager | High |
| **EFS write access by workers** | Alignment job with write access to EFS corrupts shared STAR index | High |
| **Step Functions over-triggering** | Unauthorized StartExecution call submits thousands of Batch jobs (cost attack) | Medium |
| **CloudTrail disabled** | Attacker disables auditing before exfiltrating results | High |
| **Unencrypted S3 objects** | Intermediate FASTQ files (containing human-origin sequences) written without encryption | Medium |
| **Long-lived IAM credentials** | Human operator uses IAM access keys instead of SSO; key leaked | High |
| **Unrestricted outbound from workers** | Compromised container exfiltrates data or downloads malicious payloads | Medium |

### 11.2 Identity & Access Management

#### Principle of Least Privilege — Per-Role Design

All Batch jobs use **EC2 instance profiles** (temporary credentials via instance metadata service). No long-lived access keys are used anywhere in the pipeline.

**Role: `AtlasDownloadJobRole`**
```json
{
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": "arn:aws:s3:::sra-pub-run-odp/*"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:DeleteObject"],
      "Resource": [
        "arn:aws:s3:::atlas-staging-{acct}/fastq/*",
        "arn:aws:s3:::atlas-staging-{acct}/sra/*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": ["dynamodb:UpdateItem", "dynamodb:GetItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:{acct}:table/atlas-pipeline-state"
    },
    {
      "Effect": "Allow",
      "Action": ["secretsmanager:GetSecretValue"],
      "Resource": "arn:aws:secretsmanager:us-east-1:{acct}:secret:/atlas/ncbi-api-key-*"
    },
    {
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:us-east-1:{acct}:log-group:/aws/batch/atlas-download:*"
    }
  ]
}
```

**Role: `AtlasAlignmentJobRole`**
- `s3:GetObject` on `atlas-staging-{acct}/fastq/*` (read FASTQ)
- `s3:PutObject` on `atlas-staging-{acct}/counts/*` (write counts)
- `s3:DeleteObject` on `atlas-staging-{acct}/fastq/{jobId}/*` (cleanup own FASTQ)
- `elasticfilesystem:ClientMount` on EFS (read-only)
- `dynamodb:UpdateItem` + `dynamodb:GetItem` on `atlas-pipeline-state`
- `logs:PutLogEvents` on `/aws/batch/atlas-alignment`
- **No permissions on `atlas-results-{acct}/`** — alignment jobs cannot write final results

**Role: `AtlasNormalizeJobRole`**
- `s3:GetObject` on `atlas-staging-{acct}/counts/*`
- `s3:PutObject` on `atlas-results-{acct}/*`
- `dynamodb:UpdateItem` on `atlas-pipeline-state`
- `logs:PutLogEvents` on `/aws/batch/atlas-normalize`
- **No permissions on FASTQ prefix** — normalization jobs cannot access raw sequence data

**Role: `AtlasOrchestratorRole`** (for Step Functions + Lambda)
- `batch:SubmitJob`, `batch:DescribeJobs`, `batch:TerminateJob` on atlas job queues only
- `dynamodb:Query`, `dynamodb:GetItem`, `dynamodb:UpdateItem` on `atlas-pipeline-state`
- `sns:Publish` on `atlas-notifications` topic
- `states:StartExecution` restricted to atlas state machines only
- **No S3 permissions** — orchestrator does not touch data directly

#### Blocking Privilege Escalation

Apply an IAM Permission Boundary to all pipeline roles:

```json
{
  "Statement": [{
    "Effect": "Allow",
    "Action": "*",
    "Resource": "*",
    "Condition": {
      "StringEquals": {"aws:RequestedRegion": "us-east-1"}
    }
  },
  {
    "Effect": "Deny",
    "Action": ["iam:*", "sts:AssumeRole", "organizations:*", "account:*"],
    "Resource": "*"
  }]
}
```

This boundary prevents any pipeline role from creating new IAM entities, assuming other roles, or making cross-region API calls — even if the role's primary policy is overly broad.

#### IMDSv2 Enforcement

All EC2 instances in the Batch compute environments must use **IMDSv2** (Instance Metadata Service v2) exclusively. This prevents SSRF attacks from within containers from accessing the instance metadata endpoint to steal temporary credentials.

Launch template configuration:
```json
{
  "MetadataOptions": {
    "HttpTokens": "required",
    "HttpPutResponseHopLimit": 1,
    "HttpEndpoint": "enabled"
  }
}
```

Setting `HttpPutResponseHopLimit: 1` ensures that containers inside Docker (one network hop away from the host) cannot reach the IMDS endpoint — only the host itself can obtain credentials. This is a critical defense-in-depth control for containerized Batch jobs.

#### Human Operator Access

Human operators (engineers running/monitoring the pipeline) should authenticate via **AWS IAM Identity Center (SSO)** using time-limited role sessions (max 8 hours). No long-lived IAM access keys are issued. The AWS CLI is configured with `aws configure sso`.

Multi-factor authentication (MFA) is enforced at the Identity Center level for all human operators.

### 11.3 Network Security

#### VPC Architecture

```
VPC: 10.0.0.0/16
  ├── Private Subnet A: 10.0.1.0/24 (us-east-1a)  — Batch compute, EFS
  ├── Private Subnet B: 10.0.2.0/24 (us-east-1b)  — Batch compute, EFS
  ├── Public Subnet A:  10.0.10.0/24 (us-east-1a)  — NAT Gateway only
  └── Public Subnet B:  10.0.11.0/24 (us-east-1b)  — NAT Gateway only

No Batch workers have public IP addresses.
All S3 and DynamoDB access via VPC Gateway Endpoints.
All other AWS service access (Secrets Manager, ECR, CloudWatch) via VPC Interface Endpoints.
```

#### VPC Gateway and Interface Endpoints

| Service | Endpoint Type | Purpose |
|---|---|---|
| S3 | Gateway | Eliminates NAT Gateway charges for S3 (billions of object operations) |
| DynamoDB | Gateway | State table access without internet routing |
| ECR API + ECR DKR | Interface | Container image pulls without internet |
| Secrets Manager | Interface | NCBI API key retrieval |
| CloudWatch Logs | Interface | Log delivery |
| Batch | Interface | Job status updates |
| Step Functions | Interface | State machine transitions |

With these endpoints, Batch workers have **no need to route through the NAT Gateway for any AWS service**. The NAT Gateway is only required for NCBI SRA downloads (public internet access to `s3://sra-pub-run-odp/` via HTTPS, and potentially for SRA Toolkit NCBI API calls).

#### Security Groups

**`sg-alignment-workers`**:
```
Inbound:  DENY all
Outbound: ALLOW TCP 443 to 0.0.0.0/0  (HTTPS: SRA, NCBI APIs)
          ALLOW TCP 2049 to EFS mount targets (NFS for genome index)
          DENY all other
```

**`sg-efs-mount`**:
```
Inbound:  ALLOW TCP 2049 from sg-alignment-workers only
Outbound: DENY all
```

No inbound traffic is permitted to any Batch worker from outside the VPC. Workers are outbound-only for AWS services (via endpoints) and HTTPS for NCBI access.

#### DNS and Hostname Validation

SRA Toolkit downloads from `s3://sra-pub-run-odp/` via HTTPS with AWS SDK certificate validation. Ensure the container environment does not disable SSL certificate verification (`SSL_CERT_FILE` environment variable points to valid CA bundle inside the container). This prevents MITM attacks on S3 downloads.

### 11.4 Supply Chain Security

#### Container Image Strategy

All pipeline containers are built from **minimal base images** and stored in **Amazon ECR** with immutable tags.

**Image hierarchy**:
```
public.ecr.aws/amazonlinux/amazonlinux:2023  (pinned by digest)
  └── atlas-tools/base:{version}             (adds SRA Toolkit, STAR, R, DESeq2)
        ├── atlas-tools/download:{version}
        ├── atlas-tools/align:{version}
        └── atlas-tools/normalize:{version}
```

**Key controls**:

1. **Never pull from Docker Hub at runtime.** All images are pre-pulled into ECR during build. Docker Hub images are not trusted at pipeline execution time.

2. **Pin base images by digest**, not by tag:
   ```dockerfile
   FROM public.ecr.aws/amazonlinux/amazonlinux@sha256:abc123...
   ```

3. **ECR image scanning**: Enable **Amazon Inspector** for ECR, configured to block deployment if any **Critical** CVE is present in the container. Automated scanning triggers on every push to ECR.

4. **No package installation at container startup.** All tools (SRA Toolkit, STAR, R, DESeq2 and dependencies) are installed at container build time. The container must not execute `apt-get install`, `pip install`, or `R --e install.packages()` at runtime — doing so would bypass the supply chain scan and could introduce malicious packages.

5. **SBOM generation**: Each container build generates a Software Bill of Materials (SBOM) stored in `atlas-reference-{acct}/sbom/{image-name}-{version}.json`. This enables rapid CVE assessment when new vulnerabilities are disclosed.

6. **Dockerfile linting and signing**: All Dockerfiles pass `hadolint` checks in CI. Images are signed with **AWS Signer** (or Notation) and ECR is configured to reject unsigned images.

7. **R package provenance**: The DESeq2 R package and all dependencies are installed from a **locked renv lockfile** pinned to specific CRAN snapshot dates (Posit Package Manager). This prevents `install.packages()` from installing unexpected versions.

#### SRA Toolkit and STAR Version Pinning

- SRA Toolkit version is pinned in the Dockerfile (e.g., `sratoolkit.3.1.1`), downloaded from the official NCBI releases with SHA256 checksum verification in the Dockerfile `RUN` step.
- STAR version is pinned (e.g., `2.7.11b`), compiled from source or installed from a trusted binary with checksum verification.
- Version information is embedded in all alignment job DynamoDB records for full reproducibility.

### 11.5 Data Protection

#### Encryption at Rest

All S3 buckets have **default encryption enforced via S3 bucket policy**:

```json
{
  "Statement": [{
    "Effect": "Deny",
    "Principal": "*",
    "Action": "s3:PutObject",
    "Resource": "arn:aws:s3:::atlas-staging-{acct}/*",
    "Condition": {
      "StringNotEquals": {
        "s3:x-amz-server-side-encryption": "aws:kms"
      }
    }
  }]
}
```

This bucket policy rejects any `PutObject` call that does not request KMS encryption — even if an IAM policy would otherwise permit it. This prevents misconfigured clients from writing unencrypted objects.

A **dedicated KMS CMK** (`atlas-data-key`) is used for all pipeline S3 data:
- Key policy allows encryption/decryption only by named pipeline roles
- Key rotation enabled (annual, AWS-managed)
- CloudTrail captures all `kms:Decrypt` and `kms:GenerateDataKey` calls, providing a record of every data access

**EFS encryption**: The EFS file system for the STAR genome index is encrypted at rest using an AWS-managed KMS key.

**DynamoDB encryption**: DynamoDB table `atlas-pipeline-state` uses AWS-managed encryption (SSE enabled, default for all DynamoDB tables since 2018).

#### Encryption in Transit

- All S3 API calls use HTTPS (enforced via S3 bucket policy `aws:SecureTransport: true` condition on all actions)
- All EFS mount traffic uses encryption in transit (NFS over TLS, enabled in `efsVolumeConfiguration`)
- All inter-service communication (DynamoDB, Secrets Manager, CloudWatch) uses HTTPS via VPC Interface Endpoints (TLS)

#### S3 Block Public Access

All pipeline S3 buckets have **S3 Block Public Access** settings at both the bucket and account level:
```
BlockPublicAcls: true
IgnorePublicAcls: true
BlockPublicPolicy: true
RestrictPublicBuckets: true
```

Account-level Block Public Access is enabled to prevent future bucket creation from accidentally being public.

#### Bucket Versioning and Object Lock

- `atlas-results-{acct}/`: **Versioning enabled**. Final outputs are never silently overwritten. If a normalization job is accidentally re-run, the previous result is preserved.
- `atlas-results-{acct}/`: **S3 Object Lock (Compliance mode, 90-day retention)** for final results. This prevents deletion of results (even by the bucket owner) for 90 days after creation — protecting against accidental or malicious deletion of published scientific outputs.
- Staging buckets: Versioning optional (intermediates are reproducible from source).

#### Public vs. Controlled Data Classification

The SRA data processed by this pipeline is **publicly available** (not dbGaP controlled-access). However:
- FASTQ files contain raw sequence reads from human donors. Even though the data is public, it represents human genomic information and should be treated with appropriate care.
- The processed outputs (gene expression matrices) are not sensitive in isolation (they represent aggregate expression patterns, not individual variant calls).
- If any dbGaP controlled-access accessions are inadvertently included in the sample list, they must not be processed in this pipeline without a Data Access Agreement. A pre-flight check (against NCBI API) validates that all accessions in the input list are open-access before the pipeline submits any jobs.

### 11.6 Secrets Management

#### NCBI API Key

SRA Toolkit can be configured with an NCBI API key to increase rate limits (from 3 to 10 requests/second). The key is stored in **AWS Secrets Manager** at path `/atlas/ncbi-api-key`.

At runtime, the download container retrieves the secret:
```bash
export NCBI_API_KEY=$(aws secretsmanager get-secret-value \
  --secret-id /atlas/ncbi-api-key \
  --query 'SecretString' --output text)
```

**The API key is never:**
- Hard-coded in a Dockerfile or script
- Passed as a Batch job environment variable (visible in Batch console and CloudTrail)
- Written to disk or logged

Rotation: NCBI API keys are rotated quarterly. Secrets Manager rotation is automated via a Lambda function that generates a new NCBI API key and updates the secret.

#### No Credentials in Container Images

A pre-commit hook and CI scan (using `truffleHog` or `gitleaks`) blocks any commit that contains:
- AWS access key patterns (`AKIA...`)
- Secrets Manager secret values
- NCBI API keys or tokens
- Private SSH keys

ECR image scanning does not scan for embedded secrets — explicit secret scanning in CI is required.

### 11.7 Data Integrity & Provenance

#### SRA Checksum Verification

SRA Toolkit's `prefetch` validates the MD5 checksum of downloaded SRA files against NCBI's manifest. The pipeline asserts this check passed by inspecting the SRA Toolkit exit code and log:

```bash
prefetch --verify yes --output-directory /tmp/sra ${ACCESSION}
if [ $? -ne 0 ]; then
  echo "CHECKSUM_FAILED: ${ACCESSION}" >&2
  exit 1
fi
```

#### FASTQ Integrity

After `fasterq-dump` completes and before FASTQ upload to S3, the pipeline computes a SHA256 hash of each FASTQ file and records it in DynamoDB. When the alignment job downloads the FASTQ, it re-computes the hash and aborts if it does not match, detecting S3 corruption or MITM.

```bash
sha256sum /tmp/fastq/${ACCESSION}_1.fastq.gz | awk '{print $1}'
```

#### Count File Integrity

STAR output (`ReadsPerGene.out.tab`) is SHA256-hashed and the hash stored in DynamoDB alongside the S3 path. DESeq2 normalization jobs verify count file integrity before loading.

#### Provenance Record

Each final TSV in `atlas-results-{acct}/{tissue}/` is accompanied by a provenance JSON:

```json
{
  "pipeline_version": "1.0.0",
  "run_id": "atlas-run-20260318",
  "tissue": "liver",
  "reference_genome": "GRCh38",
  "ensembl_release": "112",
  "star_version": "2.7.11b",
  "deseq2_version": "1.44.0",
  "sample_count": 143,
  "discarded_samples": 12,
  "samples": [
    {"accession": "SRR...", "mapping_rate": 0.82, "counts_sha256": "abc..."}
  ],
  "output_sha256": "def...",
  "generated_at": "2026-03-18T14:41:00Z"
}
```

This file enables full reproduction of any atlas output and provides integrity verification for downstream consumers (researchers, pharmacogenomics tools).

#### STAR Index Integrity

The STAR genome index stored on EFS is validated at Batch environment startup against a known SHA256 manifest:
```bash
sha256sum -c /mnt/efs/star-index/GRCh38-ensembl/manifest.sha256
```
If the check fails, the compute environment is halted and an alert is sent. This protects against accidental or malicious index corruption on EFS.

### 11.8 Audit & Accountability

#### CloudTrail

**AWS CloudTrail** is enabled for all API calls in the AWS account, with:
- Multi-region trail (captures all regions, preventing logging gaps if a resource is accidentally created in another region)
- Log file integrity validation enabled (CloudTrail signs log files; tampering is detectable)
- Logs delivered to `atlas-logs-{acct}/cloudtrail/` with S3 Object Lock (write-once, 1-year retention)
- CloudTrail S3 bucket in a **separate, log-only AWS account** (if multi-account setup is feasible) to prevent an attacker with access to the main account from deleting CloudTrail logs

Key events to monitor in CloudTrail:
- `DeleteBucketEncryption` or `PutBucketPolicy` (potential weakening of encryption)
- `DisableTrail` or `DeleteTrail` (audit destruction)
- `AttachRolePolicy` or `CreatePolicy` (privilege escalation)
- `batch:SubmitJob` with job queue = atlas queues (pipeline triggering)
- `kms:DisableKey` (encryption key destruction)

#### CloudWatch Alarms

| Alarm | Trigger | Response |
|---|---|---|
| `atlas-high-failure-rate` | >10% of Batch jobs failed in 1 hour | SNS → operator |
| `atlas-iam-escalation` | CloudTrail: `iam:AttachRolePolicy` from pipeline role | SNS → security team |
| `atlas-public-access` | CloudTrail: `s3:PutBucketAcl` or `DeletePublicAccessBlock` | Immediate SNS alert |
| `atlas-cloudtrail-disabled` | CloudTrail: `cloudtrail:StopLogging` | Immediate SNS alert |
| `atlas-kms-key-disabled` | CloudTrail: `kms:DisableKey` on atlas key | Immediate SNS alert |
| `atlas-spot-interruption` | Batch job state = FAILED with reason SPOT_INTERRUPTION > 20% | SNS → review spot bid |

#### Per-Sample Processing Log

Each Batch job writes a structured log to CloudWatch Logs (`/aws/batch/atlas-{stage}`) and also to `atlas-logs-{acct}/per-sample/{accession}.log`:

```json
{
  "accession": "SRR12345678",
  "tissue": "liver",
  "stage": "alignment",
  "batch_job_id": "abc123",
  "batch_job_attempt": 1,
  "instance_type": "r5.2xlarge",
  "instance_id": "i-0123456789abcdef0",
  "star_version": "2.7.11b",
  "mapping_rate_unique": 0.823,
  "total_reads": 45234567,
  "uniquely_mapped": 37232883,
  "reference_genome": "GRCh38",
  "ensembl_release": "112",
  "duration_seconds": 3421,
  "status": "SUCCESS",
  "counts_s3_path": "s3://atlas-staging-.../counts/SRR12345678/",
  "counts_sha256": "abc123..."
}
```

This log serves as the **accountability record**: for any output in the atlas, the exact tool version, instance, reference data, and processing parameters can be reconstructed.

#### DynamoDB as Authoritative State Record

DynamoDB TTL is **not set** on the `atlas-pipeline-state` table — records are retained indefinitely for audit purposes. DynamoDB Point-in-Time Recovery (PITR) is enabled, providing 35 days of rollback capability for the state table.

#### Cost Accountability

AWS Cost Allocation Tags are applied to all pipeline resources:
```
Project: TranscriptomicsAtlas
Stage: Download | Alignment | Normalization
RunId: atlas-run-{YYYYMMDD}
```

This allows post-hoc cost attribution per stage and per run. AWS Budgets is configured with an alert at $500 increments during processing, with an automatic SNS notification if total run cost exceeds $5,000 (2× the expected estimate — a signal that something is wrong).

### 11.9 Compliance Considerations

#### NCBI Data Use Policies

The pipeline processes only **open-access SRA data** (not dbGaP controlled-access). Key requirements:
- A pre-pipeline check queries the NCBI API for each accession to confirm `access_type: public`.
- Any accession returning `controlled_access` is removed from the input list and logged with a warning. The pipeline halts if > 1% of accessions are controlled-access (suggesting a systematic metadata problem).
- The pipeline run records the NCBI API response confirming public access status for each accession in DynamoDB.

#### AWS Shared Responsibility Model

AWS manages physical security, hypervisor isolation, and network infrastructure. The pipeline team is responsible for:
- IAM configuration
- S3 bucket policies and encryption
- Container image security
- Network security group configuration
- Monitoring and incident response

#### GDPR / Data Residency

Raw SRA sequence data from human donors is processed. Although publicly available:
- All processing occurs in `us-east-1`. No data is transferred to other regions.
- No personal identifiers are associated with processed outputs (expression matrices are aggregate, anonymous).
- The pipeline does not re-identify individuals from expression data.
- If the organization is subject to GDPR, the legal basis for processing is "scientific research" (Article 89 GDPR). A Data Protection Impact Assessment (DPIA) is recommended before publication of the atlas.

#### Vulnerability Management

- AWS Inspector monitors all EC2 instances and ECR images for CVEs.
- Weekly automated dependency updates (Dependabot or Renovate) for container base images.
- Critical CVEs in pipeline tools (SRA Toolkit, STAR, DESeq2) trigger an immediate rebuild and redeployment of affected containers.

### 11.10 Incident Response Posture

#### Scenario: Compromised Batch Worker

If a Batch worker instance is suspected to be compromised (e.g., via exploitation of a STAR buffer overflow on a malformed SRA file):

1. **Isolate**: Modify security group `sg-alignment-workers` to revoke all outbound rules. The instance cannot exfiltrate data.
2. **Revoke credentials**: Call `aws iam create-virtual-mfa-device` — wait, instead call the IAM role session management. Since workers use instance profile credentials (rotated every 6 hours by default), revoke by removing the instance from the compute environment and tagging the IAM role for investigation.
3. **Snapshot**: Take an EBS snapshot of the affected instance's root volume and scratch volume for forensic analysis.
4. **Terminate**: Terminate the instance. The Batch job will be retried on a clean instance.
5. **Review**: Inspect CloudWatch Logs for the affected job's container output. Check CloudTrail for any unusual API calls from the instance's IAM role in the 60 minutes before detection.
6. **Update**: If exploitation was via a known CVE in a tool, rebuild and re-scan the container image before resuming the pipeline.

The damage radius is limited: the compromised worker's IAM role can only write to the `atlas-staging/counts/` prefix and read from `atlas-staging/fastq/`. It cannot access results, other sample data, or any AWS service outside the pipeline.

#### Scenario: S3 Bucket Misconfiguration

AWS Config rule `s3-bucket-public-access-prohibited` is enabled. Any removal of the Block Public Access setting triggers:
1. AWS Config automatic remediation: re-enables Block Public Access
2. CloudWatch Alarm triggers SNS notification to security team
3. CloudTrail records the identity and time of the `DeletePublicAccessBlock` API call

---

## 12. Self-Assessment

### Blind Spots

1. **Bioinformatics-specific quality controls**: This plan covers mapping rate thresholds and sample count minimums but de-emphasizes RNA-seq-specific QC metrics that a bioinformatics specialist would prioritize: ribosomal RNA contamination rates, strand-specificity consistency across samples, 5'-3' read coverage bias (a proxy for RNA degradation), and duplicate read rates. These affect downstream DESeq2 accuracy but were subordinated to security and infrastructure concerns in this analysis.

2. **SRA Toolkit configuration complexity**: The SRA Toolkit has non-trivial configuration requirements (cloud credentials for SRA, `vdb-config` settings, cache directories). This plan describes the high-level approach but does not detail the specific `vdb-config` entries needed to redirect SRA downloads to the AWS S3 bucket rather than NCBI's FTP servers — a configuration that is critical for performance and cost but technically finicky.

3. **DESeq2 normalization design choices**: The normalization stage is treated as a black box in this plan. A statistical perspective would interrogate whether DESeq2 size-factor normalization is appropriate across heterogeneous SRA samples (which may have different library preparation protocols, sequencing depths, and dates), whether batch correction is needed before normalization, and whether the per-tissue grouping is statistically sound. These choices affect the scientific validity of the atlas more than any infrastructure decision.

### Low Confidence Areas

1. **STAR genome index size on EFS**: The plan assumes the `toplevel` GRCh38 FASTA (which includes unlocalized scaffolds) produces a STAR index of ~30 GB. If the actual index size approaches 40 GB, `r5.2xlarge` (64 GB RAM) may have insufficient headroom when combined with OS overhead and STAR working memory. The actual index size should be measured during the smoke test (Section 10.1) before committing to instance sizing.

2. **Spot interruption rate**: The cost estimates and timing assume ~65% Spot discount and low interruption rates for `r5.2xlarge`. Spot availability for memory-optimized instances in us-east-1 is generally good, but at 500 concurrent instances (the recommended concurrency cap), Spot capacity could become constrained. The actual interruption rate during the scale test (Section 10.4) will determine whether On-Demand fallback for alignment jobs is needed.

3. **NCBI SRA download throughput via S3**: The NCBI Open Data bucket `s3://sra-pub-run-odp/` provides free same-region access, but NCBI may enforce per-account rate limits or have different access patterns for bulk downloads. The actual throughput achievable by 100 concurrent download jobs is uncertain and should be measured in the tissue pilot (Section 10.2).

### Suggestions for Other Analytical Perspectives

1. **Performance perspective**: Examine whether the three-stage sequential pipeline could be pipelined more aggressively — specifically, whether FASTQ files can be streamed directly to STAR without writing to S3 (using named pipes or a streaming interface), eliminating Stage 1→2 storage I/O. The current design prioritizes simplicity and recoverability over throughput.

2. **Maintainability perspective**: The plan recommends a custom per-sample DynamoDB state table, custom provenance JSON generation, and custom per-sample log parsing. A maintainability-focused review should examine whether AWS Batch's native array job status, Step Functions execution history, and CloudWatch Insights provide sufficient observability without custom instrumentation — reducing the operational surface area.

3. **Cost optimization perspective**: The plan recommends EFS for genome index distribution (simple, always-available) over AMI pre-baking (faster, cheaper per-job, but more complex to maintain). A cost-focused analysis should quantify the EFS cost (storage + throughput for 7,250 concurrent reads) versus AMI approach, and also examine whether `fsx:Lustre` (significantly faster for parallel reads) is justified for the genome index given the alignment job duration.
