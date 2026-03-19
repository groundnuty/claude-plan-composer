# Merged Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

---

## Dimension-by-Dimension Analysis

### D1: Infrastructure Design

| Aspect | critical-review | maintainability | performance | security |
|---|---|---|---|---|
| Orchestration | SQS + EC2 ASG | AWS Batch + Step Functions | AWS Batch + Step Functions | SQS + EC2 ASG |
| Worker instance | r7a.2xlarge (64 GB) | r6i.4xlarge (128 GB) | r6i.4xlarge (128 GB) | r7a.2xlarge (64 GB) |
| Index distribution | NFS (c6in.xlarge) | Custom AMI with EBS snapshot | Custom AMI (recommended) | NFS (c6in.xlarge, checksum-verified) |
| State tracking | DynamoDB | DynamoDB | DynamoDB | DynamoDB |
| Validation | Grounded in published experiments (Kica et al.) | Theoretical sizing | Theoretical with benchmark plan | Grounded in published experiments |

**Disagreements:**

- **SQS+ASG vs AWS Batch+Step Functions**: GENUINE TRADE-OFF. SQS+ASG is simpler, proven at this exact scale by published experiments, and cheaper. Batch+Step Functions provides managed retry, job dependencies, and auto-scaling to zero. For this embarrassingly parallel workload with a simple fan-out pattern, the SQS model is sufficient and validated. Step Functions adds value for the DESeq2 synchronization barrier but can be replaced by a DynamoDB atomic counter + Lambda trigger.
- **r7a.2xlarge (64 GB) vs r6i.4xlarge (128 GB)**: ARBITRARY DIVERGENCE. The published experiments demonstrate r7a.2xlarge is sufficient and optimal. Using `--outSAMtype None` keeps peak memory well under 64 GB. The r6i.4xlarge wastes ~60% of RAM and doubles per-instance cost.
- **NFS vs AMI-baked index**: GENUINE TRADE-OFF. NFS is proven at scale ($6 total, 14 min for 50 workers). AMI eliminates network dependency but bloats AMI size and complicates updates. NFS with checksum verification (from security plan) is the stronger choice.

**Winner: critical-review + security hybrid.** SQS+ASG is validated by published experimental data at exactly this scale; security plan adds essential hardening (IMDSv2, private subnets, VPC endpoints).

### D2: Cost Analysis

| Aspect | critical-review | maintainability | performance | security |
|---|---|---|---|---|
| Total estimate | $443–560 | ~$2,200 | ~$1,254 | $389–500 |
| Grounding | Published experimental data | Theoretical | Theoretical (better Spot pricing) | Published data + security overhead |
| Hidden costs identified | NAT gateway ($765 if misconfigured) | None | Service limit increases needed | VPC endpoint costs (~$4), KMS (~$1) |
| Cost per sample | ~$0.06–0.08 | ~$0.30 | ~$0.17 | ~$0.054–0.069 |

**Disagreements:**

- **$490 vs $2,200**: The 4× cost gap is driven by instance oversizing (r6i.4xlarge vs r7a.2xlarge) and separating download onto dedicated instances. The maintainability plan's cost is inflated by using 128 GB instances for a workload that peaks at ~50 GB RAM.
- **NAT gateway warning**: COMPLEMENTARY. Only critical-review identifies this — a real risk that could nearly double costs.

**Winner: critical-review.** Validated by the published $477 figure from Kica et al. (ICCS 2025). The security plan's $12 security overhead is negligible and worth including.

### D3: Data Management

| Aspect | critical-review | maintainability | performance | security |
|---|---|---|---|---|
| Disk overflow handling | Double-queue for large files + immediate compression | Not addressed | Combined download+align considered | EBS size limit + CloudWatch alarm |
| FASTQ persistence | Never uploaded to S3 (local only) | Uploaded to S3 as intermediate | Uploaded to S3 as intermediate | Never uploaded to S3 (local only) |
| Storage lifecycle | Detailed per-sample timeline | S3 lifecycle rules (7-day) | S3 lifecycle + immediate FASTQ deletion | Encrypted EBS, mandatory local cleanup |
| Strandedness | Auto-detection heuristic proposed | Not addressed | Not addressed | Not addressed |

**Disagreements:**

- **FASTQ to S3 or not**: GENUINE TRADE-OFF. Uploading FASTQs to S3 enables separated download/align retry but costs ~$390/month for 17 TB and adds ~40 TB of S3 transfer. Keeping FASTQs local (critical-review/security) eliminates this cost and latency but means a failed alignment requires re-downloading the SRA file. Given that download+alignment run sequentially on the same worker, local-only is more efficient.
- **Disk overflow**: COMPLEMENTARY. The double-queue pattern (critical-review) handles the 3% of files that could overflow 550 GB EBS. Security plan's CloudWatch alarm is a complementary detection mechanism.

**Winner: critical-review.** Most thorough analysis of disk lifecycle, overflow risks, and the FASTQ expansion problem. Security plan's encryption and cleanup verification add essential controls.

### D4: Containerization and Reproducibility

| Aspect | critical-review | maintainability | performance | security |
|---|---|---|---|---|
| Packaging | Custom AMI only | 3 Docker containers in ECR | 3 Docker containers in ECR | Custom AMI with SHA-256 verified tools |
| Interface contracts | Shell scripts | Env-var interface per container | Bash scripts | Shell scripts with input validation |
| Version pinning | Mentioned | Dockerfile pins | Mentioned | SHA-256 verified binaries |
| Local testability | Not addressed | `docker run` with mocked services | Not addressed | LocalStack/DynamoDB Local testing |

**Disagreements:**

- **Containers vs AMI-only**: COMPLEMENTARY. Containers provide reproducibility, local testability, and portability. The AMI provides fast launch and pre-baked tools. The best approach uses containers for the pipeline logic AND a custom AMI as the Batch/ASG compute environment with container runtime pre-installed.
- **SHA-256 verification**: COMPLEMENTARY. Security plan's supply chain verification should be applied regardless of packaging approach.

**Winner: maintainability.** Docker containers with explicit interface contracts are essential for reproducibility and testability. Security plan's SHA-256 verification of tool binaries should be incorporated into the container build process.

### D5: Migration Sequencing

| Aspect | critical-review | maintainability | performance | security |
|---|---|---|---|---|
| Timeline | 13 days | 7 weeks | Not specified (5 test phases) | 6 test phases |
| Testing phases | 4 (1 → 50 → 725 → 7250) | 4 (unit → 10 → 400 → full) | 5 (1 → 10 → 50 → 300 → full) | 6 (unit → security → 5 → 100 → 500 → full) |
| Benchmarking | Not explicit | GTEx validation | Missing benchmarks catalogue | Security-specific tests |
| Rollback plan | Explicit (re-enqueue unprocessed) | Step Functions re-entry | Not explicit | Terraform teardown |

**Disagreements:**

- **13 days vs 7 weeks**: GENUINE TRADE-OFF. 13 days assumes experienced team with scripts ready. 7 weeks includes container development and extensive testing. A realistic timeline with containers is ~3 weeks.
- **Benchmark catalogue**: COMPLEMENTARY. Performance plan's missing-benchmarks list (Section 13.2) is uniquely valuable and should be incorporated.

**Winner: performance + security hybrid.** Performance plan's missing-benchmarks catalogue and scaling curve analysis are the most actionable. Security plan's security-specific tests are essential. Critical-review's 4-phase progression (1 → 50 → 725 → 7250) is the right scaling ladder.

---

## Unique Insights by Plan

### critical-review (unique insights included)
- **HPC scripts implement a different pipeline** (STARsolo + Salmon, not bulk RNA-seq GeneCounts + DESeq2): [Source: critical-review] — CRITICAL, included as Section 3.1
- **BioProject deduplication** to avoid batch effects: [Source: critical-review] — included in Section 9
- **Double-queue architecture** for large files: [Source: critical-review] — included in Section 5.3
- **`--outSAMtype None`** recommendation to eliminate OOM failures: [Source: critical-review] — included in Section 7.2
- **Strandedness auto-detection** heuristic: [Source: critical-review] — included in Section 7.3
- **GTF annotation version mismatch** risk: [Source: critical-review] — included in Section 8

### maintainability (unique insights included)
- **Container interface contracts** via environment variables: [Source: maintainability] — included in Section 6
- **Circuit breaker** (>30% tissue failure rate pauses pipeline): [Source: maintainability] — included in Section 10.3
- **S3 path decoupling** via DynamoDB records: [Source: maintainability] — included in Section 6.3
- **Nextflow/Snakemake consideration**: Excluded — adds a dependency layer without clear benefit for this specific pipeline

### performance (unique insights included)
- **Missing benchmarks catalogue**: [Source: performance] — included in Section 14.3
- **Combined download+align architecture** analysis: [Source: performance] — included in Section 5.5
- **EC2 Spot vCPU service limit** as critical blocker: [Source: performance] — included in Section 12.1
- **NAT gateway single-flow throughput** ceiling: [Source: performance] — included in Section 12.2
- **Throughput scaling curve** (50/100/200/400 concurrent): [Source: performance] — included in Section 14.2
- **c6i.large vs c6i.xlarge for download**: Excluded — download runs on the same r7a.2xlarge worker, not on separate instances

### security (unique insights included)
- **IMDSv2 enforcement** with hop_limit=1: [Source: security] — included in Section 11.1
- **NFS mount options** (ro,nosuid,nodev,noexec): [Source: security] — included in Section 8.2
- **SRA ID input sanitization** regex: [Source: security] — included in Section 10.1
- **Terraform state security**: [Source: security] — included in Section 11.5
- **CloudTrail integrity validation** with SHA-256 digest chain: [Source: security] — included in Section 11.4
- **Threat model and attack surface catalogue**: [Source: security] — included in Section 18
- **Scratch disk cleanup alarm** (data leak detection): [Source: security] — included in Section 15

---

## 1. Executive Summary

This pipeline processes ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three stages: download/FASTQ conversion (SRA Toolkit), splice-aware alignment with gene counting (STAR `--quantMode GeneCounts`), and per-tissue count normalization (DESeq2). The architecture uses EC2 Spot instances (r7a.2xlarge) pulling work items from an SQS queue, the 29.5 GiB STAR genome index served via NFS from a dedicated instance, job state tracked in DynamoDB, and final results stored in S3.

**This architecture is grounded in published experimental data** from Kica et al. (IEEE CLUSTER 2024, ICCS 2025, CCGrid 2025), who ran exactly this pipeline at full scale on AWS and documented costs, instance types, failure modes, and optimizations. [Source: critical-review]

**Critical prerequisite**: The HPC reference scripts do NOT implement the specified pipeline. The `star.slurm` script uses STARsolo single-cell mode (`--soloType CB_UMI_Simple`), not `--quantMode GeneCounts`. The DESeq2 R script reads Salmon `quant.sf` via tximport, not STAR's `ReadsPerGene.out.tab`. The SRA script uses the deprecated `fastq-dump`, not `fasterq-dump`. New wrapper scripts must be written. [Source: critical-review]

**Key design choices:**

- **r7a.2xlarge Spot instances** (8 vCPU / 64 GB RAM) — optimal cost/performance per published benchmarks
- **Ensembl GRCh38 Release 111** reference genome with ~29.5 GB STAR index, served read-only over NFS with SHA-256 checksum verification
- **`--outSAMtype None`** — eliminates BAM output, preventing 1% OOM failures and saving disk/time
- **Early stopping** terminates STAR when mapping rate < 30% after 10% of reads processed, saving ~20–25% of compute
- **SQS + DynamoDB** for queue-based orchestration with idempotent retry and Spot interruption recovery
- **Docker containers** for each pipeline stage, stored in ECR, with explicit interface contracts
- **All data encrypted** at rest (EBS, S3, DynamoDB, SQS via KMS) and in transit (TLS, VPC endpoints)
- **IMDSv2 required**, private subnets only, least-privilege IAM
- **Estimated total cost**: ~$440–$500 for the full dataset (~$0.06–0.07/sample)

### Top-5 Risks Requiring Resolution Before Provisioning

1. **HPC scripts implement a different pipeline.** New wrapper scripts must be written for bulk RNA-seq. [Source: critical-review]
2. **FASTQ expansion can exhaust local disk.** A 30 GB SRA file could expand to 510 GB. The double-queue pattern handles this. [Source: critical-review]
3. **EC2 Spot vCPU service limit.** Default limits (~640 for r-family) block scaling to 50 instances. Must request increase days in advance. [Source: performance]
4. **DESeq2 normalization is a synchronization barrier.** All samples per tissue must complete stages 1–2 before normalization begins. [Source: critical-review]
5. **SRA metadata false positives waste compute.** ~5–15% of selected IDs will fail during alignment. Over-sample by 2× to compensate. [Source: critical-review]

---

## 2. Target Dataset and Tissue Types

**20 tissue types** (from `tissues_list.txt`):

| # | Tissue | # | Tissue |
|---|--------|---|--------|
| 1 | adipose tissue | 11 | lymphocytes |
| 2 | breast cells | 12 | lymphoid tissue |
| 3 | endometrium | 13 | nervous cells |
| 4 | endothelium | 14 | neutrophiles |
| 5 | epithelium | 15 | ovarian cells |
| 6 | fibrocytes | 16 | prostate tissue |
| 7 | heart muscle | 17 | retina |
| 8 | intestine | 18 | smooth muscle |
| 9 | kidney cells | 19 | thyroid cells |
| 10 | liver tissues | 20 | urinary bladder |

**Input**: Up to 400 SRA files sampled per tissue type; 100–200 high-quality files retained per tissue after quality filtering. Total: ~7,250 files, ~17 TB compressed. NCBI SRA data is hosted on AWS in us-east-1, eliminating cross-region egress charges.

**Selection criteria**: Human origin, Illumina platform, paired-end reads, compressed file size 200 MB–30 GB.

**Data classification**: NCBI SRA data is publicly released with donor consent. No PII in the pipeline. Intermediate FASTQ files contain human RNA sequences but are ephemeral (deleted immediately after alignment) and encrypted at rest on EBS. Output normalized matrices are tissue-level aggregates appropriate for open sharing. [Source: security]

---

## 3. Pipeline Overview

### 3.1 Corrected Pipeline vs. HPC Scripts

The pipeline processes each sample through three sequential stages. **Critical**: the existing HPC scripts implement a different workflow and cannot be used as-is: [Source: critical-review]

| Component | HPC Script (incorrect for this task) | Correct Implementation |
|---|---|---|
| SRA download | `fastq-dump --split-files` (deprecated, single-threaded) | `prefetch` + `fasterq-dump --split-files --threads 8` |
| STAR mode | `--soloType CB_UMI_Simple` (single-cell STARsolo) | `--quantMode GeneCounts` (bulk RNA-seq) |
| STAR output | BAM + solo features | `--outSAMtype None` + ReadsPerGene.out.tab |
| DESeq2 input | `tximport` reading Salmon `quant.sf` | `DESeqDataSetFromMatrix` reading STAR count tables |
| DESeq2 design | `design = ~ condition` (differential expression) | `design = ~ 1` (intercept-only normalization) |

### 3.2 Pipeline Flow

```
NCBI SRA (public S3, us-east-1)
        |
        v  Stage 1: Download & Convert
   prefetch  ->  {sra_id}.sra
   fasterq-dump  ->  {sra_id}_1.fastq + {sra_id}_2.fastq
        |
        v  Stage 2: Alignment + Quality Check
   STAR 2.7.10b (--quantMode GeneCounts, --runThreadN 8)
   +-- Log.progress.out  -->  early stopping monitor (<30% mapping after 10% reads)
   +-- {sra_id}_ReadsPerGene.out.tab  ->  uploaded to S3 if mapping rate >= 30%
   +-- {sra_id}_Log.final.out         ->  always uploaded to S3
        |
        v  Stage 3: Per-Tissue Normalization (batch)
   DESeq2 (R): collect all ReadsPerGene.out.tab for tissue
   estimateSizeFactors() -> counts(dds, normalized=TRUE)
   -> normalized_counts_{tissue}.tsv  ->  uploaded to S3
```

Stages 1 and 2 run per-sample on worker instances. Stage 3 runs once per tissue after sufficient successful samples (>=100) have been collected.

---

## 4. Architecture

### 4.1 Architecture Diagram

```
NCBI SRA (public S3, us-east-1)
         |  (no egress cost -- same region, via S3 VPC Endpoint)
         v
+------------------------------------------------------------------+
|                      us-east-1 VPC (Private)                      |
|                                                                   |
|  +----------+    SRA IDs    +------------------------------+     |
|  | SRA ID   |------------->|  SQS Standard Queue           |     |
|  | Loader   |              |  (SSE-KMS, VPC endpoint)      |     |
|  |(t3.micro)|              +------------+-------------------+     |
|  +----------+                          | poll                    |
|                                        v                         |
|  +------------------------------------------------------------+  |
|  |    EC2 AutoScaling Group (Spot r7a.2xlarge, private subnet) |  |
|  |  +----------+  +----------+  ...   +----------+            |  |
|  |  | Worker 1 |  | Worker 2 |        | Worker N |            |  |
|  |  | 550GB EBS|  | 550GB EBS|        | 550GB EBS|            |  |
|  |  | IMDSv2   |  | IMDSv2   |        | IMDSv2   |            |  |
|  |  +----+-----+  +----+-----+        +----+-----+            |  |
|  +-------+------+------+---+-----------+---+-------------------+  |
|          |   NFS (port 2049, SG-restricted) |                    |
|          +-----------v----------------------+                    |
|                 +-------------+                                  |
|                 | NFS Server  | (c6in.xlarge, on-demand)         |
|                 | STAR index  | (29.5 GB, read-only, checksummed)|
|                 +-------------+                                  |
|                                                                  |
|  +-------------+  +-----------+  +--------------+               |
|  |     S3      |  | DynamoDB  |  | CloudWatch   |               |
|  | (private,   |  |(encrypted,|  | Logs+Metrics |               |
|  | encrypted,  |  | VPC endpt)|  | + CloudTrail |               |
|  | VPC endpt)  |  +-----------+  +--------------+               |
|  +-------------+                                                 |
+------------------------------------------------------------------+
         |  NAT Gateway (outbound only -- NCBI API metadata calls)
         v
    Internet
```

### 4.2 AWS Services Used

| Service | Role | Security Control |
|---|---|---|
| **EC2 Spot** (r7a.2xlarge) | Worker nodes: download, convert, align | IMDSv2, private subnet, encrypted EBS, least-privilege IAM |
| **EC2 AutoScaling Group** | Scale workers 0–100 based on queue depth | Launch template enforces security settings |
| **SQS Standard Queue** | Distributes SRA IDs to workers | SSE-KMS encryption, VPC endpoint, restricted IAM |
| **SQS Dead-Letter Queue** | Captures messages after 3 failed attempts | Same encryption; CloudWatch alarm on depth > 0 |
| **S3** | Reference data, results, logs | Block Public Access, SSE-KMS, bucket policies, versioning |
| **EBS GP3** | Worker local scratch (550 GB) | Encrypted with AWS-managed KMS key |
| **EC2 NFS Server** (c6in.xlarge) | Serves STAR index read-only | Private subnet, SG-restricted port 2049, checksum-verified |
| **DynamoDB** | Per-sample processing state | Encryption at rest, PITR enabled, VPC endpoint |
| **ECR** | Docker image registry for pipeline containers | Private, immutable tags |
| **CloudWatch** | Metrics, logs, alarms, dashboard | Log group encryption, retention policies |
| **CloudTrail** | API-level audit trail | Integrity validation, S3 log bucket with object lock |

### 4.3 Why This Architecture (and What Was Rejected)

| Decision | Chosen | Rejected Alternative | Rationale |
|---|---|---|---|
| Orchestration | EC2 Spot + SQS + ASG | AWS Batch + Step Functions | SQS-based pull model is simpler and proven at this exact scale (Kica et al.). Batch adds scheduling layer but SQS is sufficient for embarrassingly parallel work. Batch+Step Functions estimated ~$2,200 (maintainability plan) vs ~$490 (validated). |
| Compute | r7a.2xlarge (64 GB, 8 vCPU) | r6i.4xlarge (128 GB, 16 vCPU) | r7a.2xlarge won benchmarks on both speed and cost. With `--outSAMtype None`, peak RAM is ~50 GB. 128 GB wastes ~60% of RAM, doubling per-instance cost. |
| Index dist. | NFS (c6in.xlarge) | EFS, AMI-baked, FSx for Lustre | NFS serves 29.5 GiB to 50 workers in ~14 min at ~$6 total. EFS costs more with variable latency. AMI bloats to ~30 GiB, slowing launches. FSx is overkill ($0.14/GB-month). |
| Queue | SQS | Step Functions, Airflow | SQS is stateless, scales to millions, costs effectively nothing. |
| State | DynamoDB | RDS, S3 markers | DynamoDB is serverless, handles high write throughput. S3 markers have eventual consistency issues. |
| Storage | EBS gp3 (550 GiB) | Instance store, EBS io2 | gp3 at 500 MiB/s sufficient. Instance store data loss indistinguishable from Spot termination. |
| Packaging | Docker containers + Custom AMI | AMI-only or containers-only | Containers provide reproducibility and local testability; AMI provides fast launch with pre-installed container runtime. |

---

## 5. Resource Management

### 5.1 Instance Sizing

| Component | Instance | vCPU | RAM | Storage | Count | Purchasing | Rationale |
|---|---|---|---|---|---|---|---|
| Worker | r7a.2xlarge | 8 | 64 GiB | 550 GB EBS gp3 | 50 (target) | Spot | Optimal cost/perf per Kica et al. benchmarks |
| NFS server | c6in.xlarge | 4 | 8 GiB | 50 GB EBS | 1 | On-demand | 25 Gbps network, serves 29.5 GiB index |
| DESeq2 runner | r7a.2xlarge | 8 | 64 GiB | 100 GB EBS | 1 | On-demand | Runs 20 normalization jobs |

**Mixed-instances policy**: ASG configured with priority ordering r7a.2xlarge > r7i.2xlarge > r6a.2xlarge to handle Spot capacity fluctuations. [Source: critical-review]

### 5.2 EBS Configuration

| Parameter | Value | Rationale |
|---|---|---|
| Volume type | gp3 | Baseline 3000 IOPS, 125 MiB/s; provisioned to 500 MiB/s |
| Size | 550 GiB | Fits 97% of samples. 3% large files need separate handling. |
| Throughput | 500 MiB/s | STAR and fasterq-dump are throughput-sensitive |
| IOPS | 3000 | Sufficient; STAR is sequential-read dominant |
| Encryption | AES-256 (AWS-managed CMK) | Encrypts all scratch data at rest; negligible perf impact with AES-NI |

### 5.3 Storage Lifecycle (Per-Sample on Worker)

```
Per-sample disk usage timeline on a 550 GB EBS volume:

Time     Event                           Disk used
------   -----------------------------   ---------
t=0      prefetch downloads SRA file     +2.5 GB (median)
t+2m     fasterq-dump starts             +2.5 GB (temp) + 18.75 GB (FASTQ output)
t+5m     fasterq-dump completes          ~21.25 GB (SRA + FASTQ)
t+5m     Delete SRA file                 ~18.75 GB (FASTQ only)
t+6m     pigz compresses FASTQ           ~3.75 GB (compressed FASTQ)
t+7m     STAR starts                     ~3.75 GB + index in RAM (not disk)
t+15m    STAR completes                  ~3.75 GB + 0.01 GB (ReadsPerGene)
t+15m    Upload ReadsPerGene to S3       ~3.75 GB
t+16m    Delete all local files          0 GB
```

**Disk overflow mitigation for large files (>10 GB SRA)**: Implement the double-queue pattern — route files >10 GB to a separate SQS queue whose workers have 1.5 TB EBS volumes. This is the architecture proposed as future work in Kica et al. (ICCS 2025). [Source: critical-review]

### 5.4 S3 Bucket Structure

```
s3://atlas-reference/               (private, versioned, SSE-KMS, object lock)
    genome/
        Homo_sapiens.GRCh38.dna.toplevel.fa
        Homo_sapiens.GRCh38.111.gtf
        SHA256SUMS
    star-index-grch38-r111/
        <index files>
        SHA256SUMS

s3://atlas-results/                 (private, versioned, SSE-KMS)
    counts/{tissue}/{sra_id}_ReadsPerGene.out.tab
    normalized/{tissue}/normalized_counts.tsv

s3://atlas-logs/                    (private, SSE-KMS, lifecycle: expire 90 days)
    {sra_id}/
        Log.final.out
        pipeline.log
    pipeline_summary.tsv

s3://atlas-audit-logs/              (private, SSE-KMS, object lock, MFA delete)
    CloudTrail/
    VPCFlowLogs/
```

All S3 buckets enforce: Block Public Access (all 4 settings), `aws:SecureTransport: true` condition, access restricted to specific IAM roles. [Source: security]

### 5.5 Combined vs. Separated Download+Alignment

The maintainability and performance plans separate download and alignment onto different instance types. Analysis: [Source: performance]

| Approach | Pros | Cons |
|---|---|---|
| Combined (same worker) | Eliminates ~40 TB S3 FASTQ round-trip; no separate instance cost for download; proven architecture | Expensive r7a.2xlarge idles during download phase |
| Separated | Right-sized instances per stage; cleaner retry | 40 TB S3 transfer; ~$390/month FASTQ storage; doubles instance management |

**Decision**: Combined architecture (download + alignment on same r7a.2xlarge worker). The idle cost during download (~$0.30/h × 5 min average = $0.025/sample) is far less than the S3 transfer and storage costs of separation. This is the architecture validated by published experiments.

---

## 6. Containerization and Reproducibility

### 6.1 Container Images (Amazon ECR) [Source: maintainability]

Three Docker images, one per pipeline stage:

**`sra-downloader`**
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y pigz awscli python3
# SRA Toolkit 3.0.x - SHA-256 verified
COPY --from=builder /opt/sra-toolkit /opt/sra-toolkit
COPY scripts/download_and_convert.sh /opt/
COPY scripts/validate_fastq.py /opt/
ENTRYPOINT ["/opt/download_and_convert.sh"]
```

**`star-aligner`**
```dockerfile
FROM ubuntu:22.04
# STAR 2.7.10b - compiled from source, SHA-256 verified against GitHub release
COPY --from=builder /opt/STAR /opt/STAR
COPY scripts/run_star_alignment.sh /opt/
COPY scripts/early_stop_monitor.sh /opt/
COPY scripts/parse_star_log.py /opt/
ENTRYPOINT ["/opt/run_star_alignment.sh"]
```

**`deseq2-normalizer`**
```dockerfile
FROM rocker/r-ver:4.3
RUN R -e "BiocManager::install('DESeq2', version='3.18')"
RUN apt-get update && apt-get install -y awscli
COPY scripts/normalize_tissue.R /opt/
COPY scripts/outlier_detection.R /opt/
ENTRYPOINT ["Rscript", "/opt/normalize_tissue.R"]
```

All tool binaries SHA-256 verified against published checksums from official sources. No floating version references. [Source: security]

### 6.2 Interface Contracts [Source: maintainability]

Each container accepts parameters via environment variables:

| Container | Required Env Vars |
|---|---|
| `sra-downloader` | `SRA_ID`, `TISSUE`, `SCRATCH_DIR`, `DYNAMODB_TABLE` |
| `star-aligner` | `SRA_ID`, `TISSUE`, `SCRATCH_DIR`, `S3_OUTPUT_PREFIX`, `STAR_INDEX_PATH`, `DYNAMODB_TABLE`, `MIN_MAPPING_RATE` |
| `deseq2-normalizer` | `TISSUE`, `S3_COUNTS_PREFIX`, `S3_OUTPUT_PREFIX`, `DYNAMODB_TABLE`, `MIN_SAMPLES` |

Containers are testable locally with `docker run -e SRA_ID=SRR13696760 -e TISSUE=liver ...` using LocalStack for S3/DynamoDB mocking.

### 6.3 Coupling Management [Source: maintainability]

- **Gene count file format**: STAR's `ReadsPerGene.out.tab` format is the interface contract between alignment and normalization. Pin STAR version in Docker image. Add schema validation in the normalizer.
- **DynamoDB schema**: Define schema and status enum in a shared `schema.json` copied into all containers at build time. CI check verifies all containers agree.
- **S3 paths**: Each phase writes output path to DynamoDB; next phase reads from DynamoDB rather than relying on path conventions.

### 6.4 Custom AMI Contents

The worker AMI (Amazon Linux 2023) provides the compute environment:
- Docker runtime (for running pipeline containers)
- NFS client (`nfs-utils`)
- AWS CLI v2
- CloudWatch Agent
- Pipeline orchestration scripts (`worker_init.sh`, `process_sample.sh`)
- CIS Amazon Linux 2023 Benchmark Level 1 hardening [Source: security]
- AMI not shared publicly; restricted to atlas AWS account

---

## 7. Detailed Stage Implementations

### 7.1 Stage 1: Download and FASTQ Conversion

```bash
#!/bin/bash
set -euo pipefail
SRA_ID="$1"  # validated against ^[A-Z]{3}[0-9]{6,10}$ before reaching here
SCRATCH="/mnt/scratch/${SRA_ID}"
mkdir -p "${SCRATCH}"

# Download compressed SRA file (NCBI S3 bucket, us-east-1)
prefetch --output-directory "${SCRATCH}" \
         --max-size 35g \
         --progress \
         "${SRA_ID}"

# Convert to paired FASTQ (multi-threaded, NOT deprecated fastq-dump)
fasterq-dump \
    --outdir "${SCRATCH}" \
    --temp "${SCRATCH}/tmp" \
    --threads 8 \
    --split-files \
    --skip-technical \
    "${SCRATCH}/${SRA_ID}/${SRA_ID}.sra"

# Compress FASTQ files (STAR can read gzipped input)
pigz -p 4 "${SCRATCH}/${SRA_ID}_1.fastq" "${SCRATCH}/${SRA_ID}_2.fastq"

# Validate FASTQ: line count divisible by 4, R1/R2 read count match
python3 /opt/validate_fastq.py "${SCRATCH}/${SRA_ID}_1.fastq.gz" "${SCRATCH}/${SRA_ID}_2.fastq.gz"

# Remove .sra file immediately to free EBS space before alignment
rm -rf "${SCRATCH}/${SRA_ID}/"
```

**Failure handling**: Non-zero exit from `prefetch` or `fasterq-dump` -> retry via SQS visibility timeout (up to 3 attempts; then DLQ). Truncated FASTQ (validation failure) -> mark `status=conversion_error`, no retry (corrupt input won't self-heal). [Source: critical-review]

### 7.2 Stage 2: STAR Alignment with Early Stopping

```bash
#!/bin/bash
set -euo pipefail
SRA_ID="$1"
TISSUE="$2"
SCRATCH="/mnt/scratch/${SRA_ID}"
INDEX="/mnt/star-index"
OUT_DIR="${SCRATCH}/star_out"
mkdir -p "${OUT_DIR}"

# STAR alignment with gene counting (NOT STARsolo from HPC scripts)
STAR \
    --runThreadN 8 \
    --genomeDir "${INDEX}" \
    --readFilesIn "${SCRATCH}/${SRA_ID}_1.fastq.gz" "${SCRATCH}/${SRA_ID}_2.fastq.gz" \
    --readFilesCommand zcat \
    --quantMode GeneCounts \
    --outSAMtype None \
    --outFileNamePrefix "${OUT_DIR}/${SRA_ID}_" \
    --outTmpDir "${SCRATCH}/star_tmp" &

STAR_PID=$!

# Early stopping monitor (saves ~20-25% of STAR compute time)
EARLY_STOP_TRIGGERED=false
while kill -0 "$STAR_PID" 2>/dev/null; do
    sleep 30
    if [ -f "${OUT_DIR}/${SRA_ID}_Log.progress.out" ]; then
        PCTS_DONE=$(tail -1 "${OUT_DIR}/${SRA_ID}_Log.progress.out" | \
                    awk '{print $1}' | tr -d '%' || echo "")
        MAP_RATE=$(tail -1 "${OUT_DIR}/${SRA_ID}_Log.progress.out" | \
                   awk '{print $NF}' | tr -d '%' || echo "")
        if [ -n "$PCTS_DONE" ] && [ -n "$MAP_RATE" ]; then
            if (( $(echo "$PCTS_DONE >= 10" | bc -l) )); then
                if (( $(echo "$MAP_RATE < 30" | bc -l) )); then
                    echo "Early stopping: ${SRA_ID} at ${MAP_RATE}% mapping rate"
                    kill "$STAR_PID" || true
                    EARLY_STOP_TRIGGERED=true
                    break
                fi
            fi
        fi
    fi
done

wait "$STAR_PID" || true

if [ "$EARLY_STOP_TRIGGERED" = "true" ]; then
    record_dynamo_status "$SRA_ID" "low_quality" "$MAP_RATE"
else
    FINAL_MAP=$(grep "Uniquely mapped reads %" "${OUT_DIR}/${SRA_ID}_Log.final.out" | \
                awk '{print $NF}' | tr -d '%')
    if (( $(echo "$FINAL_MAP >= 30" | bc -l) )); then
        aws s3 cp "${OUT_DIR}/${SRA_ID}_ReadsPerGene.out.tab" \
            "s3://atlas-results/counts/${TISSUE}/${SRA_ID}_ReadsPerGene.out.tab" \
            --sse aws:kms
        record_dynamo_status "$SRA_ID" "success" "$FINAL_MAP"
    else
        record_dynamo_status "$SRA_ID" "low_quality" "$FINAL_MAP"
    fi
    aws s3 cp "${OUT_DIR}/${SRA_ID}_Log.final.out" \
        "s3://atlas-logs/${SRA_ID}/Log.final.out" \
        --sse aws:kms
fi

# Mandatory cleanup -- scrubs human genomic data from ephemeral EBS
rm -rf "${SCRATCH}/"
```

**Key differences from HPC scripts** [Source: critical-review]:
- Uses `--quantMode GeneCounts` instead of `--soloType CB_UMI_Simple`
- Uses `--readFilesCommand zcat` to read compressed FASTQ
- Uses `--outSAMtype None` instead of `BAM SortedByCoordinate` — eliminates BAM sort RAM spikes (source of 1% OOM failures), saves disk space, and speeds up alignment
- No `--limitBAMsortRAM` needed since BAM output is disabled

**STAR shared memory optimization**: `--genomeLoad LoadAndKeep` loads the index into POSIX shared memory on first invocation. Subsequent invocations on the same instance reuse it without re-reading from NFS. Critical for the worker-loop model. [Source: critical-review]

### 7.3 Stage 3: DESeq2 Normalization

```r
library(DESeq2)

tissue <- Sys.getenv("TISSUE_NAME")
counts_dir <- Sys.getenv("COUNTS_DIR")

count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab$",
                          full.names = TRUE, recursive = TRUE)
sample_ids <- sub("_ReadsPerGene.out.tab", "", basename(count_files))

# STAR ReadsPerGene.out.tab has 4 columns:
# gene_id, unstranded_count, sense_count, antisense_count
# Auto-detect strandedness per sample [Source: critical-review]
detect_strand_column <- function(filepath) {
    d <- read.table(filepath, header = FALSE, sep = "\t", skip = 4)
    total_unstranded <- sum(d[, 2])
    total_sense <- sum(d[, 3])
    total_antisense <- sum(d[, 4])
    if (total_sense > 0.8 * total_unstranded) return(3)      # sense-stranded
    if (total_antisense > 0.8 * total_unstranded) return(4)   # antisense-stranded
    return(2)  # unstranded
}

read_star_counts <- function(filepath) {
    col <- detect_strand_column(filepath)
    d <- read.table(filepath, header = FALSE, sep = "\t", skip = 4)
    setNames(d[, c(1, col)], c("gene_id", "count"))
}

count_list <- lapply(count_files, read_star_counts)
names(count_list) <- sample_ids
count_matrix <- Reduce(function(a, b) merge(a, b, by = "gene_id", all = TRUE), count_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix <- count_matrix[, -1]
count_matrix[is.na(count_matrix)] <- 0

col_data <- data.frame(
    sample = sample_ids,
    tissue = rep(tissue, length(sample_ids)),
    row.names = sample_ids
)

# Size-factor normalization only (intercept-only design -- no differential expression)
dds <- DESeqDataSetFromMatrix(countData = as.matrix(count_matrix),
                               colData = col_data,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

out_file <- paste0("normalized_counts_", tissue, ".tsv")
write.table(normalized_counts, file = out_file,
            sep = "\t", quote = FALSE, col.names = NA)
```

**Key differences from HPC script** [Source: critical-review]:
- Uses `DESeqDataSetFromMatrix` instead of `DESeqDataSetFromTximport` (reads STAR counts, not Salmon quant.sf)
- Uses `design = ~ 1` (intercept-only normalization, not differential expression)
- Includes strandedness auto-detection heuristic

**Resource requirements**: For 400 samples x ~60,000 genes, the count matrix is ~190 MB. A single r7a.2xlarge (64 GiB) is more than sufficient. Runtime: minutes per tissue.

---

## 8. STAR Genome Index: Build and Distribution

### 8.1 Index Generation (One-Time)

```bash
# Run on r6i.8xlarge (256 GB RAM) for index generation
STAR \
    --runMode genomeGenerate \
    --runThreadN 16 \
    --genomeDir /data/star-index-grch38-r111 \
    --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
    --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
    --limitGenomeGenerateRAM 168000000000

# Compute checksums for integrity verification
sha256sum /data/star-index-grch38-r111/* > /data/star-index-grch38-r111/SHA256SUMS

# Upload to S3 with SSE-KMS
aws s3 sync /data/star-index-grch38-r111/ s3://atlas-reference/star-index-grch38-r111/ --sse aws:kms
```

**Critical**: The HPC `star_index.slurm` script does NOT include `--sjdbGTFfile`. Without the GTF at index time, STAR's `--quantMode GeneCounts` requires it at alignment time. Providing it at index time is more efficient. Document the exact annotation version (Ensembl Release 111). [Source: critical-review]

**Integrity chain**: Ensembl FASTA -> verified via published HTTPS checksums -> STAR index built -> SHA-256 checksums computed -> stored in versioned S3 -> served via NFS -> workers verify checksums after mount. [Source: security]

### 8.2 Index Distribution via NFS

**NFS server setup**:
```bash
# On NFS server (c6in.xlarge, private subnet, on-demand)
aws s3 sync s3://atlas-reference/star-index-grch38-r111/ /data/star-index/
cd /data/star-index && sha256sum -c SHA256SUMS

echo "/data/star-index 10.0.1.0/24(ro,sync,no_subtree_check,no_root_squash)" >> /etc/exports
exportfs -a && systemctl enable --now nfs-server
```

**Worker mount**:
```bash
mount -t nfs -o ro,nosuid,nodev,noexec ${NFS_IP}:/data/star-index /mnt/star-index
cd /mnt/star-index && sha256sum -c SHA256SUMS || { echo "Index checksum failure"; exit 1; }
```

NFS mount options `ro,nosuid,nodev,noexec` prevent execution of files from the NFS share and block device/setuid attacks. [Source: security]

**Performance**: A single c6in.xlarge serves 50 workers in ~14 minutes (Kica et al. ICCS 2025). After initial load, STAR's `--genomeLoad LoadAndKeep` keeps the index in shared memory — no further NFS reads needed.

**Single point of failure mitigation**: NFS server runs on-demand (not Spot). Monitor with CloudWatch. If it fails, currently-running STAR processes continue (index in shared memory). New server can be provisioned from S3 in ~15 minutes. [Source: critical-review]

**Cross-AZ transfer cost**: Pin workers and NFS server to the same AZ. Cross-AZ would cost $0.01/GB x 29.5 GiB x 50 workers = ~$14.75. [Source: critical-review]

---

## 9. Quality Filtering

### 9.1 Multi-Stage Filtering Strategy [Source: critical-review + performance]

```
Stage 0: Metadata filtering (before pipeline)
  +-- Organism = Homo sapiens (taxon 9606)
  +-- Platform = Illumina
  +-- Layout = paired-end
  +-- Strategy = RNA-Seq (exclude WGS, WXS, AMPLICON)
  +-- Size: 200 MB - 30 GB
  +-- Max N samples per BioProject per tissue (e.g., 10-20)
  +-- Reject known problematic accessions (if blocklist exists)

Stage 2: Early stopping during STAR alignment
  +-- Monitor Log.progress.out every 30 seconds
  +-- After 10% of reads processed:
  |   +-- If mapping rate < 30%, terminate STAR
  +-- Record mapping rate in DynamoDB regardless

Stage 2b: Post-alignment filtering (before DESeq2)
  +-- Minimum final mapping rate (>= 50% uniquely mapped)
  +-- Minimum uniquely mapped reads (>= 3,000,000)
  +-- Minimum genes with >10 counts (>= 10,000)
  +-- % reads mapped to multiple loci (<= 30%)
  +-- % reads unmapped: too short (<= 30%)
  +-- Strandedness consistency check

Stage 3: Post-normalization outlier detection
  +-- PCA on normalized counts
  +-- Flag samples > 3 SD from tissue centroid
  +-- Require >= 100 samples per tissue after all filtering
  +-- Manual review of flagged samples
```

**BioProject deduplication** [Source: critical-review]: After metadata download, enforce a maximum of N samples per BioProject per tissue (e.g., 10–20). This prevents batch effects from large studies dominating the atlas for a given tissue.

**Note on thresholds**: The 30% early-stopping threshold is validated by published analysis of 1000 `Log.progress.out` files. Post-alignment thresholds (50%, 3M reads, 10K genes) are standard heuristics. Run initial filtering with lenient thresholds, then tighten per-tissue based on observed distributions. [Source: critical-review]

---

## 10. Error Handling

### 10.1 Input Validation [Source: security]

SRA IDs are validated against regex `^[A-Z]{3}[0-9]{6,10}$` before any shell use. All shell variables are double-quoted. All scripts use `set -euo pipefail`.

### 10.2 Failure Taxonomy

| Failure mode | Detection | Impact | Mitigation |
|---|---|---|---|
| `prefetch` download fails | Non-zero exit code | Sample skipped | Retry 3x with exponential backoff. If persistent, DLQ. |
| `fasterq-dump` disk overflow | `ENOSPC` or non-zero exit | Worker disk full | Check available disk before starting. Route files >10 GB to large-file queue. |
| `fasterq-dump` truncated output | Validation check (line count, R1/R2 match) | Silent corruption | Validate output; fail fast on validation failure. No retry (corrupt input). |
| STAR low mapping rate | Early stopping monitor | Wasted compute | Abort after 10% reads if mapping <30%. Mark `low_quality`. |
| STAR hang/crash | Timeout (2 hours) | Worker stuck | `timeout 7200 STAR ...`. Kill and move on. |
| Spot interruption | 2-minute warning via IMDS | In-progress sample lost | SQS message becomes visible again. DynamoDB tracks interruption. |
| NFS server failure | Workers fail to read index | New STAR invocations fail | On-demand instance; CloudWatch monitoring. Rebuild from S3 in ~15 min. |
| S3 upload failure | Non-zero exit from `aws s3 cp` | Results not persisted | Retry 3x. |

### 10.3 Circuit Breaker [Source: maintainability]

If >30% of samples for a tissue fail at any phase, the pipeline pauses processing for that tissue and sends an SNS alert. This prevents wasting compute on systemic issues (e.g., NCBI outage, bad reference index, container misconfiguration).

### 10.4 Dead Letter Queue

Samples failing 3 processing attempts move to DLQ. CloudWatch alarm fires immediately on DLQ depth > 0. DLQ messages inspected to distinguish:
- Transient infrastructure issues (requeue)
- Data quality issues (discard)
- Tool bugs (investigate)

### 10.5 Idempotency

Workers check DynamoDB before processing: if a sample already has `status=success`, delete the SQS message without reprocessing. DynamoDB conditional writes prevent race conditions.

### 10.6 Spot Interruption Handling [Source: security]

Poll `/latest/meta-data/spot/termination-time` every 5 seconds (IMDSv2 session token required). On 2-minute warning:
1. Stop accepting new SQS messages
2. If current job can complete within 90 seconds (based on progress), let it finish
3. Otherwise, mark DynamoDB `status=interrupted`; let SQS visibility timeout expire so another worker picks it up

---

## 11. Security Controls

### 11.1 Instance Security [Source: security]

- **IMDSv2 required**: `http_tokens = "required"`, `http_put_response_hop_limit = 1` — prevents SSRF-based credential theft
- **No public IPs**: Workers in private subnets; outbound via NAT Gateway
- **No SSH**: Use AWS Systems Manager Session Manager for interactive access
- **Encrypted EBS**: All volumes encrypted with AWS-managed KMS key

### 11.2 Network Security

```
VPC: 10.0.0.0/16 (us-east-1)
    Private Subnet: 10.0.1.0/24 (us-east-1a) -- workers + NFS server
    NAT Gateway: outbound internet only (NCBI metadata API, SRA downloads)

VPC Endpoints (Gateway -- no data transfer cost):
    S3 endpoint, DynamoDB endpoint

VPC Endpoints (Interface):
    SQS, CloudWatch Logs, Secrets Manager, STS
```

**Security Groups**:
- Worker SG: No inbound; outbound TCP 2049 to NFS SG + HTTPS 443 to VPC endpoints + NAT Gateway
- NFS SG: Inbound TCP/UDP 2049 from worker SG only; outbound HTTPS 443 to S3 endpoint

### 11.3 IAM Least Privilege [Source: security]

**Worker role** (`atlas-worker-role`):
- `s3:GetObject` on `atlas-reference/*` only
- `s3:PutObject` on `atlas-results/counts/*` and `atlas-logs/*` only
- `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility` on the pipeline queue
- `dynamodb:GetItem`, `dynamodb:PutItem`, `dynamodb:UpdateItem`, `dynamodb:Query` on the state table
- `kms:Decrypt`, `kms:GenerateDataKey` on the atlas KMS key

**Explicitly denied by absence**: `s3:DeleteObject`, `iam:*`, `ec2:*`, `sqs:SendMessage`, `dynamodb:DeleteItem`

### 11.4 Audit Trail [Source: security]

- **CloudTrail**: Management events + S3 data events on all atlas buckets. Integrity validation enabled (SHA-256 digest chain). Logs stored with object lock (governance mode, 90-day retention).
- **VPC Flow Logs**: Enabled on VPC; detect unexpected outbound connections from workers.
- **Per-sample pipeline logs**: CloudWatch Logs with 30-day retention.

### 11.5 Terraform State Security [Source: security]

Remote state stored in encrypted S3 bucket with versioning and MFA delete. DynamoDB locking prevents concurrent applies. `terraform plan` requires human review before `terraform apply`.

---

## 12. Pipeline Orchestration

### 12.1 SRA ID Queue Population

A lightweight coordinator (t3.micro EC2) queries NCBI SRA metadata and populates SQS:

```bash
# Example NCBI Entrez query for one tissue
esearch -db sra -query '"adipose tissue"[tissue] AND "Homo sapiens"[orgn] \
  AND "illumina"[platform] AND "paired"[layout] AND "public"[access]' \
  | efetch -format runinfo > adipose_tissue_metadata.csv

# Filter by size, enforce BioProject cap, sample up to 400
python3 /opt/filter_and_sample.py \
    --input adipose_tissue_metadata.csv \
    --min-size-mb 200 --max-size-mb 30000 \
    --max-per-bioproject 20 \
    --max-samples 400 \
    --output adipose_tissue_selected.csv
```

Each SQS message body:
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "file_size_bytes": 2400000000
}
```

### 12.2 SQS Configuration

| Parameter | Value | Rationale |
|---|---|---|
| Visibility timeout | 45 minutes (default) | Workers extend periodically via `ChangeMessageVisibility` |
| Message retention | 14 days | Maximum; allows reprocessing if pipeline stalls |
| Receive wait time | 20 seconds | Long polling to reduce empty receives |
| Dead-letter queue | After 3 receives | Permanently failed samples go to DLQ |
| Encryption | SSE-KMS | All messages encrypted at rest |

Workers extend the visibility timeout every 30 minutes for long-running files, avoiding both premature re-delivery and excessive default timeout. [Source: critical-review]

### 12.3 Worker Lifecycle

```bash
#!/bin/bash
# worker_init.sh -- runs on EC2 instance launch via user-data

# 1. Mount NFS and verify index integrity
mount -t nfs -o ro,nosuid,nodev,noexec ${NFS_IP}:/data/star-index /mnt/star-index
cd /mnt/star-index && sha256sum -c SHA256SUMS || { echo "Index checksum failure"; exit 1; }

# 2. Load STAR index into shared memory (first invocation)
STAR --genomeLoad LoadAndKeep --genomeDir /mnt/star-index --runMode alignReads \
     --readFilesIn /dev/null --outSAMtype None 2>/dev/null || true

# 3. Enter processing loop
while true; do
  # Check for Spot termination
  if curl -sf -H "X-aws-ec2-metadata-token: $TOKEN" \
     http://169.254.169.254/latest/meta-data/spot/termination-time 2>/dev/null; then
    echo "Spot termination notice received; exiting gracefully"
    break
  fi

  # Poll SQS
  MSG=$(aws sqs receive-message --queue-url "$QUEUE_URL" \
    --max-number-of-messages 1 --wait-time-seconds 20 \
    --message-attribute-names tissue)

  if [ -z "$MSG" ] || [ "$MSG" = "{}" ]; then
    EMPTY_COUNT=$((EMPTY_COUNT + 1))
    if [ "$EMPTY_COUNT" -ge 15 ]; then  # 15 * 20s = 5 min empty
      aws ec2 terminate-instances --instance-ids "$(curl -sf -H "X-aws-ec2-metadata-token: $TOKEN" \
        http://169.254.169.254/latest/meta-data/instance-id)"
      exit 0
    fi
    continue
  fi
  EMPTY_COUNT=0

  SRA_ID=$(echo "$MSG" | jq -r '.Messages[0].Body | fromjson | .sra_id')
  RECEIPT=$(echo "$MSG" | jq -r '.Messages[0].ReceiptHandle')
  TISSUE=$(echo "$MSG" | jq -r '.Messages[0].Body | fromjson | .tissue')

  # Validate SRA ID format
  if ! [[ "$SRA_ID" =~ ^[A-Z]{3}[0-9]{6,10}$ ]]; then
    echo "Invalid SRA ID: $SRA_ID"
    aws sqs delete-message --queue-url "$QUEUE_URL" --receipt-handle "$RECEIPT"
    continue
  fi

  # Idempotency check
  STATUS=$(aws dynamodb get-item --table-name "$DYNAMO_TABLE" \
    --key "{\"sra_id\":{\"S\":\"$SRA_ID\"}}" \
    --projection-expression "status" | jq -r '.Item.status.S // "none"')
  if [ "$STATUS" = "success" ]; then
    aws sqs delete-message --queue-url "$QUEUE_URL" --receipt-handle "$RECEIPT"
    continue
  fi

  # Process sample (download + align)
  process_sample "$SRA_ID" "$TISSUE" "$RECEIPT"

  # Delete message on success
  aws sqs delete-message --queue-url "$QUEUE_URL" --receipt-handle "$RECEIPT"
done
```

### 12.4 DESeq2 Normalization Trigger

A CloudWatch Event Rule or Lambda monitors the DynamoDB GSI on `(tissue, status)`. When a tissue reaches >=100 `status=success` records:
1. Download all `ReadsPerGene.out.tab` files for that tissue from S3
2. Run DESeq2 R script
3. Upload normalized matrix to S3 with SSE-KMS
4. Record normalization status in DynamoDB

Normalization runs incrementally per tissue — it does not wait for all tissues to complete. [Source: security]

### 12.5 AutoScaling Policy

- **Scale-out**: Target 50 instances when `ApproximateNumberOfMessagesVisible` > 50; ASG max=100
- **Scale-in**: Workers self-terminate after 5 minutes of empty SQS polling
- **Mixed instances**: `capacity-optimized` Spot allocation across r7a.2xlarge > r7i.2xlarge > r6a.2xlarge

---

## 13. Monitoring and Observability

### 13.1 CloudWatch Dashboard

| Metric | Source | Alert threshold |
|---|---|---|
| Queue depth (visible + in-flight) | SQS | Stuck at >0 for >4 hours |
| Active instance count | ASG | Drops below 10 during processing |
| DLQ depth | SQS | >0 messages (immediate alert) |
| Samples completed (per tissue) | DynamoDB counter | < expected rate (350/h for 50 instances) |
| Disk usage (% per worker) | CloudWatch Agent | >85% on any instance |
| NFS server health | EC2 status check | Any failure |
| Average mapping rate (1h rolling) | Custom metric | <40% (potential data quality issue) |
| Spot interruption count | Custom metric | >20% rate in 1-hour window |
| AWS budget | Budgets | $200, $400, $600 thresholds |

### 13.2 DynamoDB Schema

```
Table: atlas-pipeline-state
  PK: sra_id (String)
  Attributes:
    - tissue (String)
    - status (String): queued | processing | success | low_quality |
                       download_failed | alignment_error | oom_error |
                       interrupted | not_found | conversion_error
    - instance_id (String)
    - start_time (String, ISO 8601)
    - end_time (String, ISO 8601)
    - mapping_rate (Number, percentage)
    - total_reads (Number)
    - uniquely_mapped_reads (Number)
    - star_runtime_sec (Number)
    - file_size_bytes (Number)
    - error_message (String, optional)
    - s3_result_path (String, optional)

  GSI: tissue-status-index (tissue, status) -- efficient per-tissue queries
```

---

## 14. Cost Estimation

### 14.1 Compute Costs

Based on published experimental data (Kica et al. ICCS 2025): processing 7,216 SRA files on 50 r7a.2xlarge Spot instances took 1,102.5 node-hours.

| Component | Calculation | Cost |
|---|---|---|
| EC2 Spot workers | 1,102.5 h x ~$0.27/h (Spot ~45% of $0.61 on-demand) | **$298** |
| NFS server (on-demand) | 24h x $0.2268/h | **$5** |
| DESeq2 runner (on-demand) | 4h x $0.61/h | **$2** |
| **Compute subtotal** | | **$305** |

### 14.2 Storage Costs

| Component | Calculation | Cost |
|---|---|---|
| EBS gp3 (50 workers x 550 GiB, ~24h) | Prorated from $0.08/GiB-month | **$73** |
| EBS provisioned throughput (375 MiB/s extra) | 50 x 375 x $0.04/MiB/s-month, prorated | **$25** |
| S3 (final results ~50 GiB) | Permanent storage | **$1** |
| S3 (reference + index ~32 GiB) | Permanent storage | **$1** |
| **Storage subtotal** | | **$100** |

### 14.3 Security & Infrastructure Overhead [Source: security]

| Component | Cost |
|---|---|
| KMS key usage (~100k requests) | ~$1 |
| CloudTrail (management + data events) | ~$5 |
| VPC interface endpoints (SQS, CloudWatch, etc. x ~24h) | ~$4 |
| VPC Flow Logs storage | ~$2 |
| SQS, DynamoDB, CloudWatch | ~$5 |
| **Overhead subtotal** | **~$17** |

### 14.4 Data Transfer Costs

| Component | Cost |
|---|---|
| SRA download (NCBI S3, same region, VPC endpoint) | $0 |
| NFS -> workers (same AZ) | $0 |
| S3 uploads via VPC endpoint | ~$1 |
| **Transfer subtotal** | **~$1** |

### 14.5 Total Cost Summary

| Scenario | Total |
|---|---|
| **Optimistic (same-AZ, good Spot pricing)** | **~$423** |
| **Realistic (5% retry overhead, Spot fluctuation)** | **~$490** |
| **Pessimistic (20% on-demand fallback)** | **~$560** |

**Validation**: Kica et al. (ICCS 2025) report $477 for the full experiment. Our estimate of ~$490 is consistent.

**Cost per sample**: ~$0.06–0.08.

### 14.6 Critical Hidden Cost Warning [Source: critical-review]

**NAT Gateway**: If workers are in a private subnet, NAT gateway data processing is $0.045/GB. For 17 TB of SRA downloads via NAT: **$765 — nearly doubling the total cost.** Workers MUST download SRA data via the S3 VPC gateway endpoint (free) or use a public IP. Since NCBI SRA data is hosted in S3, the VPC gateway endpoint for S3 handles this. Verify that `prefetch` uses the S3 path (not HTTPS via NAT) by configuring `vdb-config` for cloud-native access.

### 14.7 Cost Controls

- Set ASG `max_size` to limit concurrent spend
- CloudWatch billing alarms at $200, $400, $600
- Tag all resources with `Project: transcriptomics-atlas` for cost allocation
- S3 lifecycle rules auto-delete `fastq/` and `sra-cache/` prefixes after 7 days (safety net)

---

## 15. Testing Approach

### 15.1 Phase 1: Security Validation (Day 1) [Source: security]

Before any data processing:

1. **IAM privilege escalation check**: `aws iam simulate-principal-policy` for worker role — confirm it cannot call `iam:CreateRole`, `ec2:RunInstances`, `s3:DeleteObject`, `sqs:SendMessage`
2. **S3 public access check**: All buckets return `"IsPublic": false`
3. **IMDSv2 enforcement**: Confirm `curl http://169.254.169.254/latest/meta-data/` without session token returns HTTP 401
4. **NFS access boundary**: Confirm hosts outside `sg-worker` cannot connect to port 2049
5. **SQS injection test**: Send `sra_id: "; rm -rf / #"` — verify worker rejects without executing

### 15.2 Phase 2: Single-Sample Smoke Test (Day 1)

Validate complete pipeline on one known-good sample (e.g., from GTEx):

1. Launch one r7a.2xlarge on-demand instance
2. Run: `prefetch` -> `fasterq-dump` -> validate FASTQ -> STAR -> inspect `ReadsPerGene.out.tab`
3. Validate: FASTQ is paired-end, STAR exits 0, ~60,000 gene rows, mapping rate >50%
4. Run DESeq2 on this single sample (loads the file)
5. **Performance baseline**: Record timing, peak memory, disk usage per stage

**Cost**: < $3

### 15.3 Phase 3: Instance Right-Sizing (10 Samples, Day 2) [Source: performance]

Establish minimum viable instance types:

1. Run 10 diverse samples spanning 200 MB to 30 GB SRA files
2. Monitor peak RSS during STAR alignment on r7a.2xlarge (64 GB) — confirm `--outSAMtype None` keeps it under 55 GB
3. Record P50/P95 timing per stage
4. **Benchmark SRA download throughput** at low concurrency

**Cost**: ~$10

### 15.4 Phase 4: Integration Test (50 Samples, Day 3–4)

Validate SQS -> worker -> S3 -> DynamoDB flow:

1. Enqueue 50 SRA IDs (2–3 per tissue) into SQS
2. Launch ASG with 5 Spot instances
3. Validate: all 50 process or fail correctly, DynamoDB records complete, S3 has count files, early stopping triggers on at least one low-quality sample
4. Manually terminate one instance mid-processing to test Spot interruption recovery
5. Run DESeq2 on collected counts for one tissue
6. **Verify no FASTQ files persist on any worker's EBS after processing**

**Cost**: ~$15

### 15.5 Phase 5: Stress Test (725 Samples, Day 5–6)

Test at 10% scale with 50 instances:

1. Enqueue 725 SRA IDs (36 per tissue)
2. Launch full ASG (50 instances)
3. Validate: queue drains in ~2.5 hours, disk usage never exceeds 90%, DLQ captures genuine failures only, cost tracks to ~$65
4. **Measure SRA download throughput at 50 concurrency** — look for NCBI throttling [Source: performance]
5. Test circuit breaker if applicable

### 15.6 Phase 6: Full Production Run (Day 7–8)

Process all ~7,250 samples:

1. Enqueue all SRA IDs
2. Launch ASG
3. Monitor via CloudWatch dashboard
4. Expected duration: ~22 hours
5. Expected cost: ~$490
6. After completion: run DESeq2 for all 20 tissues, validate output matrices

### 15.7 Validation Criteria

- Gene count files are non-empty with ~60,000 gene rows
- Mapping rates for passing samples >= 50%
- Each tissue's normalized matrix has 100–200 columns
- Compare liver/kidney samples against GTEx portal — highly-expressed tissue-specific genes (ALB, APOB for liver) at expected levels [Source: maintainability]
- Reproducibility: same 10 samples run twice produce identical gene counts

### 15.8 Rollback Plan

If production run fails:
1. Set ASG desired capacity to 0
2. Investigate CloudWatch logs and DynamoDB state
3. Fix the issue
4. Re-enqueue only unprocessed IDs (query DynamoDB for IDs without `status=success`)
5. Restart ASG

---

## 16. Infrastructure as Code (Terraform)

### 16.1 Core Resources

```hcl
# SQS
resource "aws_sqs_queue" "pipeline_queue" {
  name                       = "atlas-sra-queue"
  visibility_timeout_seconds = 2700  # 45 min
  message_retention_seconds  = 1209600  # 14 days
  receive_wait_time_seconds  = 20
  kms_master_key_id          = aws_kms_key.atlas.id
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dlq.arn
    maxReceiveCount     = 3
  })
}

# DynamoDB
resource "aws_dynamodb_table" "pipeline_state" {
  name         = "atlas-pipeline-state"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "sra_id"
  point_in_time_recovery { enabled = true }
  server_side_encryption { enabled = true }

  global_secondary_index {
    name            = "tissue-status-index"
    hash_key        = "tissue"
    range_key       = "status"
    projection_type = "ALL"
  }
}

# Worker Launch Template
resource "aws_launch_template" "worker" {
  instance_type = "r7a.2xlarge"
  image_id      = var.worker_ami

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
    http_endpoint               = "enabled"
  }

  network_interfaces {
    associate_public_ip_address = false
    security_groups             = [aws_security_group.worker.id]
  }

  block_device_mappings {
    device_name = "/dev/xvdf"
    ebs {
      volume_size = 550
      volume_type = "gp3"
      throughput  = 500
      iops        = 3000
      encrypted   = true
    }
  }

  iam_instance_profile { name = aws_iam_instance_profile.worker.name }
  user_data = base64encode(file("worker_init.sh"))
}

# Worker ASG with mixed instances
resource "aws_autoscaling_group" "workers" {
  desired_capacity = 50
  max_size         = 100
  min_size         = 0

  mixed_instances_policy {
    instances_distribution {
      spot_allocation_strategy = "capacity-optimized"
    }
    launch_template {
      launch_template_specification {
        launch_template_id = aws_launch_template.worker.id
      }
      override { instance_type = "r7a.2xlarge" }
      override { instance_type = "r7i.2xlarge" }
      override { instance_type = "r6a.2xlarge" }
    }
  }
}

# NFS Server
resource "aws_instance" "nfs_server" {
  instance_type = "c6in.xlarge"
  ami           = var.base_ami
  subnet_id     = aws_subnet.private.id
  vpc_security_group_ids = [aws_security_group.nfs.id]
  iam_instance_profile   = aws_iam_instance_profile.nfs.name
  user_data = base64encode(file("nfs_setup.sh"))
}
```

### 16.2 VPC Endpoints

```hcl
# Gateway endpoints (free)
resource "aws_vpc_endpoint" "s3" {
  vpc_id       = aws_vpc.main.id
  service_name = "com.amazonaws.us-east-1.s3"
  vpc_endpoint_type = "Gateway"
}

resource "aws_vpc_endpoint" "dynamodb" {
  vpc_id       = aws_vpc.main.id
  service_name = "com.amazonaws.us-east-1.dynamodb"
  vpc_endpoint_type = "Gateway"
}

# Interface endpoints
resource "aws_vpc_endpoint" "sqs" {
  vpc_id             = aws_vpc.main.id
  service_name       = "com.amazonaws.us-east-1.sqs"
  vpc_endpoint_type  = "Interface"
  private_dns_enabled = true
}
```

---

## 17. Reproducibility and Version Control

### 17.1 Exact Software Versions

| Tool | Version | Verification |
|---|---|---|
| STAR | 2.7.10b | SHA-256 of binary verified against GitHub release |
| SRA Toolkit | 3.0.x | SHA-256 of tarball verified against NCBI release |
| R | 4.3.x | Rocker Docker image |
| DESeq2 | Bioconductor 3.18 | Pinned version in Dockerfile |
| pigz | System package | Pinned in Dockerfile |

### 17.2 Reference Data Versions

| Data | Source | Version |
|---|---|---|
| Genome FASTA | Ensembl | GRCh38 Release 111 |
| GTF annotation | Ensembl | Release 111 |
| STAR index | Built from above | ~29.5 GB, SHA-256 checksummed |

### 17.3 Run Metadata

Store a `run_metadata.json` alongside output matrices: [Source: maintainability]
```json
{
  "pipeline_version": "1.0.0",
  "star_version": "2.7.10b",
  "genome": "GRCh38",
  "annotation": "Ensembl_111",
  "deseq2_version": "1.42.0",
  "run_date": "2026-03-19",
  "accession_list_sha256": "abc123...",
  "total_samples_processed": 7250,
  "total_samples_passed": 4200
}
```

### 17.4 Data Reproducibility Note [Source: critical-review]

SRA accessions can be retracted, and file contents can be updated by submitters. Record the exact accession list, file checksums (from `prefetch`), and all tool versions. Store the frozen accession list in version control.

---

## 18. Threat Model and Attack Surface Summary [Source: security]

### 18.1 Assets and Threat Actors

**Assets**: Atlas integrity (normalized matrices from authentic data), cloud resources (no unauthorized use), intermediate data (human RNA sequences not exfiltrated).

**Threat actors**: External attacker (SSRF, supply chain), compromised worker (credential abuse, lateral movement), accidental misconfiguration (public bucket, overly permissive IAM).

### 18.2 Key Attack Surfaces and Mitigations

| Surface | Risk | Mitigation |
|---|---|---|
| IMDS | SSRF-based credential theft | IMDSv2 required, hop_limit=1 |
| Malicious SRA data | Buffer overflow in STAR/fasterq-dump | Sandboxed scratch, tool pinning, network isolation |
| SQS injection | Shell metacharacters in SRA IDs | Regex validation, shell quoting, `set -euo pipefail` |
| NFS server | Index tampering | Read-only export, checksum verification, SG-restricted |
| S3 buckets | Public exposure | Block Public Access, SSE-KMS, least-privilege IAM |
| DynamoDB state | State poisoning | Conditional writes, PITR, monitoring |
| Supply chain | Backdoored tool binaries | SHA-256 verification, pinned versions, private AMI |

### 18.3 Residual Risks (Accepted)

| Risk | Severity | Rationale for Acceptance |
|---|---|---|
| Zero-day in STAR/fasterq-dump | Medium | Network isolation limits blast radius |
| NFS single point of failure | Low (availability) | Rebuildable from S3 in ~15 min; batch pipeline tolerates delays |
| SQS Standard duplicate delivery | Low | DynamoDB idempotency check |

---

## 19. Weakest Arguments and Open Risks [Source: critical-review]

### 19.1 Spot Availability

50 r7a.2xlarge instances may not be continuously available. The published large-scale experiment reported ramp-up delays. **Mitigation**: Mixed-instance ASG. Accept on-demand pricing for a fraction.

### 19.2 NCBI Download Bandwidth

NCBI does not publish rate limits. 50 concurrent workers pulling 2–30 GB files could trigger throttling. **Mitigation**: Stagger start times. Monitor throughput. Reduce parallelism if throttled.

### 19.3 DESeq2 Appropriateness

DESeq2's median-of-ratios method assumes most genes are not differentially expressed between samples. Heterogeneous sample sources may violate this. **Mitigation**: Post-normalization PCA/batch-effect assessment by BioProject.

### 19.4 Mapping Rate Threshold

The 30% threshold is validated for early stopping. But tissue-specific thresholds may be more appropriate for post-alignment filtering. **Mitigation**: Log full metrics; apply tissue-specific thresholds in post-processing.

---

## 20. Missing Benchmarks Catalogue [Source: performance]

These must be measured during the testing phases:

| Benchmark | Why It Matters | When to Measure |
|---|---|---|
| STAR peak RSS on r7a.2xlarge with `--outSAMtype None` | Confirms 64 GB is sufficient | Phase 3 (10 samples) |
| SRA `prefetch` throughput at 50 concurrency | NCBI throttling detection | Phase 5 (725 samples) |
| STAR alignment time P50/P95/P99 | Accurate SQS visibility timeout | Phase 3 (10 samples) |
| Spot interruption rate for r7a.2xlarge | On-demand fallback percentage | Phase 5 (725 samples) |
| DESeq2 memory at 200+ samples | Confirms r7a.2xlarge sufficient | Phase 6 (full run) |
| EBS gp3 IOPS adequacy for fasterq-dump | May need provisioned IOPS | Phase 3 (10 samples) |
| fasterq-dump max expansion ratio observed | Validates 550 GB EBS sizing | Phase 5 (725 samples) |

---

## 21. Service Limit Pre-Requisites [Source: performance]

| Service | Default Limit | Required | Action |
|---|---|---|---|
| EC2 Spot vCPU (r-family) | ~640 | 800+ (100 x 8 vCPU) | **Request increase days in advance** |
| EBS volume creation rate | ~1000/day | 200+ concurrent | May need increase |
| S3 request rate per prefix | 5,500 GET/s, 3,500 PUT/s | ~200 concurrent | OK with per-accession prefixes |

---

## 22. Timeline

| Day | Activity |
|---|---|
| 1 | Security validation; build containers and custom AMI; STAR index build |
| 2 | Deploy Terraform infrastructure; single-sample smoke test |
| 3 | Instance right-sizing benchmark (10 samples) |
| 4–5 | Integration test (50 samples); fix issues |
| 6–7 | Stress test (725 samples); tune Spot strategy |
| 8 | Fix issues found in testing |
| 9–10 | Full production run (~22h) |
| 11 | DESeq2 normalization for all 20 tissues |
| 12 | Post-normalization QC, PCA, outlier detection, GTEx validation |
| 13 | Documentation, cleanup, cost reconciliation |

**Total: ~2 weeks from start to finished atlas.**

---

## 23. Output Artifacts

```
s3://atlas-results/
    counts/{tissue}/{sra_id}_ReadsPerGene.out.tab   # ~7,250 per-sample count files
    normalized/{tissue}/normalized_counts.tsv        # 20 tissue-level normalized matrices
    run_metadata.json                                # Full provenance record

s3://atlas-logs/
    {sra_id}/Log.final.out                          # STAR alignment metrics
    {sra_id}/pipeline.log                           # Per-sample processing log
    pipeline_summary.tsv                            # Aggregated summary

s3://atlas-audit-logs/
    CloudTrail/                                     # Full API audit trail
    VPCFlowLogs/                                    # Network flow records
```

---

## 24. Concrete Action Items

| # | Action | Priority | Effort |
|---|---|---|---|
| 1 | Request EC2 Spot vCPU service limit increase | **Critical** | 1h (but days to process) |
| 2 | Write STAR alignment wrapper using `--quantMode GeneCounts --outSAMtype None` | **Critical** | 2h |
| 3 | Write DESeq2 R script reading `ReadsPerGene.out.tab` with strandedness detection | **Critical** | 2h |
| 4 | Build STAR index with `--sjdbGTFfile` from Ensembl Release 111 | **Critical** | 4h (compute) |
| 5 | Build and test 3 Docker containers | **High** | 8h |
| 6 | Build custom worker AMI with Docker + CIS hardening | **High** | 4h |
| 7 | Write Terraform for all infrastructure (VPC, SQS, DynamoDB, ASG, NFS, S3, IAM, endpoints) | **High** | 12h |
| 8 | Implement early-stopping monitor script | **High** | 4h |
| 9 | Implement BioProject deduplication in metadata selection | **Medium** | 2h |
| 10 | Implement double-queue for large files (>10 GB) | **Medium** | 4h |
| 11 | Security validation tests (Phase 1) | **Critical** | 4h |
| 12 | Run Phases 2–6 testing | **Critical** | 5 days |
| 13 | Post-normalization PCA/batch-effect assessment | **Medium** | 4h |
| 14 | Document exact software versions, GTF version, accession lists | **Critical** | 1h |

---

## Constitutional Review

### 1. Cost projections account for compute AND data transfer costs?
YES. Section 14 includes compute ($305), storage ($100), data transfer ($1), security overhead ($17), and explicitly warns about the NAT gateway hidden cost ($765 if misconfigured). Total validated against published $477 figure.

### 2. Spot instance strategies include interruption handling?
YES. Section 10.6 details IMDSv2-based Spot termination detection, graceful shutdown logic, SQS visibility timeout expiry for re-delivery, and DynamoDB `status=interrupted` tracking. Mixed-instance ASG provides fallback instance types.

### 3. Containerization guarantees reproducibility against HPC baselines?
YES. Section 6 defines three Docker containers with SHA-256 verified tool binaries, pinned versions, and explicit interface contracts. Section 3.1 explicitly documents how the pipeline differs from HPC scripts and what must change. Section 17 records all versions and provides a `run_metadata.json` for provenance.

### 4. Hybrid execution specifies how HPC and AWS results merge?
NOT APPLICABLE. This is a full migration to AWS, not a hybrid execution. The HPC scripts implement a different pipeline (STARsolo + Salmon) and cannot produce compatible results. Section 3.1 documents this incompatibility explicitly.

### 5. Serverless recommendations justify stage compatibility?
YES. The plan uses serverless services where appropriate (SQS for queuing, DynamoDB for state, Lambda for DESeq2 trigger) and justifies why compute-heavy stages (STAR alignment: 64 GB RAM, 8 threads, 15–45 min) are incompatible with Lambda (15 min timeout, 10 GB storage limit). Section 4.3 documents the Batch vs. SQS+ASG trade-off.
