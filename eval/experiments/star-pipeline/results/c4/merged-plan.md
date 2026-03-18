# Merged Plan

**HPC-to-Cloud Migration: Bulk RNA-seq Atlas Pipeline on AWS**
*Synthesis of Security, Maintainability, Performance, and Critical-Review variants*
*Generated: 2026-03-18*

---

## Table of Contents

1. [Pre-Migration: Critical Errors in HPC Reference Scripts](#1-pre-migration-critical-errors-in-hpc-reference-scripts)
2. [Infrastructure Design](#2-infrastructure-design)
   - 2.1 [Network Architecture](#21-network-architecture)
   - 2.2 [IAM Architecture](#22-iam-architecture)
   - 2.3 [Compute Architecture](#23-compute-architecture)
   - 2.4 [STAR Index Distribution](#24-star-index-distribution)
   - 2.5 [Worker Job Granularity](#25-worker-job-granularity)
   - 2.6 [Alignment Instance Type](#26-alignment-instance-type)
   - 2.7 [Top-Level Orchestration](#27-top-level-orchestration)
   - 2.8 [Security Controls](#28-security-controls)
3. [Cost Analysis](#3-cost-analysis)
4. [Data Management](#4-data-management)
5. [Containerization and Reproducibility](#5-containerization-and-reproducibility)
6. [Migration Sequencing](#6-migration-sequencing)
7. [Pre-Production Checklist](#7-pre-production-checklist)

---

## 1. Pre-Migration: Critical Errors in HPC Reference Scripts

> ⚠️ **These four errors must be corrected before any AWS implementation begins.** Running the HPC reference scripts unmodified on AWS would produce scientifically invalid output or operational failure at scale.

### Error 1 — Wrong STAR Mode (Scientific Invalidity)

The HPC reference `star.slurm` script uses `--soloType CB_UMI_Simple`, which is STARsolo single-cell mode. This produces single-cell-style output that is scientifically invalid for bulk RNA-seq. The correct parameter for bulk RNA-seq is:

```bash
# WRONG (in HPC reference script):
--soloType CB_UMI_Simple

# CORRECT for bulk RNA-seq:
--quantMode GeneCounts
```

`--quantMode GeneCounts` produces `ReadsPerGene.out.tab` with three count columns (unstranded, sense, antisense). This is the required input for DESeq2 normalization.

### Error 2 — Wrong SRA Download Tool (Performance/Reliability)

The HPC reference scripts use `fastq-dump`, which is the legacy SRA download tool with single-threaded performance. The correct replacement is:

```bash
# WRONG:
fastq-dump --split-files ${SRR}

# CORRECT:
fasterq-dump --split-files --threads 6 --temp /tmp ${SRR}
```

`fasterq-dump` is the modern multi-threaded replacement. It delivers approximately 10× faster FASTQ conversion than `fastq-dump` for typical SRA files.

Additionally, without the NCBI SRA S3-direct configuration, `prefetch` downloads via NCBI HTTPS endpoints instead of the S3 mirror, reducing throughput from ~900 MB/s to ~10 Mbps. The following must be baked into the `sra-downloader` container image at build time:

```
# ~/.ncbi/user-settings.mkfg
/repository/remote/main/AWS/root = "s3://sra-pub-run-odp"
```

This single configuration item can reduce download time by 90×. It is entirely absent from the HPC reference scripts. [Source: performance]

### Error 3 — Wrong Reference FASTA (Scientific Invalidity)

The HPC reference scripts use `toplevel.fa` from Ensembl, which includes scaffold sequences and unplaced contigs. The correct file for alignment is:

```
# WRONG:
Homo_sapiens.GRCh38.dna.toplevel.fa.gz

# CORRECT:
Homo_sapiens.GRCh38.dna.primary_assembly.fa.gz
```

`primary_assembly.fa` excludes alternate haplotype sequences that cause reads to map ambiguously, inflating multi-mapping rates and reducing uniquely mapped read counts.

### Error 4 — Wrong DESeq2 Input Method (Statistical Invalidity)

The HPC reference scripts use `tximport` with a Salmon-style input path. STAR `--quantMode GeneCounts` output must be read with `DESeqDataSetFromMatrix`, not `tximport`:

```R
# WRONG (for STAR GeneCounts output):
library(tximport)
txi <- tximport(files, type = "salmon", ...)
dds <- DESeqDataSetFromTximport(txi, ...)

# CORRECT:
counts_matrix <- read_star_counts(count_files, strandedness_column)
dds <- DESeqDataSetFromMatrix(countData = counts_matrix,
                              colData = sample_info,
                              design = ~ condition)
```

---

## 2. Infrastructure Design

### 2.1 Network Architecture

Deploy all resources in **us-east-1** to co-locate with the NCBI SRA S3 public mirror (`s3://sra-pub-run-odp`), eliminating cross-region egress costs.

**VPC Design:**
- Single private VPC with **no public IP addresses** on any instance
- **Single Availability Zone** pinning for all compute, storage, and EFS resources — mandatory to eliminate cross-AZ data transfer costs on index distribution (eliminable ~$15–90 depending on configuration)
- All AWS service traffic routed through **VPC endpoints**:
  - S3 Gateway Endpoint (zero-cost, eliminates NAT Gateway requirement for SRA downloads — see Section 3 Catastrophe 1)
  - DynamoDB Gateway Endpoint
  - Interface endpoints for ECR, STS, SSM, CloudWatch Logs
- **No NAT Gateway provisioned** — all outbound traffic to AWS services uses VPC endpoints; no internet egress required for pipeline operation

> ⚠️ **Catastrophe prevention:** A NAT Gateway for SRA downloads without an S3 VPC Gateway Endpoint routes 17 TB through NAT at $0.045/GB = **$765 in avoidable charges**. The S3 Gateway Endpoint is a single Terraform resource (`aws_vpc_endpoint`) at $0 cost. Verify in AWS Cost Explorer after the smoke test that NAT Gateway data transfer charges are zero. [Source: critical-review]

### 2.2 IAM Architecture

Use **four distinct IAM roles** — one per actor class — following least-privilege scoping. A single "pipeline role" with broad S3 access is the most common IAM mistake in bioinformatics pipelines and is explicitly rejected here.

> ⚠️ **Security Gap:** If a single job role is granted access to all S3 buckets, a compromised alignment container can read SRA downloads, write to result buckets, and exfiltrate data. Per-stage roles with per-sample S3 path conditions contain blast radius. [Source: security]

| Role | Actor | Permissions Scope |
|------|-------|-------------------|
| `atlas-orchestrator-role` | Lambda / Step Functions | DynamoDB read/write; SQS send; Batch submit; read-only S3 on index and manifest buckets |
| `atlas-download-role` | Stage 1 Batch jobs | Read `s3://sra-pub-run-odp/*` (requester-pays); write `atlas-fastq-tmp/${sample_id}/*` only |
| `atlas-alignment-role` | Stage 2 Batch jobs | Read `atlas-fastq-tmp/${sample_id}/*` and `atlas-star-index/*`; write `atlas-counts/${sample_id}/*`; DynamoDB UpdateItem on own record |
| `atlas-normalization-role` | Stage 3 Batch jobs | Read `atlas-counts/${tissue}/*`; write `atlas-results/${tissue}/*`; DynamoDB UpdateItem on tissue aggregation records |

Per-sample S3 path conditions in IAM policies (using `s3:prefix` condition key) ensure each alignment job can only read and write its own S3 prefix, not adjacent samples.

**Organization-Level Guardrails** [Source: security]:
- SCPs at the AWS Organizations level deny IMDSv1 instance launches and S3 public-access unblocking organization-wide, enforcing guardrails that individual IAM policies cannot override
- IMDSv2 enforced via EC2 launch template with `HttpPutResponseHopLimit=1`

> **Why `HttpPutResponseHopLimit=1` matters:** Setting `HttpPutResponseHopLimit: 1` ensures that processes inside Docker containers (which add a network hop) cannot reach the IMDS metadata endpoint even if they know the address — only processes on the host can. This blocks container-level credential theft via the metadata endpoint entirely. [Source: security]

### 2.3 Compute Architecture

**Three separate AWS Batch job queues** with independent Managed Compute Environments matched to resource profiles:

| Queue | Instance Type | Spot/On-Demand | Rationale |
|-------|--------------|----------------|-----------|
| `atlas-download-queue` | `m5.2xlarge` | Spot | I/O-constrained; RAM headroom for fasterq-dump temp files |
| `atlas-alignment-queue` | `r7a.2xlarge` | Spot | RAM-optimized; empirically fastest for STAR (see §2.6) |
| `atlas-normalization-queue` | `r5.xlarge` | **On-Demand** | Spot interruption mid-DESeq2 (1–3 hours) is expensive to recover from |

Separate queues prevent download jobs from consuming RAM-optimized capacity reserved for alignment, and allow independent scaling of each stage. [Source: maintainability]

**SQS Visibility Timeout — Critical Configuration:**

> ⚠️ **The default 30-second SQS visibility timeout will cause catastrophic duplicate processing.** Worst-case sample (30 GB SRA file): prefetch ~90 min + fasterq-dump ~30 min + STAR alignment ~60 min = ~3.5–5 hours total. For a 15-sample batch: worst case ~9–10 hours. Set visibility timeout to **12 hours (43,200 seconds)**. Workers must call `ChangeMessageVisibility` every 30 minutes via a heartbeat thread to maintain the extended timeout for long-running jobs. [Source: critical-review]

**Docker Shared Memory — Critical Configuration:**

> ⚠️ **Docker's default `/dev/shm` is 64 MB — grossly insufficient for STAR with `--genomeLoad LoadAndKeep`.** This is the single most common silent failure mode for STAR on Docker. In AWS Batch job definitions: `linuxParameters.sharedMemorySize = 35840` (MiB = 35 GB). The flag equivalent is `--shm-size 35g`. [Source: critical-review]

**EC2 Spot vCPU Quota:**
Increase the EC2 Spot vCPU quota to 800+ before production run. At 50 × r7a.2xlarge (8 vCPU each), 400 Spot vCPUs are required; the default quota may be insufficient and requires a Service Quota increase request through the AWS Console.

### 2.4 STAR Index Distribution

This is a meaningful architectural trade-off with cost, complexity, and reliability implications. The four approaches are evaluated below.

#### Option A — S3 Download Per Job (security variant)
Each alignment job downloads the 29.5 GB STAR index from S3 directly at job startup.
- **Strengths:** No shared state, no NFS/EFS attack surface, simplest architecture, no additional cost beyond S3 storage
- **Weaknesses:** 3–5 minutes per job × 7,250 jobs ≈ **600 job-hours of pure download overhead** at ~$150 compute cost; index re-downloaded on every Spot restart

#### Option B — FSx for Lustre (maintainability variant)
FSx for Lustre linked to the S3 index prefix.
- **Strengths:** ~10s index load vs 5 min S3 download; saves ~600 job-hours
- **Weaknesses:** ~$130–172/month; more complex infrastructure; FSx availability zone dependency; overkill for single-run pipeline

#### Option C — NFS on Dedicated EC2 (performance variant)
`c6in.xlarge` NFS server exports STAR index read-only to all workers.
- **Strengths:** Empirically validated 14-min initialization for 50 workers; fast at moderate scale
- **Weaknesses:** Single point of failure; horizontal scaling ceiling at ~60 workers (12.5 Gbps NIC at `50 × 29.5 GiB / 14 min ≈ 14 Gbps`); scaling beyond 60 workers requires instance upgrade to `c6in.2xlarge`; introduces SPOF that can halt the entire pipeline [Source: performance]

#### Option D — Amazon EFS One Zone (critical-review variant) — **Recommended**
EFS One Zone with provisioned throughput, version-encoded mount path.
- **Strengths:** Managed service (no SPOF); survives instance failure; provisioned at 300 MB/s throughput; version-encoded mount path (`/mnt/efs/star-index/GRCh38/ensembl-r111/star-2.7.10b/`) makes STAR version coupling explicit at the filesystem level; allows parallel coexistence of old and new indices during STAR version upgrades at ~$1.50/month per extra index version [Source: maintainability, critical-review]
- **Weaknesses:** Higher cost than NFS-on-EC2 at modest scale; requires EFS provisioned throughput configuration

**Recommendation: Amazon EFS One Zone** with `300 MB/s` provisioned throughput, pinned to the same AZ as the compute fleet. EFS eliminates the NFS SPOF, removes the horizontal scaling ceiling, and costs less operationally than FSx for Lustre for a single-run pipeline.

Mount path convention: `/mnt/efs/star-index/GRCh38/ensembl-r111/star-2.7.10b/`

**Cross-dimension note:** Choosing EFS over NFS-on-EC2 slightly increases cost (vs. the pure NFS option) but removes the ~60-worker horizontal scaling ceiling, enabling future scale-out without infrastructure changes.

### 2.5 Worker Job Granularity

This is a trade-off between fault isolation and index-load efficiency.

#### Option A — One Sample Per Batch Job (security, maintainability variants)
- **Strengths:** Simpler retry isolation; per-sample IAM conditions enforced at job level; natural Batch job granularity
- **Weaknesses:** STAR index loaded from EFS on every container start: 8-min index load × 7,250 jobs = **967 wasted job-hours**; even with EFS the per-job overhead is significant at scale

#### Option B — 15 Samples Per Worker Container (performance, critical-review variants) — **Recommended**
Worker processes a batch of 15 SRR IDs sequentially within one container invocation using `--genomeLoad LoadAndKeep`, loading the index once and amortizing the cost across 15 samples. Prefetch of the NEXT sample runs in background while STAR aligns the CURRENT sample.
- **Strengths:** Reduces 8-min index load from 7,250× to ~484×, saving ~967 wasted job-hours; background prefetch hides download latency; validated empirically [Source: performance, critical-review]
- **Weaknesses:** If the container is interrupted mid-batch, up to 14 samples must be re-downloaded and re-aligned; retry granularity is coarser

**Recommendation: 15 samples per container** with `--genomeLoad LoadAndKeep`. Implement a DynamoDB conditional write (`ConditionExpression: attribute_not_exists(status) OR status = FAILED`) before processing each sample within the batch, so SQS duplicate delivery never causes two workers to claim the same sample. The container checks DynamoDB status before each sample in the 15-sample loop and skips already-completed samples (idempotent restart). [Source: critical-review]

**Cross-dimension note:** The 15-sample granularity decision requires `--shm-size 35g` in the Batch job definition (see §2.3) and an SQS visibility timeout of 12 hours. These are interdependent requirements.

### 2.6 Alignment Instance Type

This is a trade-off with empirical evidence strongly favoring one option.

| Instance | RAM | vCPU | Spot $/hr | Alignment Time (50-file bench) | Notes |
|----------|-----|------|-----------|-------------------------------|-------|
| `r5.4xlarge` | 128 GB | 16 (HT) | ~$0.30–0.40 | Not benchmarked | security variant; 2× RAM headroom |
| `r5.2xlarge` | 64 GB | 8 (HT) | ~$0.20–0.25 | Not benchmarked | maintainability variant; adequate RAM |
| `r7a.2xlarge` | 64 GB | 8 physical | ~$0.25 | **5.48h/worker** | performance/critical-review; empirically fastest |
| `r6i.2xlarge` | 64 GB | 8 (4 phys+HT) | ~$0.20 | **8.04h/worker** | comparison baseline |

**Recommendation: `r7a.2xlarge`** — AMD EPYC 9R14 (7th generation), 8 physical cores without hyperthreading. The r7a.2xlarge is simultaneously the fastest and cheapest option because STAR is CPU-bound and hyperthreading provides minimal benefit for this workload. At 16 threads, SMT-based instances (m6a, r6i) show only 72–84% core efficiency; the r7a's 8 physical cores maintain high efficiency through the full alignment. Empirically validated at 5.48h vs. 8.04h on r6i.2xlarge for the same 50-file benchmark. Validated by Kica et al. 2024/2025 on the identical workload. [Source: performance, critical-review]

**Future optimization:** Graviton `r8g.2xlarge` is flagged as a future cost/performance optimization for when Graviton-optimized STAR builds are validated. [Source: critical-review]

Set `max_price = 0.40` in the launch template to prevent runaway Spot spend during price spikes.

**Cross-dimension note:** Choosing `r7a.2xlarge` over `r5.4xlarge` saves ~$150–200 on the full run (smaller instance, faster completion). The empirical runtime difference (5.48h vs ~8h) directly reduces the total Spot node-hours billed.

### 2.7 Top-Level Orchestration

This is a trade-off between simplicity, payload limits, and stage dependency enforcement.

#### Evaluated Options

**EventBridge Lambda Polling** (maintainability variant): Orchestrator Lambda on a 5-minute EventBridge schedule polls DynamoDB for stage transitions. Avoids Step Functions 256 KB payload limit and 7,250-state machine inspection difficulty. Simple and operationally transparent.

**Step Functions Map + SQS** (security variant): Step Functions Standard Workflow state machine per tissue type with a dispatcher fanning out to 20 concurrent Map executions. Enforces stage dependencies declaratively but faces payload limits at scale.

**DynamoDB Stream Trigger + SQS** (performance variant): Lambda triggered on DynamoDB Stream for per-tissue DESeq2; SQS for per-sample polling. Low-latency transition detection.

**Step Functions Express + SQS** (critical-review variant) — **Recommended**:

```
Step Functions Express Workflow
  └── Stage gate: all samples in tissue ALIGNED?
        ├── YES → trigger DESeq2 Batch job
        └── NO  → wait (Express Workflow checkpointing)

SQS queue (per stage)
  └── Worker containers poll for sample IDs
        └── 15 samples per container invocation
```

**Recommendation: Step Functions Express Workflows for stage dependency enforcement + SQS for per-sample fan-out.** Step Functions Express is used narrowly: only to detect when all samples in a tissue have reached `status=ALIGNED` and to trigger the DESeq2 normalization job. Per-sample fan-out runs entirely through SQS (avoiding the 256 KB Map state payload limit and the difficulty of inspecting 7,250-state machine executions). Step Functions Express is justified here because SQS alone cannot enforce the "all samples complete before normalization" dependency without polling DynamoDB continuously from Lambda. [Source: critical-review]

Use a DynamoDB GSI on `(status, tissue)` to enable O(1) tissue-level completion queries without full table scans. [Source: maintainability]

The DynamoDB sample-tracking table records `worker_instance_id` for post-incident forensics. [Source: security]

### 2.8 Security Controls

Security controls are treated as first-class architectural requirements, not an afterthought. The following controls are integrated into the pipeline architecture. [Source: security]

**Network Security:**
- Private VPC with no public IPs on any instance
- All AWS service traffic through VPC endpoints
- No NAT Gateway (eliminated by S3/DynamoDB Gateway Endpoints)
- IMDSv2 enforced via launch template `HttpPutResponseHopLimit=1`

**IAM Security:**
- Four distinct per-stage IAM roles (§2.2)
- Per-sample S3 path conditions in IAM policies
- SCPs at Organizations level denying IMDSv1 and S3 public-access unblocking

**Data Security:**
- SSE-KMS with customer-managed keys; per-role key policy grants encrypt/decrypt only to the appropriate stage
- S3 Object Lock COMPLIANCE mode on `atlas-results` (3-year retention) and `atlas-logs/cloudtrail` (7-year retention) — COMPLIANCE mode means even the AWS root account cannot delete objects within the retention period [Source: security]
- MFA Delete enabled on production result buckets
- S3 bucket policy denying HTTP (non-HTTPS) requests across all `atlas-*` buckets
- SHA-256 checksum chain: SRA MD5 → FASTQ SHA-256 → counts SHA-256 → output TSV SHA-256 in manifest

**Auditability:**
- CloudTrail with `EnableLogFileValidation` creates a cryptographic digest chain for log files; tampering with any log file is detectable by verifying the chain with `aws cloudtrail validate-logs` [Source: security]
- Security Hub and AWS Config for configuration compliance monitoring

**Controlled-Access dbGaP Guard:**
Pre-screening Lambda plus per-job DynamoDB `access_type` check as defense in depth, ensuring controlled-access accessions are rejected before any compute is spent.

---

## 3. Cost Analysis

### 3.1 Empirical Cost Baseline

The performance plan is the only variant grounded in an empirically measured cost baseline. Kica et al. 2025 processed the identical 7,216-file SRA dataset (2.5 GB avg, 17.9 TB total) with 50 `r7a.2xlarge` Spot instances in us-east-1, 1,102.5 total node-hours:

| Category | Cost | % of Total |
|----------|------|------------|
| Compute | $334 | 70% |
| Storage | $88 | 18.5% |
| Data transfer | $55 | 11.5% |
| **Total** | **$477** | — |
| Cost per FASTQ file | $0.066 | — |
| Wall-clock time (50 workers) | ~22 hours | — |

**Recommended budget: $600–700** to accommodate Spot price variability, retries, and the ~20% overhead from the additional 34 samples (7,250 vs. 7,216). Worst-case total with all configuration mistakes (On-Demand, cross-AZ, BAM output, NAT Gateway): **$3,483**. [Source: critical-review, performance]

### 3.2 Cost-Neutrality of Worker Count

**The pipeline is cost-neutral to scaling workers:** 10, 25, 50, or 100 workers produce identical total compute costs because total node-hours are fixed. The only incentive to run more workers is shorter wall-clock time. At 50 workers: ~22 hours. At 100 workers: ~11 hours, same total cost. [Source: performance]

### 3.3 Three Catastrophic Cost Errors (Avoid These)

**Catastrophe 1 — NAT Gateway for SRA Downloads (+$765):**
Workers in private subnets accessing `s3://sra-pub-run-odp` without a VPC S3 Gateway Endpoint route through the NAT Gateway at $0.045/GB × 17 TB = $765. **Mitigation (Terraform one-liner, zero cost):**
```hcl
resource "aws_vpc_endpoint" "s3" {
  vpc_id       = aws_vpc.atlas.id
  service_name = "com.amazonaws.us-east-1.s3"
}
```
Verify after smoke test: NAT Gateway charges in AWS Cost Explorer = $0. [Source: critical-review]

**Catastrophe 2 — BAM Output Enabled (+$1,600/month ongoing):**
`--outSAMtype BAM SortedByCoordinate` generates ~20 GB/sample × 7,250 samples = ~145 TB of BAM files. At S3 Standard pricing, this is a catastrophic ongoing cost. **Hardcode `--outSAMtype None` in the Batch job definition.** BAMs can be regenerated from SRA + FASTQ for specific samples if required for downstream analysis. Savings: ~$1,150 over a 30-day lifecycle, and the count files in `ReadsPerGene.out.tab` are the only required output. [Source: critical-review, maintainability]

**Catastrophe 3 — Cross-AZ Data Transfer (+$60–90):**
EFS, Batch compute, and SQS in different Availability Zones incur $0.01/GB transfer charges. Single-AZ pinning for all resources eliminates this entirely. [Source: critical-review]

### 3.4 Per-Stage Cost Breakdown

| Stage | Instance | Count | Hours | Spot $/hr | Est. Cost |
|-------|----------|-------|-------|-----------|-----------|
| Download (Stage 1) | m5.2xlarge | ~20 | ~12 | ~$0.12 | ~$29 |
| Alignment (Stage 2) | r7a.2xlarge | 50 | ~22 | ~$0.25 | ~$275 |
| Normalization (Stage 3) | r5.xlarge OD | 1 | ~3/tissue | ~$0.25 | ~$15 |
| EFS (index storage) | One Zone, 300 MB/s | — | — | ~$0.045/GB-mo | ~$10 |
| S3 intermediate (FASTQ) | 50 TB peak, 30d LC | — | — | ~$0.023/GB-mo | ~$40 |
| S3 counts/results | ~11 GB permanent | — | — | <$1/month | <$1 |
| **Estimated total** | | | | | **~$370–600** |

Note: Compute cost from empirical baseline ($334) dominates. Budget $600–700.

### 3.5 Storage Volume Estimates

| Artifact | Size | Lifecycle | Fate |
|----------|------|-----------|------|
| FASTQ (gzipped, per sample) | ~8 GB | 30-day expiry | Deleted after alignment confirmed |
| BAM | **$0 — disabled** | — | `--outSAMtype None` |
| STAR counts (ReadsPerGene) | ~1 MB/sample | Permanent | Primary intermediate artifact |
| Normalized counts (DESeq2) | ~50 MB/tissue | Permanent | Final output |
| STAR logs (Log.final.out) | ~5 KB/sample | Permanent | QC artifact |
| STAR index (EFS) | 29.5 GB | Permanent while pipeline runs | Keep for re-runs |
| Total permanent after run | ~11 GB | — | <$1/month |

### 3.6 Cost Anomaly Detection

Framing cost monitoring as both a financial control and a security signal: anomalously high spend may indicate a misconfigured retry loop or a compromised compute environment spinning up unauthorized resources. [Source: security]

- AWS Budgets **daily alert at $150/day** for real-time anomaly detection [Source: critical-review]
- AWS Budgets **total alert at $5,000** as runaway-compute circuit breaker [Source: security]
- Spot price cap `max_price = 0.40` in launch template [Source: critical-review]
- CloudWatch metric alarm on Batch job failure rate > 10% (may indicate systematic error)
- AutoScaling scale-down when SQS `ApproximateNumberOfMessagesVisible` < 2× instance count to avoid idle instance costs [Source: performance]

### 3.7 EBS Right-Sizing Per Sample

Use three Batch job definition size variants (small/medium/large EBS volumes) selected dynamically by the orchestrator based on `sra_size_gb` recorded in DynamoDB, avoiding uniform over-provisioning of EBS for small files while accommodating worst-case large files. [Source: maintainability]

---

## 4. Data Management

### 4.1 S3 Bucket Architecture

Six dedicated S3 buckets with distinct access controls: [Source: security]

| Bucket | Access | Lifecycle | Notes |
|--------|--------|-----------|-------|
| `atlas-sra-downloads` | Download role read-only | 7-day | Transient SRA files |
| `atlas-fastq-tmp` | Download write, Alignment read | 30-day | FASTQ intermediate |
| `atlas-star-index` | Alignment read-only | Permanent | Versioned reference |
| `atlas-counts` | Alignment write, Norm read | Permanent | ReadsPerGene files |
| `atlas-results` | Norm write | **Object Lock 3-year** | Final normalized output |
| `atlas-logs` | Write only via pipeline | **Object Lock 7-year** | CloudTrail, job logs |

All `atlas-*` buckets enforce HTTPS-only access via bucket policy (`aws:SecureTransport: false → Deny`).

**S3 Path Convention with Run ID:**
All outputs are scoped by `run_id` (e.g., `atlas-v1-20260318`), so a new run produces a parallel independent atlas version rather than overwriting existing results. Output filenames embed genome release version: `tissue_normalized_counts_grch38-r111.tsv`. [Source: critical-review]

### 4.2 DynamoDB Schema

Per-sample tracking table enables idempotent restart without reprocessing completed samples:

```
Primary key: sample_id (String)
Attributes:
  - status: PENDING | DOWNLOADING | DOWNLOADED | ALIGNING | ALIGNED | NORMALIZING | COMPLETE | FAILED
  - tissue: String (GSI partition key)
  - sra_size_gb: Number (for EBS job definition selection)
  - fastq_size_gb: Number (for disk planning)
  - strandedness: unstranded | sense | antisense (from RSeQC)
  - worker_instance_id: String (for forensics)
  - access_type: open | controlled (dbGaP guard)
  - run_id: String (atlas version scoping)
  - updated_at: ISO-8601 timestamp
  - retry_count: Number
```

GSI on `(status, tissue)` enables O(1) tissue-level queries without full table scans. [Source: maintainability]

**Conditional Writes to Prevent Race Conditions:**
All DynamoDB status transitions use `ConditionExpression` to prevent SQS duplicate delivery from causing two workers to both claim the same sample. Example:
```python
table.update_item(
    Key={'sample_id': srr_id},
    UpdateExpression='SET #s = :aligning, worker_instance_id = :iid',
    ConditionExpression='#s = :pending OR #s = :failed',
    ExpressionAttributeValues={':aligning': 'ALIGNING', ':pending': 'PENDING',
                                ':failed': 'FAILED', ':iid': instance_id}
)
```
[Source: critical-review]

### 4.3 Strandedness Handling (Mandatory — Not Optional)

Wrong strandedness column selection is a **silent error** causing systematic 10–30% count errors across all samples in a tissue. This is not optional to automate. [Source: critical-review]

**Per-sample strandedness inference procedure:**
1. Run RSeQC `infer_experiment.py` on a 200,000-read subsample before full alignment
2. Store result in DynamoDB `strandedness` attribute: `unstranded` / `sense` / `antisense`
3. Alignment job selects the correct ReadsPerGene column: column 2 (unstranded), column 3 (sense), column 4 (antisense)

If samples within a tissue have mixed strandedness (indicating a metadata curation problem), Stage 3 logs this as a WARNING and uses unstranded (column 2) as a safe fallback with a flag in `run_metadata.json`. [Source: maintainability]

### 4.4 Idempotent Cleanup Ordering (Mandatory)

Cleanup sequence order is mandatory for safe checkpoint/restart. Never delete local scratch files before both S3 upload and DynamoDB write are confirmed: [Source: critical-review]

1. STAR alignment completes → `ReadsPerGene.out.tab` exists on local EBS
2. `validate_reads_per_gene()` passes schema check (see §4.5)
3. Upload count file to S3 → **verify upload via S3 ETag before proceeding**
4. Write `status = ALIGNED` to DynamoDB → **verify write success before proceeding**
5. Delete local FASTQ, SRA, STAR scratch files

**Failure handling:** If the process fails between steps 3 and 4 (upload succeeded, DynamoDB write failed), the next run finds the count file in S3, skips re-alignment, and retries only the DynamoDB write. Never delete local scratch files before steps 3 and 4 are both confirmed.

### 4.5 Schema Validation at Stage Boundaries

Before every DynamoDB write, run `validate_reads_per_gene()` to verify not just file existence but the specific row prefixes (`N_unmapped`, `N_multimapping`, `N_noFeature`, `N_ambiguous`) and Ensembl gene ID format (`ENSG[0-9]{11}`). This protects against silent STAR output schema changes between minor versions that have occurred historically. [Source: critical-review]

### 4.6 Provenance Artifacts

Each tissue produces a `run_metadata.json` as a first-class output artifact recording:
- FASTA MD5, GTF MD5
- STAR version, DESeq2 version
- Sample counts (submitted, aligned, failed)
- Strandedness distribution
- Design formula with batch-effects warning if confounded
- Run ID and date

[Source: critical-review]

**Annotation Upgrade Policy:** An Ensembl annotation upgrade (e.g., r109 → r111) must be treated as a schema migration — it changes the gene set in `ReadsPerGene.out.tab`, making old and new count files incompatible. All samples for affected tissues must be fully reprocessed. [Source: maintainability]

### 4.7 NCBI SRA S3-Direct Configuration (Mandatory)

Bake the following into the `sra-downloader` container image at build time. Without this, prefetch downloads via NCBI HTTPS endpoints at ~10 Mbps instead of ~900 MB/s via S3 — a 90× throughput difference. [Source: performance]

```ini
# ~/.ncbi/user-settings.mkfg
/repository/remote/main/AWS/root = "s3://sra-pub-run-odp"
```

Run `vdb-dump --info ${SRR_ID}` before each download to detect SRA files not yet mirrored to S3, and fall back to HTTPS for those specific files. [Source: performance]

---

## 5. Containerization and Reproducibility

### 5.1 Container Architecture

Use three independently versioned ECR images:

| Image | Tools | Version Tag Strategy |
|-------|-------|---------------------|
| `stage1-download` | SRA Toolkit 3.0+, AWS CLI v2, boto3 | `${GIT_SHA}` + `stage1-YYYYMMDD` |
| `stage2-align` | STAR 2.7.10b, samtools, RSeQC, boto3 | `${GIT_SHA}` + `stage2-YYYYMMDD` |
| `stage3-normalize` | R 4.x, DESeq2 1.42, BiocManager, renv | `${GIT_SHA}` + `stage3-YYYYMMDD` |

**Independent update cycles:** When NCBI releases a new SRA Toolkit, only `stage1-download` needs to be rebuilt and retested. The alignment and normalization containers are unaffected. [Source: maintainability]

### 5.2 Image Reference Policy

- **`latest` tag is never used** in any Batch job definition or launch template
- All job definitions reference images by `${GIT_SHA}` (40-character digest tag)
- Production images receive a `prod-YYYYMMDD` tag that exempts them from ECR lifecycle deletion rules, preserving the exact image used to generate the published atlas indefinitely — a reproducibility guarantee that git SHA alone cannot provide if ECR lifecycle policy deletes old images [Source: critical-review]
- All base images pinned by SHA-256 digest, not tag (e.g., `ubuntu:22.04@sha256:abc123...`)

### 5.3 Container Supply Chain Security

[Source: security]

1. **Tool tarballs verified with SHA-256 checksums** from official release pages before installation
2. **ECR image signing** with AWS Signer after CodeBuild; signature verification required before pull
3. **ECR Trivy-based vulnerability scanning on push** — builds fail on CRITICAL severity CVEs
4. **SBOM generated** for each image and stored in `atlas-logs/sbom/` — provides a queryable inventory of all transitive dependencies, enabling post-hoc vulnerability assessment when new CVEs are disclosed [Source: security]
5. **Read-only root filesystem** in all containers
6. **No privileged mode**; all Linux capabilities dropped except those strictly required
7. **Pre-commit hooks and CodeBuild secret scanning** (gitleaks, truffleHog) to detect hardcoded credentials

### 5.4 Dependency Version Locking

**R/Bioconductor packages (critical):** Use an `renv` lockfile committed to the repository. Without it, `BiocManager::install('DESeq2')` at container build time pulls the latest versions, which may change between builds and alter normalization results, making two nominally identical atlas runs produce different outputs. The `renv` lockfile ensures both reproducibility and security. [Source: security]

**Python packages:** `requirements.txt` with SHA-256 hashes for all packages, verified at build time.

**Specific pinned versions:**
- STAR 2.7.10b
- SRA Toolkit 3.0+ (specify exact version)
- DESeq2 1.42 (Bioconductor 3.18)
- BiocManager 1.30
- R 4.3.x

### 5.5 Script Location: Baked Into Container (Not Runtime S3 Fetch)

**Decision: Bake all logic into container images.** Do not fetch scripts from S3 at runtime in production.

**Rationale:** Runtime S3 fetching of executable scripts creates a supply chain injection vector — a compromised or accidentally modified S3 script path would execute arbitrary code in the alignment environment without triggering any container image rebuild or signing workflow. [Source: security]

> **Trade-off acknowledged:** The maintainability variant's approach of storing scripts in S3 and pulling at runtime is a genuinely useful operational convenience during early pipeline development (allows parameter changes without ECR rebuilds). If adopting this pattern for development iterations, scope it strictly to a development environment and revert to baked-in scripts for production. [Source: maintainability]

The SRA S3-direct configuration (`user-settings.mkfg`) is baked into the `stage1-download` container at build time, not fetched at runtime. [Source: critical-review]

### 5.6 STAR Index Versioning

Encode STAR version in the EFS mount path: `/mnt/efs/star-index/GRCh38/ensembl-r111/star-2.7.10b/`. This makes the version coupling between container and index explicit at the filesystem level, and allows parallel coexistence of old and new indices during STAR version upgrades at ~$1.50/month per extra index version on EFS One Zone. [Source: maintainability]

---

## 6. Migration Sequencing

### 6.1 Phase 0 — Local Docker Validation ($0, 1–2 days)

**Goal:** Validate all four HPC reference script corrections (§1) locally before touching AWS.

**Steps:**
1. Build all three container images locally
2. Run Stage 1 (download) on 2 manually selected SRR IDs with known good data
3. Verify `fasterq-dump` (not `fastq-dump`) executes
4. Run Stage 2 (alignment) and verify `ReadsPerGene.out.tab` is produced (not STARsolo output)
5. Verify `N_unmapped`, `N_multimapping`, `N_noFeature`, `N_ambiguous` rows present
6. Run `validate_reads_per_gene()` schema check passes
7. Run Stage 3 (DESeq2) with `DESeqDataSetFromMatrix` (not `tximport`)
8. Verify output is a normalized count matrix with Ensembl gene IDs

**Success criteria:** End-to-end pipeline produces a normalized count matrix. No STARsolo output files present. Schema validation passes.

### 6.2 Phase 1 — AWS Smoke Test (<1 day, <$20)

**Goal:** Validate AWS infrastructure end-to-end on 5 curated SRR IDs.

**Configuration:** 1 `r7a.2xlarge` On-Demand instance (not Spot), no AutoScaling, no SQS fan-out.

**Smoke test checklist** — explicitly verify the most common failure modes: [Source: critical-review]
- [ ] STAR runs with `--quantMode GeneCounts`, not `--soloType CB_UMI_Simple`
- [ ] BAM output absent from S3 (`--outSAMtype None` active)
- [ ] `linuxParameters.sharedMemorySize = 35840` in Batch job definition
- [ ] `fasterq-dump` (not `fastq-dump`) in download container
- [ ] SRA S3-direct config active: `vdb-config --report-cloud-identity` returns S3 path
- [ ] SQS visibility timeout = 43,200 seconds (12 hours)
- [ ] NAT Gateway charges = $0 in Cost Explorer after run
- [ ] Cross-AZ transfer charges = $0 in Cost Explorer after run
- [ ] IAM boundary test: alignment job role cannot write to `atlas-results/`
- [ ] IMDSv2 test: `curl http://169.254.169.254/latest/meta-data/` without token returns 401

**Spot interruption simulation** (required): Manually terminate one alignment instance mid-job. Verify: (1) SIGTERM handler fires cleanly, (2) SQS message becomes re-processable after visibility timeout, (3) checkpoint logic skips already-completed samples on restart. [Source: critical-review]

**Success criteria:** `ReadsPerGene.out.tab` generated with >20,000 non-zero gene entries. Mapping rate >60%. File uploaded to S3. DynamoDB `status = ALIGNED`. All checklist items pass.

### 6.3 Phase 2 — Per-Tissue Pilot (2–3 days, ~$50–150)

**Goal:** Validate pipeline at tissue scale, benchmark against published figures.

**Configuration:** 2 tissues × 30–40 samples each (liver and brain recommended — known reference expression profiles). 10–20 `r7a.2xlarge` Spot instances.

**Instance configuration benchmark:** Compare alignment time against the published 5.48h/worker figure for `r7a.2xlarge`. If observed time deviates >20%, investigate: wrong instance type, wrong STAR version, wrong thread count, or EFS throughput limitation. This calibration step catches misconfiguration before committing to full-scale costs. [Source: performance]

**Scientific validation:** Cross-reference with GTEx v10:
- Pearson r > 0.80 on log2-transformed median expression vs. GTEx v10 median TPM for liver
- r < 0.80 indicates a systematic error (wrong count column, wrong STAR parameters, GTF version mismatch, DESeq2 formula error) [Source: critical-review]

**Tissue-specific marker expression checks:**
- Liver: ALB (albumin), CYP3A4 — must be top 1% expressed
- Brain: MBP (myelin basic protein), GFAP — must be top 5% expressed
[Source: performance, critical-review]

**Success criteria:** [Source: maintainability]
- Cost ≤ $150 for 80 samples
- Wall-clock ≤ 8 hours
- Mapping rate ≥ 60% for ≥90% of samples
- GTEx Pearson r > 0.80 for both pilot tissues
- Size factor spread 0.3–3.0 (wider spread indicates batch effects or contamination)

### 6.4 Phase 3 — Scalability Test (1–2 days, ~$100–200)

**Goal:** Validate 5-tissue parallel execution and EFS behavior under load.

**Configuration:** 5 tissues × ~400 samples, 50 `r7a.2xlarge` Spot instances.

**Key validations:**
- EFS throughput sufficient: 50 workers initializing simultaneously should complete in <5 minutes with 300 MB/s provisioned throughput
- SQS heartbeat renewal functioning under extended jobs
- DynamoDB conditional writes preventing duplicate processing at scale
- AWS Budgets daily alert fires correctly
- AutoScaling scale-down when queue empties

**Missing benchmark items to measure during this phase** (record for future runs): [Source: performance]
- `fasterq-dump` throughput vs. SRA file size distribution
- Per-tissue early stopping rate (samples failing QC gates)
- EFS behavior at 50 workers

**Success criteria:** 5 tissues complete successfully. All mapped rate histograms show expected distribution. Zero duplicate count files in S3 (confirming conditional DynamoDB writes work).

### 6.5 Phase 4 — Full Production Run (~22 hours, ~$370–600)

**Pre-production gates:**
1. Phases 0–3 all passed
2. All 30+ items in §7 Pre-Production Checklist verified
3. AWS Budgets alerts configured ($150/day, $5,000 total)
4. EC2 Spot vCPU quota increased to 800+
5. Reproducibility test: re-run DESeq2 normalization for one pilot tissue from existing count files without re-aligning; output must be bit-for-bit identical when `set.seed()` is called in the R script [Source: maintainability]

**Canary rollout:** Submit 20 tissues in **waves of 5**, with a 30-minute hold between waves to catch systematic failures early. If a systematic failure is detected (e.g., malformed GTF or wrong strandedness column) in the first 5 tissues, the blast radius is limited to those tissues while the remaining 15 are paused. [Source: maintainability]

**Monitoring during run:**
- Batch dashboard: queue depth, failed jobs, running jobs
- CloudWatch: DLQ depth >0 alarm, OOM event alarm
- DynamoDB: item counts by status in each tissue
- AWS Cost Explorer: daily spend vs. $150 budget

**Intermediate checkpoint at 50% completion:** Review mapping rate distribution across samples. If systemic low-mapping patterns emerge, pause and investigate before spending remaining compute budget. [Source: security]

### 6.6 Phase 5 — Output Quality Validation (Post-Run)

**Housekeeping gene variance check:** ACTB, GAPDH, B2M should have CV < 0.3 within a tissue after normalization. High variance in housekeeping genes indicates normalization failure. [Source: performance]

**Tissue-specific marker expression:** Confirm tissue-specific markers appear in top expression quantiles (§6.3 list).

**PCA clustering:** Samples from the same tissue should cluster together. Outliers > 3 SD from tissue centroid flagged for manual review.

**Size factor distribution:** 0.3–3.0 for all samples. Values outside this range indicate potential contamination or library prep failures.

**Final reproducibility test:** Re-run normalization for 3 tissues. Outputs must be bit-for-bit identical.

---

## 7. Pre-Production Checklist

Organized into four categories. All items must be verified before Phase 4 production run.

### Infrastructure

- [ ] VPC: no public IPs, all compute in private subnets
- [ ] Single AZ: all Batch compute environments, EFS, SQS in same AZ
- [ ] S3 Gateway Endpoint for VPC: verify no NAT Gateway charges after smoke test
- [ ] DynamoDB Gateway Endpoint for VPC
- [ ] EFS One Zone mounted at `/mnt/efs/star-index/GRCh38/ensembl-r111/star-2.7.10b/`
- [ ] EFS provisioned throughput: 300 MB/s
- [ ] IMDSv2 enforced: `HttpPutResponseHopLimit=1` in launch template
- [ ] SCPs deployed at Organizations level: deny IMDSv1, deny S3 public access unblocking
- [ ] Four IAM roles configured with per-stage, per-sample-path conditions
- [ ] KMS customer-managed key: per-role encrypt/decrypt grants
- [ ] S3 Object Lock COMPLIANCE mode on `atlas-results` (3-year) and `atlas-logs` (7-year)
- [ ] S3 HTTPS-only bucket policies on all `atlas-*` buckets
- [ ] AWS Budgets: daily $150 alarm + total $5,000 alarm (SNS notification)
- [ ] EC2 Spot vCPU quota: 800+ approved
- [ ] Three Batch job queues configured with correct instance types per stage
- [ ] Normalization queue: On-Demand only (not Spot)
- [ ] DynamoDB GSI on `(status, tissue)`
- [ ] Security Hub and AWS Config enabled

### Pipeline Correctness

- [ ] `--quantMode GeneCounts` in STAR command (not `--soloType CB_UMI_Simple`)
- [ ] `--outSAMtype None` in STAR command (no BAM output)
- [ ] `fasterq-dump` (not `fastq-dump`) in download container
- [ ] `primary_assembly.fa` (not `toplevel.fa`) used for STAR index build
- [ ] `DESeqDataSetFromMatrix` (not `tximport`) in DESeq2 script
- [ ] `linuxParameters.sharedMemorySize = 35840` in Stage 2 Batch job definition
- [ ] SQS visibility timeout = 43,200 seconds (12 hours)
- [ ] SQS heartbeat thread calling `ChangeMessageVisibility` every 30 minutes
- [ ] SRA S3-direct config (`user-settings.mkfg`) baked into Stage 1 container image
- [ ] `vdb-dump --info` verification before each download
- [ ] DynamoDB conditional writes with `ConditionExpression` for status transitions
- [ ] `validate_reads_per_gene()` schema check before every DynamoDB write
- [ ] RSeQC `infer_experiment.py` strandedness inference per sample (200k-read subsample)
- [ ] Idempotent cleanup order: S3 ETag verify → DynamoDB write verify → local delete

### Reproducibility

- [ ] All ECR images tagged with 40-character git SHA
- [ ] `latest` tag absent from all job definitions and launch templates
- [ ] `prod-YYYYMMDD` tag on production images (exempt from ECR lifecycle)
- [ ] `renv` lockfile committed for R/Bioconductor packages
- [ ] `requirements.txt` with SHA-256 hashes for Python packages
- [ ] STAR version encoded in EFS mount path
- [ ] `run_metadata.json` template validates: FASTA MD5, GTF MD5, STAR version, DESeq2 version
- [ ] `run_id` scoped in all S3 output paths
- [ ] Bit-for-bit reproducibility test: re-run normalization from existing count files

### Scientific Validation

- [ ] Mapping rate >60% for ≥90% of pilot samples
- [ ] GTEx v10 Pearson r >0.80 for 3 pilot tissues (liver, brain, heart)
- [ ] Tissue-specific markers in expected expression quantiles
- [ ] PCA: samples cluster by tissue, no gross outliers
- [ ] Size factors in range 0.3–3.0
- [ ] Housekeeping gene CV <0.3 within each tissue
- [ ] Strandedness distribution documented in `run_metadata.json` per tissue
- [ ] SBOM for each container image stored in `atlas-logs/sbom/`

---

## Appendix A — Summary of Key Configuration Values

| Parameter | Value | Rationale |
|-----------|-------|-----------|
| Alignment instance | `r7a.2xlarge` | Empirically fastest/cheapest (5.48h/worker benchmark) |
| Samples per container | 15 | Amortizes 8-min index load, saves ~967 job-hours |
| Index distribution | EFS One Zone, 300 MB/s provisioned | No SPOF, no scaling ceiling, managed service |
| SQS visibility timeout | 43,200 s (12 hours) | Covers worst-case 15-sample batch (~10 hours) |
| SQS heartbeat interval | 30 minutes | Renews visibility timeout continuously |
| Docker shared memory | 35,840 MiB (35 GB) | STAR `--genomeLoad LoadAndKeep` requirement |
| STAR mode | `--quantMode GeneCounts` | Bulk RNA-seq (NOT STARsolo) |
| BAM output | `--outSAMtype None` | Prevents +$1,600/month storage catastrophe |
| STAR reference | `primary_assembly.fa` | Excludes scaffold/haplotype sequences |
| Download tool | `fasterq-dump` | Multi-threaded; `fastq-dump` is legacy |
| DESeq2 input | `DESeqDataSetFromMatrix` | For STAR GeneCounts output |
| Normalization instances | `r5.xlarge` On-Demand | Avoid Spot interruption mid-DESeq2 |
| Recommended budget | $600–700 | Empirical baseline $477 + 20–30% buffer |
| Daily cost alert | $150/day | Anomaly detection (financial + security signal) |
| Spot price cap | $0.40/hr | Prevents runaway spend during Spot price spikes |

---

## Appendix B — Cross-Dimension Trade-off Summary

| Decision | Dimension Primarily Affected | Cross-Dimension Effect |
|----------|----------------------------|----------------------|
| EFS vs NFS for index | Infrastructure (complexity) | Removes ~60-worker cost ceiling; slight cost increase vs. NFS-on-EC2 |
| 15 samples/container | Infrastructure (fault isolation) | Requires 12-hour SQS timeout, --shm-size 35g, and conditional DynamoDB writes |
| r7a.2xlarge instance | Cost (compute) | Saves ~$150–200 vs r5.4xlarge; requires AMD-compatible container builds |
| BAMs disabled | Cost (avoidance) | Reduces Science optionality (no BAMs for IGV visualization); BAMs regenerable from SRA |
| Scripts baked into container | Containerization (supply chain) | Reduces operational agility during development vs S3-script approach |
| Single-AZ pinning | Infrastructure (resilience) | Eliminates cross-AZ charges; entire pipeline unavailable if AZ fails |
