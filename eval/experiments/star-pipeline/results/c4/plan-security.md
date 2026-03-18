# Plan

## AWS RNA-seq Transcriptomics Atlas Pipeline: Security-Focused Implementation Plan

**Perspective**: Security (Confidentiality, Integrity, Authentication, Accountability)
**Date**: 2026-03-18
**Scale**: ~7,250 SRA samples, ~17 TB compressed, 20 human tissue types

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Threat Model](#2-threat-model)
3. [Architecture Overview](#3-architecture-overview)
4. [Identity and Access Management](#4-identity-and-access-management)
5. [Network Security](#5-network-security)
6. [Pipeline Orchestration](#6-pipeline-orchestration)
7. [Resource Management and Instance Sizing](#7-resource-management-and-instance-sizing)
8. [Data Flow and Storage Lifecycle](#8-data-flow-and-storage-lifecycle)
9. [STAR Genome Index Distribution](#9-star-genome-index-distribution)
10. [Error Handling and Resilience](#10-error-handling-and-resilience)
11. [Quality Filtering](#11-quality-filtering)
12. [Container Security and Supply Chain](#12-container-security-and-supply-chain)
13. [Secrets Management](#13-secrets-management)
14. [Audit, Logging, and Accountability](#14-audit-logging-and-accountability)
15. [Data Integrity Controls](#15-data-integrity-controls)
16. [Cost Estimation](#16-cost-estimation)
17. [Testing Approach](#17-testing-approach)
18. [Security Risk Register](#18-security-risk-register)

---

## 1. Executive Summary

This plan describes the design of a scalable, secure AWS-based RNA-seq processing pipeline that ingests ~7,250 publicly available SRA files (~17 TB compressed) across 20 human tissue types and produces uniformly normalized gene expression matrices (the Transcriptomics Atlas). The pipeline runs in AWS us-east-1 — the same region as NCBI's SRA mirror — to eliminate cross-region egress costs and maximize download throughput.

The three processing stages (Download/Convert → STAR Alignment → DESeq2 Normalization) are orchestrated by AWS Step Functions and executed on AWS Batch with Spot Instances to minimize cost. STAR's large memory footprint (~30 GB for the GRCh38 index) drives instance selection, and the index is distributed via an S3-backed pre-warm step rather than shared NFS to avoid a single point of latency.

Although the input SRA data is publicly available, the pipeline infrastructure, intermediate data, and output expression matrices are organizational assets requiring confidentiality, integrity, and accountability controls. Additionally, RNA-seq data from human subjects — even when de-identified — carries residual re-identification risk, and NCBI controlled-access (dbGaP) data must never enter this open-access pipeline. Security controls are therefore designed as first-class pipeline requirements, not bolt-ons.

**Key security findings flagged throughout this plan**:
- IAM roles must use per-stage least-privilege scoping; a single broad Batch job role is a significant attack surface.
- S3 output buckets must never be public; expression matrices are the organization's primary intellectual product.
- SRA file checksums must be verified before conversion; corrupted data produces scientifically invalid results.
- Container images for STAR and DESeq2 must be pinned by digest and scanned; bioinformatics environments have large transitive dependency footprints.
- NCBI API keys for SRA metadata queries must be stored in Secrets Manager, not in container environment variables.
- All EC2 Spot workers must block the IMDSv1 metadata endpoint; IMDSv2 with session tokens is mandatory.
- CloudTrail and S3 access logs provide the audit trail required for scientific reproducibility and accountability.

---

## 2. Threat Model

### 2.1 Assets and Sensitivity Classification

| Asset | Classification | Rationale |
|---|---|---|
| SRA input files (downloaded) | Public data, but pipeline-controlled | Public NCBI content; re-identification risk if linked to phenotype |
| FASTQ intermediate files | Internal / transient | Expanded form of SRA; deleted after alignment |
| STAR alignment outputs (BAM/count tables) | Internal | Per-sample counts; scientific value |
| Normalized expression matrices (TSV) | Confidential / Intellectual Property | Primary deliverable; competitive research value |
| STAR genome index | Internal reference | Large pre-built artifact; integrity-critical |
| NCBI API keys | Secret | Rate-limit bypass; NCBI account abuse |
| AWS IAM credentials | Secret | Full infrastructure compromise if leaked |
| Pipeline logs and QC metrics | Internal | Sample provenance and audit trail |
| Sample metadata / SRA accession lists | Internal | Reveals experimental scope and tissue selections |

### 2.2 Primary Threat Actors

1. **External adversary** — targets S3 buckets containing expression matrices or misuse of open IAM policies
2. **Compromised container** — bioinformatics tool with supply-chain backdoor exfiltrates data or pivots to AWS metadata endpoint
3. **Insider threat** — unauthorized access to expression matrices or modification of normalization parameters
4. **Accidental misconfiguration** — S3 bucket made public, overly permissive IAM role, unencrypted output data
5. **Data poisoning** — malformed or adversarially crafted SRA file causes pipeline failure or produces incorrect counts
6. **Cost exploitation** — runaway Spot fleet or intentional resource abuse increases operational costs

### 2.3 Attack Surface Map

```
External Internet
     │
     │  (NCBI SRA download via AWS PrivateLink / public endpoint)
     ▼
┌─────────────────────────────────────────────────────────────────┐
│                       VPC (us-east-1)                          │
│                                                                 │
│  ┌──────────────┐    ┌─────────────┐    ┌────────────────────┐ │
│  │  Step        │    │  SQS Queues │    │  AWS Batch         │ │
│  │  Functions   │───▶│  (per stage)│───▶│  Compute Envs      │ │
│  │  Orchestrator│    │             │    │  (Spot EC2)        │ │
│  └──────┬───────┘    └─────────────┘    └────────┬───────────┘ │
│         │                                         │             │
│         │ VPC Endpoints                           │ IAM Role    │
│         ▼                                         ▼             │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │                  Amazon S3 (private buckets)              │  │
│  │  atlas-sra-downloads/  atlas-fastq-tmp/  atlas-results/  │  │
│  │  atlas-star-index/     atlas-logs/                       │  │
│  └──────────────────────────────────────────────────────────┘  │
│                                                                 │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │  Supporting Services (all via VPC endpoints)             │  │
│  │  Secrets Manager | CloudWatch | ECR | SSM Parameter Store│  │
│  └──────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────┘

Attack surfaces:
[A1] SRA download endpoint → tampered or poisoned files
[A2] Container images → supply-chain compromise
[A3] EC2 Instance Metadata Service → credential theft if IMDSv1
[A4] S3 bucket policies → accidental public exposure
[A5] IAM roles → privilege escalation if over-permissioned
[A6] Secrets Manager → NCBI keys or other credentials exposure
[A7] Step Functions state → workflow manipulation
[A8] SQS queues → job injection if not protected
[A9] ECR image tags → mutable tag attacks
```

### 2.4 Out-of-Scope Threats

- Physical data center security (managed by AWS)
- NCBI SRA repository integrity (trusted public institution)
- Human re-identification from normalized expression matrices alone (managed by access policy, out of pipeline scope)

---

## 3. Architecture Overview

### 3.1 High-Level Pipeline Flow

```
                    ┌─────────────────────────────────────┐
                    │         Step Functions               │
                    │  (state machine per tissue type)     │
                    └──────┬──────────┬──────────┬─────────┘
                           │          │          │
               ┌───────────┘    ┌─────┘    ┌─────┘
               ▼                ▼          ▼
  ┌──────────────────┐  ┌──────────────┐  ┌─────────────────┐
  │ Stage 1: Download│  │ Stage 2:     │  │ Stage 3:        │
  │ AWS Batch Job    │  │ Alignment    │  │ Normalization   │
  │ prefetch +       │  │ AWS Batch    │  │ AWS Batch       │
  │ fasterq-dump     │  │ STAR         │  │ DESeq2 (R)      │
  └──────────┬───────┘  └──────┬───────┘  └─────────┬───────┘
             │                 │                     │
             ▼                 ▼                     ▼
     S3: atlas-fastq-tmp  S3: atlas-counts      S3: atlas-results
     (lifecycle: 7 days)  (lifecycle: 30 days)  (persistent)
```

### 3.2 AWS Services Used

| Service | Purpose | Security Implication |
|---|---|---|
| AWS Batch | Execute per-sample compute jobs | Job roles, compute env isolation |
| Step Functions | Orchestrate stage dependencies | Workflow integrity, execution logs |
| S3 | Intermediate and output storage | Bucket policies, encryption, versioning |
| SQS | Decouple stages, buffer job submissions | Queue access control |
| ECR | Private container registry | Image signing, vulnerability scanning |
| Secrets Manager | NCBI API keys | Rotation, access auditing |
| CloudTrail | API audit logging | Immutable audit trail |
| CloudWatch Logs | Job-level logging | Centralized log retention |
| VPC Endpoints | Private service access | Eliminate internet exposure |
| IAM | Identity and permission control | Least-privilege enforcement |
| KMS | Encryption key management | S3 SSE-KMS, secrets encryption |
| AWS Config | Configuration compliance | Detect misconfigurations |
| Security Hub | Aggregated security findings | Alert on policy violations |

---

## 4. Identity and Access Management

### 4.1 IAM Design Principles

This pipeline uses **four distinct IAM roles** — one per actor class — following least-privilege scoping. A single "pipeline role" with broad S3 access is the most common IAM mistake in bioinformatics pipelines and is explicitly rejected here.

```
┌───────────────────────────────────────────────────────────┐
│                     IAM Role Hierarchy                    │
│                                                           │
│  atlas-orchestrator-role      (Step Functions)            │
│  ├── PassRole to Batch job roles only                     │
│  ├── StartExecution on own state machine                  │
│  └── DescribeExecution, SQS:SendMessage                  │
│                                                           │
│  atlas-download-job-role      (Stage 1 Batch)             │
│  ├── S3:GetObject on ncbi-sra/* (public SRA bucket)       │
│  ├── S3:PutObject on atlas-fastq-tmp/${SAMPLE_ID}/*       │
│  ├── S3:PutObject on atlas-logs/${SAMPLE_ID}/stage1/*     │
│  ├── SecretsManager:GetSecretValue on ncbi-api-key        │
│  └── NO access to atlas-counts/ or atlas-results/        │
│                                                           │
│  atlas-alignment-job-role     (Stage 2 Batch)             │
│  ├── S3:GetObject on atlas-fastq-tmp/${SAMPLE_ID}/*       │
│  ├── S3:GetObject on atlas-star-index/*                   │
│  ├── S3:PutObject on atlas-counts/${SAMPLE_ID}/*          │
│  ├── S3:PutObject on atlas-logs/${SAMPLE_ID}/stage2/*     │
│  ├── S3:DeleteObject on atlas-fastq-tmp/${SAMPLE_ID}/*    │
│  └── NO write access to atlas-results/ or atlas-sra/     │
│                                                           │
│  atlas-normalization-job-role (Stage 3 Batch)             │
│  ├── S3:GetObject on atlas-counts/${TISSUE_TYPE}/**       │
│  ├── S3:PutObject on atlas-results/${TISSUE_TYPE}/*       │
│  ├── S3:PutObject on atlas-logs/normalization/*           │
│  └── NO access to SRA or FASTQ buckets                   │
└───────────────────────────────────────────────────────────┘
```

**⚠ Security Gap**: If a single job role is granted access to all S3 buckets, a compromised alignment container can read SRA downloads, write to result buckets, and exfiltrate data. Per-stage roles with per-sample S3 path conditions contain blast radius.

### 4.2 IAM Policy — Alignment Role Example

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ReadFastqForThisSample",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:HeadObject"],
      "Resource": "arn:aws:s3:::atlas-fastq-tmp/${aws:RequestTag/SampleId}/*",
      "Condition": {
        "StringEquals": {
          "aws:ResourceTag/Pipeline": "transcriptomics-atlas"
        }
      }
    },
    {
      "Sid": "ReadStarIndex",
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": "arn:aws:s3:::atlas-star-index/*"
    },
    {
      "Sid": "WriteCounts",
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": "arn:aws:s3:::atlas-counts/${aws:RequestTag/SampleId}/*"
    },
    {
      "Sid": "DenyAllElse",
      "Effect": "Deny",
      "Action": ["s3:*"],
      "Resource": [
        "arn:aws:s3:::atlas-results/*",
        "arn:aws:s3:::atlas-sra-downloads/*"
      ]
    }
  ]
}
```

### 4.3 Service Control Policies (SCPs)

If using AWS Organizations, apply the following SCPs at the pipeline account level:

```json
{
  "Statement": [
    {
      "Sid": "DenyS3PublicAccess",
      "Effect": "Deny",
      "Action": [
        "s3:PutBucketPublicAccessBlock",
        "s3:DeletePublicAccessBlock"
      ],
      "Resource": "*",
      "Condition": {
        "StringNotEquals": {
          "aws:PrincipalArn": "arn:aws:iam::ACCOUNT:role/SecurityAdminRole"
        }
      }
    },
    {
      "Sid": "DenyIMDSv1",
      "Effect": "Deny",
      "Action": "ec2:RunInstances",
      "Resource": "arn:aws:ec2:*:*:instance/*",
      "Condition": {
        "StringEquals": {
          "ec2:MetadataHttpTokens": "optional"
        }
      }
    }
  ]
}
```

### 4.4 Human Access Controls

| Role | Access | Controls |
|---|---|---|
| Pipeline Engineer | Deploy infrastructure (CDK/Terraform), read logs | IAM user with MFA, limited to dev environment |
| Data Scientist | Read atlas-results/ output only | IAM role assumption with MFA, time-limited session |
| SRE / Ops | CloudWatch dashboards, Batch queue management | Read-only IAM role + MFA |
| Security Admin | Full IAM, SCPs, Config rules | Separate privileged account, hardware MFA |
| No role | atlas-counts/, atlas-fastq-tmp/ | Access denied by default |

**⚠ Security Gap**: Developer access to count matrices and FASTQ intermediates must be explicitly denied unless justified. Research data pipelines commonly grant "just read everything" access to data scientists; this violates data minimization and creates insider-threat risk.

---

## 5. Network Security

### 5.1 VPC Architecture

The pipeline runs entirely within a private VPC subnet. Batch compute instances have no public IP addresses. All AWS service communication flows through VPC endpoints.

```
VPC: 10.0.0.0/16
│
├── Private Subnet A (10.0.1.0/24) — Batch compute (AZ-a)
├── Private Subnet B (10.0.2.0/24) — Batch compute (AZ-b)
├── Private Subnet C (10.0.3.0/24) — Batch compute (AZ-c)
│
└── VPC Endpoints (all Interface type):
    ├── com.amazonaws.us-east-1.s3 (Gateway endpoint)
    ├── com.amazonaws.us-east-1.ecr.dkr
    ├── com.amazonaws.us-east-1.ecr.api
    ├── com.amazonaws.us-east-1.secretsmanager
    ├── com.amazonaws.us-east-1.logs
    ├── com.amazonaws.us-east-1.batch
    ├── com.amazonaws.us-east-1.sqs
    └── com.amazonaws.us-east-1.ssm
```

**NCBI SRA download exception**: NCBI SRA data on AWS is accessed via `s3://sra-pub-run-odp` (a public S3 bucket in us-east-1). The S3 Gateway VPC endpoint covers this — instances do not need NAT gateway or internet access for SRA downloads.

**⚠ Security Gap**: If a NAT gateway is added to allow internet access (e.g., for downloading tool updates inside containers at runtime), it becomes a persistent egress path for data exfiltration or C2 communication from compromised containers. All tool installation must happen at image build time. NAT gateway should not be provisioned for this pipeline.

### 5.2 Security Groups

```
Security Group: atlas-batch-workers
  Inbound:  DENY ALL (no inbound rules)
  Outbound: ALLOW TCP 443 to VPC endpoint ENIs only
            ALLOW TCP 443 to 0.0.0.0/0 ONLY if SRA public endpoint needed
            (prefer restricting to NCBI S3 prefix list)
```

**⚠ Security Gap**: Unrestricted outbound TCP 443 allows a compromised container to exfiltrate data to any HTTPS endpoint. Use AWS prefix lists or a restrictive egress rule scoped to VPC endpoint ENIs and the `com.amazonaws.us-east-1.s3` prefix list. If NCBI SRA requires public internet, add the specific S3 bucket's regional endpoint, not `0.0.0.0/0`.

### 5.3 Instance Metadata Service (IMDSv2)

All EC2 instances launched by AWS Batch must require IMDSv2 (token-based). IMDSv1 allows any process in the container (including malicious code) to make an unauthenticated GET to `169.254.169.254` and retrieve IAM credentials.

Enforce via the Batch compute environment launch template:

```json
{
  "LaunchTemplateData": {
    "MetadataOptions": {
      "HttpTokens": "required",
      "HttpPutResponseHopLimit": 1,
      "HttpEndpoint": "enabled"
    }
  }
}
```

Setting `HttpPutResponseHopLimit: 1` ensures that processes inside Docker containers (which add a network hop) **cannot** reach the metadata endpoint even if they know the address — only processes on the host can. This blocks container-level credential theft via the metadata endpoint.

---

## 6. Pipeline Orchestration

### 6.1 Step Functions State Machine Design

One Step Functions state machine per tissue type is created. A top-level "dispatcher" state machine fans out across all 20 tissue types concurrently. Each tissue-level state machine manages per-sample processing with dependency enforcement.

```
Dispatcher State Machine
  └── Map (20 tissue types in parallel)
       └── Tissue State Machine
            ├── Stage 1: Fan-out download jobs (Map, up to 400 samples)
            │   ├── Submit Batch job: prefetch + fasterq-dump
            │   ├── Wait for Batch job completion (polling or EventBridge)
            │   └── On success: record sample in DynamoDB (status=FASTQ_READY)
            │   On failure: record DOWNLOAD_FAILED, continue (fault isolation)
            │
            ├── Stage 2: Fan-out alignment jobs (Map, samples with FASTQ_READY)
            │   ├── Submit Batch job: STAR alignment
            │   ├── Wait for completion
            │   ├── Check mapping rate: if < 60%, mark ALIGNMENT_FAILED
            │   └── On success: record COUNTS_READY
            │
            ├── Quality gate: Wait until ≥ 100 samples have COUNTS_READY
            │   (if < 100 good samples, halt with INSUFFICIENT_SAMPLES alert)
            │
            └── Stage 3: Normalization job (single DESeq2 job per tissue)
                 ├── Collect all COUNTS_READY sample IDs
                 ├── Submit Batch job: DESeq2 normalization
                 └── On success: publish to atlas-results/
```

### 6.2 Sample Tracking via DynamoDB

A DynamoDB table (`atlas-sample-tracking`) stores per-sample state across runs:

```
Table: atlas-sample-tracking
PK: sra_accession (e.g., SRR12345678)
SK: pipeline_run_id

Attributes:
  tissue_type       STRING
  pipeline_run      STRING
  status            STRING  (QUEUED | DOWNLOADING | FASTQ_READY | ALIGNING |
                             COUNTS_READY | NORMALIZED | DOWNLOAD_FAILED |
                             ALIGNMENT_FAILED | LOW_MAPPING_RATE | SKIPPED)
  mapping_rate      NUMBER
  download_checksum STRING  (SRA file MD5)
  fastq_s3_path     STRING
  counts_s3_path    STRING
  started_at        STRING  (ISO timestamp)
  completed_at      STRING
  error_message     STRING
  worker_instance   STRING  (EC2 instance ID — for accountability)
```

**Security value**: This table is the audit trail for which worker processed which sample, when, and with what result. Worker instance IDs allow post-incident forensics if a compromise is suspected.

### 6.3 Job Submission Integrity

Step Functions state machine execution is triggered by an authorized IAM principal only (not by SQS queue consumers directly). This prevents job injection via SQS manipulation.

**⚠ Security Gap**: If SQS is exposed as the primary entry point and job consumers trust all messages, an attacker who can write to the queue could inject malicious SRA accession IDs pointing to attacker-controlled data. Validate all SRA accession IDs against the pre-approved list stored in S3 before submitting jobs.

---

## 7. Resource Management and Instance Sizing

### 7.1 STAR Alignment — Memory Analysis

The GRCh38 toplevel FASTA with full genome and unlocalized scaffolds produces a STAR index of approximately **27–30 GB**. STAR must load the entire index into RAM before alignment begins.

| Component | Memory Required |
|---|---|
| STAR genome index (GRCh38 toplevel) | ~28 GB |
| STAR runtime overhead + alignment buffer | ~4–8 GB |
| FASTQ loading + sort buffers | ~4 GB |
| OS + container overhead | ~2 GB |
| **Total minimum** | **~38 GB** |
| **Recommended for safety** | **~50 GB** |

**Selected instance**: `r5.4xlarge` — 128 GB RAM, 16 vCPUs, $1.008/hr on-demand, ~$0.25–0.35/hr Spot.

Rationale: `r5.2xlarge` (64 GB) is theoretically sufficient but leaves only ~26 GB headroom; out-of-memory kills are silent and produce no useful error. The `r5.4xlarge` provides a safe buffer and allows two concurrent samples per instance with independent STAR processes sharing the preloaded index (using `--genomeLoad LoadAndKeep` when applicable), roughly halving effective alignment cost.

### 7.2 Per-Stage Instance Selection

| Stage | Instance Type | vCPU | RAM | EBS / Storage | Spot |
|---|---|---|---|---|---|
| Download + FASTQ convert | `c5.2xlarge` | 8 | 16 GB | 100 GB gp3 | Yes |
| STAR alignment | `r5.4xlarge` | 16 | 128 GB | 150 GB gp3 | Yes |
| DESeq2 normalization | `r5.2xlarge` | 8 | 64 GB | 50 GB gp3 | Yes (or On-Demand) |

**EBS volumes**: gp3 at 3,000 IOPS and 125 MB/s baseline (no extra charge). For alignment jobs, increase throughput to 250 MB/s to sustain STAR I/O. All EBS volumes encrypted with KMS (mandatory — see §15).

### 7.3 Spot Instance Strategy and Interruption Handling

Spot Instances provide ~65–70% cost reduction but can be interrupted with 2-minute notice. The pipeline handles interruptions at the orchestration layer:

- **Spot interruption handling**: Batch detects interruption and marks the job as FAILED. Step Functions retries the job up to 3 times with exponential backoff (5 min, 15 min, 45 min).
- **Checkpointing**: fasterq-dump resumes partial downloads if the SRA file was partially written to EBS. STAR alignment does not checkpoint mid-run — interrupted alignment jobs restart from scratch (acceptable: alignment takes 30–60 min).
- **Capacity diversification**: Configure Batch compute environment with 3 instance families (`r5.4xlarge`, `r5a.4xlarge`, `r5n.4xlarge`) across 3 AZs to reduce Spot reclamation probability.
- **Fallback to On-Demand**: For normalization jobs (Stage 3), use On-Demand instances. Normalization is per-tissue, runs once, and costs ~$1–3 per tissue — the savings from Spot do not justify the risk of repeated interruptions delaying the final output.

### 7.4 Parallelism and Concurrency

- **Per-tissue**: Up to 400 samples per tissue can be downloaded/aligned in parallel.
- **Cross-tissue**: All 20 tissues processed concurrently (Step Functions Map).
- **Maximum concurrency**: Configure Batch compute environment max vCPUs at 2,000. At 16 vCPUs per alignment instance, this supports ~125 concurrent alignment jobs.
- **Expected throughput**: 125 concurrent alignment jobs × 45 min average runtime = ~125 × (60/45) ≈ 167 samples/hour. 7,250 samples / 167 ≈ 43 hours end-to-end at full concurrency.

---

## 8. Data Flow and Storage Lifecycle

### 8.1 S3 Bucket Structure

```
Bucket: atlas-sra-downloads          (optional staging; prefer direct stream)
  └── {sample_id}/sample.sra

Bucket: atlas-fastq-tmp              (intermediate — aggressive lifecycle)
  └── {sample_id}/
      ├── {sample_id}_1.fastq.gz
      ├── {sample_id}_2.fastq.gz
      └── checksum.sha256

Bucket: atlas-star-index             (reference — immutable)
  └── GRCh38_v{version}/
      ├── genome/                    (STAR index files)
      └── annotations/
          └── Homo_sapiens.GRCh38.{version}.gtf

Bucket: atlas-counts                 (intermediate — medium-term lifecycle)
  └── {tissue_type}/{sample_id}/
      ├── ReadsPerGene.out.tab
      ├── Log.final.out             (alignment metrics)
      └── Log.out

Bucket: atlas-results                (outputs — persistent, versioned)
  └── {tissue_type}/
      ├── normalized_counts.tsv
      ├── sample_metadata.tsv
      ├── qc_summary.tsv
      └── pipeline_manifest.json    (versions, checksums, run ID)

Bucket: atlas-logs                   (CloudWatch exported logs)
  └── {pipeline_run_id}/{sample_id}/{stage}/
```

### 8.2 S3 Lifecycle Policies

```
atlas-fastq-tmp:
  - Lifecycle: Delete after 7 days (fallback for files not explicitly deleted)
  - FASTQ files are deleted by the alignment job upon successful count upload

atlas-counts:
  - Lifecycle: Transition to S3 Glacier Instant Retrieval after 30 days
  - Delete after 180 days (after normalization is confirmed complete)

atlas-sra-downloads (if staging):
  - Lifecycle: Delete after 3 days

atlas-results:
  - Versioning: ENABLED (protect against accidental overwrite)
  - MFA Delete: ENABLED for production results
  - No lifecycle expiration (persistent outputs)
```

**⚠ Security Gap**: Without lifecycle policies, intermediate FASTQ files (~10 GB expanded per sample) accumulate at ~72 TB during full-scale processing. This is both a cost risk and a data exposure risk. Aggressive lifecycle policies contain both.

### 8.3 Data Flow Security

**SRA Download (Stage 1)**:
1. Batch job retrieves NCBI API key from Secrets Manager (one call, cached for job duration).
2. `prefetch` downloads SRA file to EBS scratch volume.
3. MD5 checksum of the SRA file is verified against NCBI-provided checksum (from SRA metadata API).
4. `fasterq-dump` converts to paired-end FASTQ files on EBS.
5. FASTQ files uploaded to `atlas-fastq-tmp/{sample_id}/` with server-side encryption (SSE-KMS).
6. SHA-256 hash of each FASTQ file computed and stored in `checksum.sha256`.
7. SRA file deleted from EBS.
8. Job writes completion record to DynamoDB.

**STAR Alignment (Stage 2)**:
1. FASTQ files downloaded from S3 to EBS (checksums re-verified before alignment).
2. STAR index downloaded from `atlas-star-index/` to local EBS (or reuse across jobs if instance persists).
3. STAR runs alignment with `--quantMode GeneCounts --outSAMtype None` (no BAM output needed — only counts required, saving ~20 GB storage per sample).
4. `ReadsPerGene.out.tab` and `Log.final.out` uploaded to `atlas-counts/`.
5. Mapping rate extracted from `Log.final.out`; if < 60%, job records `LOW_MAPPING_RATE` status and uploads QC data but does not delete FASTQ (preserved for investigation).
6. If mapping rate ≥ 60%, FASTQ deleted from both EBS and S3.

**⚠ Security Gap**: Skipping BAM output (`--outSAMtype None`) is correct for this pipeline (counts only). If BAM files were retained, they would contain aligned reads against the human genome — a high-sensitivity genomic data format. Confirm this parameter is enforced in the container entrypoint, not just recommended.

**DESeq2 Normalization (Stage 3)**:
1. All `ReadsPerGene.out.tab` files for a tissue type collected from `atlas-counts/{tissue_type}/`.
2. Sample ID list cross-referenced against DynamoDB (`COUNTS_READY` status only).
3. DESeq2 R script runs normalization and exports TSV matrices.
4. Output uploaded to `atlas-results/{tissue_type}/` with manifest JSON.
5. CloudWatch log stream archived to `atlas-logs/`.

---

## 9. STAR Genome Index Distribution

### 9.1 Index Build and Storage

The GRCh38 STAR index is built once from the reference FASTA and GTF annotation, then stored in S3. The index is treated as immutable reference data.

**Index build procedure** (done once, outside the main pipeline):
```bash
STAR \
  --runMode genomeGenerate \
  --genomeDir /star-index \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.{version}.gtf \
  --runThreadN 32 \
  --genomeSAindexNbases 14
```

Uploaded to `s3://atlas-star-index/GRCh38_v{ENSEMBL_RELEASE}/genome/`.

**⚠ Security Gap (Integrity)**: The STAR index is a precomputed binary artifact. If it is tampered with (e.g., by an insider who uploads a poisoned index), all alignment results are silently incorrect — there is no tool-level verification. Mitigations:
1. Compute SHA-256 of all index files at build time; store the manifest in a separate, write-restricted S3 prefix (`atlas-star-index/checksums/manifest.sha256`).
2. Grant `PutObject` to the index bucket only to the `atlas-index-builder-role` (used once, then policy revoked).
3. Alignment job role has `GetObject` only — cannot overwrite index files.
4. Each alignment job verifies the index checksums against the manifest before loading.

### 9.2 Index Distribution Strategy

**Approach A — S3 Download per Job (Recommended)**:
- Each Batch job downloads the full ~28 GB index from S3 at job start.
- S3 → EC2 in same region: ~3–5 min at 100–150 MB/s sustained throughput.
- Simple, no shared state, no NFS bottleneck.
- Cost: S3 GET requests (no egress cost within same region via VPC endpoint).

**Approach B — EFS (Not Recommended)**:
- STAR index mounted via Amazon EFS; all workers share one mount.
- Issue: EFS burst throughput may serialize index reads across concurrent workers, adding 5–15 min startup latency per job. With 125 concurrent workers, EFS becomes the bottleneck.
- EFS also adds a persistent network file system as an attack surface.

**Approach C — AMI with Pre-Loaded Index**:
- Custom AMI with STAR index baked onto an EBS snapshot.
- Pro: Zero download time at job start.
- Con: AMI management overhead, drift risk, snapshot cost.
- Con (Security): AMI pipeline adds a software supply chain dependency and requires secure AMI build processes.

**Selected approach**: **Approach A** (S3 download per job). The 3–5 min overhead is acceptable given 45 min alignment runtime, and it simplifies the architecture and security model.

### 9.3 Index Caching (Optimization)

For `r5.4xlarge` instances running two sequential samples (when configured with STAR `--genomeLoad LoadAndKeep`), the index is loaded once and kept in memory across samples on the same instance. This is managed at the Batch job level by:
1. Running the Batch compute environment with a custom launch template that assigns a persistent SSD instance store.
2. Downloading the index to instance store on first job; subsequent jobs on the same instance reuse the cached copy.
3. Index cache validity is verified by checksum before reuse.

---

## 10. Error Handling and Resilience

### 10.1 Error Classification

| Error Type | Detection | Action |
|---|---|---|
| Download interrupted (network) | `prefetch` non-zero exit code | Retry up to 3× with backoff; mark `DOWNLOAD_FAILED` on 3rd failure |
| Checksum mismatch (corrupted download) | MD5 verification step | Delete corrupted file; retry download once; if still fails, mark `CHECKSUM_FAILED` and alert |
| fasterq-dump failure | Non-zero exit code | Retry once; if fails, mark `FASTQ_CONVERSION_FAILED` |
| STAR OOM (out-of-memory) | Exit code 137 / SIGKILL | Alert (suggests wrong instance type); do NOT retry on same instance type without investigation |
| STAR low mapping rate | Parsed from `Log.final.out` | Mark `LOW_MAPPING_RATE`; do not include in normalization |
| STAR non-human data | Mapping rate < 30% | Mark `SUSPECTED_NON_HUMAN`; log for review |
| Spot interruption | BatchJobFailed with reason `SpotInterruption` | Resubmit job; Step Functions handles retry |
| DESeq2 normalization failure | Non-zero exit code | Alert; do not retry automatically (normalization failures require human review) |
| Insufficient good samples | DynamoDB query finds < 100 COUNTS_READY | Halt tissue normalization; send SNS alert; do not produce partial output |

### 10.2 Dead Letter Queue

Each Stage 1 and Stage 2 SQS queue has an associated DLQ. Jobs that fail all retries have their messages routed to the DLQ. A CloudWatch alarm fires when DLQ depth > 0, triggering SNS notification to the ops team.

### 10.3 Idempotency

All Batch jobs are designed to be idempotent:
- Before downloading, check DynamoDB: if `status == FASTQ_READY`, skip download and proceed directly to alignment.
- Before aligning, check if `atlas-counts/{sample_id}/ReadsPerGene.out.tab` already exists in S3 and DynamoDB records `COUNTS_READY`; if so, skip.
- This allows safe reprocessing of failed runs without duplicating completed work.

**⚠ Security Gap**: Idempotency checks based on S3 existence without checksum verification can be abused. If an attacker can write a fake counts file to S3 for a sample, the pipeline will skip alignment and include the fake data in normalization. The DynamoDB status check and S3 path authorization (per-sample prefix) mitigate this; alignment job roles cannot write to other samples' prefixes.

### 10.4 Blast Radius Containment

Errors in one tissue type must not cascade to others. Each tissue runs in an independent Step Functions execution. A catastrophic failure (e.g., all samples for one tissue are non-human) alerts but does not halt processing of other tissues.

---

## 11. Quality Filtering

### 11.1 Filtering Decision Points

Quality filtering occurs at two points: post-alignment (automated) and pre-normalization (batch).

**Post-alignment filter (per sample)**:
- Parse `STAR_Log.final.out`
- Compute: `mapping_rate = uniquely_mapped_reads / total_input_reads`
- **Threshold**: mapping_rate < 60% → mark `LOW_MAPPING_RATE`, exclude from normalization
- Secondary check: `total_input_reads < 5,000,000` → mark `INSUFFICIENT_READS`, exclude
- Tertiary check: if tissue type annotation in SRA metadata differs substantially from expected tissue (metadata cross-validation) → mark `METADATA_MISMATCH`, flag for manual review

**Pre-normalization filter (per tissue, batch)**:
- Query DynamoDB for all `COUNTS_READY` samples for the tissue type
- Apply minimum sample count gate: if `COUNTS_READY < 100`, abort normalization with alert
- Apply outlier detection: compute total read counts per sample; exclude samples with count > 3× IQR from mean (likely PCR amplification artifacts or cell line contamination)
- Final sample selection logged to `atlas-results/{tissue_type}/sample_metadata.tsv` with inclusion/exclusion reason

### 11.2 Non-Human Data Detection

**⚠ Risk**: NCBI SRA metadata queries may return accessions from non-human organisms despite filtering. False positives produce near-zero alignment rates.

Detection: if `uniquely_mapped_reads / total_input_reads < 0.20`, the sample is likely non-human or severely degraded. Mark `SUSPECTED_NON_HUMAN`. These samples are reported in the QC summary but their FASTQ files are retained for 14 days (extended lifecycle) to allow investigation.

Do not auto-retry alignment at a different reference genome — this is a data curation decision requiring human review.

### 11.3 Controlled Access Data Guard

**⚠ Critical Security Gap**: dbGaP controlled-access SRA data must never enter this pipeline. Controlled-access data requires IRB approval and data use agreements; processing it without authorization is a compliance violation.

Mitigation:
1. Pre-screening step: before the pipeline run, validate all SRA accession IDs against NCBI's public access metadata API. Any accession with `access_type == "controlled"` is removed from the run list and logged.
2. The validation script runs as a pre-pipeline Step Functions state before any data download.
3. Results of the access-type check are stored in DynamoDB (`access_type` attribute).
4. Alignment job role checks the DynamoDB `access_type` attribute before downloading; if `controlled`, the job aborts with `CONTROLLED_ACCESS_DENIED` status.
5. This is defense in depth — both the pre-screening and per-job check must pass.

---

## 12. Container Security and Supply Chain

### 12.1 Container Image Strategy

All pipeline stages run in private ECR container images. Public images (e.g., `ncbi/sra-tools` from DockerHub) are never used directly in production. Images are built from a curated base and pushed to the private ECR registry.

```
Base image build pipeline (AWS CodeBuild):
  Public base (e.g., ubuntu:22.04@sha256:...)
    └── Install: SRA Toolkit 3.x (from NCBI GitHub release, verified SHA256)
        └── atlas-download:v{version}@sha256:{digest}

  Public base (e.g., ubuntu:22.04@sha256:...)
    └── Install: STAR 2.7.x (from GitHub release, verified SHA256)
    └── Install: samtools (from release, verified SHA256)
        └── atlas-alignment:v{version}@sha256:{digest}

  Public base (r-base:4.x@sha256:...)
    └── Install: DESeq2, BiocParallel (from Bioconductor, locked versions)
        └── atlas-normalization:v{version}@sha256:{digest}
```

**Key controls**:
1. All base images pinned by digest, not tag (`ubuntu:22.04@sha256:abc123...`). Tag-mutable attacks are prevented.
2. Tool tarballs verified with SHA-256 checksums from official release pages before installation in the container build.
3. Images signed with AWS Signer (ECR image signing) after CodeBuild.
4. ECR image scan on push (Trivy-based) — builds fail on `CRITICAL` severity CVEs.
5. SBOM generated for each image and stored in `atlas-logs/sbom/`.

### 12.2 ECR Image Signing and Admission

```json
{
  "registries": {
    "ACCOUNT.dkr.ecr.us-east-1.amazonaws.com": {
      "imageSigningEnabled": true,
      "signatureVerification": "required"
    }
  }
}
```

AWS Batch job definitions reference images by digest, not tag:
```json
{
  "image": "ACCOUNT.dkr.ecr.us-east-1.amazonaws.com/atlas-alignment@sha256:abc123def456..."
}
```

**⚠ Security Gap**: If Batch job definitions reference images by tag (`atlas-alignment:latest`), an ECR push of a new tag silently changes what runs on the next job submission. Digest pinning ensures what was tested is what runs in production.

### 12.3 Container Runtime Hardening

AWS Batch containers run on ECS (EC2 launch type). Apply the following hardening in the Batch job definition:

```json
{
  "containerProperties": {
    "user": "nonroot:nonroot",
    "readonlyRootFilesystem": true,
    "privileged": false,
    "linuxParameters": {
      "capabilities": {
        "drop": ["ALL"]
      }
    },
    "mountPoints": [
      {
        "sourceVolume": "scratch",
        "containerPath": "/scratch",
        "readOnly": false
      }
    ]
  }
}
```

The read-only root filesystem prevents containers from writing to the OS layer. All working data goes to the `/scratch` mount (EBS volume).

### 12.4 Dependency Lock Files

- Python tools: `requirements.txt` with pinned versions and hashes (`--hash=sha256:...`).
- R (DESeq2): use `renv` lockfile (`renv.lock`) with exact package versions and source checksums.
- `renv.lock` is committed to the pipeline repository and verified at container build time.

**⚠ Security Gap**: R Bioconductor packages often have many transitive dependencies. Without `renv`, running `BiocManager::install("DESeq2")` at container build time will pull the latest versions, which may change between builds and introduce new vulnerabilities or behavioral changes that affect normalization results. The `renv` lockfile ensures reproducibility and security.

---

## 13. Secrets Management

### 13.1 Secrets Inventory

| Secret | Service | Rotation | Scope |
|---|---|---|---|
| NCBI API key | NCBI SRA metadata/download | Manual (annual) | Download jobs only |
| Pipeline notification webhook | Slack/SNS | Manual | Ops alerting only |
| DESeq2 output encryption key | KMS | AWS-managed (annual) | Atlas results |
| S3 encryption key | KMS | AWS-managed | All pipeline buckets |

### 13.2 NCBI API Key Management

NCBI API keys allow higher rate limits for SRA Toolkit (`prefetch`). Without an API key, downloads are rate-limited and may fail under concurrent load.

**Storage**: AWS Secrets Manager at path `arn:aws:secretsmanager:us-east-1:ACCOUNT:secret:atlas/ncbi-api-key`.

**Access**: Only `atlas-download-job-role` has `secretsmanager:GetSecretValue` on this specific ARN. Alignment and normalization roles have no access.

**In-container usage**:
```bash
# Container entrypoint — retrieve key at startup, never log it
export NCBI_API_KEY=$(aws secretsmanager get-secret-value \
  --secret-id atlas/ncbi-api-key \
  --query SecretString \
  --output text)
vdb-config --set /NCBI/SRA/prefetch/max_streams=20
```

**⚠ Security Gap**: If the API key is passed as a container environment variable in the Batch job definition, it will appear in CloudWatch Logs and the Batch job description API. Use Secrets Manager injection (AWS-native) or retrieve the key at container startup via the SDK call above. Never embed the key in the job definition or Docker image.

### 13.3 No Hardcoded Credentials

The following patterns are forbidden and detected by pre-commit hooks and CodeBuild secret scanning (e.g., `gitleaks`, `truffleHog`):
- AWS access keys in code, scripts, or Dockerfiles
- NCBI API keys in any committed file
- Passwords or tokens in S3 bucket names or SSM parameters without encryption

---

## 14. Audit, Logging, and Accountability

### 14.1 Audit Architecture

```
CloudTrail (all API calls)  →  S3: atlas-logs/cloudtrail/   (immutable, 7-year retention)
S3 Access Logs              →  S3: atlas-logs/s3-access/    (1-year retention)
CloudWatch Logs (Batch jobs) →  CloudWatch Log Groups        (90-day retention)
                             →  S3: atlas-logs/job-logs/     (1-year archive)
DynamoDB sample tracking    →  Streams → Lambda → S3 audit log
Step Functions executions   →  CloudWatch Logs              (1-year retention)
```

### 14.2 CloudTrail Configuration

```json
{
  "TrailName": "atlas-pipeline-trail",
  "S3BucketName": "atlas-logs",
  "S3KeyPrefix": "cloudtrail",
  "IncludeGlobalServiceEvents": true,
  "IsMultiRegionTrail": false,
  "EnableLogFileValidation": true,
  "EventSelectors": [
    {
      "ReadWriteType": "All",
      "IncludeManagementEvents": true,
      "DataResources": [
        {
          "Type": "AWS::S3::Object",
          "Values": [
            "arn:aws:s3:::atlas-results/",
            "arn:aws:s3:::atlas-star-index/"
          ]
        }
      ]
    }
  ]
}
```

`EnableLogFileValidation: true` creates a cryptographic digest chain for CloudTrail log files. Any tampering with log files is detectable by verifying the digest chain with `aws cloudtrail validate-logs`.

### 14.3 Scientific Reproducibility Audit

Every normalization run writes a `pipeline_manifest.json` to `atlas-results/{tissue_type}/`:

```json
{
  "run_id": "run-20260318-001",
  "pipeline_version": "1.4.2",
  "reference_genome": "GRCh38",
  "ensembl_release": "111",
  "star_version": "2.7.11a",
  "deseq2_version": "1.42.0",
  "star_index_checksum": "sha256:abc123...",
  "gtf_checksum": "sha256:def456...",
  "samples_included": ["SRR12345678", "SRR98765432", "..."],
  "samples_excluded": {
    "LOW_MAPPING_RATE": ["SRR11111111"],
    "INSUFFICIENT_READS": [],
    "SUSPECTED_NON_HUMAN": ["SRR22222222"]
  },
  "normalization_parameters": {
    "size_factor_method": "median_of_ratios",
    "min_count_filter": 10
  },
  "completed_at": "2026-03-18T18:30:00Z",
  "output_checksum": {
    "normalized_counts.tsv": "sha256:789abc..."
  }
}
```

This manifest is the root of trust for scientific reproducibility. It is versioned in S3 and immutable once written (S3 Object Lock COMPLIANCE mode for production runs).

### 14.4 S3 Object Lock for Critical Outputs

Production result buckets use S3 Object Lock in COMPLIANCE mode:

```
atlas-results/: Object Lock COMPLIANCE, 3-year retention
atlas-logs/cloudtrail/: Object Lock COMPLIANCE, 7-year retention
```

COMPLIANCE mode means even AWS root account cannot delete objects within the retention period. This protects the audit trail and research outputs from both accidental deletion and malicious tampering.

**⚠ Security Gap**: Without Object Lock, an attacker with `s3:DeleteObject` permission (or a misconfigured Lambda) can permanently delete research outputs. Object Lock is the only control that provides true immutability for S3.

### 14.5 Per-Job Accountability

Each Batch job logs the following at startup and completion:
```
[STARTUP]  job_id=atlas-align-SRR12345678-20260318T183000Z
           instance_id=i-0abcdef1234567890
           instance_type=r5.4xlarge
           container_image=ACCOUNT.dkr.ecr.us-east-1.amazonaws.com/atlas-alignment@sha256:abc123
           sample_id=SRR12345678
           tissue_type=liver
           star_index=GRCh38_v111

[COMPLETE] status=SUCCESS
           mapping_rate=0.892
           uniquely_mapped=45823109
           total_reads=51345678
           elapsed_seconds=2743
           counts_s3_path=s3://atlas-counts/liver/SRR12345678/ReadsPerGene.out.tab
           counts_checksum=sha256:def789...
```

This log record, combined with CloudTrail IAM events, provides a complete chain of custody for each sample.

---

## 15. Data Integrity Controls

### 15.1 Encryption at Rest

All S3 buckets use SSE-KMS with a customer-managed key (CMK):

```
KMS Key: alias/atlas-pipeline-key
  Key Policy:
    - Allow atlas-download-job-role: Encrypt/Decrypt for atlas-fastq-tmp
    - Allow atlas-alignment-job-role: Decrypt for atlas-fastq-tmp, Encrypt for atlas-counts
    - Allow atlas-normalization-job-role: Decrypt for atlas-counts, Encrypt for atlas-results
    - Allow atlas-admin-role: full key management
    - Deny all others: explicit Deny
```

EBS volumes attached to Batch compute instances are encrypted with the same KMS key. If a Spot instance is terminated and its EBS volume detached, the data is unreadable without the KMS key.

### 15.2 Encryption in Transit

- All S3 API calls: HTTPS (enforced by S3 bucket policy `aws:SecureTransport: false → Deny`)
- Batch instance to ECR: HTTPS via VPC endpoint
- Batch instance to Secrets Manager: HTTPS via VPC endpoint
- No plaintext data transfer anywhere in the pipeline

```json
{
  "Sid": "DenyInsecureTransport",
  "Effect": "Deny",
  "Principal": "*",
  "Action": "s3:*",
  "Resource": ["arn:aws:s3:::atlas-*", "arn:aws:s3:::atlas-*/*"],
  "Condition": {
    "Bool": {
      "aws:SecureTransport": "false"
    }
  }
}
```

### 15.3 Checksum Verification Chain

```
NCBI SRA file download
  → MD5 verified against NCBI metadata API
  → FASTQ files computed: SHA-256 stored alongside
  → Alignment job downloads FASTQ: SHA-256 re-verified
  → Counts file uploaded: SHA-256 computed and stored in DynamoDB
  → Normalization collects counts: checksums verified before DESeq2 run
  → Output TSV: SHA-256 in pipeline_manifest.json
```

Any checksum failure aborts the current step and records `INTEGRITY_FAILURE` in DynamoDB. This prevents silent data corruption from propagating into the final expression matrices.

### 15.4 S3 Bucket Policies — Public Access Denied

```json
{
  "Sid": "DenyPublicAccess",
  "Effect": "Deny",
  "Principal": "*",
  "Action": "s3:GetObject",
  "Resource": "arn:aws:s3:::atlas-*/*",
  "Condition": {
    "StringNotLike": {
      "aws:PrincipalArn": "arn:aws:iam::ACCOUNT:role/atlas-*"
    }
  }
}
```

All six S3 buckets have `Block All Public Access` enabled at the bucket level (cannot be overridden by bucket policies). This is enforced by the SCP in §4.3 and by AWS Config rule `s3-bucket-public-access-prohibited`.

---

## 16. Cost Estimation

### 16.1 Compute Costs

**Stage 1 — Download and FASTQ Conversion** (`c5.2xlarge`, ~0.30/hr Spot):
- Estimated runtime per sample: 20–40 min (depends on SRA file size, avg ~2.3 GB)
- Effective cost per sample: ~$0.05–0.10 on Spot
- 7,250 samples: **~$360–730**

**Stage 2 — STAR Alignment** (`r5.4xlarge`, ~$0.28/hr Spot):
- Estimated runtime per sample: 30–60 min (avg 45 min)
- Effective cost per sample: ~$0.21 on Spot
- 7,250 samples: **~$1,520**
- Note: ~10% of samples expected to fail quality filters; those abort early and cost less.

**Stage 3 — DESeq2 Normalization** (`r5.2xlarge`, ~$0.50/hr On-Demand):
- Estimated runtime per tissue type: 1–2 hours
- 20 tissue types × 1.5 hr × $0.50: **~$15**

**Total compute**: ~**$1,900–2,300**

### 16.2 Storage Costs

| Bucket | Peak Size | S3 Cost/month |
|---|---|---|
| atlas-fastq-tmp | ~50 TB peak (if all run simultaneously) → ~5 TB average with concurrency | ~$115 |
| atlas-counts | ~500 GB (all samples) | ~$11 |
| atlas-results | ~10 GB | ~$0.23 |
| atlas-star-index | ~30 GB | ~$0.69 |
| atlas-logs | ~100 GB | ~$2.30 |
| EBS scratch (ephemeral) | 150 GB per active worker | included in EC2 Spot |

With lifecycle policies deleting FASTQ files promptly after alignment, average FASTQ storage is substantially lower than peak. Estimated one-time S3 storage cost during the run: **~$100–200**.

### 16.3 Other Costs

| Service | Estimated Cost |
|---|---|
| Step Functions state transitions | ~$5 (state transitions are cheap) |
| SQS | < $5 |
| DynamoDB | < $10 |
| Secrets Manager | < $5 |
| CloudWatch Logs | ~$20 |
| KMS API calls | ~$10 |
| Data transfer (S3 within us-east-1 via VPC endpoint) | $0 |

### 16.4 Total Cost Summary

| Category | Estimated Cost |
|---|---|
| Compute (Spot + On-Demand) | $1,900–2,300 |
| Storage (S3 + EBS, one-time) | $200–400 |
| Supporting services | $50–100 |
| **Total (one-time full run)** | **~$2,150–2,800** |

**Cost optimization note**: If samples are processed incrementally (e.g., 1,000 samples/week), monthly costs are proportionally lower. The main cost driver is alignment compute; Spot Instances provide ~65% savings over On-Demand.

**Cost control security**: Set AWS Budgets alert at $5,000 with SNS notification. An anomalously high spend may indicate a misconfigured retry loop or a compromised compute environment spinning up unauthorized resources.

---

## 17. Testing Approach

### 17.1 Unit Testing — Script Validation

Before any cloud deployment, the SLURM scripts adapted for Batch should be unit-tested locally:
- Test `prefetch` + `fasterq-dump` with a single small SRA file (< 500 MB) from SRA.
- Test STAR alignment with the small index option (`--genomeSAindexNbases 11`) against a small FASTA.
- Test DESeq2 normalization with synthetic count matrices.
- Verify checksum verification logic handles corrupted input (introduce deliberate bit flip).

### 17.2 Integration Test — Single Sample End-to-End

Select one well-characterized SRA sample per tissue type (20 samples total):
- Choose samples with known high mapping rates (e.g., from GTEx project).
- Run the full three-stage pipeline on these 20 samples.
- Verify: alignment mapping rate > 80%, counts file has expected gene count rows, DESeq2 produces non-degenerate normalized matrices.
- Verify: DynamoDB records correct status transitions.
- Verify: S3 lifecycle policies correctly delete FASTQ files after alignment.
- Verify: IAM boundary — confirm that alignment job role cannot write to `atlas-results/`.

### 17.3 Scale Test — Single Tissue (100 Samples)

Run the pipeline for one tissue type (e.g., liver) with ~150 sampled accessions:
- Validate that quality filtering removes the expected ~20–30% of low-quality samples.
- Validate that normalization produces output with ≥ 100 samples.
- Measure actual Spot interruption rate and retry behavior.
- Measure end-to-end runtime for one tissue type.
- Review CloudTrail logs to confirm no unexpected IAM activity.

### 17.4 Security Validation Tests

Before full-scale run:

1. **IAM boundary test**: Attempt to write to `atlas-results/` from the alignment job role → should fail with `Access Denied`. Log the test in the run log.
2. **Controlled access guard test**: Add one dbGaP controlled-access accession to the test run list → confirm it is rejected at the pre-screening step.
3. **Checksum tampering test**: Corrupt a FASTQ file in S3 (flip one byte) → confirm alignment job detects checksum mismatch and records `INTEGRITY_FAILURE`.
4. **IMDSv2 test**: From inside the container, attempt `curl http://169.254.169.254/latest/meta-data/` without a token → confirm it returns 401, not credentials.
5. **Public access test**: Attempt to `GetObject` from `atlas-results/` without AWS credentials → confirm `Access Denied`.
6. **S3 HTTPS enforcement**: Attempt an HTTP (not HTTPS) S3 request → confirm bucket policy denies it.

### 17.5 Full-Scale Rollout

After scale test validation:
1. Enable AWS Budgets alert at $5,000.
2. Start dispatcher state machine for all 20 tissues.
3. Monitor: Batch dashboard (queue depth, failed jobs), CloudWatch alarms (DLQ depth > 0, OOM events), DynamoDB item counts by status.
4. Intermediate checkpoint at 50% completion: review mapping rate distribution across samples; if systemic low-mapping patterns emerge, pause and investigate before wasting remaining compute budget.

---

## 18. Security Risk Register

| Risk | Likelihood | Impact | Mitigation | Residual |
|---|---|---|---|---|
| S3 bucket made public (misconfiguration) | Medium | Critical | Block Public Access + SCP + Config rule | Low |
| Controlled-access dbGaP data processed | Low | High | Pre-screening step + per-job access check | Very Low |
| IMDSv1 metadata credential theft | Low | Critical | Launch template enforces IMDSv2 + hop limit 1 | Very Low |
| Compromised container image (supply chain) | Low | High | Image signing + ECR scan + digest pinning | Low |
| NCBI API key in CloudWatch Logs | Medium | Medium | Secrets Manager injection, not env var | Low |
| Over-permissioned IAM role (blast radius) | Medium | High | Per-stage least-privilege roles | Low |
| STAR index tampered (poisoned outputs) | Low | High | Index build provenance + checksum verification | Low |
| Unencrypted EBS volume leaked on Spot termination | Low | High | KMS-encrypted EBS enforced | Very Low |
| Runaway compute (cost explosion) | Medium | Medium | Budget alerts + Batch max vCPU limit | Low |
| Alignment counts silently corrupted | Low | High | SHA-256 checksum chain end-to-end | Low |
| Fake counts injected into S3 (insider) | Very Low | High | Per-sample IAM prefix scoping | Very Low |
| CloudTrail logs tampered (evidence destruction) | Very Low | High | Log validation + S3 Object Lock COMPLIANCE | Very Low |
| Non-human data included in expression matrix | Medium | Medium | Mapping rate filter + SUSPECTED_NON_HUMAN check | Low |
| DESeq2 R package version drift changes normalization | Medium | Medium | renv lockfile + image digest pinning | Low |

---

## Appendix A: Tissue Types (20 Target Tissues)

The following 20 tissues represent the target scope for the Transcriptomics Atlas, aligned with GTEx and Encode tissue classifications:

| # | Tissue | Typical GTEx Sample Count | Notes |
|---|---|---|---|
| 1 | Brain (cortex) | 100–150 | High expression variability |
| 2 | Heart (left ventricle) | 100–150 | Cardiac-specific transcripts |
| 3 | Liver | 100–150 | High metabolic gene activity |
| 4 | Lung | 100–200 | High SRA availability |
| 5 | Kidney (cortex) | 100–150 | |
| 6 | Skin (sun-exposed) | 100–200 | |
| 7 | Skeletal muscle | 100–200 | |
| 8 | Adipose tissue | 100–200 | |
| 9 | Whole blood | 100–200 | |
| 10 | Breast (mammary) | 100–150 | |
| 11 | Prostate | 100–150 | |
| 12 | Ovary | 100–150 | |
| 13 | Testis | 100–150 | |
| 14 | Colon (sigmoid) | 100–150 | |
| 15 | Small intestine | 100–150 | |
| 16 | Pancreas | 100–150 | |
| 17 | Thyroid | 100–150 | |
| 18 | Spleen | 100–150 | |
| 19 | Bone marrow | 100–150 | |
| 20 | Lymph node | 100–150 | |

---

## Appendix B: Key Decisions and Rationale

| Decision | Alternative Considered | Rationale |
|---|---|---|
| AWS Batch + Step Functions | Nextflow on AWS, Airflow on EKS | Batch is native AWS; lower operational overhead; Step Functions provides durable orchestration with built-in retry and audit |
| S3 download of STAR index per job | EFS shared mount | EFS creates a shared network bottleneck; S3 download is simpler and parallelizable |
| `--outSAMtype None` in STAR | Retain BAM files | BAM files are not needed for count-only pipeline; eliminates ~20 GB/sample of storage and genomic data exposure |
| Spot Instances for alignment | On-Demand throughout | ~65% cost savings; interruptions tolerated via Step Functions retry |
| On-Demand for normalization | Spot | Normalization is one job per tissue; Spot interruption would require reprocessing all samples' data aggregation |
| Per-stage IAM roles | Single pipeline role | Least-privilege; blast radius containment for container compromise |
| S3 Object Lock COMPLIANCE for results | No lock | Research outputs must be tamper-evident; COMPLIANCE mode is the only immutable option |
| Digest-pinned container images | Tag-based images | Tags are mutable; digest pinning ensures reproducibility and security |

---

## Appendix C: STAR Alignment Parameters

The following STAR parameters are used, adapted from the reference SLURM scripts for the AWS Batch context:

```bash
STAR \
  --runThreadN 14 \                    # 14 of 16 vCPUs (leave 2 for OS/S3 transfer)
  --genomeDir /scratch/star-index \    # local EBS mount
  --readFilesIn /scratch/${SAMPLE}_1.fastq.gz /scratch/${SAMPLE}_2.fastq.gz \
  --readFilesCommand zcat \
  --outSAMtype None \                  # counts only, no BAM output
  --quantMode GeneCounts \             # gene-level counts with strand info
  --outFileNamePrefix /scratch/${SAMPLE}/ \
  --outReadsUnmapped None \            # do not retain unmapped reads
  --outSJtype Standard \
  --runRNGseed 42 \                    # reproducible random seed
  --twopassMode Basic                  # recommended for novel junction discovery
```

`--outReadsUnmapped None` is security-relevant: without this flag, STAR writes unmapped reads to a file. For human RNA-seq, unmapped reads may contain reads that failed to align to the reference but still contain human sequence information. Discarding unmapped reads reduces the genomic data footprint.

---

*Plan generated 2026-03-18. Security perspective authored for the Transcriptomics Atlas AWS pipeline. All flagged security gaps (⚠) should be addressed before production deployment.*
