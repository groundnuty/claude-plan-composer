# Merged Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

---

## 1. Architecture Overview

The pipeline processes ~7,250 RNA-seq samples from NCBI SRA across 20 human tissue types through four phases: (0) one-time STAR genome index build, (1) SRA download and FASTQ conversion, (2) STAR alignment with gene counting, and (3) DESeq2 normalization per tissue. The architecture uses AWS Batch for compute orchestration, Amazon S3 for all persistent and intermediate storage, AWS Step Functions for workflow coordination, and Amazon DynamoDB for per-sample state tracking.

```
┌──────────────────────────────────────────────────────────────────────┐
│                      AWS Step Functions (us-east-1)                   │
│  Orchestrator SM ──▶ 20 × Per-Tissue SM (parallel, max 5)           │
└──────┬──────────────────┬───────────────────────┬────────────────────┘
       │                  │                       │
       ▼                  ▼                       ▼
┌────────────┐    ┌──────────────┐    ┌─────────────────────┐
│ Phase 1    │    │ Phase 2      │    │ Phase 3             │
│ Download & │───▶│ STAR Align   │───▶│ DESeq2 Normalize    │
│ Convert    │    │ & GeneCounts │    │ (1 job per tissue)  │
│ (Batch)    │    │ (Batch)      │    │ (Batch)             │
└────────────┘    └──────────────┘    └─────────────────────┘
       │                  │                       │
       ▼                  ▼                       ▼
┌──────────────────────────────────────────────────────────────────────┐
│                       Amazon S3 (us-east-1)                          │
│  fastq/ → counts/ → normalized/   reference/   logs/   manifests/   │
└──────────────────────────────────────────────────────────────────────┘
```

### Service Selection Rationale

| Service | Role | Why this over alternatives |
|---|---|---|
| **AWS Batch** | Managed compute for containerized jobs | Native Spot support, auto-scales to zero (no idle cost), no Lambda 15-min timeout or 10 GB limit — STAR needs 32+ GB RAM and long runtimes. Maps naturally from SLURM. |
| **AWS Step Functions** | Workflow orchestration | Built-in retry, error routing, Map states for per-sample fan-out, visual debugging |
| **Amazon S3** | All persistent and intermediate storage | Zero cross-AZ transfer cost within us-east-1, durable, inspectable at any point |
| **Amazon ECR** | Container image registry | Tight integration with Batch job definitions |
| **Amazon DynamoDB** | Per-sample tracking table | Serverless, queryable by status, pay-per-request |
| **Amazon CloudWatch** | Centralized logging and dashboards | Native integration with Batch and Step Functions |
| **Amazon SNS** | Alerting | Failure notifications, pipeline completion |
| **AWS KMS** | Encryption key management | Customer-managed keys for S3 server-side encryption |

All resources are deployed in **us-east-1** to co-locate with the NCBI SRA S3 archive, eliminating cross-region data transfer costs.

---

## 2. Network and Security Architecture

### 2.1 VPC Design

All Batch compute environments run in **private subnets** within a dedicated VPC. There is no direct internet ingress to any compute instance.

- **Private subnets**: Batch instances launch here. No public IPs assigned.
- **NAT Gateway**: Required for SRA downloads from NCBI (external HTTPS endpoint). Security Group egress restricted to HTTPS (port 443) only.
- **VPC Endpoints** (minimize NAT Gateway traffic and improve security):
  - S3 Gateway Endpoint (free, keeps S3 traffic off the internet)
  - DynamoDB Gateway Endpoint
  - ECR Interface Endpoints (docker pull without NAT)
  - CloudWatch Logs Interface Endpoint
  - Step Functions Interface Endpoint

### 2.2 IAM — Least-Privilege Per Stage

Each pipeline stage uses a **separate IAM execution role** scoped to the minimum required permissions. No wildcard resource ARNs.

| Role | Permissions |
|---|---|
| `atlas-sra-download-role` | `s3:PutObject` on `s3://atlas-pipeline/fastq/*` and `logs/*`, `s3:GetObject` on `config/*` |
| `atlas-star-alignment-role` | `s3:GetObject` on `fastq/*`, `reference/*`, and `config/*`; `s3:PutObject` on `counts/*` and `logs/*`; `s3:DeleteObject` on `fastq/*` |
| `atlas-deseq2-role` | `s3:GetObject` on `counts/*` and `config/*`; `s3:PutObject` on `normalized/*` |
| `atlas-qc-lambda-role` | `s3:GetObject` on `counts/*/Log.final.out`; `dynamodb:PutItem` on tracking table |
| `atlas-orchestrator-role` | `batch:SubmitJob`, `states:*` on pipeline state machines, `lambda:InvokeFunction` |

**No long-lived credentials**: All compute uses IAM instance roles / task roles. No access keys. MFA required for human console/CLI access.

### 2.3 S3 Bucket Security

- **S3 Block Public Access** enabled at account level.
- **Default SSE-KMS encryption** with customer-managed key. All `aws s3 cp` commands include `--sse aws:kms`.
- **Bucket policy** enforces encryption and VPC endpoint access:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyUnencryptedUploads",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::atlas-pipeline/*",
      "Condition": {
        "StringNotEquals": { "s3:x-amz-server-side-encryption": "aws:kms" }
      }
    },
    {
      "Sid": "DenyNonVPCAccess",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "s3:*",
      "Resource": ["arn:aws:s3:::atlas-pipeline", "arn:aws:s3:::atlas-pipeline/*"],
      "Condition": {
        "StringNotEquals": { "aws:sourceVpce": "vpce-xxxxxxxxx" }
      }
    }
  ]
}
```

- **S3 Object Lock** (governance mode) on `normalized/` prefix to protect final outputs from accidental modification.
- **S3 versioning** enabled to protect against accidental deletion.
- **S3 additional checksums** (SHA-256) enabled on uploads for integrity verification.

### 2.4 Container Security

- **ECR image scanning**: Automatic scanning on push. Block deployment of images with CRITICAL/HIGH CVEs.
- **Pinned base images**: Use digest-pinned base images (e.g., `ubuntu:22.04@sha256:...`), not floating tags.
- **Tool verification**: Download STAR and SRA Toolkit from official GitHub releases; verify SHA256 checksums in Dockerfile.
- **Minimal images**: Only required packages installed. No compilers, editors, or unnecessary tools.
- **Read-only root filesystem**: Set `readonlyRootFilesystem: true` in Batch job definitions; mount `/scratch` and `/tmp` as writable volumes.
- **No SSH/SSM access**: Debug via CloudWatch Logs only.

### 2.5 Secrets Management

- **No hardcoded secrets**: NCBI API key (optional, for higher rate limits) stored in AWS Secrets Manager, injected via Batch secrets configuration — not visible in job definitions or environment variables.
- **Log scrubbing**: CloudWatch log subscriptions filter for credential-like patterns.
- **No personal emails**: Replace SLURM `--mail-user` with SNS topic notifications.

### 2.6 Audit Trail

- **CloudTrail**: Enabled for all API calls. Logs to a separate, locked-down S3 bucket with Object Lock.
- **S3 server access logging**: Enabled on the pipeline bucket.
- **Container image provenance**: ECR image digest recorded in DynamoDB for each processed sample.
- **Step Functions execution history**: Retained 90 days; export to S3 for long-term retention.

### 2.7 Cost-Based Denial-of-Service Protection

- **AWS Budgets alarm** at $2,500 (125% of estimate) triggers SNS notification and optionally an IAM policy denying `batch:SubmitJob`.
- **Max retry caps**: All Batch job definitions have `attempts ≤ 3`.
- **Concurrency limits**: Step Functions Map states have explicit `maxConcurrency`.
- **Batch compute environment `maxvCpus`**: Capped per compute environment (see §3).
- **Kill switch**: A Lambda function that can drain all Batch job queues, triggered via SNS or manual invocation. [Source: security]

---

## 3. Pipeline Orchestration

### 3.1 State Machine Hierarchy

The orchestration uses a two-level state machine design that separates cross-tissue coordination from per-tissue sample processing:

**Orchestrator State Machine** (top-level):
```
Start
├── Phase 0: Build STAR index (if not exists) — single Batch job
└── Map (20 tissues, maxConcurrency: 5)
    └── Invoke Per-Tissue State Machine
        └── On complete → aggregate tissue results
End → SNS notification with summary report
```

**Per-Tissue State Machine**:
```
Start
├── Load manifest from S3 (Lambda)
├── Map (fan-out per sample, maxConcurrency: 100)
│   ├── Submit Phase 1 Batch job (download & convert)
│   ├── Pre-alignment quality gate (Lambda, ~100ms)
│   │   ├── PASS → Submit Phase 2 Batch job (alignment)
│   │   │         └── Post-alignment quality gate (Lambda)
│   │   │             ├── PASS → Update DynamoDB: ALIGNED
│   │   │             └── FAIL → Update DynamoDB: QC_FAILED
│   │   └── FAIL → Update DynamoDB: DOWNLOAD_FAILED
│   └── Catch → Update DynamoDB: ERROR, continue to next sample
├── Tissue readiness gate: ≥100 ALIGNED samples? (Lambda)
│   ├── YES → Submit Phase 3 Batch job (DESeq2)
│   └── NO → SNS alert, mark tissue INSUFFICIENT
├── Tag intermediate S3 objects for lifecycle cleanup
└── End
```

**Rationale for two-level design**: The per-tissue state machine processes samples as soon as download completes — Phase 2 triggers immediately per-sample without waiting for all downloads. This streaming approach minimizes wall-clock time and peak S3 storage simultaneously.

### 3.2 Dependency Enforcement

Dependencies are enforced at two independent levels, providing defense-in-depth:

1. **Orchestration level** (Step Functions): The Map state's sequential chaining ensures Phase 2 only runs after Phase 1 succeeds for a given sample. Phase 3 only executes after all per-sample branches complete and the tissue readiness gate passes.

2. **Data level** (container entrypoint scripts): Each container verifies required input files exist on S3 before proceeding, failing fast with a descriptive error if inputs are missing. This allows safe manual re-runs even if the orchestrator is bypassed.

### 3.3 Parallelism Controls

| Dimension | Concurrency limit | Limiting factor |
|---|---|---|
| Inter-tissue | 5 concurrent tissues | Batch compute environment `maxvCpus` budget |
| Download jobs per tissue | Up to 100 | NCBI SRA rate limits (~100 concurrent connections); each Batch job runs on its own instance/ENI |
| Alignment jobs per tissue | Up to 50 | High-memory instance availability on Spot market |
| System-wide vCPUs | 4,000 max | Cost ceiling configured in Batch compute environment |
| DESeq2 jobs | 1 per tissue | Sequential per tissue, up to 5 concurrent across tissues |

---

## 4. Compute Resources and Instance Sizing

### 4.1 Container Images

Three Docker images stored in ECR, each with a single responsibility:

| Image | Base | Key packages | Purpose |
|---|---|---|---|
| `atlas-sra:1.0` | `ubuntu:22.04@sha256:...` | SRA Toolkit 3.1.x, `pigz`, `awscli v2` | Download and FASTQ conversion |
| `atlas-star:2.7.11b-v1` | `ubuntu:22.04@sha256:...` | STAR 2.7.11b, `awscli v2` | Alignment and gene counting |
| `atlas-deseq2:1.0` | `rocker/r-ver:4.3` | R 4.3, DESeq2, `readr`, `dplyr` | Count normalization |

**Version pinning**: All tool versions are pinned in Dockerfiles using exact version numbers and verified checksums. The primary tool version is encoded in the image tag (e.g., `atlas-star:2.7.11b-v1`). Images are additionally tagged with Git commit SHA for reproducibility.

**Note on `samtools`**: Since we use `--outSAMtype None` (no BAM output), samtools is not needed in the STAR image, reducing image size and attack surface.

### 4.2 Batch Compute Environments and Job Definitions

| Phase | Instance type(s) | vCPUs | RAM | Local EBS (gp3) | Rationale |
|---|---|---|---|---|---|
| Phase 0 (Index build) | `r6i.4xlarge` | 16 | 128 GB | 100 GB | One-time job; index generation peaks ~100 GB RAM |
| Phase 1 (Download) | `c6i.xlarge`, `c5.xlarge` | 4 | 8 GB | 200 GB | Network-bound; disk for SRA→FASTQ conversion scratch (worst-case 30 GB SRA expands to ~120 GB) |
| Phase 2 (Alignment) | `r6i.4xlarge`, `r5.4xlarge`, `r6a.4xlarge` | 16 (12 allocated to STAR) | 128 GB | 200 GB | STAR loads ~32 GB index into RAM; 12 threads; with `--outSAMtype None`, no BAM sort temp needed |
| Phase 3 (DESeq2) | `r6i.xlarge`, `m5.xlarge` | 4 | 32 GB | 50 GB | DESeq2 loads count matrix (~200 samples × ~60k genes) into R memory |

**Why 128 GB for STAR (not 256 GB)**: STAR's genome index for GRCh38 is ~32 GB in RAM. With `--quantMode GeneCounts` and `--outSAMtype None`, total memory usage is ~40 GB. The 128 GB allocation provides 3× headroom, sufficient for all but exceptional samples. If a sample triggers OOM (exit code 137), the retry strategy escalates to a larger instance (see §7).

**FASTQ expansion factor**: A 2 GB compressed SRA file expands to ~8–12 GB of paired FASTQ. The largest samples (30 GB SRA) can expand to ~120 GB FASTQ. The 200 GB EBS on download workers accommodates worst-case samples.

### 4.3 Spot vs. On-Demand Strategy

| Phase | Strategy | Rationale |
|---|---|---|
| Phase 0 (Index build) | **On-Demand** | One-time, 1–2 hour job; not worth interruption risk |
| Phase 1 (Download) | **100% Spot** with 3 retries | Idempotent; re-download is cheap (~15 min). Use diverse fleet (c6i, c6a, c5) to reduce interruption rate. |
| Phase 2 (Alignment) | **Spot** with On-Demand fallback, 3 retries | Largest cost component (~85% of compute); 60–70% savings. Alignment is restartable from scratch. Use `BEST_FIT_PROGRESSIVE` allocation across r6i, r5, r6a families to maximize Spot availability. |
| Phase 3 (DESeq2) | **On-Demand** | Only 20 jobs total; negligible cost; avoids interruption risk on final output generation. |

**Spot interruption handling**: AWS Batch handles Spot interruptions natively — jobs are re-queued automatically. Use `evaluateOnExit` in retry strategy to distinguish Spot interruptions from genuine failures, preventing retry exhaustion on transient capacity issues.

### 4.4 STAR Genome Index Build (Phase 0)

One-time setup job before any alignment can begin:

```bash
STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir /scratch/star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --sjdbOverhang 100 \
     --limitGenomeGenerateRAM 120000000000
```

- **Input**: Reference FASTA and Ensembl GTF (downloaded from Ensembl FTP to S3 during setup)
- **Output**: ~30 GB genome index uploaded to `s3://atlas-pipeline/reference/star-index/2.7.11b/`
- **`--sjdbGTFfile`**: Required for `--quantMode GeneCounts` to work correctly. The original SLURM script was missing this parameter. [Source: security]
- **`--sjdbOverhang 100`**: Standard for 100–150 bp Illumina reads. [Source: security]
- **Departure from original SLURM scripts**: The existing `star.slurm` uses `--soloType CB_UMI_Simple`, which is single-cell RNA-seq mode. This atlas processes bulk RNA-seq, so we use standard paired-end alignment with `--quantMode GeneCounts` instead — a fundamentally different STAR mode requiring different parameters and producing different output formats. [Source: security]
- **Versioning**: The STAR version is encoded in the S3 path. The index is never rebuilt unless the reference genome version or STAR version changes. The orchestrator state machine checks for index existence before proceeding.

---

## 5. STAR Genome Index Distribution

The ~30 GB STAR genome index must be available on every Phase 2 alignment worker. Three approaches, ranked by operational simplicity:

### 5.1 Primary Approach: S3 Direct Download (Recommended)

- Each Phase 2 container downloads the full index from S3 to local EBS at startup.
- On `r6i.4xlarge` with ~10 Gbps network bandwidth, download completes in ~60 seconds.
- Amortized over the 15–45 minute alignment runtime, overhead is 2–5%.
- **No additional infrastructure** to provision or maintain.
- The index source path is parameterized in `pipeline_config.json`, so switching strategies requires only a config change — no container modifications.

### 5.2 Alternative: Pre-Loaded EBS Snapshot

- Create an EBS snapshot containing the pre-extracted STAR index (~30 GB gp3 snapshot).
- Attach as a secondary read-only volume via Batch launch template.
- Eliminates S3 download per worker; near-instant availability.
- **Caveat**: First-read performance on newly restored snapshots is degraded (cold EBS). Enable **EBS Fast Snapshot Restore (FSR)** in the target AZ(s) to mitigate. [Source: performance]
- Trade-off: Region-locked, requires snapshot recreation when the index changes, adds snapshot management overhead.

### 5.3 Alternative: Amazon FSx for Lustre

- FSx filesystem backed by the S3 reference bucket, mounted read-only.
- Eliminates per-job download; lazily loaded from S3, cached on subsequent reads.
- Cost: ~$0.14/GB-month (~$4.20/month for 30 GB).
- Recommended only at >200 concurrent alignment jobs where parallel S3 downloads could encounter throttling.

### 5.4 Shared Memory Optimization (for multi-sample batching)

When processing multiple samples sequentially on the same instance, use STAR's shared memory to avoid reloading the index: [Source: performance]

```bash
# First sample: load and keep in shared memory
STAR --genomeLoad LoadAndKeep --genomeDir /data/star_index ...
# Subsequent samples: reuse loaded genome
STAR --genomeLoad LoadAndKeep --genomeDir /data/star_index ...
# After last sample: remove from shared memory
STAR --genomeLoad Remove --genomeDir /data/star_index
```

This avoids the 3–8 minute index reload for each sample on the same instance, improving throughput by ~10–20% when batching 2–3 samples per worker. Requires configuring Batch to place multiple jobs on one instance.

---

## 6. Data Flow and Storage

### 6.1 S3 Bucket Layout

```
s3://atlas-pipeline/
├── reference/
│   ├── star-index/{star_version}/        # ~30 GB precomputed genome index
│   ├── genome.fa                          # Reference FASTA
│   └── annotations.gtf                   # Ensembl GTF
├── manifests/
│   ├── adipose_tissue.csv                 # SRA accession lists, one per tissue
│   ├── brain_cortex.csv
│   └── ...                                # (20 manifest files)
├── config/
│   └── pipeline_config.json               # QC thresholds, path templates, versions
├── fastq/{tissue}/{SRR_ID}/
│   ├── {SRR_ID}_1.fastq.gz
│   └── {SRR_ID}_2.fastq.gz
├── counts/{tissue}/{SRR_ID}/
│   ├── ReadsPerGene.out.tab
│   └── Log.final.out                     # STAR mapping stats
├── normalized/{tissue}/
│   ├── normalized_counts.tsv              # Full DESeq2 output
│   └── normalized_counts_filtered.tsv     # Outlier-excluded version
├── logs/{tissue}/{SRR_ID}/
│   ├── download.log
│   └── star.log
└── qc/{tissue}/
    └── sample_qc_summary.csv              # Per-tissue QC metrics table
```

### 6.2 Centralized Configuration

All path templates, tool versions, and QC thresholds are defined in a single `pipeline_config.json` in S3. Containers read this config at startup. Step Functions passes the config S3 URI as input to every state. This ensures:
- No hardcoded S3 paths scattered across containers and state machine definitions
- QC threshold changes require no container rebuilds — just edit the config file
- Full auditability: containers log the config values they applied

```json
{
  "bucket": "atlas-pipeline",
  "paths": {
    "fastq": "fastq/{tissue}/{srr_id}/",
    "counts": "counts/{tissue}/{srr_id}/",
    "normalized": "normalized/{tissue}/",
    "index": "reference/star-index/{star_version}/"
  },
  "star_version": "2.7.11b",
  "qc": {
    "min_mapping_rate": 0.60,
    "min_total_reads": 1000000,
    "max_multimapping_rate": 0.30,
    "pca_outlier_sd": 3.0,
    "min_fastq_size_mb": 10,
    "min_samples_per_tissue": 100
  },
  "star_params": {
    "threads": 12,
    "count_column": 2
  }
}
```

### 6.3 Per-Sample Data Flow

**Phase 1 — Download & Convert**:
1. Container starts; reads `pipeline_config.json` from S3 for paths and parameters.
2. `prefetch` downloads `.sra` file to local EBS (`/scratch/sra/`).
3. `fasterq-dump --split-files --threads 4` converts to paired FASTQ on local disk.
4. `pigz -p 4` compresses FASTQs in parallel.
5. Upload compressed FASTQs to `s3://atlas-pipeline/fastq/{tissue}/{SRR_ID}/` with `--sse aws:kms`.
6. Delete all local files; upload download log to S3.

**Phase 2 — STAR Alignment**:
1. Container starts; download STAR index from S3 to local EBS (`/scratch/star_index/`, ~30 GB, takes ~60 seconds).
2. Verify STAR version matches expected version from config (fail fast if mismatched).
3. Download paired FASTQs from S3 to `/scratch/fastq/`.
4. Run STAR alignment:
   ```bash
   STAR --runThreadN 12 \
        --genomeDir /scratch/star_index \
        --readFilesIn /scratch/fastq/{SRR_ID}_1.fastq.gz /scratch/fastq/{SRR_ID}_2.fastq.gz \
        --readFilesCommand zcat \
        --outSAMtype None \
        --quantMode GeneCounts \
        --outFileNamePrefix /scratch/star_out/{SRR_ID}_
   ```
5. Upload `ReadsPerGene.out.tab` and `Log.final.out` to S3 with `--sse aws:kms`.
6. Delete all local files.
7. Delete FASTQ files from S3 staging (`s3://atlas-pipeline/fastq/{tissue}/{SRR_ID}/`).

**Key: `--outSAMtype None`** — Since we only need gene counts, we skip BAM output entirely. This eliminates ~10–50 GB of disk I/O per sample, reduces EBS requirements from 500 GB to 200 GB, and removes the need for `samtools`. [Source: security]

**Phase 3 — DESeq2 Normalization**:
1. Download all `ReadsPerGene.out.tab` files for the tissue from S3.
2. Run R script that:
   - Reads STAR gene count files (column selection configurable via config: col 2 for unstranded, col 3/4 for stranded).
   - Validates input file header structure before constructing count matrix (fail with clear error if format is unexpected).
   - Constructs a count matrix (genes × samples).
   - Applies `DESeq2::estimateSizeFactors()` for normalization.
   - Runs PCA for outlier detection (threshold from config).
   - Exports `normalized_counts.tsv` and `normalized_counts_filtered.tsv`.
3. Upload outputs to `s3://atlas-pipeline/normalized/{tissue}/` with `--sse aws:kms`.

### 6.4 Intermediate File Lifecycle

| Artifact | Retained? | Cleanup strategy |
|---|---|---|
| `.sra` files (prefetch cache) | No | Deleted on local disk immediately after FASTQ conversion |
| FASTQ files in S3 | Temporary | Deleted immediately after successful alignment; S3 lifecycle rule (7-day expiry) as safety net |
| BAM files | No | Never generated (`--outSAMtype None`) |
| Gene count files | Permanent | Final output ingredient; retained indefinitely |
| Normalized matrices | Permanent | Final deliverable; protected by S3 Object Lock |
| Logs | Permanent | S3 lifecycle rule transitions to Glacier after 90 days |

**Peak S3 storage**: With streaming cleanup (delete FASTQ after each alignment), peak storage is ~(concurrent downloads × average FASTQ size) ≈ 200 × 3.5 GB = 700 GB, not the full ~25 TB if all FASTQs coexisted. [Source: performance]

### 6.5 Bandwidth and Throughput Analysis

- **NCBI → EC2 download**: SRA data is hosted on AWS in us-east-1. `prefetch` from the same region achieves 200–500 MB/s per instance, but NCBI may throttle to ~50–100 MB/s per connection in practice. [Source: performance]
- **S3 transfers**: Intra-region S3 transfers at ~5 Gbps per instance. Uploading/downloading FASTQ files is not a bottleneck.
- **Overall download stage**: 17 TB / (200 workers × 50 MB/s effective) ≈ ~14 minutes theoretical minimum. In practice, expect 2–4 hours including conversion and upload. [Source: performance]

---

## 7. Quality Filtering

### 7.1 Pre-Pipeline Metadata Filtering

Before submitting samples, query SRA metadata via Entrez E-utilities or BigQuery SRA metadata tables to filter:
- Organism: Homo sapiens (taxon_id: 9606)
- Platform: ILLUMINA
- Library layout: PAIRED
- Library strategy: RNA-Seq
- File size: 200 MB – 30 GB

Sample ~400 accessions per tissue to account for ~50% loss from quality filtering, targeting 100–200 passing samples per tissue.

### 7.2 Pre-Alignment Quality Gate (Between Phase 1 and Phase 2)

Implemented as a lightweight Lambda function (~100 ms execution) invoked by Step Functions after Phase 1 succeeds:

- **File existence**: Both `{SRR_ID}_1.fastq.gz` and `{SRR_ID}_2.fastq.gz` must exist at the expected S3 path.
- **Minimum file size**: Each file must exceed 10 MB compressed (trivially small files indicate empty experiments or failed conversions).
- **Read count check**: Sample first 40,000 lines (~10,000 reads) to verify files are non-trivial.

Samples failing this gate are marked `DOWNLOAD_FAILED` in DynamoDB and skipped — no expensive Phase 2 alignment job is submitted.

### 7.3 Post-Alignment Quality Gate (After Phase 2)

Parse STAR's `Log.final.out` (uploaded to S3). All thresholds are read from `pipeline_config.json`:

| Metric | Threshold | Rationale |
|---|---|---|
| Uniquely mapped reads % | ≥ 60% | Below this suggests non-human contamination, adapter issues, or misannotated samples |
| Total mapped reads | ≥ 1,000,000 | Too few reads lack statistical power for expression quantification |
| Multi-mapping rate | Flag if > 30% | May indicate rRNA contamination or low-complexity library |
| Reads unmapped: too short | Flag if > 40% | May indicate adapter contamination [Source: performance] |

Samples failing post-alignment QC:
1. Count files are **excluded** from Phase 3 normalization input.
2. Status updated to `QC_FAILED` in DynamoDB with machine-readable reason codes.
3. Metrics are appended to `s3://atlas-pipeline/qc/{tissue}/sample_qc_summary.csv`.

### 7.4 Tissue-Level Readiness Check

After all per-sample Map branches complete, a Lambda queries DynamoDB:
- ≥ 100 samples with status `ALIGNED` → proceed to Phase 3.
- 80–99 samples → proceed with warning, SNS alert for review.
- < 80 samples → halt the tissue for manual review. The operator may need to expand the manifest with additional accessions and re-trigger.

### 7.5 Post-Normalization Outlier Detection

Within the DESeq2 R script (Phase 3):
- PCA on normalized counts; flag samples > 3 standard deviations from the tissue centroid.
- Generate QC report with PCA plots and per-sample mapping rate distributions.
- Export both the full normalized matrix and an outlier-filtered version.

### 7.6 Expected Sample Attrition

- Input: ~400 samples queried per tissue × 20 tissues = ~8,000 total queries
- After metadata filtering: ~362 per tissue → ~7,250 total SRA files
- Expected download failures: ~2% → ~7,100 successful downloads
- Expected low mapping rate (< 60%): ~15–25%
- Expected passing samples: ~150–250 per tissue → target of 100–200 met

---

## 8. Error Handling

### 8.1 Phase 1 Errors (Download & Convert)

| Error | Detection | Response |
|---|---|---|
| SRA download timeout | `prefetch` exit code ≠ 0 or wall-clock > 30 min | Retry up to 3× with exponential backoff (Batch `attempts: 3`) |
| `fasterq-dump` failure | Non-zero exit code | Retry once; if persistent, mark `DOWNLOAD_FAILED` in DynamoDB |
| Disk full during conversion | Exit code / dmesg error | Configuration issue — increase EBS size in launch template |
| Corrupted SRA file | `fasterq-dump` produces empty or truncated FASTQ | Log corruption details, mark accession as invalid, skip |
| NCBI rate limiting | HTTP 429 or connection refused | Batch retry with backoff handles this; concurrency cap at 100 prevents bulk triggering |
| Spot interruption | Instance termination notice | AWS Batch re-queues automatically (idempotent) |

### 8.2 Phase 2 Errors (Alignment)

| Error | Detection | Response |
|---|---|---|
| STAR out of memory | Exit code 137 (OOM killer) | Re-submit to larger instance (r6i.8xlarge, 256 GB); flag sample for manual review [Source: performance] |
| STAR crash / segfault | Non-zero exit code, no `Log.final.out` | Retry once; if persistent, log and skip sample |
| Low mapping rate | `Log.final.out` uniquely mapped < 60% | Do **not** retry — this is a data quality issue, not a transient error. Mark `QC_FAILED` |
| Non-human sample | Mapping rate < 5% | Mark as `NON_HUMAN`; exclude and log [Source: performance] |
| Spot instance interruption | Batch detects 2-minute warning | Automatic retry on a new instance (Batch `attempts: 3`). Job is restartable from scratch. Use `evaluateOnExit` to distinguish from genuine failures. |
| Index download failure | S3 CLI non-zero exit code | Retry download 3× with backoff |
| STAR version mismatch | Entrypoint version check | Fail fast with descriptive error. Indicates deployment configuration error. |

### 8.3 Phase 3 Errors (Normalization)

| Error | Detection | Response |
|---|---|---|
| DESeq2 fails (too few samples) | R exit code ≠ 0 | If tissue readiness gate passed (≥100), indicates R environment issue — escalate |
| R out of memory | Exit code 137 | Scale up to `r6i.2xlarge` (64 GB). Only 20 tissues; cost is negligible |
| Unexpected count file format | R parsing error | Validate header/structure before constructing count matrix. Log problematic file and exclude |

### 8.4 Cross-Cutting Error Patterns

All container entrypoint scripts follow a common pattern:

```bash
#!/bin/bash
set -euo pipefail

# Load config
aws s3 cp s3://atlas-pipeline/config/pipeline_config.json /tmp/config.json

# 1. Download inputs
# 2. Run tool
# 3. Upload outputs

# Always upload logs, even on failure
trap 'aws s3 cp /tmp/logs/ s3://atlas-pipeline/logs/${TISSUE}/${SRR_ID}/ --recursive --sse aws:kms' EXIT
```

**Step Functions error routing**: Each per-sample branch uses a `Catch` block that routes failures to an "update error status" state. This state updates DynamoDB with `ERROR` status and the error message, then continues — one sample's failure does not block other samples.

**Dead letter queue**: An SQS dead letter queue collects permanently failed sample IDs (those that exhausted all retry attempts). A daily CloudWatch Events rule triggers a Lambda that compiles dead-letter samples, checks if any tissue falls below the 100-sample threshold, and sends an SNS notification. [Source: security]

**Alerting**: CloudWatch alarms fire if:
- Failure rate within a tissue exceeds 20% (systemic issue: NCBI outage, misconfigured container, index corruption)
- No jobs complete in 30 minutes (infrastructure issue)
- Spot interruption rate > 20% (capacity issue)

---

## 9. Observability and Tracking

### 9.1 DynamoDB Tracking Table

**Table**: `atlas_sample_tracking`
- **Partition key**: `tissue`
- **Sort key**: `srr_id`
- **Attributes**: `status` (enum: `QUEUED`, `DOWNLOADING`, `DOWNLOADED`, `ALIGNING`, `ALIGNED`, `QC_FAILED`, `NORMALIZING`, `DONE`, `ERROR`, `DEAD_LETTER`), `mapping_rate`, `total_reads`, `uniquely_mapped_pct`, `assigned_reads`, `error_reason`, `phase1_start`, `phase1_end`, `phase2_start`, `phase2_end`, `batch_job_id`, `ecr_image_digest`, `counts_s3_path`

This table enables:
- Real-time progress queries: `SELECT COUNT(*) WHERE tissue='liver' AND status='ALIGNED'`
- Failure analysis: `SELECT * WHERE status='QC_FAILED' AND error_reason LIKE '%low_mapping%'`
- Re-run targeting: `SELECT srr_id WHERE status='ERROR'`
- Audit trail with container image provenance per sample

### 9.2 Structured Logging

Each container emits JSON-structured log lines to stdout/stderr, captured by CloudWatch Logs via Batch. Standard fields: `timestamp`, `srr_id`, `tissue`, `phase`, `event`, `duration_sec`, `exit_code`, `error_message`.

**Log groups**: `/atlas/sra-download`, `/atlas/star-alignment`, `/atlas/deseq2-normalization`

### 9.3 CloudWatch Dashboard

Widgets for:
- Jobs in progress per phase (download, alignment, normalization)
- Success/failure rates over time
- Queue depths per Batch job queue
- Spot interruption rate
- Per-tissue completion progress
- Cumulative cost estimate
- Estimated time remaining

### 9.4 Full Traceability

Every sample's processing journey is traceable end-to-end: SRA accession → FASTQ S3 path → count file S3 path → inclusion/exclusion reason in the QC summary CSV → row (or absence) in the final normalized matrix. The QC summary CSV per tissue documents why each sample was included or excluded.

---

## 10. Detailed Command Specifications

### 10.1 Phase 1: Download and Convert

```bash
#!/bin/bash
set -euo pipefail
SRR_ID="$1"
TISSUE="$2"

# Load config
aws s3 cp s3://atlas-pipeline/config/pipeline_config.json /tmp/config.json

mkdir -p /scratch/sra /scratch/fastq /scratch/tmp /tmp/logs

trap 'aws s3 cp /tmp/logs/ s3://atlas-pipeline/logs/${TISSUE}/${SRR_ID}/ --recursive --sse aws:kms' EXIT

# Download SRA file
prefetch "$SRR_ID" --output-directory /scratch/sra --max-size 35G 2>&1 | tee /tmp/logs/download.log

# Convert to paired-end FASTQ
fasterq-dump "$SRR_ID" \
  --outdir /scratch/fastq \
  --split-files \
  --threads 4 \
  --temp /scratch/tmp \
  /scratch/sra/$SRR_ID/$SRR_ID.sra

# Compress FASTQ (pigz for parallel gzip)
pigz -p 4 /scratch/fastq/${SRR_ID}_1.fastq
pigz -p 4 /scratch/fastq/${SRR_ID}_2.fastq

# Validate output files exist and are non-trivial
for f in /scratch/fastq/${SRR_ID}_1.fastq.gz /scratch/fastq/${SRR_ID}_2.fastq.gz; do
  size=$(stat -c%s "$f")
  if [ "$size" -lt 1048576 ]; then
    echo "ERROR: $f is only $size bytes" >&2
    exit 1
  fi
done

# Upload to S3
aws s3 cp /scratch/fastq/${SRR_ID}_1.fastq.gz "s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}/" --sse aws:kms
aws s3 cp /scratch/fastq/${SRR_ID}_2.fastq.gz "s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}/" --sse aws:kms

# Cleanup local
rm -rf /scratch/sra/$SRR_ID /scratch/fastq/${SRR_ID}*

echo "SUCCESS: ${SRR_ID} downloaded and converted"
```

### 10.2 Phase 2: STAR Alignment

```bash
#!/bin/bash
set -euo pipefail
SRR_ID="$1"
TISSUE="$2"

# Load config
aws s3 cp s3://atlas-pipeline/config/pipeline_config.json /tmp/config.json
EXPECTED_STAR_VERSION=$(jq -r '.star_version' /tmp/config.json)
STAR_THREADS=$(jq -r '.star_params.threads' /tmp/config.json)

mkdir -p /scratch/star_index /scratch/fastq /scratch/star_out /tmp/logs

trap 'aws s3 cp /tmp/logs/ s3://atlas-pipeline/logs/${TISSUE}/${SRR_ID}/ --recursive --sse aws:kms' EXIT

# Verify STAR version
ACTUAL_STAR_VERSION=$(STAR --version | head -1)
if [[ "$ACTUAL_STAR_VERSION" != *"$EXPECTED_STAR_VERSION"* ]]; then
  echo "ERROR: STAR version mismatch: expected $EXPECTED_STAR_VERSION, got $ACTUAL_STAR_VERSION" >&2
  exit 1
fi

# Download STAR genome index from S3
aws s3 sync "s3://atlas-pipeline/reference/star-index/${EXPECTED_STAR_VERSION}/" /scratch/star_index/ --quiet

# Download FASTQ files
aws s3 cp "s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz" /scratch/fastq/
aws s3 cp "s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_2.fastq.gz" /scratch/fastq/

# Run STAR alignment with gene counting
STAR --runThreadN "$STAR_THREADS" \
     --genomeDir /scratch/star_index \
     --readFilesIn /scratch/fastq/${SRR_ID}_1.fastq.gz /scratch/fastq/${SRR_ID}_2.fastq.gz \
     --readFilesCommand zcat \
     --outSAMtype None \
     --quantMode GeneCounts \
     --outFileNamePrefix /scratch/star_out/${SRR_ID}_ \
     2>&1 | tee /tmp/logs/star.log

# Copy STAR log for QC parsing
cp /scratch/star_out/${SRR_ID}_Log.final.out /tmp/logs/star.final.log

# Upload results
aws s3 cp /scratch/star_out/${SRR_ID}_ReadsPerGene.out.tab \
  "s3://atlas-pipeline/counts/${TISSUE}/${SRR_ID}/" --sse aws:kms
aws s3 cp /scratch/star_out/${SRR_ID}_Log.final.out \
  "s3://atlas-pipeline/counts/${TISSUE}/${SRR_ID}/" --sse aws:kms

# Cleanup: local scratch and S3 staging FASTQ
rm -rf /scratch/fastq/${SRR_ID}* /scratch/star_out/${SRR_ID}*
aws s3 rm "s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}/" --recursive

echo "SUCCESS: ${SRR_ID} aligned"
```

### 10.3 Phase 3: DESeq2 Normalization

```r
library(DESeq2)
library(dplyr)
library(readr)
library(jsonlite)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]
output_dir <- args[3]
config_path <- args[4]

# Load config
config <- fromJSON(config_path)
count_col <- config$star_params$count_column  # 2 for unstranded, 3/4 for stranded
outlier_sd <- config$qc$pca_outlier_sd

# List all sample count files
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab",
                          recursive = TRUE, full.names = TRUE)

# Read and validate STAR count files
read_star_counts <- function(f) {
  d <- read.table(f, header = FALSE, sep = "\t")
  # Validate expected format: 4 header rows + gene rows, 4 columns
  if (ncol(d) != 4) stop(paste("Unexpected column count in", f))
  d <- d[-(1:4), ]  # Skip STAR header lines (N_unmapped, N_multimapping, etc.)
  sample_id <- basename(dirname(f))
  setNames(d[, c(1, count_col)], c("gene_id", sample_id))
}

count_list <- lapply(count_files, read_star_counts)
count_matrix <- Reduce(function(x, y) merge(x, y, by = "gene_id"), count_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix$gene_id <- NULL
count_matrix <- as.matrix(count_matrix)

# DESeq2 normalization (size factor estimation only)
col_data <- data.frame(
  sample = colnames(count_matrix),
  condition = rep("baseline", ncol(count_matrix)),
  row.names = colnames(count_matrix)
)
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = col_data, design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized <- counts(dds, normalized = TRUE)

# PCA outlier detection
vsd <- vst(dds)
pca <- prcomp(t(assay(vsd)))
centroid <- colMeans(pca$x[, 1:2])
dists <- sqrt(rowSums(sweep(pca$x[, 1:2], 2, centroid)^2))
outliers <- names(dists[dists > mean(dists) + outlier_sd * sd(dists)])

# Export full and filtered matrices
write.table(normalized, file = file.path(output_dir, "normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)

normalized_filtered <- normalized[, !colnames(normalized) %in% outliers]
write.table(normalized_filtered,
            file = file.path(output_dir, "normalized_counts_filtered.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)

cat("SUCCESS:", tissue, "normalization complete.",
    ncol(count_matrix), "samples,", length(outliers), "outliers removed.\n")
```

---

## 11. Performance Analysis and Bottleneck Identification

### 11.1 Time Behavior per Stage

| Stage | Per-Sample Time | Bottleneck | Total Wall Clock (at max concurrency) |
|---|---|---|---|
| Download + convert | 10–40 min (varies with file size) | NCBI network throughput; `fasterq-dump` CPU-bound | ~3–4 hours at 200 concurrent |
| STAR alignment | 15–45 min (varies with read count) | Index load (1–5 min from S3); alignment CPU-bound on 12 threads | ~6–8 hours at 100 concurrent |
| DESeq2 normalization | 5–15 min per tissue | RAM for count matrix construction | ~15–20 min (20 parallel jobs) |
| **End-to-end** | | | **~10–14 hours** (stages overlap via streaming) |

### 11.2 Identified Bottlenecks and Mitigations

1. **STAR index load time**: Each worker must have ≥32 GB available RAM before alignment begins. The index load takes 1–5 minutes from S3, during which the worker is essentially idle but consuming memory. At 100 concurrent STAR workers × 128 GB each = 12.8 TB of aggregate RAM, costing ~$30/hour at Spot pricing (~$0.30/hr per r6i.4xlarge). Aggregate idle time during index loads across all 5,800 samples represents ~$15–40 in wasted compute. [Source: performance] **Mitigation**: Use `--genomeLoad LoadAndKeep` to batch 2–3 samples per worker when possible (see §5.4). Alternatively, use EBS snapshot approach (§5.2).

2. **NCBI rate limiting**: NCBI may throttle `prefetch` at high concurrency. At 200 concurrent connections, individual download speeds may drop significantly. **Mitigation**: Implement adaptive concurrency — start at 200 workers, reduce if error rate increases. Use SRA data on AWS Open Data where available (`s3://sra-pub-run-odp/`). Using the S3 mirror also eliminates NAT Gateway data processing costs (see §12.3). [Source: performance]

3. **Spot interruptions during STAR**: STAR alignment on 128 GB RAM instances is the most expensive per-job stage. A Spot interruption wastes the entire job. **Mitigation**: Use `BEST_FIT_PROGRESSIVE` with capacity-optimized allocation across r6i, r5, r6a families; maintain On-Demand fallback compute environment.

4. **Large sample tail**: File sizes range 200 MB–30 GB, meaning some samples take 10× longer than others. Pipeline wall-clock is determined by stragglers. **Mitigation**: Prioritize large samples early in the queue; set job timeouts; monitor for stuck jobs. [Source: performance]

5. **S3 staging storage peak**: Streaming cleanup (delete FASTQ after alignment) limits peak to ~700 GB instead of ~25 TB. The 7-day lifecycle rule is a safety net, not the primary mechanism.

6. **EBS cold-read penalty**: Newly restored EBS snapshots (if using §5.2) have degraded first-read performance. **Mitigation**: Enable EBS Fast Snapshot Restore (FSR) in target AZs, or warm volumes before STAR loads. [Source: performance]

### 11.3 Scalability Ceilings

| Resource | Ceiling | Impact | Mitigation |
|---|---|---|---|
| AWS Batch vCPU limit | Default 10,000 vCPU per account | At target concurrency (~4,000 vCPU), within limit | Request increase if scaling up |
| EC2 Spot capacity | Region-dependent; may lack capacity in single AZ | Alignment jobs delayed | Multi-AZ fleet; diversify instance families; On-Demand fallback |
| S3 request rate | 5,500 PUT/s, 3,500 GET/s per prefix | Not a bottleneck at expected scale | Use hashed prefixes if scaling 10× |
| NCBI SRA throughput | Practical limit ~10 Gbps aggregate | Download stage elongated | Use AWS Open Data SRA mirror |
| DynamoDB write throughput | On-demand scales to 40K WCU | Tracking writes at ~100/min — no issue | N/A |

### 11.4 Missing Benchmarks to Collect Before Full Run

Before committing to full-scale execution, these benchmarks must be measured during pilot testing: [Source: performance]

1. **STAR index load time from S3** (and from EBS snapshot if using that approach) — determines overhead per worker
2. **`fasterq-dump` throughput** on c6i.xlarge — determines if download workers are CPU- or I/O-bound
3. **NCBI rate limit threshold** — empirically determine sustainable concurrent `prefetch` connections
4. **Spot interruption rate** for r6i.4xlarge in us-east-1 — determines On-Demand reserve ratio
5. **STAR wall-clock time** for samples at 10th, 50th, and 90th percentile of file size — calibrates timeout settings
6. **FASTQ expansion ratio** for representative samples — validates storage sizing

---

## 12. Cost Estimation

### 12.1 Compute Costs

| Phase | Instance | Pricing (Spot) | Duration/sample | Samples | Total |
|---|---|---|---|---|---|
| Phase 0 (Index build) | `r6i.4xlarge` On-Demand | ~$1.00/hr | 2 hr (once) | 1 | **$2** |
| Phase 1 (Download) | `c6i.xlarge` Spot | ~$0.05/hr | ~20 min | 7,250 | **$121** |
| Phase 2 (Alignment) | `r6i.4xlarge` Spot | ~$0.30/hr | ~30 min | ~5,800 (post-QC) | **$870** |
| Phase 3 (DESeq2) | `r6i.xlarge` On-Demand | ~$0.25/hr | ~15 min | 20 | **$2** |

**Compute subtotal: ~$995**

### 12.2 Storage Costs

| Data | Size | Duration | Cost |
|---|---|---|---|
| FASTQ files in S3 (rolling) | ~700 GB peak | ~1 week | ~$4 |
| Gene count files | ~1 GB total | Permanent | Negligible |
| STAR index in S3 | 30 GB | Permanent | ~$0.69/mo |
| Normalized matrices | < 1 GB total | Permanent | Negligible |
| EBS volumes (ephemeral) | 200 GB/job (prorated) | Job duration only | ~$150 |
| EBS snapshots (if using §5.2) | 30 GB | 1 month | ~$2 |

**Storage subtotal: ~$160**

### 12.3 Other Services

| Service | Estimate |
|---|---|
| Step Functions (~100K state transitions) | ~$5 |
| DynamoDB (on-demand, ~100K writes) | ~$5 |
| Lambda invocations (QC checks) | ~$2 |
| CloudWatch Logs | ~$10 |
| ECR image storage | ~$1/mo |
| Data transfer (all within us-east-1) | $0 |
| KMS key usage | ~$1 |
| NAT Gateway | ~$35 (see note below) |

**NAT Gateway cost note**: NAT Gateway charges $0.045/GB for data processed. If downloading 17 TB of SRA data via NCBI HTTPS (through NAT Gateway), this would cost ~$765 — a significant hidden cost. **Strongly recommended**: Use the AWS Open Data SRA mirror (`s3://sra-pub-run-odp/`) as the primary download source. S3-to-S3 transfers use the free VPC Gateway Endpoint, reducing NAT Gateway traffic to only samples not available on the mirror (estimated ~$35). If the S3 mirror is unavailable, budget ~$765 additional for NAT Gateway.

**Other subtotal: ~$59** (with S3 mirror) or **~$789** (without S3 mirror)

### 12.4 Total Cost Summary

| Category | Cost (with S3 mirror) | Cost (without S3 mirror) |
|---|---|---|
| Compute (Spot + On-Demand) | ~$995 | ~$995 |
| Storage (S3 + EBS) | ~$160 | ~$160 |
| Other AWS services | ~$59 | ~$789 |
| **Subtotal** | **~$1,214** | **~$1,944** |
| **+ 25% contingency** | **~$1,518** | **~$2,430** |

**Cost per sample**: ~$0.17–0.21 (with S3 mirror)

For comparison, running all compute On-Demand would roughly triple compute costs to ~$3,000+.

### 12.5 Cost Optimization Levers

- **AWS Open Data SRA mirror** (`s3://sra-pub-run-odp/`): **Critical cost optimization**. Eliminates ~$730 in NAT Gateway data processing costs by routing downloads through the free S3 VPC Gateway Endpoint instead of NAT Gateway. Should be the primary download source.
- **Graviton instances** (`r7g` family): ~20% cheaper per hour. Requires ARM-compatible Docker images (STAR and SRA Toolkit both support ARM).
- **S3 Intelligent-Tiering** for count files: Automatic cost optimization for infrequently accessed permanent data.
- **Multi-sample batching** with `--genomeLoad LoadAndKeep` (§5.4): Amortizes index load time, reducing effective compute hours by ~10–20%.

---

## 13. Testing Approach

### 13.1 Phase 1 — Local Container Testing (Single Sample, 1–2 days)

1. Build each Docker image locally.
2. Run Phase 1 container with 1 small SRA file (~200 MB) against LocalStack S3 or local filesystem.
3. Run Phase 2 container with the STAR index and resulting FASTQs against the full genome index.
4. Run Phase 3 with 3 count files (DESeq2 requires ≥ 2 samples; 3 tests outlier detection logic).
5. Validate: correct output file formats, non-empty outputs, reasonable mapping rate, config loading works, version checks pass.

**Success criteria**: All samples complete; normalized count matrix produced; logs captured. No AWS infrastructure required.

### 13.2 Phase 2 — Integration Testing (5–10 samples, 1 tissue, 2–3 days)

1. Deploy full infrastructure to a test AWS account using CDK.
2. Create a manifest with 5–10 samples for one tissue (e.g., liver).
3. Include 1 known-bad accession (non-human or very small) to validate QC filtering.
4. Execute the per-tissue Step Functions state machine.
5. **Collect missing benchmarks** from §11.4 — this is the primary benchmark-gathering opportunity.
6. Validate:
   - All 3 phases complete without manual intervention.
   - QC correctly rejects the bad sample.
   - DynamoDB records all sample statuses correctly.
   - Final normalized matrix has correct dimensions (genes × passing samples).
   - Logs present in S3 and CloudWatch.
   - IAM roles correctly restrict access (verify a download container cannot read `counts/`).
   - S3 encryption is enforced (verify unencrypted uploads are rejected).
7. **Spot interruption test**: Manually terminate a running Batch compute instance during Phase 2 to verify automatic retry and successful completion.

**Success criteria**: ≥90% of valid samples complete; failed samples correctly marked; normalized matrix produced; security controls verified.

### 13.3 Phase 3 — Scale Testing (400 samples, 5 tissues, 1–2 days)

1. Run 5 tissues at ~80 samples each with full concurrency.
2. Validate:
   - Concurrency limits prevent NCBI SRA download throttling.
   - Total runtime is ~4–6 hours per tissue.
   - Costs match per-tissue estimate.
   - FASTQ cleanup is working (no storage leak — verify S3 staging peak stays at ~700 GB).
   - CloudWatch dashboard shows expected job progression curves.
   - DynamoDB table accurately reflects final state of every sample.
   - CloudWatch alarms trigger on simulated failures.
   - Cost tracking aligns with estimates (within 20%).

**Success criteria**: End-to-end completes in <6 hours; costs within 20% of per-tissue estimate; no storage leaks; 5 normalized matrices produced.

### 13.4 Phase 4 — Full Production Run (All 7,250 samples, 20 tissues)

1. Run the orchestrator state machine with all 20 tissue manifests.
2. Ramp concurrency gradually: 50 → 100 → 200 (monitor for throttling).
3. Manual checkpoint at 25%, 50%, 75% completion — review failure rate and cost trajectory.
4. Validate:
   - All 20 normalized matrices are produced.
   - Housekeeping genes (GAPDH, ACTB) show consistently high expression across all tissues.
   - Tissue-specific markers show expected enrichment patterns (e.g., albumin enriched in liver, troponin in heart).
   - Total cost is within budget (~$1,500).
   - Expected duration: 10–14 hours wall clock.

### 13.5 Regression Testing

After any change (STAR version upgrade, QC threshold adjustment, DESeq2 parameter change):
- Reprocess a reference tissue (e.g., liver, 10 samples with known-good outputs).
- Compare the new normalized matrix against the stored baseline using Pearson correlation.
- Flag for investigation if correlation drops below 0.99.

### 13.6 Reproducibility Validation

- Re-run 10 random samples; gene counts must match exactly (STAR is deterministic with fixed thread count and parameters).
- Verify ECR image digests in DynamoDB match expected versions.

---

## 14. Infrastructure as Code and Deployment

### 14.1 IaC Tool: AWS CDK (TypeScript)

Define all infrastructure programmatically in a single CDK application:
- VPC, subnets, security groups, VPC endpoints
- KMS key for S3 encryption
- S3 bucket with encryption, lifecycle policies, bucket policy, Object Lock
- ECR repositories (3 images) with image scanning enabled
- Batch compute environments (Spot for Phase 1/2, On-Demand for Phase 0/3)
- Batch job queues with priority ordering
- Batch job definitions (parameterized per phase: CPU, memory, container image, environment variables, IAM role)
- Step Functions state machines (orchestrator + per-tissue, generated from CDK constructs)
- Lambda functions (QC check, manifest generator, cleanup, kill switch)
- DynamoDB table with on-demand billing
- IAM roles with least-privilege policies (separate roles per phase)
- CloudWatch dashboards, log groups, metric alarms
- SNS topics for failure and completion notifications
- SQS dead letter queue for permanently failed samples
- AWS Budgets alarm

**Rationale for CDK over Terraform**: CDK provides programmatic, composable constructs in TypeScript, enabling extraction of reusable patterns (e.g., "submit Batch job → wait → update DynamoDB → handle error") into shared constructs. The ASL JSON for Step Functions becomes a generated build artifact, not a hand-maintained source. Trade-off: less cloud-portable than Terraform, but this pipeline is deeply AWS-native.

### 14.2 Repository Structure

```
atlas-pipeline/
├── infra/                        # CDK application
│   ├── lib/
│   │   ├── vpc-stack.ts
│   │   ├── storage-stack.ts
│   │   ├── batch-stack.ts
│   │   ├── step-functions-stack.ts
│   │   ├── iam-stack.ts
│   │   └── monitoring-stack.ts
│   └── bin/app.ts
├── containers/
│   ├── sra-download/
│   │   ├── Dockerfile
│   │   └── entrypoint.sh
│   ├── star-alignment/
│   │   ├── Dockerfile
│   │   └── entrypoint.sh
│   └── deseq2/
│       ├── Dockerfile
│       ├── entrypoint.sh
│       └── normalize.R
├── lambdas/
│   ├── manifest_generator/
│   ├── qc_check/
│   ├── cleanup/
│   └── kill_switch/
├── manifests/
│   └── {tissue}.csv
├── config/
│   └── pipeline_config.json
├── scripts/
│   └── build_star_index.sh
└── README.md
```

### 14.3 Deployment Sequence

```
1. cdk deploy                              # Creates all AWS resources
2. docker build && docker push             # Build, scan, and push 3 images to ECR
3. aws s3 cp pipeline_config.json s3://...  # Upload pipeline configuration
4. Trigger Phase 0 Batch job               # One-time STAR index build (~2 hours)
5. aws s3 cp manifests/ s3://...           # Upload 20 tissue manifests
6. Start orchestrator Step Functions       # Begins full pipeline execution
```

### 14.4 CI/CD Pipeline

- **On container code change**: Rebuild affected Docker image, scan for vulnerabilities, push to ECR with new tag (Git SHA), update corresponding Batch job definition.
- **On infrastructure change**: Run `cdk diff` to preview, then `cdk deploy`.
- **Post-deploy gate**: Automatically run integration test (1 tissue, 5 samples) in staging account before promoting to production.
- **Config changes**: Editing `pipeline_config.json` requires no deployment — just upload the new file to S3.

---

## 15. Sample Manifest Format

Each tissue has a manifest CSV in S3 (`s3://atlas-pipeline/manifests/{tissue}.csv`):

```csv
srr_id,tissue,estimated_size_gb,source_study
SRR13696760,liver,1.2,PRJNA694301
SRR13696761,liver,0.8,PRJNA694301
SRR13696762,liver,2.1,PRJNA694301
...
```

Manifests are generated offline by querying SRA metadata using Entrez E-utilities or BigQuery SRA metadata tables with filters:
- `organism: Homo sapiens` (taxon_id: 9606)
- `platform: ILLUMINA`
- `library_layout: PAIRED`
- `library_strategy: RNA-Seq`
- `file_size: 200 MB – 30 GB`

Up to 400 accessions per tissue are sampled, expecting ~50% to pass all quality filters, yielding the target of 100–200 good samples per tissue.

---

## 16. Maintainability Assessment

### 16.1 Modularity

**Three-container architecture**: Each pipeline phase is a self-contained Docker image with a single responsibility. Phases communicate exclusively via S3 paths — no shared state, no message passing, no direct coupling. Each container can be developed, tested, and versioned independently.

**Per-tissue independence**: Tissues are fully decoupled. Adding a 21st tissue requires only adding a manifest CSV to S3 and triggering the orchestrator — no code changes, no infrastructure changes.

**S3 as the integration contract**: All inter-stage communication uses well-defined S3 paths from `pipeline_config.json`. Debugging is straightforward (inspect S3), re-runs are surgical (re-trigger a single phase for a single sample), and testing is simple (place mock files in S3).

### 16.2 Key Coupling Risks and Mitigations

| Risk | Mitigation |
|---|---|
| STAR version ↔ index binary incompatibility | STAR version encoded in S3 index path; entrypoint verifies version at startup; fail fast on mismatch |
| Hardcoded S3 paths | All paths defined in centralized `pipeline_config.json`; containers read at startup |
| QC thresholds in containers | All thresholds from config; no rebuild needed for tuning |
| DESeq2 assumes specific STAR output format | Count column index from config; R script validates header structure |
| Step Functions ASL complexity | Generated from CDK constructs, not hand-maintained JSON |

### 16.3 Reusability

| Component | Reusable for | Changes needed |
|---|---|---|
| `atlas-sra` container | Any SRA-hosted dataset | New manifest only |
| `atlas-star` container | Any STAR-based alignment | Different genome index, possibly different params |
| `atlas-deseq2` container | Any gene count normalization | Adjust count column, potentially swap for tximport |
| Step Functions template | Similar embarrassingly-parallel bioinformatics pipelines | Modify phase definitions |
| QC thresholds | Human bulk RNA-seq only | Must retune for other organisms or protocols |

### 16.4 Decisions Expensive to Change Later

1. **AWS Batch as compute engine**: Container images are portable, but orchestration glue (job definitions, compute environments, Step Functions integration) is AWS-specific.
2. **S3 path schema**: Treat as a versioned contract defined in `pipeline_config.json`. Once thousands of samples have deposited files, changing the hierarchy requires a data migration.
3. **STAR over alternative aligners**: Resource profile, instance sizing, and index management are all STAR-specific. Switching to Salmon (pseudo-alignment, ~4 GB RAM, `tximport` output) would be a significant redesign.
4. **Gene counting via `--quantMode GeneCounts`**: Coupling counting to alignment means re-counting with different annotations requires re-running alignment. Separating to `featureCounts` would add flexibility but also complexity.
5. **Per-tissue normalization scope**: DESeq2 normalizes within each tissue independently. Cross-tissue normalization would require a fundamentally different Phase 3 architecture with higher memory.

### 16.5 Data Protection Notes

Although SRA data is public, intermediate results may have pre-publication research value:
- Pipeline exclusively uses publicly available SRA data. `prefetch` will not download controlled-access dbGaP data without explicit credentials (not provisioned).
- DynamoDB stores only SRA accession IDs and technical metrics — no patient metadata.
- All processing and storage remains in `us-east-1`. Document for institutional review.
- Retention policy: Intermediate files (FASTQ) deleted within 7 days. Final outputs retained per project requirements. [Source: security]

---

## 17. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| NCBI throttles downloads aggressively | Medium | Medium — extends wall clock | Use AWS Open Data SRA mirror; reduce concurrency; add NCBI API key |
| Spot capacity insufficient for r6i.4xlarge | Low-Medium | Medium — delays alignment | Multi-instance-type fleet across r6i, r5, r6a; On-Demand fallback |
| >50% samples fail quality filter | Low | High — insufficient coverage | Expand initial sample queries; relax thresholds cautiously |
| AWS account service limits hit | Low | High — jobs fail to launch | Request limit increases before production run |
| Cost overrun from retries or large samples | Medium | Low — bounded by 25% contingency | Monitor cost in real-time; Batch job timeouts; AWS Budgets alarm |
| Container supply-chain compromise | Low | High — incorrect results or data exfil | ECR scanning, pinned images, verified checksums, read-only root FS |
| STAR version/index mismatch | Low | High — silent corruption | Programmatic version check in entrypoint; version in S3 path |
| Runaway cost (misconfiguration or infinite retry) | Low | High — unbounded spend | Budget alarm at 125%; kill switch Lambda; retry caps; concurrency limits |
| NAT Gateway cost surprise (if not using S3 mirror) | Medium | High — adds ~$730 to cost | Use AWS Open Data SRA mirror as primary download source; verify mirror availability during pilot |

---

## 18. Summary of Key Design Decisions

| Decision | Choice | Rationale | Alternative considered |
|---|---|---|---|
| Orchestration | Step Functions + Batch | Managed, serverless, native retry and error routing | Nextflow on EC2 (portable but requires persistent head node) |
| Compute | EC2 Spot via Batch | Cost-effective for embarrassingly parallel, restartable workload | Fargate (simpler but no local EBS, limited max RAM) |
| Index distribution | S3 download at job start | Simplest; ~60s overhead on 10 Gbps network; zero additional infra | EBS snapshot (faster but adds management), FSx (better at very high concurrency) |
| SAM output | `--outSAMtype None` | Gene counts only; eliminates ~10–50 GB disk I/O per sample | `BAM SortedByCoordinate` (needed only if BAMs required for downstream) |
| SRA download source | AWS Open Data S3 mirror | Eliminates ~$730 NAT Gateway cost; same data, faster transfer | NCBI HTTPS (reliable but expensive through NAT Gateway) |
| Inter-stage storage | S3 with centralized config | Durable, decoupled, inspectable, zero within-region transfer cost | EFS (lower latency but significantly more expensive) |
| FASTQ cleanup | Immediate after alignment + 7-day lifecycle backup | Limits peak storage to ~700 GB vs ~25 TB | Retain 30 days (safer but much more expensive) |
| Configuration | Centralized JSON in S3 | Single source of truth; no rebuild for threshold changes | Environment variables (scattered, harder to audit) |
| Security | VPC + private subnets + per-stage IAM + KMS encryption | Defense-in-depth for pre-publication research data | Public subnets with security groups only (simpler but weaker) |
| IaC | AWS CDK (TypeScript) | Programmatic, composable constructs, testable | Terraform (more cloud-portable, less AWS-native) |
| Region | us-east-1 | SRA data hosted here; zero cross-region transfer cost | Other regions would add latency and egress charges |
| State tracking | DynamoDB per-sample table | Queryable, serverless, pay-per-request, supports re-run targeting | S3 marker files (simpler but very difficult to query in aggregate) |

---

## Appendix A: Comparison Analysis

### Dimension Scoring

| Dimension | Weight | Winner | Score: Maintainability | Score: Performance | Score: Security |
|---|---|---|---|---|---|
| Infrastructure & Portability | 3 | Security | - | - | 3 |
| Fault Tolerance & Reliability | 3 | Maintainability | 3 | - | - |
| Cost & Performance Optimization | 2 | Performance | - | 2 | - |
| Data Management & Storage | 1 | Maintainability | 1 | - | - |
| Migration Sequencing & Testing | 1 | Performance | - | 1 | - |
| **Total** | **10** | | **4** | **3** | **3** |

### Key Disagreement Resolutions

1. **STAR instance sizing (r6i.4xlarge vs r6i.8xlarge)**: GENUINE TRADE-OFF. Merged plan uses r6i.4xlarge (128 GB) as the default — sufficient with `--outSAMtype None` — with documented escalation to r6i.8xlarge on OOM. Multi-sample batching with shared memory is documented as an optimization (§5.4) but not the default path.

2. **`--outSAMtype None` vs `BAM SortedByCoordinate`**: ARBITRARY DIVERGENCE. Security plan is correct: since only gene counts are needed, `--outSAMtype None` eliminates massive I/O overhead. Adopted in merged plan.

3. **Index distribution strategy**: GENUINE TRADE-OFF. All three approaches documented with clear criteria for when to use each. S3 download recommended as default for simplicity.

4. **VPC/network security**: COMPLEMENTARY. Only in security plan. Included in merged plan (§2) as it adds essential defense-in-depth with minimal complexity.

5. **Centralized configuration**: COMPLEMENTARY. Only in maintainability plan. Included in merged plan (§6.2) as it addresses a real coupling risk.

6. **Missing benchmarks list**: COMPLEMENTARY. Only in performance plan. Included in merged plan (§11.4) as critical pre-flight validation.

7. **Cost estimates ($600 vs $1,681 vs $2,120)**: The performance plan's $600 estimate assumed aggressive batching and smaller instances. The maintainability plan's $2,120 included 30-day FASTQ retention ($782 in S3 costs). The merged plan's ~$1,214 reflects immediate FASTQ cleanup, realistic Spot pricing, and the S3 mirror for downloads (avoiding NAT Gateway costs).

### Unique Insights Included

- **[Source: security]** Kill switch Lambda for runaway costs — valuable operational safety net
- **[Source: security]** `--sjdbGTFfile` and `--sjdbOverhang` parameters missing from original SLURM — critical correctness fix
- **[Source: security]** `--soloType` departure from original SLURM scripts — important context for HPC migration
- **[Source: security]** Read-only root filesystem, container image digest tracking, S3 Object Lock — defense-in-depth
- **[Source: security]** Data protection notes for public data handling — institutional compliance
- **[Source: performance]** Missing benchmarks to collect — essential for de-risking full run
- **[Source: performance]** Large sample tail as straggler problem — practical scheduling insight
- **[Source: performance]** Shared memory optimization with `--genomeLoad LoadAndKeep` — valuable optional optimization
- **[Source: performance]** AWS Open Data SRA mirror — critical cost optimization (saves ~$730 in NAT Gateway)
- **[Source: performance]** EBS Fast Snapshot Restore mention — relevant if using snapshot approach
- **[Source: performance]** Aggregate RAM and cost-per-hour figures for scaling analysis

### Unique Insights Excluded

- **Performance plan's r6i.8xlarge (256 GB) as default**: Excluded because with `--outSAMtype None`, 128 GB is sufficient. The 256 GB sizing was based on producing sorted BAMs, which is unnecessary.
- **Performance plan's $600 cost estimate**: Excluded as unrealistically optimistic — assumed multi-sample batching at scale and underestimated EBS costs.
- **Maintainability plan's 30-day FASTQ retention**: Excluded — immediate cleanup with 7-day lifecycle backup is more cost-effective and the security plan correctly identified this.
