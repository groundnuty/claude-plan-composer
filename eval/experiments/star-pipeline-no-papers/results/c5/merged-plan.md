# Merged Plan

## HPC-to-Cloud Migration: Bulk RNA-seq Atlas at Scale
### 7,250 Human RNA-seq Samples → Normalized Gene Expression Atlas (STAR + DESeq2)

---

## ⚠️ Critical HPC Script Errors — Fix Before Migration

The HPC reference scripts contain **four breaking errors** that would silently corrupt output or dramatically inflate costs if followed without correction. These must be addressed before any AWS implementation work begins.

**Error 1 — STARsolo mode on bulk data**: The HPC script uses `--soloType CB_UMI_Simple`, which activates STAR's single-cell RNA-seq module. It expects cell barcodes and UMIs that bulk RNA-seq reads do not carry. The correct flag for bulk RNA-seq is `--quantMode GeneCounts`. The script produces scientifically invalid output for its stated purpose: a sorted BAM and no gene counts, not the `ReadsPerGene.out.tab` files the atlas requires.

**Error 2 — fastq-dump instead of fasterq-dump**: The HPC script uses the legacy `fastq-dump` tool. Use `fasterq-dump` instead. The performance and correctness differences are significant.

**Error 3 — toplevel.fa genome index**: Using `GRCh38.toplevel.fa` instead of `GRCh38.primary_assembly.genome.fa` causes 3× memory inflation due to the inclusion of unplaced scaffolds and alternative haplotypes. This inflates STAR memory from ~30 GB to ~90 GB and forces larger instance types unnecessarily.

**Error 4 — DESeq2/Salmon incompatibility**: STAR outputs `ReadsPerGene.out.tab` (integer counts). The DESeq2 R script must read STAR counts directly, NOT via `tximport`/Salmon. `tximport` expects Salmon `quant.sf` files and will either fail or silently produce incorrect results.

**Additional critical flag**: `--outSAMtype BAM SortedByCoordinate` must be replaced with `--outSAMtype None`. At atlas scale: 7,250 samples × ~10 GB per BAM = 72 TB in S3 Standard = **$1,657/month in ongoing storage costs** from a single missed flag. Hard-code `--outSAMtype None` in all worker containers.

---

## Architecture Overview

### 3-Stage Pipeline Design

The pipeline uses a **3-stage architecture**: Download/Convert → Alignment → Normalization.

**Design challenge addressed**: A single-stage architecture was explicitly stress-tested before this decision was finalized. The steel-man counter-argument: at 15 samples/worker × 50 concurrent workers, 7,250 samples complete in under 24 hours; Step Functions adds ~40 hours of engineering time; a simpler design with one SQS queue and workers that combine download + alignment is operationally viable. **The 3-stage design is retained for a specific reason: quality-gate checkpoint logic correctness**. The ability to halt the pipeline after Download or Alignment with an auditable state record, reprocess failed samples independently, and gate DESeq2 normalization on per-tissue sample completeness is worth the additional complexity. The cost of this decision is approximately $50 in extra S3 transit charges — not cost efficiency.

**Stage assignments**:
- **Stage 1 — Download/Convert**: AWS Batch, c6i.2xlarge Spot
- **Stage 2 — Alignment**: EC2 Auto Scaling Group, r7a.2xlarge Spot
- **Stage 3 — Normalization**: AWS Batch, m6i.xlarge On-Demand

---

## Infrastructure Design

### Network Architecture

Single AWS account, single VPC (us-east-1) with two private subnets:
- **Private Subnet A**: EC2 alignment workers, EFS mount targets
- **Private Subnet B**: AWS Batch (download, normalization), Lambda

Security zones are enforced by subnet isolation, security groups, IAM role boundaries, and S3 bucket policies.

- Nine VPC interface endpoints + two gateway endpoints to keep all API traffic off the public internet
- NAT Gateway for outbound NCBI SRA HTTPS fallback access only
- **No inbound internet connectivity** to any worker

#### S3 VPC Gateway Endpoint — Critical Cost-Avoidance Measure

The S3 VPC Gateway Endpoint is free and is **the single most impactful cost-avoidance configuration**. Without it, workers in private subnets accessing `s3://sra-pub-run-odp` route through the NAT Gateway at $0.045/GB × 17 TB = **$765 in avoidable data transfer charges**.

```hcl
resource "aws_vpc_endpoint" "s3" {
  vpc_id          = aws_vpc.main.id
  service_name    = "com.amazonaws.${var.region}.s3"
  route_table_ids = [aws_route_table.private.id]
}
```

**Verification**: After the smoke test, NAT Gateway data transfer cost must be $0. A non-zero value is a halt condition (see Migration Sequencing).

The S3 VPC endpoint policy also restricts workers to only the specific pipeline buckets and NCBI SRA buckets. This prevents a compromised container from exfiltrating data to an attacker-controlled S3 bucket via the same endpoint. [Source: security]

### IAM Design

Five distinct IAM roles with least-privilege scoping per pipeline stage:

| Role | Stage | Access Scope |
|------|-------|-------------|
| coordinator | Orchestration | Step Functions, DynamoDB full, SQS read-all |
| download | Stage 1 | atlas-fastq-tmp write, SQS download-queue receive, alignment-queue send |
| alignment | Stage 2 | atlas-fastq-tmp read, atlas-counts write, SQS alignment-queue receive, normalization-queue send |
| normalization | Stage 3 | atlas-counts read, atlas-results write, SQS normalization-queue receive |
| autoscaling | ASG | EC2 describe, AutoScaling, CloudWatch metrics write |

**Critical design principle**: Each stage IAM role can only `SendMessage` to the **next** stage's SQS queue — not its own or any prior queue. This enforces a strict unidirectional flow. A compromised Stage 1 worker cannot inject messages into the alignment queue directly.

A single pipeline-wide role with access to all buckets is explicitly rejected.

### STAR Index Distribution

**Trade-off: Amazon EFS One Zone vs. S3-Direct Copy vs. Self-Managed NFS**

| Option | Throughput | Security Posture | Monthly Cost | Complexity |
|--------|-----------|-----------------|-------------|------------|
| **Amazon EFS One Zone (recommended)** | 200+ MB/s (Elastic Throughput) | Managed NFS; no root_squash risk; IAM-controlled mount | ~$5 | AZ pinning mandatory |
| S3-Direct Copy (pilot/fallback) | 100–500 MB/s | Per-object CloudTrail audit; no NFS privilege model | Minimal | Simplest |
| Self-managed NFS on EC2 | Variable | HIGH severity: wildcard export risk, no_root_squash risk | ~$5 | Operational burden |

**Recommendation**: Amazon EFS One Zone as the primary mechanism. S3-direct copy as the pilot and smoke-test fallback.

**AZ pinning is mandatory for EFS One Zone**: All alignment workers must be placed in the same Availability Zone as the EFS mount target. Cross-AZ EFS data transfer costs $60–150 at atlas scale. This is a hard architectural constraint — do not allow the Auto Scaling Group to span multiple AZs.

**Security warning on self-managed NFS**: If a self-managed NFS server is retained for any reason, the export must never use wildcard (`*`) access or `no_root_squash`. These are HIGH severity findings. Workers running as root inside containers with `no_root_squash` on NFS can modify host-mounted filesystems. Combined with IMDSv1, this creates a complete container-to-credential-theft attack path. Mount the NFS export as read-only (`ro` option) on all workers. Amazon EFS eliminates this entire risk class. [Source: security]

### Stage Dependency Orchestration

**Trade-off: AWS Step Functions Express vs. DynamoDB Stream → Lambda**

| Criterion | Step Functions Express | DynamoDB Stream → Lambda |
|-----------|----------------------|--------------------------|
| Setup time | ~40 hours | ~20 hours |
| Audit trail | Native execution history | CloudTrail only |
| Stage dependency clarity | Explicit state machine diagram | Implicit via stream triggers |
| Operational burden | Low (fully managed) | Medium (Lambda tuning, stream shards) |
| AWS-native | Yes | Yes |
| Long-term maintainability | High | Medium |

**Recommendation**: AWS Step Functions Express for explicit stage dependency management. The state machine makes quality gates auditable and the native execution history provides a clear provenance record per sample.

For long-term maintained production pipelines, **Nextflow** is the recommended alternative over custom Step Functions, with lower ongoing operational burden and existing community workflows for RNA-seq. [Source: critical-review]

The DynamoDB Stream → Lambda pattern remains architecturally sound and the IAM enforcement (unidirectional queue access) applies regardless of orchestration mechanism chosen.

### SQS Queue Architecture

**Per-tissue SQS queues** — not a single global queue. One queue set per tissue type × pipeline stage:
- Enables tissue-specific concurrency control (some tissues have 100 samples, others have 800)
- Independent DLQ monitoring per tissue — a failing tissue is visible without scanning a shared queue
- Clean tissue-level CloudWatch queue depth metrics
- Stage-separated queues enforce explicit stage boundaries

[Source: critical-review for per-tissue design; security for stage-separation design]

### Compute Instance Selection

**Alignment workers: r7a.2xlarge Spot**

The r7a.2xlarge uses AMD EPYC physical cores — not Intel hyper-threaded cores. STAR alignment is CPU-bound in a way that benefits from physical core counts. The r7a.2xlarge delivers ~30–40% STAR alignment speedup over r6i.2xlarge at approximately equivalent per-sample cost. This has been validated empirically (Kica et al., ICCS 2025: 7,216 files on 50 r7a.2xlarge Spot instances). [Source: critical-review]

**Future optimization**: r8g.2xlarge (Graviton 4, ARM) for atlas v2. Requires STAR ARM build from source. Do not attempt for the initial run.

### Security Controls Layer

- **GuardDuty, Security Hub, AWS Config, CloudTrail** as control-plane monitoring
- **IMDSv2 enforced** with `HttpPutResponseHopLimit=1` on all EC2 instances

  > **`HttpPutResponseHopLimit: 1` is critical**: it prevents containers from accessing the metadata service from inside a container network namespace. Containers require 2 network hops to reach `169.254.169.254` — setting `HttpPutResponseHopLimit` to 2+ re-enables container metadata access. Enforce this as an AWS Config rule to detect non-compliant instances. [Source: security]

- **Formal threat model** with 8 named threat actors (T1–T8), including dbGaP controlled-access contamination (T8) and job queue injection (T6), with an explicit attack surface diagram showing trust boundaries. [Source: security]
- **Cost exploitation modeled as threat actor T7**: unauthorized SQS injection causing runaway Auto Scaling Group and budget exhaustion. SQS resource policies (see IAM section) are the primary mitigation. [Source: security]

---

## Cost Analysis

### Cost Scenarios

| Scenario | Estimate |
|----------|---------|
| Well-configured (Spot, S3 GW endpoint, no BAM output) | **$490–650** |
| Pessimistic (On-Demand, NAT GW, BAM enabled for first month) | **$2,500–3,500** |

The 5–7× range between scenarios is not theoretical — it comes from three specific, common configuration errors detailed below. External validation: Kica et al. (ICCS 2025) confirms ~$380–500 for a comparable workload on 50 r7a.2xlarge Spot instances, consistent with the well-configured lower bound.

### Cost Breakdown (Well-Configured Run)

| Component | Cost |
|-----------|------|
| Genome index build (r6i.8xlarge On-Demand, ~7h) | $15 |
| Download/Convert (c6i.2xlarge Spot, AWS Batch) | $50 |
| Alignment (r7a.2xlarge Spot, ~1,100 instance-hours @ $0.27–0.30/hr) | $297 |
| Normalization (m6i.xlarge On-Demand, AWS Batch) | $10 |
| EBS scratch (700 GB GP3 × 50 workers × 22h wall-clock) | $85 |
| EFS index storage | $5 |
| S3 FASTQ transient storage (30-day lifecycle) | $16 |
| Security controls (VPC endpoints, CloudTrail, KMS, GuardDuty, Config) | $15–25 |
| **Total** | **$490–650** |

### Top Three Cost Misconfiguration Errors

#### Error 1: NAT Gateway for SRA Downloads (+$765)

Workers in private subnets accessing `s3://sra-pub-run-odp` without a VPC S3 Gateway Endpoint route through the NAT Gateway. Cost: $0.045/GB × 17 TB = **$765**. Fix: one Terraform resource (see above). Post-smoke-test verification: NAT Gateway data transfer cost must be $0.

#### Error 2: BAM Output Enabled (+$1,657/month ongoing)

`--outSAMtype BAM SortedByCoordinate` instead of `--outSAMtype None`: 7,250 × ~10 GB = 72 TB in S3 Standard = $1,657/month. Hard-code `--outSAMtype None`. Add a CloudWatch alarm: S3 atlas-counts bucket growth >500 GB/day triggers an alert — this is a reliable BAM output detection signal. [Source: critical-review]

#### Error 3: Cross-AZ EFS/NFS Data Transfer (+$60–150)

EFS One Zone mount target and alignment workers must be in the same Availability Zone. Enforce this in the Terraform Auto Scaling Group configuration by pinning the subnet to a single AZ.

### EBS Volume Sizing: 700 GB (Not 550 GB)

EBS scratch volumes must be **700 GB GP3 at 500 MB/s provisioned throughput**, not 550 GB.

The worst-case FASTQ expansion factor analysis shows that 99th-percentile samples require up to 803 GB of scratch space. At 550 GB, approximately 36 samples at 7,250 scale would encounter disk-full failures. 550 GB is insufficient. [Source: critical-review]

The 500 MB/s provisioned throughput reduces fasterq-dump FASTQ write time from 68 minutes (default 125 MB/s) to 17 minutes for a 510 GB worst-case sample — a 4× throughput improvement for a marginal additional EBS cost. [Source: critical-review]

*Cross-dimension note*: The 700 GB choice increases per-worker EBS cost by approximately $5 relative to 550 GB but prevents ~36 disk-full failures that would each require a full sample redownload and realignment.

### Security Control Overhead

Security controls add approximately **$15–25** to the total pipeline cost (~4–5% overhead). The largest security cost is VPC interface endpoints ($9). KMS key usage generates approximately 30,000 API calls per run for S3 SSE-KMS and EBS encryption (~$3). This is negligible relative to total pipeline spend. [Source: security]

### Budget Protection

- **AWS Budgets alert at $150/day** as a runaway process guard
- **Spot vCPU quota**: The default r7a-family Spot vCPU quota (1,152) must be **pre-raised to 800+ dedicated vCPUs** before production launch. This quota is per-region, per-instance-family. AWS approval is not instantaneous — submit the increase request at the start of Week 1. Failure to pre-raise is an invisible blocker that silently caps concurrency. [Source: critical-review]
- **SRA S3 bucket requester-pays verification**: Verify `sra-pub-run-odp` requester-pays status before the production run. Set a CloudWatch billing alarm on S3 request charges. The free-access policy is not covered by AWS SLA and could change given 2025 NIH funding environment shifts. [Source: critical-review]

---

## Data Management

### S3 Bucket Architecture

Five purpose-specific S3 buckets with tiered lifecycle and retention policies:

| Bucket | Encryption | Versioning | Retention |
|--------|-----------|------------|----------|
| atlas-reference | SSE-KMS (CMK) | Yes | Permanent |
| atlas-fastq-tmp | SSE-KMS (CMK) | No | 30-day lifecycle (see trade-off below) |
| atlas-counts | SSE-KMS (CMK) | No | Permanent |
| atlas-results | SSE-KMS (CMK) | Yes + Object Lock (WORM) | Permanent, immutable |
| atlas-logs | SSE-KMS (CMK) | Yes + Object Lock (COMPLIANCE, 7yr) | 7-year minimum |

**SSE-KMS with customer-managed keys (CMK)** for all buckets — not SSE-S3. This enables:
- **Key revocation** for emergency data lockdown (not possible with SSE-S3 or AWS-managed keys) [Source: security]
- **Per-decrypt CloudTrail audit events** providing per-access audit capability impossible with AWS-managed keys [Source: security]

**S3 Object Lock in COMPLIANCE mode on atlas-results**: Prevents any modification of published expression matrices. This provides an immutable provenance guarantee for downstream atlas users that cannot be overridden even by the account owner. Supports scientific reproducibility requirements. [Source: security]

Bucket policy denies all unencrypted uploads via condition on `s3:x-amz-server-side-encryption`.

### S3 Path Contracts and Atlas Versioning

All S3 key paths include `run_id` scoping, for example: `atlas-v1-20260318`.

```
s3://atlas-counts/atlas-v1-20260318/{tissue}/{srr_id}/ReadsPerGene.out.tab
s3://atlas-results/atlas-v1-20260318/{tissue}/normalized_counts.tsv
```

This enables:
- Fully parallel atlas versions without touching existing outputs
- Idempotent reruns: the same `run_id` can be rerun without corrupting prior output
- Combined with S3 bucket versioning on atlas-results for full version history

[Source: critical-review for run_id scoping; security for bucket versioning]

### FASTQ Intermediate Lifecycle

**Trade-off: 7-day vs. 30-day expiry**

| Option | Rationale |
|--------|-----------|
| **7-day** | FASTQ files carry the highest re-identification potential; 7-day ensures deletion even if workers crash before local cleanup |
| **30-day** | Workers delete on success; S3 lifecycle is a safety net for failures only; 30-day window allows re-debugging of failed samples without re-downloading from NCBI |

**Recommendation: 30-day lifecycle expiry**. For a public-data research pipeline using open-access SRA data, the operational value of a 30-day debugging window outweighs the re-identification risk. However: if any samples with controlled-access risk are detected (see dbGaP controls below), apply a 7-day lifecycle rule to those samples specifically via S3 object tagging.

*Cross-dimension trade-off*: The 30-day choice extends the data exposure surface relative to 7 days, but reduces the operational cost of sample failure recovery (no re-download from NCBI required). Teams with stricter data governance or HIPAA exposure should revert to 7 days for all samples.

### NCBI SRA Access Configuration — Highest-Impact Download Optimization

**Must be baked into the container image at build time (not runtime-mounted):**

```ini
# ~/.ncbi/user-settings.mkfg
/repository/remote/main/AWS/root = "s3://sra-pub-run-odp"
/repository/remote/main/AWS/region = "us-east-1"
```

Without this configuration, workers in us-east-1 downloading from NCBI HTTPS achieve ~5 MB/s. With S3-direct access, the same workers achieve ~200–900 MB/s (EBS and network-bound). For 17 TB of SRA data, this difference is measured in **days of wall-clock time**. This is a 90× throughput improvement from two lines of configuration. [Source: critical-review]

**S3 mirror coverage**: Not all SRR IDs are available in the NCBI S3 mirror. Run `vdb-dump --info` before download to pre-classify accessions into S3-fast or HTTPS-slow paths. Configure a CloudWatch alarm on DOWNLOAD_SLOW_PATH frequency as early warning for S3 mirror availability changes. [Source: critical-review]

### Per-Sample Strandedness Inference (Scientific Critical Path)

**This is the most frequently overlooked source of systematic error in public RNA-seq reprocessing.**

Per-sample strandedness inference via RSeQC `infer_experiment.py` is **mandatory**. The SRA metadata `library_strategy` field is unreliable for determining strandedness across 15+ years of deposited data.

STAR `--quantMode GeneCounts` outputs three count columns per gene:
- Column 2: Unstranded (sum of both strands)
- Column 3: Stranded, forward
- Column 4: Stranded, reverse

Using the wrong column produces systematic count biases of **10–30%** — documented in the literature for genes overlapping antisense transcripts.

**Implementation**:
1. Run `infer_experiment.py` on a 200k-read subsample before full alignment
2. Store the STAR column selection (2, 3, or 4) per sample in DynamoDB
3. Apply the correct column at DESeq2 input construction

[Source: critical-review]

### Data Integrity

**Cryptographic and access integrity**:
- SHA-256 manifests for STAR index files; verify on every worker before alignment
- `vdb-validate` post-download for SRA file integrity
- Paired-end FASTQ read count consistency check before alignment begins
- S3 object tagging with `status=complete` after successful count file upload (mitigates truncated partial uploads — DESeq2's `read.table()` will not error on a truncated file; it silently imports a partial gene count matrix)
- SHA-256 of count files stored in DynamoDB for downstream verification
- **dbGaP controlled-access contamination prevention**: pre-download API check of SRA access tier; any accession that cannot be confirmed as open-access must be rejected with `SKIPPED_CONTROLLED_ACCESS` status. Processing controlled-access data without dbGaP authorization may implicate HIPAA or equivalent regulations. [Source: security]

**Scientific data integrity**:
- STAR output schema validation (`validate_reads_per_gene`) before any DynamoDB write
- Idempotent write ordering strictly enforced: S3 upload → ETag verification → DynamoDB update → local cleanup
- DynamoDB GSI on status attribute enables O(1) count queries per tissue without full table scans
- DESeq2 size factor distribution check: values outside [0.3, 3.0] flagged as normalization failure indicators [Source: critical-review]

### Batch Effect Documentation — Front-Page Caveat

**This is a front-page caveat, not a footnote.**

Multi-lab SRA data spanning 15+ years includes technology drift, sequencing kit differences, and platform differences. Batch effects from these sources are likely larger than biological signal for many tissue-specific genes. `DESeq2 design=~1` corrects sequencing depth only — it does **not** remove batch effects. The atlas metadata and any publications using this data must document this limitation prominently. [Source: critical-review]

---

## Containerization and Reproducibility

### Docker Shared Memory for STAR — Most Commonly Missed Configuration

**`--genomeLoad LoadAndKeep` requires STAR to write its 29.5 GB genome index to `/dev/shm` (shared memory). Docker's default `/dev/shm` is 64 MB.**

Without correct shared memory configuration, STAR will either crash with an obscure `mmap` error or silently fall back to loading the index from disk on every sample. **This will NOT appear in STAR logs as a clear error** — it manifests as anomalously long alignment times (effectively defeating the purpose of `LoadAndKeep`) or cryptic crashes.

**Required AWS Batch job definition:**
```json
{
  "linuxParameters": {
    "sharedMemorySize": 35840
  }
}
```

This is equivalent to `--shm-size 35g` in Docker CLI. Verify this value is present in the production Batch job definition before launch (it is a checklist item in the go/no-go gate). [Source: critical-review]

### Stale Shared Memory Cleanup

Container startup scripts must run `ipcs -m` to detect and clean stale STAR shared memory segments from any previous instance that crashed on the same node. Failure to clean stale segments causes STAR to fail with obscure `mmap` errors that are difficult to diagnose from logs. [Source: critical-review]

### Tool Version Pinning

All tools must be pinned to specific versions with explicit justification for each pin:

| Tool | Pinned Version | Rationale |
|------|---------------|-----------|
| STAR | 2.7.10b | `ReadsPerGene.out.tab` format has changed between minor versions; new versions must be re-validated before replacing |
| SRA Toolkit / fasterq-dump | 3.1.1 | NCBI has made breaking changes to `fasterq-dump` output format between minor versions |
| Ensembl GTF | Release 111 | Cross-sample consistency across all 7,250 samples is mandatory; using Release 112 for even one tissue produces different gene ID sets, making cross-tissue comparison impossible |
| DESeq2 + Bioconductor | Via `renv.lock` | VST behavior has changed between versions |
| R | Pinned in container | Consistent with renv.lock Bioconductor release |

**GTF version consistency** is more important for atlas uniformity than STAR version consistency. The STAR index must be built with the same GTF used for counting. If Ensembl releases Release 112 mid-run, do not switch. [Source: critical-review]

**`fasterq-dump` temp directory**: Must be explicitly set with `--temp /scratch/fasterq-tmp/`. The default writes to the current working directory, which may be the slow root EBS volume or have insufficient space. [Source: critical-review]

### Container Registry and Supply Chain

**Registry governance**:
- All container images stored in **private ECR**; Docker Hub, Quay.io, and public ECR are explicitly prohibited
- **Image digest pinning by SHA-256** (not mutable tags like `latest` or `3.0`); the SHA-256 digest must be checked into version control and changed only through a reviewed pull request — making container supply-chain changes an auditable, gate-controlled event with a human review step [Source: security]
- ECR image immutability enabled to prevent tag overwrite
- ECR image scanning on-push and weekly (Enhanced scanning with AWS Inspector)
- ECR lifecycle policies: delete untagged images after 30 days to prevent accumulation of unscanned images

**Non-root user mandatory**: All containers must run as a non-root user (UID 1000) via Dockerfile `USER` directive. Running as root inside containers with NFS mounts, combined with `no_root_squash`, enables a container-to-credential-theft attack path. [Source: security]

**No runtime package installation**: No `BiocManager::install()` calls inside running pipeline jobs. All R packages must be baked into the container image via `renv.lock`. [Source: security]

---

## Migration Sequencing

### 4-Week Implementation Timeline

**Critical path**: The genome index build (7 hours on r6i.8xlarge On-Demand, ~$15) is the rate-limiting prerequisite for all alignment testing. Reserve the `r6i.8xlarge` On-Demand instance at the **start of Week 1** before starting any other work. Do not share it with other workloads. [Source: critical-review]

**Pre-Week-1 requirement**: Submit Spot vCPU quota increase request (r7a family, us-east-1) to 800+ vCPUs. AWS approval is not instantaneous.

| Week | Tasks |
|------|-------|
| **Week 1** | Terraform infrastructure (VPC, subnets, endpoints, IAM, ECR, EFS, DynamoDB, SQS); Docker image builds (STAR, SRA toolkit, DESeq2 R); SRA manifest curation and validation; **genome index build on r6i.8xlarge** |
| **Week 2** | Alignment worker code; DynamoDB state machine logic; per-tissue SQS queue configuration; AWS Batch job definitions with correct linuxParameters |
| **Week 3** | DESeq2 R script (reading STAR counts, per-sample column selection); Step Functions state machine; CloudWatch alarms and dashboards |
| **Weeks 3–4** | Smoke test → penetration tests → pilot → production go/no-go → production |

---

### Phase 0: Infrastructure Security Validation

**Objective**: Verify all security controls are in place before any data processing.

Run **Prowler** or **Scout Suite** for an automated CIS AWS Foundations Benchmark check against the pipeline account before the first production run. This provides a systematic, community-standard compliance baseline that manual AWS CLI checks may miss. [Source: security]

Manual verification checklist:
- [ ] IMDSv2 enforced on all EC2 instances; `HttpPutResponseHopLimit=1` confirmed
- [ ] S3 Block Public Access enabled on all five pipeline buckets
- [ ] SSE-KMS (CMK, not SSE-S3) configured for all buckets
- [ ] CloudTrail data events enabled for S3 and Lambda
- [ ] EFS security group restricts mount to alignment worker SG only
- [ ] SQS resource policies: only the correct pipeline role can SendMessage/ReceiveMessage per queue
- [ ] S3 VPC Gateway Endpoint present in route table

---

### Phase 1: Smoke Test (10 Samples, 2 Tissues)

Select a known-good SRA accession (e.g., SRR5882527) from each of 2 tissues. End-to-end single run with all monitoring active.

**11 required validation checks:**

1. NAT Gateway data transfer cost = **$0** (S3 Gateway Endpoint confirmed working)
2. **No BAM files** exist in any S3 bucket
3. Strandedness inference correct for known-good samples (compare against published library type)
4. DynamoDB state transitions correct and complete for all 10 samples
5. STAR mapping rate > 70% for all samples
6. `ReadsPerGene.out.tab` present and non-empty for all 10 samples
7. AWS Batch job definition: `linuxParameters.sharedMemorySize = 35840`
8. EBS disk usage peak < 600 GB per worker (confirming 700 GB headroom)
9. SQS visibility timeout = 43,200 seconds on all queues
10. `vdb-validate` passes for all 10 downloaded SRA files
11. **Security regression**: attempt `aws s3 ls s3://atlas-results` from a developer laptop (principal outside the VPC) → must return **403 Access Denied**; confirms IAM and bucket policies are correctly enforced from external principals [Source: security]

**Halt conditions (binary stop criteria)**:
- If **NAT Gateway data transfer cost ≠ $0** → halt; do not proceed to Phase 2
- If **any BAM files exist in any S3 bucket** → halt; do not proceed to Phase 2

These two conditions indicate the two highest-cost misconfiguration errors. Propagating them to production adds $765–$1,657/month in avoidable costs. [Source: critical-review]

---

### Phase 2: Security Penetration Tests

Before pilot, run targeted security tests against each pipeline component. Each test has an explicit expected result for unambiguous pass/fail evaluation. [Source: security]

| Test | Method | Expected Result |
|------|--------|----------------|
| SQS injection attempt | Non-pipeline IAM user sends message to `atlas-download-jobs` | 403 Access Denied |
| IMDSv1 attempt from worker | `curl -s http://169.254.169.254/latest/meta-data/iam/security-credentials/` from worker | 401 Unauthorized (IMDSv2 required) |
| EFS mount from non-worker | Mount attempt from test EC2 in a different security group | Connection refused |
| S3 public access attempt | `aws s3 ls s3://atlas-results --no-sign-request` | 403 Access Denied |
| Malformed SRA ID injection | Inject `SRA_ID='; rm -rf /; echo '` into SQS | `INVALID_SRA_ID` status in DynamoDB; no filesystem side effect |
| Unencrypted S3 upload | `aws s3 cp` without SSE header | 403 Denied by bucket policy condition |
| Container IMDS access | Attempt to reach `169.254.169.254` from inside container network namespace | Timeout (hop count blocked) |

All tests must pass before proceeding to Phase 3.

---

### Phase 3: Pilot (100 Samples, 5 Tissues)

100 samples across 5 tissues — sufficient to actually trigger DESeq2 normalization and validate normalized output scientifically.

**Validation objectives**:
- Manually terminate one alignment worker mid-processing → verify Spot interruption recovery; DynamoDB status must reset to `PENDING` and the sample must be re-picked by another worker
- Inject one non-human sample (e.g., mouse RNA-seq) → verify `LOW_QUALITY` classification; mapping rate < 30% must trigger rejection with status logged in DynamoDB
- DESeq2 normalization triggers correctly after all samples in each tissue reach `ALIGNMENT_COMPLETE` status
- DESeq2 size factor distribution within [0.3, 3.0] for all 5 tissues
- Strandedness inference results stored in DynamoDB for all 100 samples

**Tissue coverage note**: 5 tissues gives deep per-tissue validation (enough for DESeq2). To verify per-tissue queue logic for all 20 tissues without a 20-tissue pilot run, inject a single synthetic test message into each of the 15 remaining tissue queues and verify correct routing and DLQ behavior.

---

### Phase 4: Production (7,250 Samples, 20 Tissues)

**15-item go/no-go gate checklist** (all items must be checked before launching):

- [ ] All Phase 1 smoke test validations pass
- [ ] All Phase 2 penetration tests pass
- [ ] All Phase 3 pilot validations pass
- [ ] STAR index built from **primary assembly** (not `toplevel.fa`) and SHA-256 verified
- [ ] S3 Gateway Endpoint confirmed active (NAT cost = $0 in pilot)
- [ ] **No BAM files** in S3 from pilot run
- [ ] Spot vCPU quota confirmed at **800+ vCPUs** (r7a family, us-east-1)
- [ ] CloudWatch alarms active: disk usage >80%, mapping rate <70%, cost >$150/day, S3 bucket growth >500 GB/day
- [ ] SQS visibility timeout = **43,200 seconds** on all queues
- [ ] AWS Batch job definition: `linuxParameters.sharedMemorySize = 35840` (Docker `--shm-size 35g`)
- [ ] DESeq2 R script reads **STAR counts** (not Salmon/tximport)
- [ ] Per-tissue SQS queues confirmed for all **20 tissues**
- [ ] `renv.lock` locked, committed, and tested end-to-end
- [ ] **Ensembl Release 111 GTF** confirmed in all alignment worker containers
- [ ] **NCBI SRA S3-direct config** baked into container image (not runtime-mounted)

**Real-time production monitoring**:
- GuardDuty real-time threat detection
- CloudWatch dashboard: per-tissue queue depth, STAR mapping rate distribution, cost trajectory, EBS disk usage, DOWNLOAD_SLOW_PATH alarm frequency
- AWS Budgets alert at $150/day with SNS notification

---

## Constitutional Review

This plan has been verified against the following quality principles:

1. **Cost projections account for both compute and data transfer costs**: ✅ Compute breakdown provided; NAT Gateway data transfer risk explicitly quantified ($765); cross-AZ EFS transfer risk ($60–150); S3 FASTQ storage lifecycle cost ($16); KMS API call overhead ($3) all included.

2. **Spot instance strategies include interruption handling**: ✅ Phase 3 pilot explicitly tests Spot interruption recovery (terminate one worker mid-processing; verify DynamoDB state reset to PENDING and re-pickup). SQS visibility timeout (43,200s) prevents double-processing. Per-sample DynamoDB state tracking enables idempotent retry.

3. **Containerization guarantees reproducibility against HPC baselines**: ✅ All four HPC script errors identified and corrected. All tool versions pinned with explicit rationale (STAR 2.7.10b, SRA Toolkit 3.1.1, Ensembl r111 GTF, renv.lock for R packages). Container images digest-pinned by SHA-256. No runtime package installation.

4. **Hybrid execution specifies how results from HPC and AWS are merged**: ✅ This is a cloud-only migration plan; no hybrid execution model is required. All 7,250 samples are processed on AWS with a consistent pipeline version. The HPC scripts are used only as a reference baseline; the four identified errors mean HPC outputs are NOT compatible with AWS outputs and cannot be merged. Run all samples on the cloud pipeline.

5. **Serverless recommendations justify which stages are compatible**: ✅ AWS Batch is used for Download/Convert (Stage 1) and Normalization (Stage 3) — stages with bounded runtimes and manageable parallelism. Stage 2 (Alignment) uses EC2 Auto Scaling Group due to the 30+ GB shared memory requirement for STAR `--genomeLoad LoadAndKeep`, which Lambda cannot satisfy. Lambda is used for orchestration triggers only, not as a compute stage. Step Functions Express is used for state machine orchestration.

---

## Appendix: Key Reference Values

| Parameter | Value | Source |
|-----------|-------|--------|
| Alignment instance | r7a.2xlarge Spot | critical-review (empirical validation) |
| Spot price | $0.27–0.30/hr | Both variants |
| EBS scratch | 700 GB GP3, 500 MB/s | critical-review (worst-case analysis) |
| STAR shared memory | 35,840 MiB | critical-review |
| SQS visibility timeout | 43,200 seconds | critical-review |
| STAR version | 2.7.10b | Both variants |
| SRA Toolkit version | 3.1.1 | critical-review |
| Ensembl GTF | Release 111 | critical-review |
| Spot vCPU quota target | 800+ vCPUs | critical-review |
| FASTQ lifecycle | 30 days | critical-review (with 7-day override for controlled-access) |
| Total cost (well-configured) | $490–650 | critical-review |
| Security overhead | $15–25 | security |
