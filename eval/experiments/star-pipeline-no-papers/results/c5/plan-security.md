# Plan

## AWS RNA-seq Transcriptomics Atlas Pipeline: Security-Focused Implementation Plan

**Perspective**: Security — Confidentiality, Integrity, Authentication, and Accountability
**Date**: 2026-03-18
**Scale**: ~7,250 SRA files (~17 TB compressed), 20 human tissue types

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Threat Model](#2-threat-model)
3. [Architecture Overview with Security Boundaries](#3-architecture-overview-with-security-boundaries)
4. [Identity and Access Management](#4-identity-and-access-management)
5. [Network Security and VPC Design](#5-network-security-and-vpc-design)
6. [Pipeline Orchestration](#6-pipeline-orchestration)
7. [Resource Management and Instance Sizing](#7-resource-management-and-instance-sizing)
8. [Data Flow, Storage Lifecycle, and Encryption](#8-data-flow-storage-lifecycle-and-encryption)
9. [STAR Genome Index Distribution: Security Analysis](#9-star-genome-index-distribution-security-analysis)
10. [Container Security and Software Supply Chain](#10-container-security-and-software-supply-chain)
11. [Secrets Management](#11-secrets-management)
12. [Error Handling with Security Implications](#12-error-handling-with-security-implications)
13. [Quality Filtering and Data Integrity](#13-quality-filtering-and-data-integrity)
14. [Audit, Logging, and Accountability](#14-audit-logging-and-accountability)
15. [Attack Surface Inventory and Mitigations](#15-attack-surface-inventory-and-mitigations)
16. [Cost Estimation](#16-cost-estimation)
17. [Testing Approach](#17-testing-approach)
18. [Security Risk Register](#18-security-risk-register)

---

## 1. Executive Summary

This plan describes a secure, scalable AWS-based pipeline to process ~7,250 publicly available NCBI SRA files into a uniformly normalized human Transcriptomics Atlas covering 20 tissue types. The three processing stages — (1) Download/Convert, (2) STAR Alignment, (3) DESeq2 Normalization — run on AWS EC2 Spot instances orchestrated via SQS and DynamoDB in us-east-1.

Although the input SRA data is publicly available, the pipeline infrastructure, intermediate data, and output expression matrices are organizational assets that require protection. RNA-seq data from human subjects — even under "open access" metadata — carries residual re-identification risk when linked to phenotype data, making data classification and access controls non-optional. NCBI dbGaP controlled-access data must never enter this open-access pipeline under any circumstances.

This plan takes a security-first perspective, treating the pipeline's threat surface, access controls, data protection, and audit requirements as first-class design concerns rather than post-deployment additions. It explicitly identifies **attack surfaces flagged in red** where standard bioinformatics infrastructure guidance is insufficient or where the performance-optimized design choices in this pipeline introduce concrete security weaknesses.

### Critical Security Findings (Summary)

| # | Finding | Severity | Section |
|---|---|---|---|
| S1 | NFS export with `no_root_squash` and wildcard host `*` allows any instance in the subnet to mount the STAR index with root-equivalent privileges | **HIGH** | §9.2 |
| S2 | EC2 worker instances must enforce IMDSv2; IMDSv1 allows credential harvesting via SSRF or shell injection | **HIGH** | §5.3 |
| S3 | Single SQS queue with no resource policy allows any IAM principal in the same account to inject arbitrary job messages | **HIGH** | §6.3 |
| S4 | SRA files downloaded from NCBI have no cryptographic signatures; checksum verification must be implemented or corrupted data silently enters the atlas | **HIGH** | §13.1 |
| S5 | Container images for STAR and R/DESeq2 referenced by mutable tag (e.g., `latest`) are vulnerable to supply-chain substitution | **HIGH** | §10.2 |
| S6 | NCBI API key stored as environment variable in a Batch job definition is logged in CloudWatch and visible to all Batch admins | **MEDIUM** | §11.2 |
| S7 | EBS volumes on Spot instances are not cryptographically wiped on termination by default; intermediate FASTQ data from one run may persist on recycled volumes | **MEDIUM** | §8.4 |
| S8 | DESeq2 normalization step reads count files directly from S3 without verifying file completeness or integrity; partial uploads produce silent normalization errors | **MEDIUM** | §13.3 |
| S9 | CloudTrail data events for S3 are disabled by default; object-level access to expression matrices is unaudited without explicit opt-in | **MEDIUM** | §14.2 |
| S10 | Workers running as root inside containers can escape container isolation and access the EC2 instance metadata service or modify the NFS mount | **MEDIUM** | §10.4 |

---

## 2. Threat Model

### 2.1 Assets and Sensitivity Classification

| Asset | Classification | Re-identification Risk | Rationale |
|---|---|---|---|
| SRA input files (NCBI open access) | Public / Pipeline-controlled | Low | Public NCBI data; no phenotype link in this pipeline |
| FASTQ intermediate files | Internal / Transient | Low-Medium | Expanded human transcriptomic reads; deleted after use |
| STAR alignment BAM files | Internal / Transient | Low | Per-sample alignment; deleted after counting |
| Gene count tables (ReadsPerGene.out.tab) | Internal | Low-Medium | Per-sample gene expression; linked to tissue/SRA ID |
| Normalized expression matrices (TSV) | **Confidential / IP** | Medium | Primary deliverable; competitive research value; aggregate tissue-level data |
| STAR genome index (GRCh38) | Internal Reference | N/A | Large pre-built artifact; integrity-critical |
| Sample accession manifest | Internal | Low-Medium | Reveals experimental scope, tissue selections |
| NCBI API keys | **Secret** | N/A | Rate-limit bypass; NCBI account abuse potential |
| AWS IAM credentials | **Secret** | N/A | Full infrastructure compromise if leaked |
| Pipeline execution logs | Internal | Low | Sample provenance, alignment metrics |
| DynamoDB sample tracking table | Internal | Low | Processing status, mapping rates per SRA ID |

**Note on re-identification risk**: Although tissue-level normalized matrices are aggregates, gene expression profiles from specific RNA-seq samples have been shown to enable probabilistic re-identification, particularly for samples from rare cell types or in datasets with accompanying clinical metadata. This does not prohibit creating the atlas, but it mandates strict access control on the output matrices and rejection of any SRA data that is linked to identifying clinical variables.

### 2.2 Threat Actors and Attack Scenarios

**T1 — External Attacker (opportunistic)**
- _Scenario_: Public S3 bucket misconfiguration exposes expression matrices or intermediate FASTQ data
- _Motivation_: Data theft (pharmaceutical competitive intelligence), cloud resource abuse
- _Controls_: S3 Block Public Access, bucket policies, CloudTrail alerting

**T2 — Compromised Container (supply-chain)**
- _Scenario_: Malicious code embedded in a bioinformatics container image (STAR, SRA Toolkit, R/DESeq2) exfiltrates data via the EC2 metadata service, exfiltrates IAM credentials, or makes unauthorized S3 API calls
- _Motivation_: Credential harvesting, lateral movement to other AWS resources
- _Controls_: IMDSv2 enforcement, container image digest pinning, VPC egress restriction, ECR image scanning

**T3 — Insider Threat (authorized user with excessive permissions)**
- _Scenario_: A team member with access to the pipeline exfiltrates the normalized expression matrices or modifies the DESeq2 normalization script
- _Motivation_: IP theft, academic misconduct
- _Controls_: Least-privilege IAM, S3 versioning, CloudTrail with SNS alerts on unexpected access patterns

**T4 — Accidental Misconfiguration**
- _Scenario_: S3 bucket ACL set to public, IAM role with wildcard `s3:*` permission, unencrypted EBS volumes
- _Motivation_: Human error, copy-paste from tutorial
- _Controls_: AWS Config rules, Security Hub, SCPs at the AWS Organization level

**T5 — Data Poisoning**
- _Scenario_: A tampered SRA file on NCBI (or MITM during download) produces gene counts that corrupt the normalized expression matrix without triggering existing quality filters
- _Motivation_: Scientific sabotage, reproducibility attack
- _Controls_: SRA checksum verification, STAR mapping rate gate, DESeq2 outlier detection

**T6 — Job Queue Injection**
- _Scenario_: An attacker (or malicious Lambda) injects SQS messages with crafted SRA IDs pointing to adversarial files designed to exploit vulnerabilities in SRA Toolkit, STAR, or fasterq-dump parsers
- _Motivation_: Arbitrary code execution on workers, pivot to broader AWS environment
- _Controls_: SQS resource policy, SRA ID format validation before enqueue, worker process isolation

**T7 — Cost Exploitation**
- _Scenario_: A runaway AutoScaling event launches hundreds of Spot instances; a message injection attack floods SQS with millions of fake messages
- _Motivation_: Financial damage (bill shock)
- _Controls_: EC2 instance budget alarms, SQS message visibility timeout design, spending limits via AWS Budgets

**T8 — dbGaP Controlled-Access Data Contamination**
- _Scenario_: SRA metadata filtering returns a controlled-access accession; it is inadvertently downloaded and processed alongside open-access data
- _Motivation_: IRB/data use agreement violation; regulatory violation (HIPAA if data contains PHI)
- _Controls_: Pre-download validation of SRA access tier; block download if `dbgap_status != public`; Secrets Manager credential isolation prevents controlled-access keys from being available in this pipeline

### 2.3 Attack Surface Summary

```
[External Internet / NCBI SRA on AWS S3]
         │
         │  prefetch (S3 GetObject, no egress cost)
         │  ← [A1] Tampered SRA file; no cryptographic signing
         ▼
┌────────────────────────────────────────────────────────────────┐
│                       VPC (us-east-1)                          │
│                                                                │
│  ┌──────────────────┐     ┌───────────────────────────────┐    │
│  │  Coordinator     │     │  SQS Standard Queue           │    │
│  │  (Lambda / EC2)  │────▶│  ← [A8] Job injection risk    │    │
│  │  Metadata query  │     │  ← resource policy required   │    │
│  └──────────────────┘     └───────────────────────────────┘    │
│                                           │                    │
│                                           ▼                    │
│  ┌────────────────────────────────────────────────────────┐    │
│  │  EC2 Spot Worker AutoScaling Group                     │    │
│  │  ← [A2] Container supply-chain attack                  │    │
│  │  ← [A3] IMDSv1 credential theft                        │    │
│  │  ← [A10] Worker running as root                        │    │
│  │                                                        │    │
│  │  NFS mount ──▶ NFS Server (c6in.xlarge)                │    │
│  │               ← [A5] Wildcard NFS export               │    │
│  │               ← [A6] no_root_squash privilege risk     │    │
│  └───────────────────────┬────────────────────────────────┘    │
│                          │ VPC Endpoints (no internet path)    │
│                          ▼                                     │
│  ┌────────────────────────────────────────────────────────┐    │
│  │  Amazon S3 (private, SSE-KMS)                          │    │
│  │  atlas-reference/   atlas-fastq-tmp/                   │    │
│  │  atlas-counts/      atlas-results/    atlas-logs/      │    │
│  │  ← [A4] Bucket policy misconfiguration                 │    │
│  │  ← [A7] S3 object integrity (partial uploads)         │    │
│  └────────────────────────────────────────────────────────┘    │
│                                                                │
│  ┌────────────────────────────────────────────────────────┐    │
│  │  Supporting: DynamoDB | CloudTrail | Secrets Manager   │    │
│  │             CloudWatch | ECR | KMS                     │    │
│  │  ← [A9] CloudTrail data events disabled by default    │    │
│  └────────────────────────────────────────────────────────┘    │
└────────────────────────────────────────────────────────────────┘
```

### 2.4 Out-of-Scope Threats

- Physical AWS data center security (AWS responsibility under shared model)
- NCBI's own server-side integrity of the SRA archive
- Full population-level re-identification from aggregated expression matrices (downstream policy control)
- Compliance with specific regulatory frameworks (HIPAA, GDPR) — assumed not applicable to fully anonymized public data in this pipeline; flag for legal review if sample selection includes data from EU donors

---

## 3. Architecture Overview with Security Boundaries

### 3.1 Security Zone Architecture

The pipeline operates in a single AWS account, single VPC (us-east-1). Security zones are enforced by a combination of subnet isolation, security groups, IAM role boundaries, and S3 bucket policies.

```
┌──────────────────── AWS Account (Production) ──────────────────┐
│                                                                 │
│  ┌────────── VPC: 10.0.0.0/16 ───────────────────────────────┐ │
│  │                                                           │ │
│  │  ┌─── Private Subnet A (10.0.1.0/24) ──────────────────┐ │ │
│  │  │   EC2 Workers (AutoScaling, Spot)                   │ │ │
│  │  │   EC2 NFS Server                                    │ │ │
│  │  │   No public IPs; outbound via NAT Gateway           │ │ │
│  │  └─────────────────────────────────────────────────────┘ │ │
│  │                                                           │ │
│  │  ┌─── Private Subnet B (10.0.2.0/24) ──────────────────┐ │ │
│  │  │   AWS Batch Compute Environment (managed)           │ │ │
│  │  │   Lambda (coordinator, DLQ handler)                 │ │ │
│  │  └─────────────────────────────────────────────────────┘ │ │
│  │                                                           │ │
│  │  ┌─── VPC Endpoints (Interface) ───────────────────────┐ │ │
│  │  │   S3, SQS, DynamoDB, ECR, Secrets Manager, KMS     │ │ │
│  │  │   CloudWatch, SSM                                   │ │ │
│  │  └─────────────────────────────────────────────────────┘ │ │
│  │                                                           │ │
│  │  ┌─── NAT Gateway ─────────────────────────────────────┐ │ │
│  │  │   Outbound only; needed for NCBI SRA public S3      │ │ │
│  │  │   Egress security group: allow port 443 to NCBI S3  │ │ │
│  │  └─────────────────────────────────────────────────────┘ │ │
│  └───────────────────────────────────────────────────────────┘ │
│                                                                 │
│  ┌──── S3 Buckets (outside VPC, accessed via endpoint) ──────┐ │
│  │  atlas-reference  (index, GTF)    - SSE-KMS, versioned    │ │
│  │  atlas-fastq-tmp  (intermediates) - SSE-KMS, lifecycle 7d │ │
│  │  atlas-counts     (STAR outputs)  - SSE-KMS, lifecycle 90d│ │
│  │  atlas-results    (DESeq2 output) - SSE-KMS, versioned    │ │
│  │  atlas-logs       (all logs)      - SSE-KMS, versioned    │ │
│  └───────────────────────────────────────────────────────────┘ │
│                                                                 │
│  ┌──── Control Plane ────────────────────────────────────────┐ │
│  │  CloudTrail (management + data events)                    │ │
│  │  AWS Config (compliance rules)                            │ │
│  │  Security Hub (aggregated findings)                       │ │
│  │  GuardDuty (threat detection)                             │ │
│  └───────────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────────────┘
```

### 3.2 Trust Boundaries

| Boundary | Enforcement Mechanism |
|---|---|
| Worker ↔ S3 | IAM role with per-prefix conditions; VPC endpoint policy |
| Worker ↔ NFS Server | Security group rules restricting NFS (2049/tcp) to worker CIDR only |
| Worker ↔ SQS | IAM role with condition `aws:SourceVpc`; resource policy on queue |
| Coordinator ↔ Worker | Workers pull from SQS (no push mechanism from workers to coordinator) |
| Internet ↔ VPC | No inbound internet access; NAT Gateway for outbound only |
| Control plane ↔ Data plane | Separate IAM roles; CloudTrail immutably records all API calls |

---

## 4. Identity and Access Management

### 4.1 IAM Design Principles

**Principle 1: Least privilege per stage.** Each processing stage gets a distinct IAM role with access scoped to exactly the S3 prefixes and services it needs. A single "pipeline-wide" role that has access to all buckets is rejected — it means a compromise of any stage can access all data.

**Principle 2: No long-lived credentials on EC2 instances.** Workers assume IAM roles through EC2 instance profiles. No access key IDs or secret access keys are present on the instances, in environment variables, or in scripts.

**Principle 3: Permission boundaries.** All Batch job roles have a permission boundary policy that enforces a ceiling on what can ever be granted, preventing privilege escalation through role chaining.

**Principle 4: Condition-based restrictions.** IAM policies use `aws:SourceVpc` and `s3:prefix` conditions wherever possible to restrict access to the VPC and specific S3 key paths.

### 4.2 Role Inventory

#### Role 1: `atlas-coordinator-role` (Lambda/EC2 t3.micro)

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "QuerySRAMetadata",
      "Effect": "Allow",
      "Action": ["secretsmanager:GetSecretValue"],
      "Resource": "arn:aws:secretsmanager:us-east-1:ACCOUNT:secret:atlas/ncbi-api-key-*"
    },
    {
      "Sid": "PopulateQueue",
      "Effect": "Allow",
      "Action": ["sqs:SendMessage", "sqs:SendMessageBatch"],
      "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:atlas-jobs",
      "Condition": {"StringEquals": {"aws:SourceVpc": "vpc-XXXXX"}}
    },
    {
      "Sid": "TrackingWrite",
      "Effect": "Allow",
      "Action": ["dynamodb:PutItem", "dynamodb:BatchWriteItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-samples"
    },
    {
      "Sid": "NoS3DataAccess",
      "Effect": "Deny",
      "Action": "s3:*",
      "Resource": [
        "arn:aws:s3:::atlas-results/*",
        "arn:aws:s3:::atlas-fastq-tmp/*",
        "arn:aws:s3:::atlas-counts/*"
      ]
    }
  ]
}
```

#### Role 2: `atlas-download-job-role` (Stage 1 workers)

Permissions:
- `s3:GetObject` on `ncbi-sra-us-east-1/*` (NCBI public bucket)
- `s3:PutObject` on `atlas-fastq-tmp/{sra_id}/*` (prefix-scoped)
- `s3:PutObject` on `atlas-logs/{sra_id}/stage1/*`
- `secretsmanager:GetSecretValue` on `atlas/ncbi-api-key`
- `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility` on `atlas-jobs`
- `dynamodb:UpdateItem` on `atlas-samples` (status transitions only, via condition)
- **DENY**: `s3:*` on `atlas-results/*`, `atlas-counts/*`, `atlas-reference/*`
- **DENY**: `iam:*`, `sts:AssumeRole` (no role chaining)

#### Role 3: `atlas-alignment-job-role` (Stage 2 workers)

Permissions:
- `s3:GetObject` on `atlas-fastq-tmp/{sra_id}/*`
- `s3:GetObject` on `atlas-reference/*` (STAR index)
- `s3:PutObject` on `atlas-counts/{sra_id}/*`
- `s3:PutObject` on `atlas-logs/{sra_id}/stage2/*`
- `s3:DeleteObject` on `atlas-fastq-tmp/{sra_id}/*` (cleanup after alignment)
- `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility` on `atlas-alignment-jobs`
- `dynamodb:UpdateItem` on `atlas-samples`
- **DENY**: `s3:*` on `atlas-results/*`
- **DENY**: `iam:*`, `sts:AssumeRole`

#### Role 4: `atlas-normalization-job-role` (DESeq2 stage)

Permissions:
- `s3:GetObject` on `atlas-counts/*`
- `s3:PutObject` on `atlas-results/*`
- `s3:PutObject` on `atlas-logs/deseq2/*`
- `dynamodb:Query` on `atlas-samples` (read status, mapping rates)
- **DENY**: All `sqs:*` (normalization is triggered, not queue-driven)
- **DENY**: `s3:*` on `atlas-fastq-tmp/*`, `atlas-reference/*`

#### Role 5: `atlas-autoscaling-role`

- `ec2:DescribeInstances`, `autoscaling:*` (scoped to the specific ASG ARN)
- `cloudwatch:PutMetricAlarm`
- **NOT** `s3:*`, `sqs:*`, `dynamodb:*` — scaling decisions are infrastructure-only

### 4.3 IAM Anti-Patterns to Avoid

| Anti-pattern | Risk | Mitigation |
|---|---|---|
| Single "pipeline-admin" role for all stages | Stage 1 compromise exposes results | Per-stage roles as above |
| Wildcard `s3:*` on all buckets | Accidental or malicious deletion/overwrite | Prefix-scoped conditions |
| `iam:PassRole` without resource restriction | Privilege escalation via role passing | Restrict to named job roles only |
| `sts:AssumeRole` for workers | Lateral movement to other roles | Explicit DENY in all job roles |
| NCBI API key in environment variables | Logged in CloudWatch, visible to admins | Secrets Manager (see §11) |
| IAM User with access keys on EC2 | Long-lived credential exposure | Instance profile only |

### 4.4 Service Control Policies (SCPs)

If this pipeline runs in an AWS Organization, apply the following SCPs to the pipeline account:

```json
{
  "Effect": "Deny",
  "Action": [
    "s3:PutBucketAcl",
    "s3:PutBucketPublicAccessBlock"
  ],
  "Resource": "*",
  "Condition": {
    "StringNotEquals": {
      "s3:x-amz-acl": "private"
    }
  }
}
```

This prevents any principal — including account root — from overriding S3 Block Public Access settings, protecting against a class of "surprise public bucket" misconfiguration attacks.

---

## 5. Network Security and VPC Design

### 5.1 VPC Architecture

All compute runs inside a private VPC with no inbound internet connectivity. The only inbound path is via AWS Systems Manager Session Manager (SSM), which provides shell access without opening SSH port 22, and without requiring a bastion host.

**No public subnets for workers.** All worker EC2 instances, the NFS server, and Batch compute environments use private subnets with outbound access via NAT Gateway. This limits the attack surface: there is no publicly routable path to reach any worker directly.

### 5.2 Security Groups

#### Worker Security Group (`sg-atlas-workers`)

| Direction | Protocol | Port | Source/Dest | Justification |
|---|---|---|---|---|
| Outbound | TCP | 443 | 0.0.0.0/0 via NAT | HTTPS: S3, SQS, ECR, Secrets Manager, NCBI SRA |
| Outbound | TCP | 2049 | sg-atlas-nfs | NFS to index server only |
| Outbound | ICMP | All | VPC CIDR | Internal health checks |
| Inbound | ALL | ALL | NONE | No inbound — SSM only for management |

**Security finding [A3]:** The performance plan's NFS worker connections must be constrained. Opening TCP 2049 only to `sg-atlas-nfs` (not to `0.0.0.0/0`) ensures NFS traffic stays within the VPC and cannot be redirected to an external server.

#### NFS Server Security Group (`sg-atlas-nfs`)

| Direction | Protocol | Port | Source/Dest | Justification |
|---|---|---|---|---|
| Inbound | TCP | 2049 | sg-atlas-workers | NFS from workers only |
| Inbound | TCP | 111 | sg-atlas-workers | RPC portmapper |
| Outbound | TCP | 443 | 0.0.0.0/0 via NAT | S3 download of STAR index |
| Inbound | ALL | ALL | NONE otherwise | No other inbound |

### 5.3 EC2 Instance Metadata Service: IMDSv2 Enforcement

**⚠️ Critical Security Finding [S2]:** IMDSv1 (the legacy metadata service) allows any process running on the instance — including code running inside containers — to retrieve the instance's IAM credentials by making a simple HTTP GET to `169.254.169.254`. This enables credential theft from SSRF vulnerabilities, shell injections in pipeline scripts, or compromised container images.

**Mandatory mitigation**: IMDSv2 must be enforced on all workers and the NFS server. This requires a PUT request with a session token before credentials can be retrieved, preventing simple SSRF-based theft.

Enforcement in the Launch Template:

```json
{
  "MetadataOptions": {
    "HttpTokens": "required",
    "HttpPutResponseHopLimit": 1,
    "HttpEndpoint": "enabled"
  }
}
```

**`HttpPutResponseHopLimit: 1`** is critical: it prevents containers from accessing the metadata service from inside a container network namespace (they would need 2 hops). Setting this to 2+ would re-enable container metadata access.

Also enforce this as an AWS Config rule to detect non-compliant instances:
```
aws configservice put-config-rule --config-rule '{
  "ConfigRuleName": "ec2-imdsv2-check",
  "Source": {"Owner": "AWS", "SourceIdentifier": "EC2_IMDSV2_CHECK"}
}'
```

### 5.4 VPC Endpoints

All AWS API calls from workers must traverse VPC interface endpoints, not the public internet. This ensures that even if a worker's security group were misconfigured to allow broader egress, API calls to S3, SQS, etc. would not route over the public internet.

Required VPC endpoints (Interface type, unless noted):

| Service | Endpoint type |
|---|---|
| `com.amazonaws.us-east-1.s3` | Gateway (free) |
| `com.amazonaws.us-east-1.sqs` | Interface |
| `com.amazonaws.us-east-1.dynamodb` | Gateway (free) |
| `com.amazonaws.us-east-1.ecr.api` | Interface |
| `com.amazonaws.us-east-1.ecr.dkr` | Interface |
| `com.amazonaws.us-east-1.secretsmanager` | Interface |
| `com.amazonaws.us-east-1.kms` | Interface |
| `com.amazonaws.us-east-1.logs` | Interface |
| `com.amazonaws.us-east-1.ssm` | Interface |
| `com.amazonaws.us-east-1.ssmmessages` | Interface |

**S3 VPC endpoint policy**: Restrict to the specific pipeline buckets and the NCBI SRA bucket. Deny access to all other S3 buckets from this VPC endpoint:

```json
{
  "Statement": [{
    "Effect": "Allow",
    "Principal": "*",
    "Action": "s3:*",
    "Resource": [
      "arn:aws:s3:::atlas-*",
      "arn:aws:s3:::atlas-*/*",
      "arn:aws:s3:::sra-pub-run-odp",
      "arn:aws:s3:::sra-pub-run-odp/*",
      "arn:aws:s3:::sra-pub-src-7",
      "arn:aws:s3:::sra-pub-src-7/*"
    ]
  }]
}
```

This prevents workers from accessing unrelated S3 buckets (e.g., if a compromised container attempts exfiltration to an attacker-controlled bucket via the S3 VPC endpoint).

### 5.5 Egress Restriction: Preventing Data Exfiltration

Workers should not have unrestricted outbound HTTPS beyond what the pipeline requires. The NAT Gateway security posture can be hardened by:

1. **AWS Network Firewall**: Deploy a stateful firewall in the VPC to allowlist specific FQDN destinations. Permitted egresses: `*.amazonaws.com`, `*.ncbi.nlm.nih.gov`. Block everything else. This prevents exfiltration to arbitrary external endpoints.

2. **Alternatively**: Use an HTTP proxy (Squid) in the VPC with a domain allowlist. Less operational overhead than Network Firewall for this use case.

The NAT Gateway alone provides no content filtering — all HTTPS connections from workers are permitted. Without egress filtering, a compromised container can exfiltrate count data to any internet endpoint.

---

## 6. Pipeline Orchestration

### 6.1 Orchestration Architecture

The pipeline uses a **pull-based queue architecture**: workers pull SRA job IDs from SQS, process them independently, and write results to S3. DynamoDB tracks per-sample state. This design is inherently more secure than a push-based orchestrator because:

- Workers cannot receive jobs they have not explicitly requested
- A failed or compromised worker cannot inject jobs into another worker's queue
- The orchestrator (coordinator) does not need network access to workers

### 6.2 Queue Architecture: Multi-Stage

Separate SQS queues per stage enforce explicit stage boundaries and prevent a Stage 1 worker from triggering Stage 3 actions:

```
Coordinator (Lambda) ──▶ atlas-download-jobs (SQS)
Stage 1 worker         ──▶ atlas-alignment-jobs (SQS) [after successful FASTQ upload]
Stage 2 worker         ──▶ DynamoDB update [COMPLETED]
DynamoDB Stream        ──▶ Lambda ──▶ DESeq2 trigger (per tissue threshold)
```

Each stage's IAM role can only `SendMessage` to the next stage's queue, not to the current stage's queue or earlier stages.

### 6.3 SQS Security Configuration

**⚠️ Security Finding [S3]:** Without a resource policy, any IAM principal in the AWS account can send messages to the SQS queue, allowing any Lambda, EC2 instance, or developer with sufficient IAM permissions to inject arbitrary SRA IDs into the pipeline.

Apply a resource policy to each queue that restricts `SendMessage` to the specific IAM roles:

```json
{
  "Statement": [
    {
      "Sid": "AllowCoordinatorEnqueue",
      "Effect": "Allow",
      "Principal": {"AWS": "arn:aws:iam::ACCOUNT:role/atlas-coordinator-role"},
      "Action": "sqs:SendMessage",
      "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:atlas-download-jobs"
    },
    {
      "Sid": "AllowWorkerReceive",
      "Effect": "Allow",
      "Principal": {"AWS": "arn:aws:iam::ACCOUNT:role/atlas-download-job-role"},
      "Action": ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility"],
      "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:atlas-download-jobs",
      "Condition": {"StringEquals": {"aws:SourceVpc": "vpc-XXXXX"}}
    },
    {
      "Sid": "DenyAllOthers",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "sqs:*",
      "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:atlas-download-jobs",
      "Condition": {
        "ArnNotLike": {
          "aws:PrincipalArn": [
            "arn:aws:iam::ACCOUNT:role/atlas-coordinator-role",
            "arn:aws:iam::ACCOUNT:role/atlas-download-job-role"
          ]
        }
      }
    }
  ]
}
```

**Input validation on SQS messages:** Before processing, workers must validate that the SRA accession ID matches the expected format (`SRR[0-9]{6,9}`, `ERR[0-9]{6,9}`, `DRR[0-9]{6,9}`). Reject and DLQ any message that fails format validation. This limits the surface area for injection attacks that rely on crafted file paths or shell injection via accession IDs in downstream commands.

```bash
# Validate SRA_ID format before processing
if ! echo "$SRA_ID" | grep -qE '^[SED]RR[0-9]{6,9}$'; then
  echo "ERROR: Invalid SRA ID format: $SRA_ID" >&2
  aws sqs send-message --queue-url "$DLQ_URL" --message-body "$MESSAGE_BODY"
  aws sqs delete-message --queue-url "$QUEUE_URL" --receipt-handle "$RECEIPT_HANDLE"
  exit 0
fi
```

### 6.4 DynamoDB: Status Table Security

The DynamoDB `atlas-samples` table is the authoritative state store. Security considerations:

- **Encryption at rest**: Use a customer-managed KMS key (CMK). DynamoDB default encryption uses AWS-managed keys, which cannot be revoked independently per-table.
- **IAM condition on UpdateItem**: Workers can only update their own sample record (condition: `attribute_exists(sra_id) AND #status = :expected_status`), preventing status forgery.
- **Point-in-time recovery (PITR)**: Enable PITR on the table. If DynamoDB records are maliciously deleted (e.g., to allow duplicate reprocessing of samples), the table can be restored.
- **No public access**: DynamoDB has no public endpoint in the standard sense, but the IAM policy should restrict access to pipeline roles only.

### 6.5 DESeq2 Trigger Security

The DynamoDB Stream → Lambda → DESeq2 trigger path must be protected:

- The Lambda function's IAM role should only be able to trigger the DESeq2 Batch job definition, not modify the job definition itself.
- The DESeq2 Batch job definition must be immutable (no `RegisterJobDefinition` permissions for the normalization role).
- DESeq2 input should be the list of S3 keys (from DynamoDB query), not raw file contents passed through Lambda. Lambda has a 6 MB payload limit and is not designed to carry genomic data.

---

## 7. Resource Management and Instance Sizing

### 7.1 Instance Selection: Security vs. Performance Trade-offs

The **r7a.2xlarge** (8 vCPU, 64 GiB RAM, AMD EPYC 9R14) is selected for alignment workers based on empirically validated performance (see performance plan). From a security perspective:

- AMD EPYC processors have a distinct vulnerability profile from Intel Xeon (different Spectre/Meltdown variant exposure). In the SRA processing context, where all jobs process public data, cross-tenant isolation within a single instance is less critical than in multi-tenant scenarios.
- The r7a family uses Nitro hypervisor, which provides hardware-enforced isolation between instances. Nitro also does not allow hypervisor access from within the guest OS.

### 7.2 Spot Instance Security Considerations

Spot instances introduce a security nuance: **EBS volumes are deleted on termination by default** (and this must be confirmed in the Launch Template), but they are not cryptographically wiped. AWS's official position is that EBS volume blocks are scrubbed before reassignment, but this is an AWS control, not a pipeline control.

**⚠️ Security Finding [S7]:** Intermediate FASTQ data (up to 210 GB per sample) is stored on ephemeral EBS volumes. While FASTQ data from public SRA samples is not itself sensitive, the pipeline design should not rely on AWS's EBS scrubbing as the sole protection. Mitigation: ensure `DeleteOnTermination: true` is set for all EBS volumes in the Launch Template, and use encrypted EBS volumes so that even if scrubbing were incomplete, the data would be unreadable without the KMS key.

```json
{
  "BlockDeviceMappings": [{
    "DeviceName": "/dev/xvda",
    "Ebs": {
      "VolumeSize": 550,
      "VolumeType": "gp3",
      "Throughput": 500,
      "Iops": 3000,
      "DeleteOnTermination": true,
      "Encrypted": true,
      "KmsKeyId": "arn:aws:kms:us-east-1:ACCOUNT:key/atlas-ebs-key"
    }
  }]
}
```

### 7.3 Memory Budget (r7a.2xlarge: 64 GiB)

| Component | Size | Security Note |
|---|---|---|
| STAR genome index (GRCh38, Ensembl Release 111) | ~29.5 GiB | Integrity-critical; verify before loading |
| STAR working memory (alignment) | 2–4 GiB | |
| BAM sort memory (typical) | 1–2 GiB | |
| BAM sort memory (worst case) | up to 20.5 GiB | OOM → crash → potential data loss |
| OS + software overhead | ~2 GiB | |
| Security tooling (CloudWatch Agent, SSM) | ~0.5 GiB | Budget explicitly |

Pass `--limitBAMsortRAM 30000000000 --outBAMsortingBinsN 100` to STAR to prevent OOM-induced crashes that could leave partial output files.

### 7.4 Worker Process Isolation

Each worker processes one SRA file at a time. No inter-worker communication is needed or permitted. This isolation is a security property: a corrupted or adversarially crafted SRA file can crash the worker for that sample but cannot directly affect other workers.

However, the shared NFS mount is a cross-worker dependency. A worker that corrupts the NFS filesystem (e.g., due to a bug in STAR's mmap handling) could affect all concurrent workers. Mitigation: NFS mount is read-only (`ro` option); no worker can write to the index.

---

## 8. Data Flow, Storage Lifecycle, and Encryption

### 8.1 Encryption in Transit

All data in transit is encrypted via TLS 1.2+:
- NCBI SRA download via S3 HTTPS (AWS-managed)
- S3 API calls via HTTPS (VPC endpoint enforces TLS)
- SQS, DynamoDB API calls via HTTPS (VPC endpoint)
- NFS traffic: **NFS 4.1 does not encrypt by default**

**⚠️ NFS Security Gap**: NFS traffic between workers and the index server traverses the VPC network in plaintext. Within AWS's virtualized network, this is generally acceptable (traffic does not leave the physical host's VLAN), but if the VPC network were compromised (e.g., via ARP spoofing in a misconfigured subnet), NFS traffic could be intercepted.

Mitigation options:
1. **Preferred**: Use NFS over TLS (NFSv4.2 with `xprtrdma` / kernel TLS support) — adds ~5% overhead but eliminates the plaintext risk
2. **Acceptable**: Accept plaintext NFS but enforce that NFS traffic can only flow within the private subnet security group (security groups prevent ARP spoofing in AWS)
3. **Alternative**: Replace NFS with S3 download at worker initialization — eliminates the shared transport entirely

### 8.2 Encryption at Rest

All S3 buckets must use **SSE-KMS with a customer-managed key (CMK)** — not SSE-S3 (AWS-managed keys). The distinction matters for key management:

| Feature | SSE-S3 | SSE-KMS (CMK) |
|---|---|---|
| Key rotation | AWS-managed | Customer-controlled |
| Key revocation | Not possible | Possible (emergency data lockdown) |
| Key access audit via CloudTrail | No | Yes — every decrypt generates a KMS event |
| Cross-account sharing | Limited | Supported via KMS key policy |

KMS key policy for `atlas-results-key`:
```json
{
  "Statement": [
    {
      "Sid": "AllowNormalizationRoleEncryptDecrypt",
      "Effect": "Allow",
      "Principal": {"AWS": "arn:aws:iam::ACCOUNT:role/atlas-normalization-job-role"},
      "Action": ["kms:GenerateDataKey", "kms:Decrypt"],
      "Resource": "*"
    },
    {
      "Sid": "AllowAdminKeyManagement",
      "Effect": "Allow",
      "Principal": {"AWS": "arn:aws:iam::ACCOUNT:role/atlas-kms-admin"},
      "Action": ["kms:Create*", "kms:Describe*", "kms:Enable*", "kms:List*",
                 "kms:Put*", "kms:Update*", "kms:Revoke*", "kms:Disable*",
                 "kms:Get*", "kms:Delete*", "kms:ScheduleKeyDeletion"],
      "Resource": "*"
    },
    {
      "Sid": "DenyAllOtherDecrypt",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "kms:Decrypt",
      "Resource": "*",
      "Condition": {
        "ArnNotLike": {
          "aws:PrincipalArn": [
            "arn:aws:iam::ACCOUNT:role/atlas-normalization-job-role",
            "arn:aws:iam::ACCOUNT:role/atlas-kms-admin",
            "arn:aws:iam::ACCOUNT:root"
          ]
        }
      }
    }
  ]
}
```

### 8.3 S3 Bucket Policies and Block Public Access

All pipeline buckets must have:
- **S3 Block Public Access**: all four options enabled at the bucket level
- **Bucket policy denying unencrypted uploads**:

```json
{
  "Sid": "DenyUnencryptedObjectUploads",
  "Effect": "Deny",
  "Principal": "*",
  "Action": "s3:PutObject",
  "Resource": "arn:aws:s3:::atlas-results/*",
  "Condition": {
    "StringNotEquals": {
      "s3:x-amz-server-side-encryption": "aws:kms"
    }
  }
}
```

- **Bucket versioning**: Enabled on `atlas-results` and `atlas-logs` — protects against accidental or malicious deletion of output matrices
- **Object lock**: Consider WORM (Write Once Read Many) mode on `atlas-results` for scientific reproducibility; prevents any modification of published expression matrices

### 8.4 Storage Lifecycle and Intermediate Data Cleanup

| Bucket | Data | Lifecycle Rule | Security Rationale |
|---|---|---|---|
| `atlas-fastq-tmp` | FASTQ pairs | Expire after 7 days | Workers delete on success; S3 lifecycle is a safety net for crashed workers |
| `atlas-counts` | STAR count tables | Expire after 90 days | Inputs to DESeq2; not needed after normalization |
| `atlas-logs` | All pipeline logs | Move to Glacier after 30 days; expire after 7 years | Log retention for reproducibility and audit |
| `atlas-results` | Normalized TSV matrices | No expiry; versioned | Primary deliverable; permanent |
| `atlas-reference` | STAR index, GTF | No expiry; versioned | Reference data; integrity-critical |

**Critical lifecycle rule on `atlas-fastq-tmp`**: FASTQ files from human RNA-seq are the "most expanded" form of the input data and carry the highest re-identification potential. The 7-day lifecycle rule ensures these files are always deleted even if the worker crashes before cleanup. Workers should also explicitly delete these files after successful alignment (`s3:DeleteObject`).

### 8.5 dbGaP Controlled-Access Prevention

Before any SRA ID is enqueued for download, the coordinator must verify its access tier. NCBI provides this via the SRA Run Info API:

```python
def is_open_access(sra_id: str, api_key: str) -> bool:
    """Return True only if the SRA accession is open-access (not controlled)."""
    url = f"https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi"
    params = {
        "db": "sra",
        "term": sra_id,
        "api_key": api_key,
        "retmode": "json"
    }
    # ... query NCBI and check 'access' field in run info
    # Reject if access != 'public'
    # Reject if study_type includes 'controlled'
```

Any SRA ID that cannot be confirmed as open-access must be rejected with status `SKIPPED_CONTROLLED_ACCESS` in DynamoDB. Processing controlled-access data without dbGaP authorization is a data use agreement violation and, depending on the data, may implicate HIPAA or equivalent regulations.

---

## 9. STAR Genome Index Distribution: Security Analysis

### 9.1 Index Integrity Verification

The STAR genome index is a pre-built artifact stored in S3 (`atlas-reference/star-index/`). It is used by all workers and directly affects gene count values. A tampered index would silently produce incorrect expression data without any alignment error signal.

**Required integrity verification before use:**

1. **S3 object integrity check**: When downloading the index to the NFS server, verify the SHA-256 hash of each index file against a manifest stored in a separate, write-protected S3 location:

```bash
# Download index with checksum verification
aws s3 cp s3://atlas-reference/star-index/ /data/star-index/ --recursive \
    --checksum-algorithm SHA256

# Verify against known-good manifest
while IFS=$'\t' read -r file expected_sha256; do
  actual=$(sha256sum "/data/star-index/$file" | cut -d' ' -f1)
  if [ "$actual" != "$expected_sha256" ]; then
    echo "INTEGRITY FAILURE: $file expected $expected_sha256 got $actual" >&2
    exit 1
  fi
done < /data/star-index/manifest.sha256
```

2. **Manifest protection**: The `manifest.sha256` file must be stored with an S3 object lock or be signed separately (e.g., PGP-signed and the public key embedded in the AMI). If the manifest and the index files can both be overwritten by the same IAM role, the manifest provides no integrity guarantee.

3. **Index source verification**: When building the STAR index from scratch, verify the upstream FASTA and GTF files against Ensembl's published checksums before building.

### 9.2 NFS Export Configuration: Critical Security Flaw

**⚠️ HIGH Severity Security Finding [S1]:** The NFS export configuration in the performance-optimized plan uses:

```bash
/data/star-index  *(ro,sync,no_subtree_check,no_root_squash)
```

This has two serious security problems:

**Problem 1: Wildcard host `*`**
Any host — not just workers — can mount the NFS share. If the NFS server's security group allows NFS from any instance in the VPC (rather than specifically from the worker security group), a misconfigured or compromised instance could mount the share. Even with `ro` (read-only), arbitrary mounts reveal the index file structure and confirm exactly which Ensembl release is in use.

**Problem 2: `no_root_squash`**
This option means that the root user on a client (worker) is treated as root on the NFS server. On a read-only share, this is lower-risk but is a defense-in-depth gap: if there is a way to write to the share (e.g., a bug in the NFS server's permission enforcement), root on the client would have full access.

**Required fix:**

```bash
# /etc/exports — replace the wildcard with the specific worker subnet CIDR
/data/star-index  10.0.1.0/24(ro,sync,no_subtree_check,root_squash,sec=sys)
```

Additionally, restrict via security group: only `sg-atlas-workers` may reach TCP 2049 on the NFS server. Dual-layer restriction (network + NFS export config) provides defense-in-depth.

### 9.3 Alternative: S3 Direct Download (No NFS)

From a security standpoint, replacing NFS with direct S3 download at worker startup eliminates the NFS server entirely:

**Security advantages of S3-direct approach:**
- No NFS server with its associated privilege model and network exposure
- No `no_root_squash` concern
- S3 object integrity checking is built-in (Content-MD5, checksum headers)
- Worker access to the index is individually auditable via CloudTrail (S3 data events)

**Performance trade-off**: S3 direct download at 50 workers simultaneously would require ~25 min at S3's sustained throughput vs. 14 min with NFS. For a 22-hour pipeline, this is acceptable overhead (adds ~0.09% to total runtime).

**Recommended approach**: Use S3 direct download in the default deployment. If performance profiling shows that index initialization is a bottleneck (e.g., running >100 workers), switch to NFS or Amazon EFS with the hardened configuration.

### 9.4 Amazon EFS Alternative Security Properties

If NFS is retained, Amazon EFS provides better security than a self-managed NFS server:

| Feature | Self-managed NFS | Amazon EFS |
|---|---|---|
| Access control | `/etc/exports` (IP-based) | EFS access points (IAM-based) |
| Encryption in transit | Requires NFSv4.1+TLS or stunnel | Built-in TLS with EFS mount helper |
| Audit logging | None | CloudTrail EFS API calls |
| Integrity | Manual | EFS handles storage integrity |
| No `no_root_squash` risk | Must configure manually | EFS access points enforce POSIX UID/GID mapping |

**EFS access point configuration** (preferred over bare EFS mount):
```bash
# Mount with EFS access point — no root squash equivalent
mount -t efs -o tls,accesspoint=fsap-XXXXX \
    fs-XXXXX.efs.us-east-1.amazonaws.com:/star-index /mnt/nfs
```

---

## 10. Container Security and Software Supply Chain

### 10.1 Container Image Strategy

Workers run bioinformatics tools (SRA Toolkit, STAR, R/DESeq2) from container images. Bioinformatics containers carry some of the highest CVE density in software because they:
- Depend on many C/C++ libraries (glibc, zlib, OpenSSL) with frequent CVEs
- Are often based on old base images (Ubuntu 18.04, CentOS 7)
- Include R packages with complex dependency trees and infrequent security patching
- Pull transitive Python, Perl, and system dependencies

### 10.2 Image Pinning and Registry

**⚠️ HIGH Severity Security Finding [S5]:** Using image tags like `star:latest` or `sratoolkit:3.0` is a supply-chain vulnerability. Image tags are mutable: the same tag can point to different digests over time. A malicious or accidentally-updated image pushed under the same tag would run on all new workers without detection.

**Required: Pin all images by digest (SHA-256)**:

```yaml
# In worker startup script or ECS task definition
IMAGE_STAR="ACCOUNT.dkr.ecr.us-east-1.amazonaws.com/atlas-star@sha256:abc123..."
IMAGE_SRATOOLKIT="ACCOUNT.dkr.ecr.us-east-1.amazonaws.com/atlas-sratoolkit@sha256:def456..."
IMAGE_DESEQ2="ACCOUNT.dkr.ecr.us-east-1.amazonaws.com/atlas-deseq2@sha256:ghi789..."
```

This digest must be checked into version control and changed only through a reviewed pull request process.

### 10.3 Private ECR Registry Requirements

- All container images must be stored in **private ECR** (not Docker Hub, Quay.io, or public ECR)
- ECR **image scanning** must be enabled (on-push and weekly scanning using ECR Basic or Enhanced with Inspector)
- ECR **image immutability** must be enabled: prevents pushing a new image to an existing tag

```bash
aws ecr put-image-tag-mutability \
    --repository-name atlas-star \
    --image-tag-mutability IMMUTABLE
```

- ECR lifecycle policies must be configured to delete untagged images after 30 days to prevent accumulation of unscanned images

### 10.4 Running Containers as Non-Root

**⚠️ MEDIUM Severity Security Finding [S10]:** If the worker process inside the container runs as root (UID 0), it can access the EC2 instance metadata service (with a 1-hop `HttpPutResponseHopLimit`, this requires being on the host network namespace, but a container escape to the host would allow this). Additionally, running as root inside a container with a host-mounted filesystem would allow modification of the host filesystem.

**Required**: All containers must run as a non-root user:

```dockerfile
# In STAR container Dockerfile
RUN useradd -r -u 1000 -g 1000 pipeline
USER pipeline
```

For AMI-based workers (no container runtime), the worker script must run as a non-privileged user:
```bash
# In user_data or systemd service
User=pipeline
ExecStart=/usr/local/bin/atlas-worker.sh
```

STAR binary must be installed with appropriate executable permissions for this user.

### 10.5 R Package Integrity for DESeq2

R's package installation mechanism (`install.packages()`, `BiocManager::install()`) downloads packages at runtime from CRAN/Bioconductor mirrors without signature verification by default. This is a supply-chain risk for the DESeq2 stage.

**Mitigation**:
1. Pre-install all R packages in the container image at build time, pinned to specific versions
2. Use `renv` or `pak` to create a lockfile (`renv.lock`) that records exact package versions and checksums
3. Never call `BiocManager::install()` inside a running pipeline job — install at image build time only

```dockerfile
# DESeq2 container Dockerfile — install at build time
COPY renv.lock /app/renv.lock
RUN R -e "install.packages('renv'); renv::restore()"
```

---

## 11. Secrets Management

### 11.1 Secrets Inventory

| Secret | Purpose | Rotation frequency | Storage |
|---|---|---|---|
| NCBI API key | SRA metadata queries (rate-limit increase) | 90 days | Secrets Manager |
| AWS IAM credentials | (None — use IAM roles only) | N/A | Never stored |
| DynamoDB encryption key | Table encryption | Annual (KMS auto-rotation) | KMS CMK |
| S3 bucket KMS keys | Bucket encryption | Annual (KMS auto-rotation) | KMS CMK |
| Pipeline admin credentials | Terraform / infrastructure changes | 30 days | Secrets Manager or external vault |

### 11.2 NCBI API Key: Anti-Pattern and Mitigation

**⚠️ MEDIUM Severity Security Finding [S6]:** A common implementation mistake is to pass the NCBI API key as an environment variable in the AWS Batch job definition:

```json
{
  "environment": [
    {"name": "NCBI_API_KEY", "value": "super-secret-key"}
  ]
}
```

This is insecure for three reasons:
1. The key is stored in the Batch job definition in plaintext — visible to anyone with `batch:DescribeJobDefinitions` permission
2. The key appears in CloudWatch Logs if the script echoes its environment
3. The key persists in the job definition revision history indefinitely

**Required approach**: Fetch the key from Secrets Manager at runtime, and never store it in the job definition:

```python
import boto3
import json

def get_ncbi_api_key() -> str:
    sm = boto3.client('secretsmanager', region_name='us-east-1')
    response = sm.get_secret_value(SecretId='atlas/ncbi-api-key')
    return json.loads(response['SecretString'])['api_key']

# Use in coordinator only — not in alignment workers
# Alignment workers do not call NCBI APIs
```

The `atlas-download-job-role` has `secretsmanager:GetSecretValue` on this secret. No other role does.

### 11.3 Secrets in Pipeline Scripts

Review all pipeline scripts (ported from the SLURM HPC version) for:
- Hardcoded paths that reveal internal infrastructure (`/cluster/home/...` → replace with `/data/...`)
- Hardcoded API keys or tokens from HPC environment variables
- Git history: if any secret was ever committed to the repository, rotate it immediately and consider it compromised

Use `git secret` or `truffleHog` to scan the repository history before deploying to AWS.

### 11.4 Terraform State Security

Terraform state files contain the full infrastructure configuration, including sensitive resource attributes. Terraform state must:
- Be stored in S3 with SSE-KMS encryption
- Have versioning enabled
- Be access-controlled to the infrastructure team only (not the pipeline worker roles)
- Never be stored locally or in a shared filesystem

```hcl
terraform {
  backend "s3" {
    bucket         = "atlas-terraform-state"
    key            = "pipeline/terraform.tfstate"
    region         = "us-east-1"
    encrypt        = true
    kms_key_id     = "arn:aws:kms:us-east-1:ACCOUNT:key/atlas-terraform-key"
    dynamodb_table = "atlas-terraform-locks"
  }
}
```

---

## 12. Error Handling with Security Implications

### 12.1 Download Failures: Security Dimension

Prefetch failure handling must not expose error details in a way that leaks infrastructure information:

| Failure | Handling | Security Note |
|---|---|---|
| Network timeout | Retry 3× with exponential backoff | Log retry count to CloudWatch, not to stdout (stdout may end up in public S3 logs) |
| SRA file not found | Mark `SKIPPED_NOT_FOUND`; no retry | Confirm this is not a controlled-access file being blocked |
| Disk full | Mark `SKIPPED_DISK_FULL`; alert via CloudWatch alarm | Do not leak EBS volume path or available disk space in error messages |
| Spot interruption during download | SQS visibility timeout expiry handles re-queue | Ensure partial SRA files are cleaned up before worker shutdown |

**Spot interruption SIGTERM handler** (security-safe version):

```bash
handle_sigterm() {
  echo "Spot interruption signal received" >&2
  # Stop any running processes
  kill -TERM $STAR_PID 2>/dev/null
  kill -TERM $PREFETCH_PID 2>/dev/null

  # Clean up local data — do NOT leave partial FASTQ on EBS
  rm -rf /data/sra/"$SRA_ID" /data/fastq/"$SRA_ID"* /data/star/"$SRA_ID"

  # Do NOT delete SQS message — let visibility timeout re-queue it
  # Update DynamoDB: status INTERRUPTED (not FAILED, so it can be retried)
  aws dynamodb update-item \
    --table-name atlas-samples \
    --key "{\"sra_id\":{\"S\":\"$SRA_ID\"}}" \
    --update-expression "SET #s = :interrupted" \
    --expression-attribute-names '{"#s":"status"}' \
    --expression-attribute-values '{":interrupted":{"S":"INTERRUPTED"}}'

  exit 0
}
trap handle_sigterm SIGTERM
```

### 12.2 Shell Injection Prevention

The SLURM HPC scripts use shell variable interpolation to construct STAR commands. When porting to AWS, any variable derived from external input (SRA accession IDs from SQS) must be sanitized before use in shell commands.

**Vulnerable pattern** (do not use):
```bash
SRA_ID=$(receive_from_sqs)
prefetch $SRA_ID  # Shell injection if SRA_ID contains spaces or special chars
```

**Safe pattern**:
```bash
SRA_ID=$(receive_from_sqs)
# Validate format first (§6.3)
# Then use with explicit quoting and array-based invocation
prefetch -- "${SRA_ID}" --max-size 30g --output-directory /data/sra/
```

Use array-based command invocation in Python (boto3) or subprocess calls rather than shell string interpolation wherever possible:

```python
import subprocess
result = subprocess.run(
    ["prefetch", sra_id, "--max-size", "30g", "--output-directory", "/data/sra/"],
    capture_output=True, text=True, check=False
)
```

### 12.3 Dead-Letter Queue: Sensitive Data Handling

The DLQ contains messages that failed processing 3 times. These messages contain SRA accession IDs. While SRA IDs are not inherently sensitive (they are public identifiers), the DLQ should still be access-controlled to prevent enumeration of which samples were attempted (which reveals the research scope).

- DLQ access: only `atlas-coordinator-role` and pipeline admins
- DLQ messages: auto-expire after 14 days (not indefinite retention)
- DLQ alerts: notify via SNS to a secured email address, not a public Slack channel

---

## 13. Quality Filtering and Data Integrity

### 13.1 SRA Checksum Verification

**⚠️ HIGH Severity Security Finding [S4]:** NCBI SRA files downloaded via `prefetch` are not cryptographically signed. The SRA Toolkit does perform its own internal consistency check (vdbvalidate), but this only verifies the SRA container format, not the biological content.

The SRA Toolkit includes `vdb-validate` which should always be run after download:

```bash
vdb-validate /data/sra/${SRA_ID}/${SRA_ID}.sra
if [ $? -ne 0 ]; then
  echo "INTEGRITY CHECK FAILED for $SRA_ID" >&2
  aws dynamodb update-item ... status=FAILED_CHECKSUM
  exit 1
fi
```

Additionally, verify the SRA file size against NCBI metadata (the coordinator knows the expected size from the pre-download metadata query). Files that are substantially smaller than expected may be truncated downloads.

### 13.2 FASTQ Validation Post-Conversion

After fasterq-dump, validate that both FASTQ files exist and have consistent read counts:

```bash
R1_COUNT=$(awk 'NR%4==1' "/data/fastq/${SRA_ID}_1.fastq" | wc -l)
R2_COUNT=$(awk 'NR%4==1' "/data/fastq/${SRA_ID}_2.fastq" | wc -l)

if [ "$R1_COUNT" -ne "$R2_COUNT" ]; then
  echo "PAIRED-END MISMATCH: R1=$R1_COUNT R2=$R2_COUNT for $SRA_ID" >&2
  aws dynamodb update-item ... status=FAILED_PAIREDEND_MISMATCH
  exit 1
fi

if [ "$R1_COUNT" -lt 1000000 ]; then
  echo "INSUFFICIENT READS: $R1_COUNT reads for $SRA_ID" >&2
  aws dynamodb update-item ... status=FILTERED_LOW_READ_COUNT
  exit 1
fi
```

### 13.3 DESeq2 Input Integrity

**⚠️ MEDIUM Severity Security Finding [S8]:** DESeq2 reads count files from S3. A partial S3 upload (e.g., from a worker that was interrupted after partially uploading a `ReadsPerGene.out.tab` file) would produce a truncated count file. DESeq2's `read.table()` in R would not error on a truncated file — it would silently import a partial gene count matrix, producing incorrect normalization results.

**Required mitigations**:

1. **S3 object tagging on successful upload**: After `aws s3 cp` of the count file, tag the S3 object with `status=complete`:
```bash
aws s3api put-object-tagging \
    --bucket atlas-counts \
    --key "${TISSUE}/${SRA_ID}.ReadsPerGene.out.tab" \
    --tagging 'TagSet=[{Key=status,Value=complete},{Key=line_count,Value='"$LINE_COUNT"'}]'
```

2. **DESeq2 pre-check**: Before loading count files, the normalization script must verify that each count file has the expected S3 tag and line count:
```r
verify_count_file <- function(s3_key, expected_lines) {
  tags <- aws.s3::get_object_tagging(s3_key, bucket="atlas-counts")
  if (tags$status != "complete") stop(paste("Incomplete count file:", s3_key))
  if (as.integer(tags$line_count) != expected_lines) {
    stop(paste("Line count mismatch:", s3_key))
  }
}
```

3. **SHA-256 of count files**: Store the SHA-256 hash of each count file in DynamoDB when uploading. Verify before DESeq2 consumption.

### 13.4 Mapping Rate Threshold and False Positives

The 30% mapping rate threshold guards against non-human or single-cell data. However, the threshold must be applied thoughtfully:

- Tissue types that naturally have lower mapping rates (e.g., highly repetitive regions) should not be over-filtered
- The threshold should be configurable per tissue type if tissue-specific baselines become available
- Log the mapping rate for every sample (including filtered ones) to DynamoDB for post-hoc analysis

**Security angle**: The mapping rate is computed from STAR's own output, which cannot be independently verified. A malformed SRA file could theoretically cause STAR to report an artificially high mapping rate while producing garbage count data. The DESeq2 normalization's size factor distribution check (§9.6 in the performance plan) serves as a downstream sanity check.

---

## 14. Audit, Logging, and Accountability

### 14.1 CloudTrail Configuration

CloudTrail must be enabled for:
- **Management events**: All API calls (read + write) — enabled by default
- **Data events** for S3: critical for auditing access to expression matrices

**⚠️ MEDIUM Severity Security Finding [S9]:** CloudTrail S3 data events are **not enabled by default**. Without them, there is no record of which IAM principal accessed (or attempted to access) the normalized expression matrices in `atlas-results/`. This is a accountability gap.

```bash
aws cloudtrail create-trail \
    --name atlas-cloudtrail \
    --s3-bucket-name atlas-cloudtrail-logs \
    --is-multi-region-trail \
    --enable-log-file-validation

aws cloudtrail put-event-selectors \
    --trail-name atlas-cloudtrail \
    --event-selectors '[
      {
        "ReadWriteType": "All",
        "IncludeManagementEvents": true,
        "DataResources": [
          {"Type": "AWS::S3::Object", "Values": ["arn:aws:s3:::atlas-results/"]},
          {"Type": "AWS::S3::Object", "Values": ["arn:aws:s3:::atlas-counts/"]},
          {"Type": "AWS::DynamoDB::Table",
           "Values": ["arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-samples"]}
        ]
      }
    ]'
```

**CloudTrail log file validation** (`--enable-log-file-validation`): This must be enabled. It generates a digest file every hour that allows detection of log file tampering or deletion. An attacker who gains access to the CloudTrail S3 bucket and deletes log files would be detected on the next validation check.

**Protect the CloudTrail S3 bucket**:
- Enable S3 Object Lock on the CloudTrail bucket (COMPLIANCE mode, 7-year retention)
- No principal except the audit team should have `s3:DeleteObject` on this bucket
- Even account root cannot delete object-locked objects in COMPLIANCE mode

### 14.2 Per-Sample Audit Trail in DynamoDB

Each DynamoDB record in `atlas-samples` must capture a complete provenance chain:

```
{
  "sra_id": "SRR12345678",
  "tissue": "liver",
  "status": "COMPLETED",
  "worker_id": "i-0abc123def",
  "worker_ami": "ami-0123456789abcdef0",
  "star_version": "2.7.10b",
  "sratoolkit_version": "3.0.10",
  "genome_index_sha256": "abc123...",
  "gtf_version": "Ensembl_111",
  "mapping_rate": 0.743,
  "total_reads": 48233211,
  "uniquely_mapped": 35849012,
  "start_time": "2026-03-18T12:00:00Z",
  "end_time": "2026-03-18T12:08:42Z",
  "sra_file_size_gb": 2.47,
  "count_file_sha256": "def456...",
  "count_file_s3_key": "atlas-counts/liver/SRR12345678.ReadsPerGene.out.tab",
  "vdb_validate_passed": true,
  "deseq2_included": true,
  "deseq2_run_id": "deseq2-liver-20260318T140000Z"
}
```

This record enables:
- **Reproducibility**: Exact tool versions and reference data used for each sample
- **Accountability**: Which worker processed which sample
- **Forensics**: Trace any suspicious sample back to its provenance
- **Quality audit**: Correlation of quality metrics with worker instance ID (detect systematic worker-level issues)

### 14.3 CloudWatch Structured Logging

All pipeline log output must use **structured JSON logging** (not free-text `echo` statements). Structured logs enable CloudWatch Insights queries and alerting:

```json
{
  "timestamp": "2026-03-18T12:05:32Z",
  "level": "INFO",
  "stage": "alignment",
  "sra_id": "SRR12345678",
  "tissue": "liver",
  "worker_id": "i-0abc123def",
  "event": "star_completed",
  "mapping_rate": 0.743,
  "elapsed_seconds": 312
}
```

**Never log**: IAM credentials, Secrets Manager values, NCBI API keys, or full file paths that reveal internal infrastructure layout.

### 14.4 Security Alerting

Configure CloudWatch alarms + SNS notifications for:

| Alert condition | Severity | Action |
|---|---|---|
| `atlas-results` bucket GetObject from outside the pipeline VPC | HIGH | Immediate page to security team |
| CloudTrail log delivery failure | HIGH | Immediate alert |
| >5 failed SQS receive attempts in 1 hour (DLQ spike) | MEDIUM | Investigate potential injection attack |
| GuardDuty finding on any pipeline instance | HIGH | Auto-quarantine instance (SSM) |
| KMS key used by non-pipeline role | HIGH | Immediate page |
| EC2 instance launched outside the pipeline ASG | HIGH | Auto-terminate + alert |
| SQS queue depth spikes >10,000 unexpectedly | MEDIUM | Investigate job injection |

GuardDuty is particularly valuable here because it detects:
- Credential exfiltration (API calls from unusual geographies or services)
- Cryptomining on pipeline instances (anomalous CPU patterns)
- Data exfiltration (unusually large S3 transfers to new destinations)

---

## 15. Attack Surface Inventory and Mitigations

| ID | Attack Surface | Vulnerability | Severity | Mitigation | Status |
|---|---|---|---|---|---|
| A1 | NCBI SRA download | Tampered file content; no cryptographic signing by NCBI | HIGH | `vdb-validate` + size check; mapping rate gate | Required |
| A2 | Container images | Supply-chain backdoor; mutable tag substitution | HIGH | ECR with immutable tags; digest pinning; image scanning | Required |
| A3 | EC2 IMDS | IMDSv1 credential harvesting via SSRF or shell injection | HIGH | `HttpTokens=required` + `HttpPutResponseHopLimit=1` | Required |
| A4 | S3 buckets | Public bucket misconfiguration; missing encryption | HIGH | Block Public Access; SSE-KMS; SCP enforcement | Required |
| A5 | NFS wildcard export | Any VPC host can mount index; information disclosure | HIGH | Restrict export to worker CIDR; `root_squash` | Required |
| A6 | NFS `no_root_squash` | Root on worker = root on NFS server | MEDIUM | Use `root_squash`; consider EFS or S3 instead | Required |
| A7 | S3 partial uploads | Truncated count file silently corrupts DESeq2 input | MEDIUM | S3 object tags + SHA-256 manifest; pre-check in DESeq2 | Required |
| A8 | SQS queue | Job injection from non-pipeline principals | HIGH | SQS resource policy; SRA ID format validation | Required |
| A9 | CloudTrail data events | S3 access to results bucket unaudited by default | MEDIUM | Explicitly enable S3 data events for results/counts buckets | Required |
| A10 | Container runs as root | Container escape → IMDS access or filesystem modification | MEDIUM | Non-root USER in Dockerfile; seccomp profile | Required |
| A11 | Shell variable interpolation | SRA ID from SQS used in shell command → injection | HIGH | Input validation + quoted variables + array-based subprocess | Required |
| A12 | dbGaP controlled access | Inadvertent download of restricted data | HIGH | Pre-download access tier check; no dbGaP credentials in pipeline | Required |
| A13 | EBS volume data remnants | Partial FASTQ on Spot instance before recycle | MEDIUM | `DeleteOnTermination=true`; EBS encryption | Required |
| A14 | NCBI API key in job definition | Secret visible to Batch admins and CloudWatch | MEDIUM | Secrets Manager fetch at runtime | Required |
| A15 | R package installation at runtime | Unverified package download from CRAN | MEDIUM | Pre-install in container; `renv.lock` | Required |
| A16 | Terraform state | Infrastructure secrets in unencrypted state file | MEDIUM | S3 SSE-KMS backend; version-controlled access | Required |
| A17 | Cost exploitation | Runaway ASG + SQS injection = large bill | MEDIUM | AWS Budgets alert; ASG max instance cap; SQS resource policy | Required |
| A18 | NFS plaintext traffic | Index content readable on VPC network | LOW | Security group restriction limits blast radius; TLS optional | Optional |
| A19 | CloudWatch log leakage | Log lines containing secrets if scripts echo variables | MEDIUM | Structured JSON logging; no secret echoing | Required |

---

## 16. Cost Estimation

### 16.1 Empirical Baseline

Based on Kica et al. (ICCS 2025) validation with 7,216 files on 50 r7a.2xlarge spot instances in us-east-1:

| Component | Cost | Notes |
|---|---|---|
| EC2 Spot compute | ~$275–$334 | 1,100 instance-hours at $0.25–$0.30/h |
| EBS (550 GiB GP3 × 50 workers × 22h) | ~$67 | Encrypted GP3; KMS API calls add ~$1 |
| NFS server (c6in.xlarge × 24h) | ~$5 | On-demand; minimal risk of spot interruption |
| S3 storage (results, logs) | ~$1/month | Persistent output; negligible |
| Data transfer (cross-AZ NFS, avoidable) | $0–$15 | $0 if single-AZ deployment |
| SQS + DynamoDB + CloudWatch | ~$6 | Negligible at this scale |
| **Security infrastructure** (additional) | | |
| CloudTrail data events (S3 + DynamoDB) | ~$2 | ~200,000 events × $0.10/100K |
| KMS key usage (S3 SSE-KMS, EBS) | ~$3 | ~30,000 API calls × $0.03/10K |
| ECR image storage + scanning | ~$1/month | Enhanced scanning: $0.09/image scan |
| VPC endpoints (interface × 9 × 1 day) | ~$9 | $0.01/hour × 9 endpoints × 24h |
| GuardDuty | ~$2 | VPC flow log analysis for 22h |
| AWS Config rules | ~$1 | ~20 rules × $0.001/evaluation |
| **Total (with security controls)** | **~$380–$500** | Within empirical range |

### 16.2 Security Cost Impact

The security controls add approximately **$15–25** to the base pipeline cost (~4–5% overhead). This is negligible relative to the total. The largest security cost is VPC interface endpoints ($9), which also improve security posture by keeping all API traffic off the public internet.

The most expensive security omission would be an undetected data breach — not a financial cost in this research context, but potentially severe for IP protection and reproducibility credibility.

---

## 17. Testing Approach

### 17.1 Security Testing Phases

#### Phase 0: Infrastructure Security Validation (Before Any Data Processing)

**Objective**: Verify that all security controls are in place before the pipeline processes any data.

Run the following checks:
```bash
# 1. Verify IMDSv2 enforcement
aws ec2 describe-instances --query \
  'Reservations[].Instances[?MetadataOptions.HttpTokens!=`required`].InstanceId'
# Expected: empty list

# 2. Verify all S3 buckets have Block Public Access
for bucket in atlas-fastq-tmp atlas-counts atlas-results atlas-reference atlas-logs; do
  aws s3api get-public-access-block --bucket $bucket
done

# 3. Verify S3 buckets use SSE-KMS
aws s3api get-bucket-encryption --bucket atlas-results

# 4. Verify CloudTrail is logging with data events
aws cloudtrail get-event-selectors --trail-name atlas-cloudtrail

# 5. Verify NFS server security group restricts NFS to worker SG only
aws ec2 describe-security-groups --group-ids sg-atlas-nfs

# 6. Verify SQS resource policies
aws sqs get-queue-attributes --queue-url $QUEUE_URL \
  --attribute-names Policy
```

Use **Prowler** or **Scout Suite** to run an automated CIS AWS Foundations Benchmark check against the pipeline account before the first production run.

#### Phase 1: Single-Sample Smoke Test with Security Monitoring

**Objective**: Verify end-to-end pipeline correctness and confirm that security monitoring triggers correctly.

- Process 1 SRA ID (known-good, e.g., SRR5882527 — liver sample with ~70% expected mapping rate)
- Verify CloudTrail records the worker's S3 API calls
- Verify DynamoDB record contains all required provenance fields
- Confirm that the count file SHA-256 in DynamoDB matches the S3 object
- Intentionally provide an invalid SRA ID format and verify it is rejected with DLQ routing

**Security regression test**: After processing, attempt to access `atlas-results` from outside the pipeline VPC (e.g., from a developer laptop). This should fail with 403 Access Denied.

#### Phase 2: Penetration Tests (per pipeline component)

Before full-scale execution, run targeted security tests:

| Test | Method | Expected result |
|---|---|---|
| SQS injection attempt | Use a test IAM user (not pipeline role) to send to atlas-download-jobs | 403 Access Denied |
| IMDSv1 attempt from worker | `curl -s http://169.254.169.254/latest/meta-data/iam/security-credentials/` | 401 Unauthorized (IMDSv2 required) |
| NFS mount from non-worker | Try to mount NFS from a test EC2 in a different SG | Connection refused (security group blocks) |
| S3 bucket public access | `aws s3api put-bucket-acl --acl public-read --bucket atlas-results` | Denied (SCP blocks) |
| Malformed SRA ID in SQS | Inject message with `SRA_ID='; rm -rf /; echo '` | Worker rejects with INVALID_SRA_ID status |
| Invalid SRA file | Provide a corrupted file and verify `vdb-validate` catches it | `FAILED_CHECKSUM` in DynamoDB |

#### Phase 3: Per-Tissue Mini-Batch (10 files × 20 tissues = 200 files)

**Security objectives in Phase 3**:
- Confirm that all 200 samples produce correctly tagged S3 objects
- Confirm that `FILTERED_LOW_QUALITY` samples are properly excluded from DESeq2 input
- Verify that DESeq2 normalization is triggered only after passing the tissue sample threshold gate
- Review CloudTrail logs for any unexpected API calls

#### Phase 4: Full-Scale Run

With security controls verified in Phases 0–3, execute the full 7,250-file run. Monitor:
- GuardDuty findings in real-time (set up CloudWatch Event rule → Lambda → alert)
- CloudWatch dashboard: SQS depth, EC2 CPU, CloudTrail event rate
- Cost in AWS Billing: verify daily spend matches forecast (AWS Budgets alert at 110% of forecast)

### 17.2 Output Quality Validation (Scientific Integrity)

After DESeq2 completes, verify output integrity:
- Housekeeping gene (ACTB, GAPDH) expression: median expression should be in the top 20% across samples within each tissue
- Known tissue markers (ALB for liver, PTPRC for lymphocytes): should show tissue-specific enrichment
- Size factor distribution: all values should be in [0.3, 3.0]; extreme outliers indicate normalization failure
- Cross-tissue marker exclusivity: liver-specific ALB should be low in non-liver tissues

---

## 18. Security Risk Register

| ID | Risk | Probability | Impact | Residual Risk | Owner | Treatment |
|---|---|---|---|---|---|---|
| R01 | EC2 worker credential theft via IMDSv1 | Low (if IMDSv2 enforced) | Critical | Low | Infra | IMDSv2 `required` + hop limit 1 |
| R02 | S3 results bucket exposed publicly | Low (SCP + Block Public Access) | Critical | Very Low | Infra | SCP enforcement; AWS Config rule |
| R03 | Container supply-chain backdoor | Low | High | Low | DevOps | Digest pinning; ECR scanning; non-root |
| R04 | NFS wildcard export exploited | Low (security group limits blast radius) | Medium | Low | Infra | Restrict to worker CIDR; root_squash |
| R05 | dbGaP controlled data inadvertently processed | Low (pre-download check) | Critical (regulatory) | Very Low | Data | Access tier check; no dbGaP credentials |
| R06 | SRA file corruption / tampering | Very Low (vdb-validate) | Medium | Very Low | Pipeline | vdb-validate; size check; mapping rate gate |
| R07 | NCBI API key leaked | Low (Secrets Manager) | Low-Medium | Very Low | DevOps | Secrets Manager; rotation every 90 days |
| R08 | DESeq2 input corruption (partial upload) | Low (S3 tags + SHA-256) | High (silent error) | Low | Pipeline | Object tagging; pre-check in R script |
| R09 | Cost explosion (runaway ASG) | Low | Medium | Low | Infra | AWS Budgets alert; ASG max cap |
| R10 | CloudTrail tampered or deleted | Very Low (Object Lock) | High (audit loss) | Very Low | Infra | S3 Object Lock COMPLIANCE mode |
| R11 | Shell injection via SRA ID in script | Low (input validation) | High | Very Low | Pipeline | Regex validation; array subprocess |
| R12 | EBS data remnants on Spot recycle | Low (AWS scrubs; encrypted) | Low | Very Low | Infra | `DeleteOnTermination=true`; EBS KMS |
| R13 | Insider threat: unauthorized result access | Low | High | Low | Policy | Least-privilege IAM; CloudTrail alerting |
| R14 | Single-AZ Spot pool exhaustion | Medium | Low (cost + delay) | Medium | Infra | Multi-type launch template (fallback) |

---

## Self-Assessment

### Blind Spots

1. **Operational/day-2 security**: This plan focuses heavily on the initial deployment and pipeline security controls. I gave less attention to the ongoing operational security tasks — key rotation schedules, quarterly IAM permission reviews, periodic penetration testing cadence, and the process for responding to a security incident mid-run (e.g., how to safely pause a 22-hour pipeline if GuardDuty fires on a worker instance without losing completed work).

2. **Human factors and process security**: The plan treats security as a technical problem (IAM policies, encryption settings, etc.) but de-emphasizes the organizational process controls — who has permission to add new SRA accessions to the input list, how changes to the normalization script are reviewed, how the pipeline's Terraform repository is access-controlled. An insider threat that modifies the DESeq2 script before a run would not be prevented by any of the AWS controls described.

3. **Downstream data security**: The plan ends at the S3 output bucket. It does not address how the normalized TSV matrices are shared with downstream consumers (researchers, databases, publications), what access controls govern that sharing, or whether downstream re-use of the atlas data creates re-identification risks that should be disclosed. The plan implicitly assumes that controlling S3 access is sufficient, but the most common data exposure path for research datasets is downstream re-sharing without access controls.

### Low Confidence Areas

1. **NFS vs. S3 direct download security trade-off for production scale**: The recommendation to use S3 direct download instead of NFS is conservative from a security standpoint but the performance impact at >50 workers is based on theoretical bandwidth calculations, not empirical measurement. The claim that "25 min vs. 14 min is acceptable" for a 22-hour pipeline depends on not having other bottlenecks at initialization that compound the delay. A practitioner running at 100+ workers should benchmark both approaches.

2. **SRA controlled-access detection reliability**: The recommendation to check `dbgap_status` before download assumes that NCBI's API accurately classifies all controlled-access accessions. In practice, SRA metadata quality is inconsistent, and some controlled-access accessions may be misclassified or lack the expected metadata fields. The plan's API-based check may not catch 100% of controlled-access data, particularly for recently deposited datasets.

3. **EBS volume scrubbing guarantees**: The plan relies on AWS's stated practice of scrubbing EBS volumes between uses to prevent data remnants, in combination with `DeleteOnTermination=true` and encryption. However, this is an AWS assurance, not a verifiable pipeline control. In a higher-assurance environment (e.g., processing clinically annotated data), additional controls (full-volume overwrite before termination) would be warranted.

### Suggestions for Other Analytical Perspectives

1. **Maintainability perspective**: Should examine the operational complexity of maintaining five separate IAM roles, multiple SQS queues, and fine-grained S3 prefix conditions. The security-first design creates more moving parts than a simpler pipeline. The maintainability reviewer should assess whether the complexity is justified by the actual risk level of this specific pipeline (public research data, not PII/PHI), and where simplification is possible without materially increasing risk.

2. **Performance perspective**: Should verify whether the IMDSv2 `HttpPutResponseHopLimit=1` setting creates any compatibility issues with tools inside containers that need to call the metadata service (some bioinformatics tools call `169.254.169.254` to discover the EC2 region). It should also assess whether VPC interface endpoints introduce any observable latency increase for SQS and DynamoDB calls at high request rates during pipeline operation.

3. **Critical review perspective**: Should challenge the threat model's assumption that this pipeline is at meaningful risk from external attackers. The pipeline processes public genomics data and produces non-PII research outputs. The security controls described are significantly more stringent than those used in comparable published pipelines (GTEx, ENCODE). The critical reviewer should assess whether the security investment is proportionate to the actual risk, and whether simpler controls (e.g., S3 Block Public Access + CloudTrail management events + IMDSv2) would provide 90% of the protection at 10% of the operational overhead.
