# Merged Plan: Bulk RNA-seq Atlas Pipeline — HPC to AWS Cloud Migration

## 1. Executive Summary

This plan describes a production-grade AWS architecture for migrating a bulk RNA-seq atlas pipeline from SLURM HPC to cloud, processing 7,250 samples across 20 tissues using STAR alignment and DESeq2 normalization. The pipeline downloads SRA data from NCBI, aligns reads with STAR using `--quantMode GeneCounts`, and produces per-tissue normalized gene-count matrices suitable for downstream differential expression analysis.

**Recommended stack:** AWS Batch (Spot fleet) + AWS Step Functions + Amazon EFS + DynamoDB + five S3 buckets, all in us-east-1 co-located with NCBI SRA Open Data.

**Estimated cost:** $450–$600 with aggressive Spot pricing; up to $1,100 with mixed On-Demand fallback; absolute budget alert at $5,000.

**Critical pre-flight finding:** The provided SLURM reference scripts contain fundamental errors — including use of single-cell STAR mode instead of bulk RNA-seq mode — that would silently produce incorrect biological output. Section 2 documents these discrepancies in full. The pipeline must be authored from scratch against the paper specifications, not the HPC scripts.

---

## 2. Critical Pre-Flight: HPC Reference Script Discrepancies

> [Source: critical-review]

Before any infrastructure work begins, the team must understand that the existing SLURM scripts contain errors that would produce wrong scientific output even if the cloud infrastructure were perfect.

### 2.1 Wrong STAR Mode (Critical Correctness Bug)

The HPC `star.slurm` script uses `--soloType CB_UMI_Simple`, which invokes **STARsolo for single-cell RNA-seq**:

```bash
# EXISTING HPC SCRIPT — DO NOT USE
STAR --soloType CB_UMI_Simple \      # ← STARsolo: single-cell mode
     --soloCBwhitelist None \
     --outSAMattributes CR UR CY UY CB UB \
     --outFileNamePrefix STAR_"$i"
```

The task requires **bulk RNA-seq** with:

```bash
# CORRECT PARAMETERS FOR THIS PIPELINE
STAR --quantMode GeneCounts \        # bulk mode: gene-level counts
     --outSAMtype None \             # do not write BAM files
     --readFilesCommand zcat \
     --runRNGseed 42
```

These modes are fundamentally incompatible. `--soloType CB_UMI_Simple` produces cell-barcode/UMI count matrices; `--quantMode GeneCounts` produces gene-level read count tables. The HPC script is not a valid reference for this pipeline.

### 2.2 Missing GTF Annotation in STAR Index Build (Critical Bug)

The existing SLURM index-build script omits `--sjdbGTFfile`. Without the GTF annotation baked into the STAR index, `--quantMode GeneCounts` produces only splice-junction counts, not gene-level counts — silently generating biologically incorrect output. The STAR index must be built as follows:

```bash
STAR \
  --runMode genomeGenerate \
  --genomeDir /path/to/index \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.primary_assembly.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \     # ← REQUIRED; omitted in HPC script
  --runThreadN 32
```

### 2.3 Wrong DESeq2 Input Format

The DESeq2 reference script expects Salmon output (`quant.sf` via `tximport`). The AWS pipeline produces STAR `ReadsPerGene.out.tab` files. These formats are incompatible. The normalization container must be rewritten to read `ReadsPerGene.out.tab` directly; passing a `quant.sf` path to `tximport` will fail silently or produce an error.

Confirm strandedness (column 2 = unstranded; column 4 = reverse-stranded) from FASTQ metadata or `STAR Log.final.out` before selecting the count column.

### 2.4 Slower SRA Download Tool

Reference scripts use `fastq-dump` (legacy, single-threaded). This pipeline uses `fasterq-dump` (4× faster, multi-threaded). Not a correctness bug, but a significant throughput difference at scale.

### 2.5 Ensembl Release Choice (Most Impactful Performance Decision)

Use **Ensembl release 111** (29.5 GiB STAR index), not release 108 (85 GiB). The 12× size reduction produces less than 1% difference in mapping rates per Kica et al. 2024. This single choice governs STAR RAM requirements, index download time, EFS storage sizing, and worker instance type selection. It is the most impactful performance and cost decision in the entire pipeline.

**Conclusion:** The HPC scripts must not be used as reference implementations. All pipeline logic must be authored from scratch against the paper specifications.

---

## 3. Infrastructure Design

### 3.1 Region Selection

All infrastructure is deployed in **us-east-1**. NCBI SRA Open Data is hosted in us-east-1 and accessible at zero egress cost when processing within the same region. Cross-region deployment adds non-trivial egress fees and is not recommended.

### 3.2 VPC Architecture

> [Source: security]

```
VPC: 10.0.0.0/16
  ├── Private Subnet A: 10.0.1.0/24 (us-east-1a)  — Batch compute, EFS
  ├── Private Subnet B: 10.0.2.0/24 (us-east-1b)  — Batch compute, EFS
  ├── Public Subnet A:  10.0.10.0/24 (us-east-1a)  — NAT Gateway only
  └── Public Subnet B:  10.0.11.0/24 (us-east-1b)  — NAT Gateway only
```

**Rules:**
- No Batch worker instance receives a public IP address.
- All S3 and DynamoDB traffic routes through **VPC Gateway Endpoints** — eliminates all NAT Gateway data-processing charges for these services.
- All other AWS API traffic routes through **VPC Interface Endpoints** (avoids hairpinning through NAT):
  - `com.amazonaws.us-east-1.ecr.api`
  - `com.amazonaws.us-east-1.ecr.dkr`
  - `com.amazonaws.us-east-1.secretsmanager`
  - `com.amazonaws.us-east-1.logs`
  - `com.amazonaws.us-east-1.monitoring`
  - `com.amazonaws.us-east-1.batch`
  - `com.amazonaws.us-east-1.states`
  - `com.amazonaws.us-east-1.ssm`
- **NAT Gateway** is retained **only** for NCBI SRA HTTPS traffic (`prefetch`, `fasterq-dump`). This is the sole outbound internet path available to pipeline workers.

> [Source: critical-review — architectural context] This plan uses Amazon EFS (not NFS-on-EC2) for the STAR genome index (Section 3.6). This decision eliminates the $2,138 cross-AZ NFS data-transfer cost that would otherwise apply at full scale if workers in one AZ loaded a genome index from an NFS server in another AZ.

### 3.3 Orchestration Engine

**Trade-off: AWS Step Functions + AWS Batch vs. SQS + EC2 AutoScaling**

Both approaches are architecturally valid and backed by published benchmarks. This plan recommends **Step Functions + AWS Batch** as the primary design, while explicitly preserving the SQS+AutoScaling alternative for teams that warrant it.

#### Recommended Approach: Step Functions + AWS Batch

**How it works:**
- A Step Functions state machine defines the cross-tissue dependency graph: download → align → normalize, with a Map state running up to 20 tissues concurrently (`MaxConcurrency: 20`).
- AWS Batch manages job scheduling, EC2 Spot instance acquisition, Spot interruption retry, and CloudWatch Logs integration.
- Three separate Batch job queues and dedicated compute environments, one per pipeline stage:

| Queue | Compute Environment | Instance Family | vCPU | RAM | Storage |
|---|---|---|---|---|---|
| `download-queue` | Spot | c6i.2xlarge | 8 | 16 GB | 700 GiB EBS |
| `alignment-queue` | Spot, multi-type fleet | r7a.2xlarge primary | 8 | 64 GB | EFS-mounted index |
| `normalization-queue` | On-Demand | r7a.2xlarge | 8 | 64 GB | 100 GiB EBS |
| `large-file-queue` | Spot | r5d.4xlarge | 16 | 128 GB | 600 GiB NVMe |

Separate queues ensure that a download surge does not starve alignment jobs, and each queue can be tuned (instance type, priority, capacity) independently. Adding a new pipeline stage requires adding one Step Functions state and one queue — not modifying existing worker code.

**Strengths of this approach:**
- Durable state machine graph makes the cross-stage dependency graph explicit without custom polling code.
- AWS Batch handles Spot interruption retry at the job level natively.
- Native integration with CloudWatch, SNS, and EventBridge for failure escalation.
- Step Functions per-state-transition cost is negligible (~$0.25 total for 10,000 transitions across 7,250 samples).

**Weaknesses of this approach:**
- Batch scheduling introduces seconds-to-minutes of latency per job start versus immediate AutoScaling dispatch.
- For a pipeline running once or twice per year, the operational overhead of learning and maintaining Batch + Step Functions is real.
- Less fine-grained control over instance initialization scripts and early stopping than raw AutoScaling.

#### Alternative: SQS + EC2 AutoScaling

> [Source: critical-review] The critical-review plan validates this approach against published benchmarks (Kica et al. 2025) and argues it warrants serious consideration before defaulting to Batch. It offers lower scheduling latency, direct control over initialization scripts, and a simpler operational mental model for teams experienced with EC2.

If SQS + AutoScaling is chosen, mandatory requirements include:
- SQS visibility timeout ≥ 12 hours to cover worst-case alignment time without prematurely returning messages.
- Same-AZ pinning for all AutoScaling groups and shared resources.
- Health-check Lambda to auto-restart any shared index-serving infrastructure.
- Custom implementation of Spot interruption handling and per-stage DynamoDB state machine polling.

**Recommendation:** Teams with existing EC2 AutoScaling expertise should benchmark the SQS+AutoScaling approach in Phase 2 (Section 7) before committing to Batch. For teams new to cloud HPC, Batch reduces the operational surface at acceptable scheduling-latency cost.

> **Cross-dimension note:** The Step Functions choice does not meaningfully affect cost. It does affect Migration Sequencing complexity — the deployment checklist includes state machine validation as an explicit pre-run gate (Section 7.2).

### 3.4 Compute: AWS Batch with EC2 Spot Fleet

**Multi-instance-type Spot Fleet diversification** to maximize capacity availability:

- **Alignment workers:** `r7a.2xlarge`, `r5d.2xlarge`, `r5.2xlarge`, `r5.4xlarge` in a single Spot Fleet with `capacityOptimized` allocation strategy. This maximizes Spot availability at the cost of minor resource heterogeneity across instance types.
- **Large-sample routing:** [Source: performance] SRA files > 5 GB compressed are automatically routed to the `large-file-queue` backed by `r5d.4xlarge` (600 GB NVMe, 128 GB RAM). The routing decision is made by the Step Functions state machine based on file-size metadata fetched during the pre-flight manifest scan. This prevents disk exhaustion on the primary alignment fleet for outlier files.
- **Normalization:** On-Demand `r7a.2xlarge` to guarantee completion without Spot interruption. Total normalization cost is small (~$20).

**IMDSv2 Enforcement on all Batch compute environments:** [Source: security]

All EC2 instances in Batch compute environments must use IMDSv2 exclusively. Setting `HttpPutResponseHopLimit: 1` ensures that containers inside Docker (one network hop from the host) cannot reach the IMDS endpoint to steal temporary IAM credentials via SSRF — only the EC2 host itself can obtain credentials. This is a critical defense-in-depth control for containerized Batch jobs.

Launch template configuration applied to all compute environments:

```json
{
  "MetadataOptions": {
    "HttpTokens": "required",
    "HttpPutResponseHopLimit": 1,
    "HttpEndpoint": "enabled"
  }
}
```

**EC2 vCPU quota:** [Source: performance] Submit a quota increase request to **1,600 vCPU** in us-east-1 at least one week before the full-scale run (explicitly scheduled in Week 1 of the deployment timeline, Section 7.2). Failing to do this causes full-scale job submission to silently fail to launch instances — one of the most common and least-obvious full-scale run failures.

### 3.5 S3 Bucket Structure

**Trade-off: Five separate buckets vs. single bucket with prefix namespacing**

This plan recommends **five separate S3 buckets** (each with account ID suffix to prevent global name collisions):

| Bucket | Purpose | Object Lock | Versioning | KMS Key |
|---|---|---|---|---|
| `atlas-staging-{acct}` | SRA downloads, FASTQ intermediates | None | Optional | Pipeline CMK |
| `atlas-results-{acct}` | Final count files, normalized matrices | Compliance, 90 days | Enabled | Pipeline CMK |
| `atlas-reference-{acct}` | STAR index, GTF, SBOM, checksums | None | Enabled | Pipeline CMK |
| `atlas-logs-{acct}` | S3 access logs, CloudTrail, Batch logs | None | Disabled | Log CMK |
| `atlas-config-{acct}` | Manifests, run configurations | None | Enabled | Pipeline CMK |

**Rationale for five buckets over single bucket:**
- IAM roles are scoped to specific bucket ARNs. The alignment job role cannot even reference the results bucket ARN. This is a stronger isolation guarantee than prefix-based IAM conditions.
- S3 Object Lock in **Compliance mode with 90-day retention** on `atlas-results-{acct}` prevents deletion of finalized scientific outputs even by the bucket owner for 90 days after creation. Compliance-mode Object Lock cannot be applied selectively to prefixes within a shared bucket without per-object governance overhead; a dedicated results bucket with a bucket-level Object Lock policy is the clean solution.
- Block Public Access is configured at both the bucket level and the AWS account level, preventing future accidental public bucket creation.

**Single-bucket alternative acknowledged:** [Source: maintainability] A single bucket with documented prefix constants (e.g., `FASTQ_S3_PREFIX_TEMPLATE`) simplifies cross-prefix operations and reduces the number of resources to manage. For teams with lower security requirements or simpler operational models, this is a reasonable choice. It requires prefix-based IAM conditions and cannot use Compliance-mode Object Lock on a subset of the bucket.

**All buckets enforce KMS encryption via S3 bucket policy:** [Source: security] Any `PutObject` call that does not request KMS encryption is rejected — even if an IAM policy would otherwise permit it:

```json
{
  "Statement": [{
    "Effect": "Deny",
    "Principal": "*",
    "Action": "s3:PutObject",
    "Resource": "arn:aws:s3:::atlas-results-{acct}/*",
    "Condition": {
      "StringNotEquals": {
        "s3:x-amz-server-side-encryption": "aws:kms"
      }
    }
  }]
}
```

All data in transit is protected by HTTPS/TLS enforced via `aws:SecureTransport` condition in all bucket policies.

### 3.6 STAR Genome Index Distribution

**Trade-off: Amazon EFS vs. NFS-on-EC2 vs. S3-copy-per-worker**

This plan recommends **Amazon EFS** as the primary STAR genome index serving layer.

| Option | SPOF Risk | Cross-AZ Transfer Cost | Ops Burden | Startup Latency |
|---|---|---|---|---|
| **Amazon EFS (recommended)** | None (multi-AZ managed) | $0 (EFS pricing is per-GB, not per-transfer) | Low | 0 (index pre-loaded in EFS mount) |
| NFS-on-EC2 | High (server failure stalls all workers) | $2,138 at full scale if different AZ | High (server, health-check Lambda) | 0 |
| S3 → NVMe copy at startup | None | $0 | Low | 23–115 s per worker for 29.5 GiB |

**EFS configuration:**
- Mount point at `/mnt/efs/star-index/` on all Batch alignment worker instances.
- **Read-only mount enforced in the Batch job definition** — alignment workers cannot modify the shared index.
- EFS encrypted at rest using a dedicated KMS CMK.
- Index path stored in SSM Parameter Store at `/atlas/star-index/path`. Updating the genome release updates one parameter and requires no filesystem layout changes or container rebuilds.
- `atlas-reference-{acct}/star-index/release-111/` remains the authoritative archive in S3. EFS is the serving layer populated from S3 during pipeline initialization.

**NFS-on-EC2 rejection rationale:** [Source: critical-review] Cross-AZ NFS loading at full scale (7,250 workers × 29.5 GiB × $0.01/GB) costs **$2,138** — exceeding the entire compute cost in the optimistic estimate. While same-AZ pinning of the AutoScaling group eliminates this cost, it reduces Spot fleet availability by restricting to a single AZ. Amazon EFS eliminates both the SPOF risk and the cross-AZ cost trap simultaneously.

**S3-copy-per-worker as documented fallback:** [Source: performance] For pipelines exceeding 500 concurrent workers, EFS burst throughput credits may become a bottleneck. In that scenario, consider FSx for Lustre (provisioned throughput, S3-linked) or S3-to-NVMe copy at container startup, staggering worker launches across 5–10 minutes to smooth S3 request load (AWS Batch naturally provides this staggering).

### 3.7 IAM Roles, Permission Boundaries, and Secrets

Three tightly scoped IAM roles for pipeline stages, with cross-stage permission isolation:

| Role | Principals | Key Permissions | Explicitly Blocked |
|---|---|---|---|
| `atlas-download-role` | Batch download jobs | `s3:PutObject` on staging bucket; `secretsmanager:GetSecretValue` for NCBI API key; `dynamodb:UpdateItem` | All other buckets; `iam:*`; `ec2:*` |
| `atlas-alignment-role` | Batch alignment jobs | `s3:GetObject` from staging bucket; `s3:PutObject` to results bucket; `dynamodb:UpdateItem` | Write access to staging bucket; `iam:*` |
| `atlas-normalize-role` | Batch normalization jobs | `s3:GetObject` + `s3:PutObject` to results bucket (atlas prefix only); `dynamodb:UpdateItem` | All other buckets; `iam:*` |

**Permission Boundary applied to all roles:** [Source: security] A Permission Boundary blocks `iam:*`, `sts:AssumeRole`, and cross-region API calls even if a primary role policy is accidentally overly broad. This prevents privilege escalation regardless of future policy drift.

**Secrets Management:** The NCBI API key and any other credentials are stored in AWS Secrets Manager, retrieved at job runtime via the VPC Interface Endpoint. No credentials are embedded in container images, environment variables in Batch job definitions, or SSM Parameter Store plaintext.

**CloudTrail:** All `kms:Decrypt` calls are captured in CloudTrail, providing a complete audit trail for every access to encrypted pipeline data. DynamoDB Point-in-Time Recovery (PITR) is enabled for 35-day rollback. DynamoDB TTL is explicitly **disabled** — state records are retained indefinitely for audit.

### 3.8 Additional Security Controls

- **Pre-flight NCBI accession validation:** [Source: security] Before any Batch jobs are submitted, a Lambda validates all 7,250 SRR accessions against the NCBI Entrez API to confirm open-access status. If more than 1% return `controlled_access`, the pipeline halts and the controlled-access list is written to `atlas-config-{acct}/controlled-access-flags.json`.
- **SRA availability turbulence:** [Source: critical-review] SRA IDs that are valid during metadata collection may return 403/404 during `prefetch` months later. These must be treated as permanent failures after 3 retries and surfaced to a dead-letter queue for manual review — they must not block other samples.
- **truffleHog/gitleaks** pre-commit hook prevents any commit containing AWS access key patterns or NCBI API keys from reaching the repository.

---

## 4. Cost Analysis

### 4.1 Compute Cost Estimates

**Corrected baseline:** [Source: critical-review] The published Kica et al. 2025 figure of $96 per 1,000 SRA files covers STAR alignment only (approximately 70% of total pipeline wall time). The full pipeline including `fasterq-dump`, download, and S3 upload accounts for the remaining ~30%, raising the corrected per-1,000-file cost to approximately **$137 on-demand** (~$55 with 60% Spot discount).

| Stage | Unit | Quantity | Spot Rate | Subtotal |
|---|---|---|---|---|
| Download (c6i.2xlarge Spot) | sample | 7,250 | ~$0.04/sample | ~$290 |
| STAR alignment (r7a.2xlarge Spot, multi-type fleet) | instance-hour | ~21,000 | ~$0.032/hr | ~$672 |
| DESeq2 normalization (r7a.2xlarge On-Demand) | instance-hour | ~40 | ~$0.50/hr | ~$20 |
| STAR index build (r6i.8xlarge, one-time) | instance-hour | 12 | ~$2.50/hr | ~$30 |
| Spot interruption retry overhead (+10%) | — | — | — | ~$101 |
| **Compute total (Spot with retry)** | | | | **~$1,113** |

**Per-sample cost sanity check:** [Source: performance] ~$1,113 / 7,250 samples ≈ **$0.15/sample**, within the expected range of $0.05–$0.20/sample for bulk RNA-seq cloud processing. The performance plan's more optimistic estimate of $0.064/sample (total ~$460) represents a best-case scenario assuming no Spot retry overhead, minimal NAT costs, and combined download+alignment stages; it serves as a lower-bound sanity check.

**Recommended budget allocation:** [Source: critical-review]

| Scenario | Budget |
|---|---|
| Aggressive Spot, low interruption rate | $450–$600 |
| Realistic with contingency | $600–$800 |
| Mixed Spot + On-Demand fallback | up to $1,100 |
| AWS Budgets alert threshold | $5,000 (2× maximum) |

**Fargate Spot note:** [Source: maintainability] AWS Fargate Spot has been estimated at ~$360 for 7,250 files (~$50/1,000 files). However, Fargate does not support NVMe-backed instances, cannot mount EFS with the throughput STAR requires for memory-mapped index access, and lacks the large-sample routing capability needed for this workload. Fargate is not recommended for this pipeline.

### 4.2 Storage Costs

| Resource | Size | Monthly Cost | Duration | Total |
|---|---|---|---|---|
| Amazon EFS (STAR index, Ensembl r111) | 30 GiB | ~$9/month | 2 months | ~$18 |
| S3 FASTQ intermediate (peak concurrent) | ~230 GB | ~$5/month | 2 months | ~$10 |
| S3 STAR count files (permanent output) | ~560 GB | $13/month | ongoing | $13/month |
| EBS for download workers (700 GiB each) | per-instance | — | during run | ~$17 |
| DynamoDB, CloudWatch, ECR, SQS, Step Functions | — | ~$21/month | 2 months | ~$42 |
| **Storage total (active run period)** | | | | **~$87 + $13/month** |

### 4.3 Network Costs

**S3 traffic: $0** — VPC Gateway Endpoint routes all S3 GET/PUT through the private AWS backbone, eliminating all NAT Gateway data-processing charges for S3 access. This is the most impactful single network optimization.

**NCBI HTTPS (prefetch / fasterq-dump):** NAT Gateway data-processing at $0.045/GB. NCBI SRA Open Data in us-east-1 is accessed at zero egress cost; NAT Gateway fees apply only to HTTPS control-plane traffic, totalling approximately **$10–$45** for the full run.

**EFS cross-AZ:** Amazon EFS does not charge separately for data transfer between AZs within the same Region. This eliminates the $2,138 cross-AZ cost that applies to NFS-on-EC2 architectures. [Source: critical-review]

**BAM file storage warning — critical:** [Source: critical-review] If BAM files are uploaded to S3, storage costs of **$1,667–$10,005** accrue at full scale (7,250 samples × 10–60 GB × $0.023/GB-month). The `--outSAMtype None` STAR flag is **mandatory** for this pipeline. Only gene counts (`ReadsPerGene.out.tab`) are needed for DESeq2 normalization. Suppressing BAM output is the most impactful single configuration decision for storage cost.

### 4.4 Cost Monitoring

> [Source: security]

AWS Budgets configured with:
- Alerts at **$500 increments** from first dollar spent throughout the run.
- Automatic SNS notification to the team channel if total run cost exceeds **$5,000** (2× the expected maximum). A cost exceeding this threshold is a signal that something is wrong (e.g., BAM files being uploaded, workers in the wrong region, FASTQ lifecycle not triggering).
- Cost allocation tags on all resources: `pipeline=rna-atlas`, `stage={download|alignment|normalization}`, `run-id={uuid}` for post-hoc per-stage cost attribution.

---

## 5. Data Management

### 5.1 S3 Data Layout and Lifecycle Policies

```
atlas-staging-{acct}/
  samples/{SRR_ID}/sra/              — SRA files         (3-day lifecycle delete)
  samples/{SRR_ID}/fastq/            — FASTQ files       (7-day lifecycle delete)

atlas-results-{acct}/
  samples/{SRR_ID}/counts/           — ReadsPerGene.out.tab (~50 MB each)
  samples/{SRR_ID}/qc/               — STAR Log.final.out
  samples/{SRR_ID}/provenance.json   — per-sample provenance
  tissues/{tissue_id}/normalized/    — DESeq2 normalized count matrices
  tissues/{tissue_id}/run_metadata.json

atlas-reference-{acct}/
  star-index/release-111/            — STAR genome index (29.5 GiB)
  gtf/Homo_sapiens.GRCh38.111.gtf
  sbom/                              — Software Bill of Materials per image build
  checksums/                         — SHA256 manifests for index and GTF

atlas-logs-{acct}/
  s3-access-logs/
  cloudtrail/
  batch-job-logs/

atlas-config-{acct}/
  manifests/                         — SRR ID lists per tissue
  run-configs/                       — Run parameter snapshots
  controlled-access-flags.json       — Pre-flight accession check output
```

**Lifecycle policies:**
- SRA files: delete after **3 days**.
- FASTQ files: delete after **7 days**.
- Count files and atlas matrices: **permanent** (no expiry lifecycle).
- Logs: transition to S3 Glacier after **90 days**.

> [Source: maintainability] S3 path conventions are documented as shared constants (e.g., `FASTQ_S3_PREFIX_TEMPLATE = "s3://{bucket}/samples/{srr_id}/fastq/"`) used by both Stage 1 (writes) and Stage 2 (reads). If the path convention ever changes, only this constant needs updating — not the individual worker scripts.

### 5.2 FASTQ Staging Strategy

**Trade-off: S3-staged FASTQ vs. local-NVMe-only FASTQ**

This plan uses a **three-container architecture** (download, align, normalize — see Section 6.1), which requires FASTQ to pass through S3 as an intermediate store between stages.

| Approach | FASTQ Location | Added Storage Cost | Stage Independence |
|---|---|---|---|
| **S3-staged (this plan)** | `atlas-staging-{acct}/samples/{SRR_ID}/fastq/` | ~$10 total (7-day lifecycle) | Full: alignment re-runnable without re-downloading |
| Combined stage 1+2 (alternative) | Instance NVMe only | $0 | Reduced: download and alignment coupled in same job |

**Rationale:** The three-container approach allows each stage to be independently re-run, independently tested, and independently debugged. A failed alignment job can be retried from S3 without re-downloading from NCBI. The storage overhead is negligible (~$10 total at peak concurrency).

**Performance optimization note:** [Source: performance] Combining the download and alignment stages into a single Batch job eliminates approximately 109 TB of intermediate S3 writes (7,250 samples × ~15 GB FASTQ/sample) and removes the per-sample S3 PUT/GET round-trip. Teams optimizing for maximum throughput should benchmark this approach during Phase 3 (Section 7). The tradeoff is requiring STAR-capable (RAM-heavy) instances for download work.

**FASTQ cleanup timing race condition — critical:** [Source: critical-review] FASTQ files on local disk must be deleted only after STAR exits successfully **and** after S3 upload is confirmed. Implement cleanup with exit-code chaining:

```bash
run_star && upload_results && rm -rf /data/${SRR_ID}*
```

If S3 upload fails (network timeout, outage) and the script deletes local files regardless, the result is permanent data loss — the FASTQ is gone from both local disk and S3, and the sample must be re-downloaded from NCBI.

### 5.3 DynamoDB State Tracking

DynamoDB table `atlas-sample-state` tracks per-sample processing status.

**Primary key:** `srr_id` (String)

**Attributes:** `tissue_id`, `status`, `fastq_sha256`, `counts_sha256`, `compressed_size_bytes`, `mapping_rate`, `genes_detected`, `last_updated`, `error_message`

**Status transitions:**
```
PENDING → DOWNLOADING → DOWNLOADED → ALIGNING → ALIGNED → NORMALIZED
                                              ↘ LOW_QUALITY
          ↘ FAILED_DOWNLOAD                  ↘ FAILED_ALIGNMENT
```

**Global Secondary Indexes:**
- `tissue-status-index` (GSI on `tissue_id` + `status`): enables O(1) query for "all ALIGNED samples for tissue X" — the critical query before DESeq2 normalization. Without this GSI, a full table scan is required at the normalization stage, which becomes expensive at 7,250 rows. [Source: maintainability]

**Scheduling optimization:** [Source: performance] To unblock DESeq2 normalization for each tissue as early as possible, sort samples within each tissue by `compressed_size_bytes` (ascending) when populating Batch job queues. Smaller, faster-to-process samples complete first, reaching the 100-sample PASS threshold and unblocking DESeq2 for that tissue before large-file outliers finish.

**Idempotency:** Workers perform a DynamoDB conditional write before starting each stage, checking that status matches the expected prior value. This prevents concurrent workers from overwriting a later status with an earlier one:

```python
dynamodb.update_item(
    Key={'srr_id': srr_id},
    UpdateExpression='SET #s = :new_status',
    ConditionExpression='#s = :expected_status',
    ExpressionAttributeNames={'#s': 'status'},
    ExpressionAttributeValues={
        ':new_status': 'DOWNLOADING',
        ':expected_status': 'PENDING'
    }
)
```

**Configuration externalization:** [Source: maintainability] All tunable pipeline parameters (mapping rate threshold, minimum gene count threshold, minimum sample count per tissue before normalization) are stored in SSM Parameter Store. Workers read these at startup. Raising the mapping rate threshold from 60% to 70% requires updating one SSM parameter — no code change, container rebuild, or redeployment.

**Retention:** DynamoDB records have **no TTL** — they are retained indefinitely for audit. PITR enabled for 35-day rollback.

### 5.4 Data Integrity Verification

> [Source: security + performance — complementary union]

A three-stage checksum chain ensures data corruption between S3 upload and download is caught before influencing scientific output:

1. **STAR genome index:** SHA256 manifest stored in `atlas-reference-{acct}/checksums/star-index-release-111.sha256`. Alignment workers verify this checksum on first EFS access before processing any samples.
2. **FASTQ files:** SHA256 hash computed during download and stored in DynamoDB (`fastq_sha256` attribute). Alignment job retrieves and re-verifies the hash before invoking STAR. Hash mismatch triggers `FAILED_ALIGNMENT` status and halts the sample.
3. **Count files:** SHA256 of `ReadsPerGene.out.tab` stored in DynamoDB alongside the `ALIGNED` status transition. Normalization stage verifies before including the sample in the DESeq2 run.

### 5.5 Provenance and Metadata

A `provenance.json` file is written alongside each tissue's normalized output in `atlas-results-{acct}/tissues/{tissue_id}/`:

```json
{
  "pipeline_version": "1.2.0",
  "run_id": "20260318-144101",
  "genome_release": "Ensembl GRCh38.111",
  "star_version": "2.7.11b",
  "deseq2_version": "1.42.0",
  "gtf_sha256": "abc123...",
  "star_index_sha256": "def456...",
  "sample_list": ["SRR123456", "..."],
  "output_sha256": "ghi789..."
}
```

A `run_metadata.json` per tissue records the genome release, STAR version, DESeq2 version, sample list, and strandedness setting used, enabling exact reproduction of the normalization run from the same count files.

**Tissue name immutability:** [Source: maintainability] Tissue names are treated as **immutable IDs** after the first data write. Renaming a tissue ID requires data migration across S3 path prefixes and DynamoDB keys — this choice is effectively irreversible. A separate display-name mapping (in DynamoDB or SSM) allows display names to be updated without data migration.

### 5.6 Disk Sizing for Download Workers

> [Source: critical-review]

`fasterq-dump` creates a hidden temporary directory during SRA-to-FASTQ conversion. For a worst-case 30 GB SRA file:

```
30 GB SRA → 225 GB FASTQ output + 112 GB temp directory = 337 GB peak during conversion
```

The paper-recommended 550 GiB EBS has near-zero safety margin for worst-case files. **Use 700 GiB EBS** on all download-stage instances. The cost difference is negligible (~$0.0064/sample) but prevents silent disk-full failures that surface only as ambiguous pipeline errors.

Mandatory mitigations:
- Use `fasterq-dump --temp /scratch/tmp` to redirect temporary files to a predictable path with monitored space headroom.
- Never use the default `/tmp` on download instances — it may be backed by a small system volume.
- Files > 5 GB compressed are routed to the `large-file-queue` (r5d.4xlarge, 600 GB NVMe) to handle the expanded temp requirements automatically.

---

## 6. Containerization and Reproducibility

### 6.1 Container Strategy

**Trade-off: Three separate containers vs. single combined download+alignment container**

This plan recommends **three separate containers**, one per pipeline stage:

| Container | Base Image | Key Tools | Purpose |
|---|---|---|---|
| `atlas-download:{semver}-{sha}` | AL2023 (digest-pinned) | SRA Toolkit 3.1.1, awscli v2, python3 | Download SRA; run fasterq-dump; upload FASTQ to S3 |
| `atlas-align:{semver}-{sha}` | AL2023 (digest-pinned) | STAR 2.7.11b, samtools, python3 | STAR alignment; --quantMode GeneCounts; upload counts to S3 |
| `atlas-normalize:{semver}-{sha}` | bioconductor/bioconductor_docker (digest-pinned) | R 4.3, DESeq2 1.42.0, renv | Per-tissue DESeq2 normalization |

**Rationale for three separate containers:**
- Each stage has a single, clearly defined responsibility.
- Each container can be rebuilt and revalidated independently.
- Alignment workers do not carry SRA Toolkit (a complex, frequently-updated binary with its own CVE surface) as a runtime dependency.
- [Source: maintainability] Adding a new pipeline stage requires adding one container and one Step Functions state — not modifying existing worker code.
- The `atlas-download` and `atlas-align` containers can run on different instance types tuned for their respective workloads.

**Performance optimization alternative:** [Source: performance] Combining `atlas-download` and `atlas-align` into a single container amortizes the STAR index load (fixed per-instance rather than per-job) and eliminates ~109 TB of intermediate S3 writes across the full run. Teams hitting throughput bottlenecks in Phase 3 should benchmark this combined approach. The tradeoff is that STAR-capable (large-RAM) instances must be used even for pure download work.

**`latest` tags are prohibited in all production Batch job definitions.** All job definitions pin to a specific git-SHA tag (e.g., `atlas-align:1.2.0-a3f9c21`).

**Container size target:** < 2 GB per image (STAR binary ~100 MB, SRA Toolkit ~200 MB, R/Bioconductor container ~1.5 GB).

### 6.2 Supply Chain Security

> [Source: security — complementary union with maintainability operational controls]

**Base image pinning by digest (never by mutable tag):**

```dockerfile
FROM public.ecr.aws/amazonlinux/amazonlinux@sha256:abc123...
```

Never pull from Docker Hub at pipeline execution time. All images are pre-built and pushed to Amazon ECR during the CI/CD pipeline on every merge to `main`.

**SHA256 tool verification in Dockerfile:**

```dockerfile
RUN curl -L https://github.com/alexdobin/STAR/releases/download/2.7.11b/STAR_2.7.11b.zip \
    -o /tmp/STAR.zip && \
    echo "expected_sha256  /tmp/STAR.zip" | sha256sum -c && \
    unzip /tmp/STAR.zip
```

**No runtime package installation:** Containers must not execute `apt-get install`, `pip install`, or `R -e "install.packages()"` at job runtime. All tools are installed at build time. Runtime installs bypass the supply chain scan and can introduce malicious packages.

**ECR controls:**
- Amazon Inspector enabled; automated CVE scan on every image push.
- Deployment blocked if any **Critical CVE** is present.
- ECR image tags configured as **immutable** — pushing to an existing tag is rejected.

**Image signing:** [Source: security] Images signed with AWS Signer (Notation). ECR configured to reject unsigned images. Even if an attacker can push to ECR, unsigned images cannot be used in Batch job definitions.

**SBOM generation:** [Source: security] Each container build generates a Software Bill of Materials (SBOM) stored in `atlas-reference-{acct}/sbom/{image-name}-{version}.json`. This enables rapid CVE impact assessment when new vulnerabilities are disclosed, without requiring a full image re-scan.

**Batch job definition versioning:** [Source: maintainability] Batch job definition revisions are versioned separately from container images, creating a two-level versioning system. Updating a container image requires a deliberate job definition update — producing an auditable paper trail for every production change. Production job definitions are never modified in-place; they are superseded by new revisions.

**ECR lifecycle policy:** Keep last 10 tagged images per repository. Images currently used in production are tagged `prod-{YYYY-MM-DD}` to exempt them from the lifecycle rule, preventing accidental deletion of images that active Batch job definitions reference. [Source: maintainability]

**Tagging policy:**
- Every image is tagged with both a semantic version (e.g., `1.2.0`) and the full git SHA (e.g., `a3f9c21`) on every merge to `main`.
- `latest` exists as a convenience tag but is never used in production Batch job definitions.

**Pre-commit secret scanning:** truffleHog/gitleaks pre-commit hook blocks any commit containing AWS access key patterns, NCBI API keys, or other secrets.

### 6.3 R Package Management

R packages in the `atlas-normalize` container are pinned via an `renv` lockfile committed to the repository. The container build restores packages from the lockfile against a Posit Package Manager CRAN snapshot date, ensuring bitwise reproducibility of the R environment across rebuilds.

The Ensembl release and STAR version used to generate the count files are encoded as Docker build arguments and captured in image labels for queryability:

```dockerfile
ARG ENSEMBL_RELEASE=111
ARG STAR_VERSION=2.7.11b
LABEL ensembl.release="${ENSEMBL_RELEASE}" star.version="${STAR_VERSION}"
```

### 6.4 Validated STAR Parameters

> [Source: critical-review — corrections to HPC scripts; security — pipeline specification as authoritative source]

The alignment container entrypoint must use these STAR parameters for bulk RNA-seq:

```bash
STAR \
  --runThreadN 8 \
  --genomeDir /mnt/efs/star-index/ \
  --readFilesIn "${FASTQ_R1}" "${FASTQ_R2}" \
  --readFilesCommand zcat \
  --quantMode GeneCounts \       # bulk RNA-seq gene counts — NOT --soloType
  --outSAMtype None \            # suppress BAM output — saves $1,667–$10,005 in storage
  --outFileNamePrefix "/output/${SRR_ID}/" \
  --runRNGseed 42                # reproducibility across reruns
```

The DESeq2 normalization container reads `ReadsPerGene.out.tab` files directly — not Salmon `quant.sf` files. Column selection (column 2 = unstranded; column 4 = reverse-stranded) must be confirmed from library preparation protocol documentation or from `STAR Log.final.out` strandedness metrics before the normalization container is finalized.

---

## 7. Migration Sequencing

### 7.1 Phase Overview

| Phase | Scale | Goal |
|---|---|---|
| 0 | 1 sample, local Docker | Validate container correctness with real tools |
| 1 | Local / mocked AWS | Test state machine logic, DynamoDB transitions, failure isolation |
| 2 (Pilot) | 50 samples × 5 tissues | AWS infrastructure validation, cost calibration, security gate |
| 3 (Tissue scale) | 400 samples × 1 tissue | Throughput benchmarking, GTEx cross-validation, failure injection |
| 4 (Full scale) | 7,250 samples × 20 tissues | Production run |

All plans agree on the phased approach progressing from small to tissue-scale to full-scale, with tissue-level validation before committing to the full dataset.

### 7.2 Six-Week Calendar Timeline

> [Source: performance — 6-week calendar; maintainability — deployment checklist items; complementary union]

**Week 1 — Infrastructure Preparation**
- [ ] Build and push Docker images (download, alignment, normalization) to ECR; verify no Critical CVEs
- [ ] Build STAR genome index (Ensembl release 111; 1 day on r6i.8xlarge); generate SHA256 manifest
- [ ] Upload index to `atlas-reference-{acct}/star-index/release-111/`; sync to EFS mount
- [ ] Set up DynamoDB `atlas-sample-state` table with `tissue-status-index` GSI
- [ ] Deploy Step Functions state machine definition (Map state, MaxConcurrency: 20)
- [ ] Deploy all four Batch job queues and compute environments
- [ ] Populate SSM Parameter Store with all tunable parameters (mapping rate threshold, min genes, etc.)
- [ ] Configure S3 lifecycle policies, bucket policies (KMS enforcement, SecureTransport), Object Lock on results bucket
- [ ] Set up CloudWatch dashboard and SNS cost alerts (Section 4.4)
- [ ] **Submit EC2 vCPU quota increase request to 1,600 vCPU** — this must be done at least one week before the full-scale run; missing it causes silent launch failures at scale
- [ ] Run pre-flight NCBI accession validation for all 7,250 SRR IDs

**Week 2 — Phase 0 + Phase 1 Testing**
- [ ] **Phase 0:** Run one sample end-to-end on a single r7a.2xlarge Spot instance via local Docker; verify `ReadsPerGene.out.tab` gene count ≥ 15,000; confirm STAR mapping rate ≥ 70%; confirm GTEx correlation on single-sample output
- [ ] **Phase 1 unit tests (mocked):** [Source: maintainability] Mock `prefetch`/`fasterq-dump`/`STAR` binaries (exit 0/exit 1); test all DynamoDB state transitions including all failure codes; test S3 upload/download calls; test idempotency (submit same SRR ID twice; verify second invocation is a no-op); test conditional write collision (two workers racing to claim the same sample)
- [ ] Known-bad sample injection tests (Section 7.4)
- [ ] Security validation gate (Section 7.3) — must pass before Phase 2

**Week 3 — Phase 2: Pilot (50 Samples × 5 Tissues)**
- [ ] Submit 50-sample pilot run via Step Functions
- [ ] Verify Batch worker instances launch in private subnets, no public IPs
- [ ] Verify EFS mount-target availability in both us-east-1a and us-east-1b
- [ ] Verify S3 access routes via VPC Gateway Endpoint (not NAT Gateway — confirm via VPC Flow Logs)
- [ ] Measure actual cost per sample; compare to projected $0.15/sample; flag if > $0.20
- [ ] Verify Spot interruption recovery: manually interrupt one alignment instance via EC2 console; confirm the Batch job retries and completes
- [ ] Confirm dead-letter queue captures any permanently failed jobs
- [ ] Verify DESeq2 output schema regression test passes (Section 7.5)
- [ ] Confirm large-file routing: submit one SRR > 5 GB; verify it routes to `large-file-queue`

**Week 4 — Phase 3: Tissue Scale (400 Samples × 1 Tissue)**
- [ ] Process 400 samples for one representative tissue
- [ ] **GTEx cross-validation** (Section 7.6) — mandatory gate before full-scale
- [ ] Failure injection: manually corrupt 5 SRA files post-download; verify alignment stage catches checksum mismatch and marks as `FAILED_ALIGNMENT` without blocking the tissue's normalization (Section 7.4)
- [ ] Measure Spot interruption rate; adjust fleet diversification if availability is low
- [ ] Validate small-first scheduling optimization: confirm smaller samples complete first and that DESeq2 is unblocked for the tissue before all large-file outliers finish
- [ ] Run full quantitative validation gate checklist (Section 7.5)

**Weeks 5–6 — Phase 4: Full Scale + QC**
- [ ] Submit complete 7,250-sample run across all 20 tissues
- [ ] Monitor CloudWatch dashboard daily; review cost accumulation against budget alerts
- [ ] DESeq2 output schema regression test runs automatically after each tissue completes
- [ ] Wrap-up: verify all `provenance.json` files written; run final cost report with per-stage breakdown; tag ECR images as `prod-{YYYY-MM-DD}`

### 7.3 Security Validation Gate

> [Source: security — uncontested; adopted directly]

A dedicated security validation gate runs at the end of Week 2, between Phase 1 unit testing and Phase 2 pilot. All five checks must pass before the pilot run proceeds:

1. **IAM least-privilege audit:** Use IAM Access Analyzer to confirm no role policy allows actions beyond the defined scope. Specifically verify that Batch job roles cannot call `iam:*`, access buckets outside their designated ARN, or make cross-region API calls.
2. **Network reachability test:** Confirm Batch worker instances cannot receive inbound connections (security group audit — no inbound rules). Confirm S3 access uses the VPC Gateway Endpoint and not NAT Gateway, verified via VPC Flow Logs on a test job.
3. **Container image scan:** Confirm Amazon Inspector reports no Critical or High CVEs in all three pipeline container images.
4. **Encryption verification:** Sample 100 objects in `atlas-results-{acct}` via the AWS CLI; confirm all have `x-amz-server-side-encryption: aws:kms`. Also verify S3 Object Lock is active on the results bucket.
5. **Secrets rotation test:** Rotate the NCBI API key in Secrets Manager; verify the next pilot job retrieves the new key without any code or configuration change.

### 7.4 Known-Bad Sample Injection Tests

> [Source: maintainability + critical-review — complementary union]

Deliberate failure injection validates that failed samples are correctly isolated and cannot block normalization for other samples in the same tissue.

**Phase 1 injection tests (mocked environment):** [Source: maintainability]
1. **Non-human SRR ID:** Submit a known non-human accession; verify it reaches `LOW_QUALITY` status and is excluded from the normalization sample list.
2. **Single-cell library:** Submit a single-cell SRR ID; verify early stop and correct status code; confirm it does not prevent the tissue from reaching normalization.
3. **Corrupt/empty SRA file:** Submit an SRR with a deliberately truncated SRA archive; verify `DOWNLOAD_FAILED` status and DLQ capture.

**Phase 3 injection tests (live AWS environment):** [Source: critical-review]
4. **Post-download SRA corruption:** Overwrite 5 bytes in 5 SRA files after download but before alignment; verify that the SHA256 checksum verification in the alignment stage catches each mismatch, marks samples `FAILED_ALIGNMENT`, and does not block normalization for the remaining samples in the tissue.

All four test categories must confirm: (a) the bad sample enters a terminal failed state, (b) the bad sample does not consume the tissue's minimum passing-sample count, and (c) other samples in the same tissue proceed normally to normalization.

### 7.5 Quantitative Validation Gates

> [Source: performance — numeric thresholds; maintainability — DESeq2 schema test; complementary union]

All phase exits require passing these gates:

| Gate | Metric | Threshold |
|---|---|---|
| Per-sample output exists | `ReadsPerGene.out.tab` non-empty | 100% of PASS samples |
| STAR mapping rate | Uniquely mapped reads (%) | ≥ 70% per sample |
| Gene count completeness | Genes with non-zero counts per sample | ≥ 15,000 |
| DESeq2 output rows | Genes in normalized matrix | ≥ 60,000 per tissue |
| DESeq2 output columns | Samples per tissue matrix | ≥ 100 per tissue |
| Spot interruption recovery | Jobs retried and completed successfully | < 1% permanently failed |
| Cost per sample | Total run cost / completed samples | < $0.15 |
| DESeq2 output schema | No NaN, all values ≥ 0, gene IDs are strings | 100% |

The DESeq2 schema regression test runs automatically after every normalization job to catch format regressions from DESeq2 or R version changes before they reach downstream users:

```python
def test_normalized_counts_schema(tsv_path):
    df = pd.read_csv(tsv_path, sep='\t', index_col=0)
    assert df.index.dtype == object          # Gene IDs are strings
    assert df.shape[0] >= 20000             # At least 20,000 genes
    assert (df.values >= 0).all()           # No negative counts
    assert not df.isnull().any().any()      # No NaN values
```

### 7.6 GTEx Cross-Validation

> [Source: critical-review — uncontested; adopted directly]

Phase 3 (tissue-scale, Week 4) includes mandatory cross-validation against external references before proceeding to full-scale. This is the only gate in this plan that validates biological correctness — not just pipeline correctness.

**GTEx v10 correlation check (mandatory):**
- Compute median TPM per gene across all Phase 3 samples for the validation tissue.
- Correlate against GTEx v10 median TPM for the same tissue.
- **Required threshold: Pearson r > 0.85.**
- A correlation below 0.85 indicates a systematic biological error in pipeline configuration — wrong GTF annotation version, wrong STAR parameters, strandedness mismatch, or systematic batch effects. The pipeline must be halted and the root cause identified before proceeding to full-scale.

**Additional validation references:**
- **ENCODE:** Verify RNA biotype distributions (% protein-coding, % rRNA, % mitochondrial reads) against ENCODE RNA-seq benchmarks for the validation tissue.
- **Human Protein Atlas (HPA):** Confirm tissue-specific marker genes are enriched as expected.

**Critical note:** Without this cross-validation, a pipeline can produce uniformly processed outputs that pass all internal consistency checks but are scientifically incorrect. The quantitative gates in Section 7.5 verify pipeline mechanics; GTEx correlation verifies biological accuracy. Both are required.

---

## 8. Monitoring and Observability

**CloudWatch Dashboard metrics:**
- `Batch/SubmitJobSuccessRate` per queue
- `Batch/JobsFailedCount` per queue
- EFS burst credit balance (alert if < 20%)
- DynamoDB consumed capacity (alert if > 80% provisioned)
- NAT Gateway data processed bytes (alert if unexpectedly high — signals S3 traffic not going through VPC endpoint)

**SNS alerts on:**
- Any Batch job entering `FAILED` state after all retries are exhausted
- EFS burst credit balance < 20% (pre-emptive capacity warning)
- Total run cost exceeding $500 increments (Section 4.4)
- Step Functions execution failure events

**Log retention:**
- Step Functions execution history: 90 days (default)
- CloudWatch Logs (Batch job logs): 30 days, then archived to `atlas-logs-{acct}`
- CloudTrail: 90 days active, then to Glacier

---

## 9. Decision Summary

| Decision | Chosen Approach | Key Trade-off / Rationale |
|---|---|---|
| Orchestration | Step Functions + AWS Batch | Managed retries, explicit dependency graph; SQS+AutoScaling is valid alternative for teams with EC2 expertise |
| S3 structure | Five separate buckets | IAM blast-radius isolation by bucket ARN; enables per-bucket Object Lock on results; single-bucket is simpler for lower-security deployments |
| STAR index distribution | Amazon EFS (read-only mount) | Eliminates SPOF and $2,138 cross-AZ NFS cost; S3→NVMe documented as fallback for >500 concurrent workers |
| FASTQ staging | S3 intermediate (7-day lifecycle) | Enables three-container stage isolation and independent retry; combined stage 1+2 is valid cost/throughput optimization |
| Container count | Three separate containers | Independent rebuild, stage isolation, independent re-runability per stage |
| Base image | Amazon Linux 2023 (digest-pinned) | ECR-native, AWS-supported, integrates cleanly with supply chain controls |
| Ensembl release | Release 111 (29.5 GiB) | 12× smaller index than release 108; <1% mapping rate difference (Kica et al. 2024); most impactful single performance decision |
| BAM output | `--outSAMtype None` | Prevents $1,667–$10,005 storage cost; only gene counts needed for DESeq2 |
| Download EBS | 700 GiB | Handles fasterq-dump peak temp of 337 GB for worst-case 30 GB SRA files; 550 GiB has near-zero safety margin |
| Spot allocation | `capacityOptimized`, multi-type fleet | Maximizes Spot availability; large files (>5 GB compressed) auto-routed to r5d.4xlarge queue |
| Scientific validation | GTEx correlation > 0.85 required in Phase 3 | Only gate that validates biological correctness, not just pipeline mechanics |
