# Merged Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### Comprehensive Implementation Plan

---

## Phase 1 — Comparative Analysis

### Dimension Comparison Tables

#### Infrastructure Design

| Aspect | Security Plan | Maintainability Plan | Performance Plan | Critical-Review Plan |
|---|---|---|---|---|
| **Core Architecture** | SQS + ASG + DynamoDB + NFS in private VPC | Same core, adds modularity analysis | Same core, adds bottleneck analysis | Same core, evaluates 3 alternative architectures |
| **Network Design** | Private subnets, NAT Gateway, VPC endpoints for S3/SQS/DynamoDB | Mentioned but not detailed | Multi-AZ for spot capacity | References VPC endpoints, less detail |
| **Index Distribution** | NFS (c6in.xlarge) with S3 backup | NFS with EFS as alternative, S3 fallback path | NFS primary, evaluates EFS/S3 Express/EBS snapshot/AMI | Recommends AMI-baked index over NFS |
| **IAM/Security** | Full least-privilege policy JSON, IMDSv2, encryption at rest/transit | Basic IAM mention | IAM role listed, not detailed | Least-privilege mentioned, not specified |
| **Strengths** | Production-ready hardening, audit trail | Composable worker modules, aligner abstraction | 7 bottlenecks identified with scaling ceilings | Trade-off analysis of alternatives |
| **Weaknesses** | Over-specified for a research pipeline | Security controls underspecified | Network security not addressed | AMI-baked index adds operational complexity |

**Disagreement Classification:**
- NFS vs AMI-baked index: **GENUINE TRADE-OFF** — NFS is simpler for iterating on index parameters; AMI eliminates SPOF but requires rebuild on index change. Resolution: Use NFS as primary with S3 fallback, document AMI approach as alternative.
- VPC design detail level: **COMPLEMENTARY** — Security plan's VPC design merged with Performance plan's bottleneck analysis.
- Alternative architectures (AWS Batch, Nextflow): **GENUINE TRADE-OFF** — Custom SQS+ASG gives early-stopping control; AWS Batch reduces engineering. Resolution: Document both, recommend custom for this project.

**Winner: Security** — Most complete production-ready network and IAM design with concrete policy specifications.

#### Cost Analysis

| Aspect | Security Plan | Maintainability Plan | Performance Plan | Critical-Review Plan |
|---|---|---|---|---|
| **Total (Spot)** | ~$1,054 | ~$280 | ~$480 | ~$330–$475 |
| **Per-Sample** | ~$0.145 | ~$0.039 | ~$0.066 | ~$0.046–$0.066 |
| **Compute** | $980 | $247 (w/ early stop) | $319 | $307–$399 |
| **EBS** | $22 | $80 | $98 | $7 |
| **Data Transfer** | $15 | $15 | $18 | $0–$55 |
| **Sensitivity Analysis** | No | No | Yes (5 scenarios) | Yes (spot volatility) |
| **Hidden Costs** | No | No | No | Yes (dev time, failed runs) |
| **Contingency** | 23% buffer ($1,300) | None | 10% buffer ($34) | None explicit |

**Disagreement Classification:**
- Cost range ($280–$1,054): **ARBITRARY DIVERGENCE** in assumptions. Security plan uses longer wall-clock (110h); Maintainability extrapolates from small benchmark. Performance plan ($480) matches published results ($477) most closely.
- EBS calculation ($7–$98): **ARBITRARY DIVERGENCE** in billing model assumptions. Performance plan's $98 is most conservative/realistic.

**Winner: Performance** — Most granular breakdown validated against published results ($0.066/sample), includes sensitivity analysis.

#### Data Management

| Aspect | Security Plan | Maintainability Plan | Performance Plan | Critical-Review Plan |
|---|---|---|---|---|
| **Cleanup Strategy** | Delete SRA after FASTQ, FASTQ after STAR, discard BAM | Identical | Identical | Identical + cost analysis of BAM retention |
| **S3 Structure** | 5-level hierarchy (reference/counts/logs/normalized/metadata) | 3-level (tissue/counts, tissue/logs, tissue/normalized) | 4-level (counts/logs/normalized/index) | 4-level with per-sample subdirectories |
| **Peak Disk** | 540 GB → 550 GiB EBS | 550 GiB | 550 GB | 500 GB (300 GB worst-case estimate) |
| **BAM Retention** | Discard, re-run if needed | Discard | Discard | Discard + cost justification ($5k/month vs $477 re-run) |
| **Permanent Storage** | <1 GB S3 | ~7 GB S3 | ~38 GB S3 | ~50 GB S3 |

**Disagreement Classification:**
- S3 structure variations: **ARBITRARY DIVERGENCE** — Security plan's is most detailed.
- EBS sizing (500–550 GB): **ARBITRARY DIVERGENCE** — 550 GiB is safer.
- BAM retention decision: **COMPLEMENTARY** — All agree to discard; Critical-review adds cost justification.

**Winner: Security** — Most explicit S3 structure and lifecycle policies; enriched with Critical-review's BAM cost analysis.

#### Containerization and Reproducibility

| Aspect | Security Plan | Maintainability Plan | Performance Plan | Critical-Review Plan |
|---|---|---|---|---|
| **Container Strategy** | ECR for private registry, image digests | AMI only, containers as future consideration | AMI only | AMI-baked approach |
| **Version Pinning** | STAR 2.7.10b, SRA Toolkit 3.x, pinned in AMI | Same versions, Packer build pipeline | Same versions | Same versions |
| **Supply Chain** | PGP signature verification, official sources, base AMI provenance | None | None | None |
| **Reproducibility** | Pipeline manifest with checksums per run | Quality threshold config file, DynamoDB version tracking | Validation against known references | Reproducibility test (same 10 samples twice) |
| **Dockerfile** | Not provided | Not provided | Not provided | Not provided |

**Disagreement Classification:**
- AMI vs container: **GENUINE TRADE-OFF** — AMI is faster boot/lower cost; containers enable faster iteration. Resolution: Use AMI for production, provide Dockerfile for reproducibility.
- Supply chain verification: **COMPLEMENTARY** — Only Security plan addresses this; include in merged plan.

**Winner: Security** — Only plan addressing supply chain integrity, though all plans are weak here. Merged plan must fill the gap.

#### Migration Sequencing

| Aspect | Security Plan | Maintainability Plan | Performance Plan | Critical-Review Plan |
|---|---|---|---|---|
| **Phases** | 4 phases (1 sample → 20 → 200 → 7,250) | 4 phases (1 → 20 → 500 → 7,250) | 4 phases (3 samples → 50 → 700 → 7,250) | 4 phases (1 → 50 → 400 → 7,250) |
| **Per-Phase Cost** | Not specified | $0.50, $2–5, $20–40, full | $0.50, $10, $48, $400 | $0.50, $10, $30, $400 |
| **Timeline** | Not specified | Not specified | Not specified | 5-week timeline with milestones |
| **Risk Register** | Operational runbook + checklists | Monitoring alerts table | Risks table with open questions | Full risk register (likelihood/impact/mitigation) + 7 open questions |
| **Validation Criteria** | Post-run checklist (13 items) | Monitoring alerts | 7 validation criteria with targets | Scientific validation against GTEx/ENCODE |

**Disagreement Classification:**
- Phase sizing: **ARBITRARY DIVERGENCE** — Performance plan's sizing gives best cost-per-phase estimates.
- Timeline: **COMPLEMENTARY** — Only Critical-review provides one; include it.
- Open questions: **COMPLEMENTARY** — Critical-review's 7 questions are unique and valuable.

**Winner: Critical-review** — Timeline, risk register, and open questions provide most actionable migration sequencing.

### Unique Insights Per Plan

**Security Plan (unique insights included):**
- [Included] IMDSv2 enforcement to prevent SSRF credential theft
- [Included] S3 Object Lock for result immutability
- [Included] VPC Flow Logs for network auditing
- [Included] SQS queue poisoning risk and mitigation
- [Included] Supply chain verification (PGP signatures, base AMI provenance)

**Maintainability Plan (unique insights included):**
- [Included] Composable worker module structure (`orchestrator.py` + `stages/`)
- [Included] Aligner abstraction interface for future tool swaps
- [Included] Centralized quality threshold configuration file (YAML)
- [Included] Cost allocation tag gap analysis
- [Excluded] ECS Fargate discussion — paper showed 32% more expensive, not actionable here

**Performance Plan (unique insights included):**
- [Included] Large file tail effect mitigation (sort queue by size, largest first)
- [Included] NFS scaling ceiling quantified (>80 workers = >20 min load time)
- [Included] Dual-queue architecture concept for large vs small files
- [Included] CPU utilization gap analysis (58% average, 78% STAR-only)
- [Included] Staggered worker startup to avoid thundering herd on NCBI

**Critical-Review Plan (unique insights included):**
- [Included] Two-pass mode cost analysis (doubles runtime, minimal benefit for gene-level counts)
- [Included] `/dev/shm` sizing requirement for `--genomeLoad LoadAndKeep`
- [Included] BAM retention cost analysis ($5k/month storage vs $477 re-run)
- [Included] 7 open questions requiring human decision before execution
- [Included] Developer time as dominant cost (~40–100 hours)
- [Excluded] Step Functions + Lambda + Fargate — Fargate RAM too tight for STAR, correctly ruled out

---

## Phase 2 — Synthesized Merged Plan

## 1. Architecture Overview

This pipeline processes ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three sequential stages: download/convert, STAR alignment, and DESeq2 normalization. All infrastructure runs in AWS us-east-1, co-located with NCBI SRA data to eliminate cross-region transfer costs.

### 1.1 High-Level Architecture

```
                                    ┌──────────────┐
                                    │  NFS Instance │
                                    │ (STAR Index)  │
                                    │  c6in.xlarge  │
                                    └──────┬───────┘
                                           │ NFS mount
┌────────────┐    ┌─────────┐    ┌─────────┴──────────┐    ┌─────────┐    ┌──────────┐
│ NCBI SRA   │───>│   SQS   │───>│  EC2 Auto Scaling  │───>│   S3    │───>│ DESeq2   │
│ (us-east-1)│    │  Queue  │    │  Group (workers)   │    │ Bucket  │    │ (R step) │
└────────────┘    └─────────┘    │  r7a.2xlarge spot  │    └─────────┘    └──────────┘
                                 └────────┬───────────┘
                                          │
                              ┌───────────┴───────────┐
                              │  DynamoDB  │ CloudWatch│
                              │  (metadata)│ (metrics) │
                              └───────────────────────┘
```

### 1.2 AWS Services

| Service | Role |
|---|---|
| EC2 Auto Scaling Group (Spot) | Worker instances running per-sample pipeline |
| EC2 On-Demand (c6in.xlarge) | NFS server for STAR index distribution |
| Amazon SQS | Job queue distributing SRA IDs to workers |
| Amazon S3 | Persistent storage for results (gene counts, logs, normalized matrices) |
| Amazon DynamoDB | Per-sample processing status and metadata tracking |
| Amazon CloudWatch | Metrics collection, dashboards, and alerting |
| Amazon ECR | Private container registry for pipeline Docker image |
| AWS Systems Manager Parameter Store | Configuration and secrets management |
| Terraform | Infrastructure as Code for reproducible deployment |

### 1.3 Alternative Architectures Considered [Source: critical-review]

| Alternative | Verdict |
|---|---|
| **AWS Batch** | Strong alternative that simplifies orchestration. Recommended if team has Batch experience and early stopping is not critical. Adds ~2–3 min job startup latency. |
| **Nextflow + AWS Batch (nf-core/rnaseq)** | Best for scientific reproducibility with minimal engineering. Lacks early stopping (~23% cost savings lost). Recommended for teams prioritizing community pipeline support over cost optimization. |
| **Step Functions + Fargate** | Not recommended. Fargate's 30 GB RAM ceiling leaves no headroom for STAR's 29.5 GiB index + BAM sorting. High OOM risk. |

**Decision rationale:** The custom SQS+ASG approach is chosen because (a) early stopping saves ~23% of compute, (b) fine-grained instance selection is validated by benchmarks, and (c) the pipeline is a one-time atlas build where engineering effort is bounded.

---

## 2. Pipeline Orchestration

### 2.1 Job Distribution via SQS

A coordinator script populates the SQS queue with SRA IDs organized by tissue type.

**Queue configuration:**
- One SQS standard queue with JSON messages: `{"sra_id": "SRR...", "tissue": "liver tissues"}`
- Visibility timeout: 120 minutes (covers 99th percentile processing time; extended programmatically for outliers)
- Message retention: 14 days
- Dead-letter queue (DLQ) after 3 receive attempts
- Long polling: 20 seconds

**Message ordering optimization [Source: performance]:** Sort messages by SRA file size (largest first) before enqueueing. This ensures large files (3% of dataset, 60–120 min each) are processed early while all workers are active, preventing a "tail effect" where most workers idle while a few finish large files. This can save 1–2 hours of wall-clock time.

### 2.2 Worker Lifecycle

Each EC2 worker follows this lifecycle:

1. **Boot** from custom AMI with all pre-installed software
2. **Mount NFS** share and load STAR index into shared memory (`--genomeLoad LoadAndKeep`, 5–10 min one-time cost)
3. **Poll SQS** in a continuous loop:
   - Check DynamoDB for deduplication (skip if already COMPLETED)
   - Execute three-stage pipeline for the SRA ID
   - On success: delete SQS message, upload results to S3, write status to DynamoDB
   - On failure: let visibility timeout expire (message returns to queue for retry), log error
4. **Self-terminate** after 5 consecutive empty polls (100 seconds of no messages)

**Key design decision:** Each worker processes one sample at a time sequentially. Parallelism comes from the fleet of 50 workers, not from within a single worker. This simplifies resource management and matches STAR's optimal 8-thread configuration. [Source: maintainability]

### 2.3 Worker Code Structure [Source: maintainability]

Structure the worker as composable modules for testability and maintenance:

```
worker/
├── orchestrator.py      # SQS polling loop, error handling, DynamoDB
├── stages/
│   ├── download.py      # prefetch + fasterq-dump
│   ├── align.py         # STAR execution + early stopping monitor
│   └── upload.py        # S3 upload + cleanup
├── config.py            # All configurable parameters
├── aligner.py           # Aligner abstraction interface
└── tests/
    ├── test_download.py
    ├── test_align.py
    └── test_upload.py
```

**Aligner abstraction [Source: maintainability]:** Localize STAR-specific logic behind an interface to enable future experimentation with alternative aligners:

```python
class Aligner:
    def load_index(self, index_path): ...
    def align(self, fastq_r1, fastq_r2, output_dir, threads): ...
    def get_gene_counts(self, output_dir) -> str: ...
    def supports_early_stopping(self) -> bool: ...
```

### 2.4 Per-Sample Processing Stages

Each sample passes through three sequential stages on a single worker:

**Stage 1 — Download and Convert:**
```bash
# Download SRA file from NCBI (co-located in us-east-1)
prefetch --max-size 35G "$SRA_ID" -O /scratch/sra/

# Convert to paired-end FASTQ (multi-threaded)
fasterq-dump --split-files --threads 8 --temp /scratch/tmp \
  /scratch/sra/"$SRA_ID"/"$SRA_ID".sra -O /scratch/fastq/

# Compress FASTQ to save disk space
pigz -p 8 /scratch/fastq/"${SRA_ID}"_1.fastq /scratch/fastq/"${SRA_ID}"_2.fastq

# Clean up SRA file immediately
rm -rf /scratch/sra/"$SRA_ID"
```

**Stage 2 — STAR Alignment with Gene Counting:**
```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --genomeLoad LoadAndKeep \
     --readFilesIn /scratch/fastq/"${SRA_ID}"_1.fastq.gz \
                   /scratch/fastq/"${SRA_ID}"_2.fastq.gz \
     --readFilesCommand zcat \
     --quantMode GeneCounts \
     --outSAMtype BAM SortedByCoordinate \
     --limitBAMsortRAM 10000000000 \
     --outFileNamePrefix /scratch/star_out/"${SRA_ID}"_
```

**Note on `--twopassMode` [Source: critical-review]:** Two-pass alignment doubles STAR runtime but improves novel junction detection. For gene-level atlas quantification (not isoform discovery), the impact on gene counts is minimal. **Recommendation: Skip two-pass mode** to maintain cost efficiency. Document this decision for reproducibility.

**Note on `/dev/shm` [Source: critical-review]:** The `--genomeLoad LoadAndKeep` flag requires `/dev/shm` to hold the ~30 GiB index. On Amazon Linux 2023, `/dev/shm` defaults to 50% of RAM (32 GiB on 64 GiB instance). Verify with `df -h /dev/shm` during AMI build. If insufficient, add to boot script: `mount -o remount,size=34G /dev/shm`.

**Stage 3 — Upload Results:**
```bash
aws s3 cp /scratch/star_out/"${SRA_ID}"_ReadsPerGene.out.tab \
  s3://${RESULTS_BUCKET}/counts/${TISSUE}/${SRA_ID}_ReadsPerGene.out.tab
aws s3 cp /scratch/star_out/"${SRA_ID}"_Log.final.out \
  s3://${RESULTS_BUCKET}/logs/${TISSUE}/${SRA_ID}_Log.final.out

# Clean up all intermediates
rm -rf /scratch/fastq/"${SRA_ID}"* /scratch/star_out/"${SRA_ID}"* /scratch/tmp/*
```

### 2.5 DESeq2 Normalization (Post-Processing)

After all samples for a tissue are aligned and quality-filtered, run DESeq2 normalization:

**Trigger [Source: critical-review]:** A Lambda function on a 15-minute schedule queries DynamoDB: "For tissue X, are ≥N samples in COMPLETED state with mapping rate ≥ threshold?" Includes a staleness check — if a sample has been RUNNING for >3 hours, mark it FAILED and re-queue.

```r
library(DESeq2)

count_files <- list.files("counts/liver_tissues/", pattern = "ReadsPerGene.out.tab", full.names = TRUE)
count_matrix <- build_count_matrix(count_files)  # STAR GeneCounts column 2 (unstranded)

dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = sample_metadata,
                               design = ~ 1)  # intercept-only for normalization
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts,
            file = "liver_tissues_normalized_counts.tsv",
            sep = "\t", quote = FALSE, col.names = NA)
```

This step runs on a single r7a.xlarge instance (or r7a.2xlarge reuse) after all alignment jobs complete per tissue. Requires minimal compute but sufficient RAM for the count matrix (~200 samples x ~60,000 genes).

### 2.6 Dependency Graph

```
[Queue population (sorted by file size, largest first)]
        │
        ▼
[Per-sample: download → convert → align → upload]  ← x7,250 in parallel (auto-scaled)
        │
        ▼
[Quality filtering: check mapping rates in DynamoDB, discard <30%]
        │
        ▼
[DESeq2 normalization per tissue]  ← x20 tissues, triggered by Lambda
        │
        ▼
[Final atlas assembly and upload to S3]
```

---

## 3. Resource Management

### 3.1 Instance Sizing

**Worker Instances (r7a.2xlarge) — validated as best cost/performance by Kica et al. (ICCS 2025):**

| Instance | vCPU | Cores | RAM | Spot $/h | STAR time (50 files) | Total cost (50 files) |
|---|---|---|---|---|---|---|
| r6a.2xlarge | 8 | 4 (SMT) | 64 GiB | ~$0.14 | 8.00 h | $3.63 |
| **r7a.2xlarge** | **8** | **8 (no SMT)** | **64 GiB** | **~$0.24–0.30** | **5.48 h** | **$3.33** |
| r7i.2xlarge | 8 | 4 (SMT) | 64 GiB | ~$0.21 | 7.66 h | $4.05 |

**Why r7a.2xlarge:**
- 8 physical cores (AMD EPYC 9R14, no SMT) — avoids efficiency degradation observed beyond 8 threads
- 64 GiB RAM: 29.5 GiB STAR index + up to 20 GiB BAM sorting + OS overhead = ~50–55 GiB peak, leaving ~10 GiB headroom
- Best cost-per-sample at $3.33/50 files = $0.067/sample

**Memory pressure risk [Source: critical-review]:** ~1.7% of samples may cause OOM during BAM sorting (outlier large files). The `--limitBAMsortRAM 10000000000` parameter caps sorting memory at 10 GiB. Files exceeding this fail gracefully and are marked FAILED. Since we over-sample (400 per tissue), losing 1% is acceptable.

**NFS Server:** c6in.xlarge (4 vCPU, 8 GiB RAM, up to 25–30 Gbps network), On-Demand. 50 GiB gp3 EBS for the 29.5 GiB STAR index. Serves index to 50 workers in ~14 minutes.

**NFS scaling ceiling [Source: performance]:** Beyond ~80 workers, index loading time exceeds 20 minutes. At 200 workers, ~56 minutes. For larger scale, use c6in.2xlarge, multiple NFS replicas, or migrate to Amazon EFS.

### 3.2 Storage Provisioning

**Per-worker EBS volume:**

| Parameter | Value | Rationale |
|---|---|---|
| Type | gp3 | Sufficient for sequential read/write patterns |
| Size | 550 GiB | Worst case: 30 GB SRA × 17x expansion = 510 GB + temp space |
| Throughput | 500 MiB/s | Adequate for STAR I/O |
| IOPS | 3,000 | gp3 baseline sufficient |
| Lifecycle | DeleteOnTermination: true | Destroyed with instance |

**Note:** 97% of files are <10 GB SRA, producing <170 GB FASTQ. Typical peak usage is ~45 GB. The 550 GiB provisioning handles the worst-case 3%. [Source: performance]

**Dual-queue optimization (optional) [Source: performance]:** Separate "large" queue (SRA >10 GiB, 550 GiB EBS) and "small" queue (<10 GiB, 200 GiB EBS) to save ~$40 on EBS costs. Adds architectural complexity; recommended only if re-running the pipeline multiple times.

**S3 Results Bucket:**
- Gene count files: ~1 MB each × 7,250 = ~7.3 GB
- Alignment logs: ~5 KB each × 7,250 = ~36 MB
- Normalized matrices: ~50 MB each × 20 tissues = ~1 GB
- STAR index backup: 29.5 GB
- **Total S3: ~38 GB** (< $1/month)

### 3.3 Auto Scaling Configuration

```hcl
resource "aws_autoscaling_group" "star_workers" {
  desired_capacity    = 50
  max_size           = 60
  min_size           = 0

  mixed_instances_policy {
    instances_distribution {
      on_demand_base_capacity                  = 0
      on_demand_percentage_above_base_capacity = 0  # 100% spot
      spot_allocation_strategy                 = "capacity-optimized"
    }
    launch_template {
      launch_template_specification {
        launch_template_id = aws_launch_template.star_worker.id
      }
      override {
        instance_type = "r7a.2xlarge"   # Primary: best cost/performance
      }
      override {
        instance_type = "r6a.2xlarge"   # Fallback spot pool
      }
      override {
        instance_type = "r7i.2xlarge"   # Fallback spot pool
      }
    }
  }
}
```

- Start with 50 workers; scale based on SQS `ApproximateNumberOfMessagesVisible`
- Multiple instance type overrides for broader spot capacity pool
- `capacity-optimized` allocation to minimize interruptions
- Workers self-terminate when queue is empty (graceful shutdown)
- Stagger worker startup by 30 seconds to avoid thundering herd on NCBI downloads [Source: performance]
- Health check grace period: 15 minutes (to allow index loading)

### 3.4 Custom AMI

Build with Packer, store in us-east-1:
- Amazon Linux 2023 base (verify official AMI owner ID) [Source: security]
- STAR 2.7.10b
- SRA Toolkit 3.0.x (prefetch, fasterq-dump)
- pigz (parallel gzip)
- AWS CLI v2
- Python 3 with boto3 (worker orchestrator)
- R with DESeq2 (for normalization step)
- CloudWatch agent
- NFS client utilities (nfs-common)
- Worker code at `/opt/pipeline/`

**Version pinning [Source: security]:** Download STAR and SRA Toolkit from official sources only. Verify checksums where available. Pin exact versions. Tag each AMI with the software versions it contains.

---

## 4. STAR Genome Index Distribution

### 4.1 Strategy: NFS Server (Primary)

1. **One-time index build** on a high-memory instance using Ensembl Release 111:
   ```bash
   STAR --runMode genomeGenerate \
        --runThreadN 8 \
        --genomeDir /data/star_index_grch38_r111 \
        --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
        --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
        --sjdbOverhang 100 \
        --limitGenomeGenerateRAM 60000000000
   ```
2. **Store on NFS server** (c6in.xlarge EBS) and **archive to S3** for durability
3. **Workers mount** NFS share at `/mnt/nfs/star_index` on boot
4. **STAR shared memory**: first invocation loads index (`--genomeLoad LoadAndKeep`); subsequent alignments reuse it

**Why Ensembl Release 111:** Release 111 produces a 29.5 GiB index (vs 85 GiB for Release 108) and is 12× faster for alignment, with <1% difference in mapping rates. Between releases 109–110, unlocalized scaffolds were assigned to chromosomes, simplifying the index.

### 4.2 Fallback: S3 Download

If NFS mount fails, workers fall back to downloading the index from S3 to local EBS (~2–4 minutes at S3 bandwidth in us-east-1). This eliminates the NFS SPOF at the cost of additional per-worker EBS space and startup time. [Source: maintainability]

### 4.3 Alternative: AMI-Baked Index [Source: critical-review]

For production pipelines where the index is stable, baking it into the AMI eliminates all runtime dependencies on NFS. The 30 GiB AMI is larger but provides zero-network-transfer startup. **Trade-off:** AMI must be rebuilt whenever the index changes. Recommended only for repeated pipeline runs with a fixed reference.

### 4.4 Index Integrity [Source: security]

Compute and store SHA-256 checksum of the STAR index after generation. Workers verify the checksum after NFS mount before loading. A tampered index would silently produce wrong gene counts.

---

## 5. Network Security [Source: security]

### 5.1 VPC Architecture

```
VPC (10.0.0.0/16) — us-east-1
├── Private Subnet A (10.0.1.0/24) — us-east-1a
│   ├── EC2 Workers (ASG)
│   └── NFS Server (same AZ to avoid cross-AZ charges)
├── Private Subnet B (10.0.2.0/24) — us-east-1b  [fallback for spot capacity]
├── Public Subnet (10.0.100.0/24)
│   └── NAT Gateway (for NCBI SRA downloads if not using S3 path)
├── S3 Gateway Endpoint
├── DynamoDB Gateway Endpoint
└── SQS Interface Endpoint
```

### 5.2 Security Controls

| Control | Implementation |
|---|---|
| **IMDSv2 enforcement** | Launch template: `HttpTokens = required`. Prevents SSRF credential theft. |
| **S3 BlockPublicAccess** | Enabled on results bucket. Server-side encryption (SSE-S3 or SSE-KMS). |
| **S3 Object Lock** | Governance mode on results to prevent post-upload modification. |
| **EBS encryption** | Enabled via launch template (`encrypted = true`). |
| **NFS security group** | Port 2049 restricted to worker security group only. |
| **Worker outbound** | Restricted to NFS (2049), VPC endpoints (S3/SQS/DynamoDB), NCBI endpoints. |
| **VPC Flow Logs** | Enabled for network-level auditing. |
| **CloudTrail** | Enabled for all API call logging. |
| **No credentials in AMI** | Use IAM instance profiles exclusively. |

### 5.3 IAM — Least Privilege [Source: security]

**Worker IAM Policy:**
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility"],
      "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:star-pipeline-queue"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": ["arn:aws:s3:::transcriptomics-atlas-results/counts/*",
                    "arn:aws:s3:::transcriptomics-atlas-results/logs/*"]
    },
    {
      "Effect": "Allow",
      "Action": ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:ACCOUNT:table/star-pipeline-tracking"
    },
    {
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:us-east-1:ACCOUNT:log-group:/star-pipeline/*"
    }
  ]
}
```

**SQS queue policy:** Restrict `SendMessage` to coordinator role only; `ReceiveMessage`/`DeleteMessage` to worker role only. Prevents queue poisoning. [Source: security]

---

## 6. Error Handling

### 6.1 Download Failures

| Failure Mode | Detection | Response |
|---|---|---|
| Network timeout | Non-zero exit code from `prefetch` | Retry up to 3 times with exponential backoff + jitter [Source: critical-review] |
| SRA file not found | prefetch error message | Mark `DOWNLOAD_FAILED` in DynamoDB, skip, do not retry |
| Disk full during `fasterq-dump` | ENOSPC error | Log error, clean up partial files, let SQS retry |
| Corrupted download | `vdb-validate` check fails | Delete and retry once |

### 6.2 Alignment Failures

| Failure Mode | Detection | Response |
|---|---|---|
| Low mapping rate (<30%) | Early stopping monitor on `Log.progress.out` | Kill STAR, mark `EARLY_STOPPED`, save ~23% compute |
| Out-of-memory (BAM sort) | OOM killer in dmesg | Mark `OOM_FAILED`; ~1.7% of samples affected |
| STAR crash / segfault | Non-zero exit code | Retry once (SQS redelivery), then DLQ |
| Timeout (>2 hours) | Wrapper script timer [Source: critical-review] | Kill STAR, mark `FAILED` |

### 6.3 Early Stopping Implementation

```bash
# Start STAR in background
STAR [alignment params] &
STAR_PID=$!

# Monitor Log.progress.out
while kill -0 $STAR_PID 2>/dev/null; do
    if [ -f /scratch/star_out/${SRA_ID}_Log.progress.out ]; then
        MAPPED_PCT=$(tail -1 /scratch/star_out/${SRA_ID}_Log.progress.out | awk '{print $8}')
        PROGRESS=$(tail -1 /scratch/star_out/${SRA_ID}_Log.progress.out | awk '{print $2}')
        if (( $(echo "$PROGRESS > 10" | bc -l) )) && (( $(echo "$MAPPED_PCT < 30" | bc -l) )); then
            kill $STAR_PID
            echo "EARLY_STOPPED: mapping rate ${MAPPED_PCT}% at ${PROGRESS}% progress"
            break
        fi
    fi
    sleep 30
done
```

This saves ~23% of total STAR execution time across the full dataset (validated by Kica et al. 2025). The 30% threshold catches single-cell data mislabeled as bulk RNA-seq and non-human contamination.

**Alternative threshold consideration [Source: critical-review]:** A 10% early stopping threshold is more conservative — it catches only clearly non-human data while preserving borderline samples. If maximizing data retention is preferred over compute savings, use 10% for early stopping and apply 30% as a post-alignment filter.

### 6.4 Spot Instance Interruption

- AWS provides a 2-minute warning via instance metadata
- Worker traps SIGTERM:
  1. Stops current STAR process
  2. Does NOT delete SQS message (it reappears after visibility timeout)
  3. Logs partial progress to DynamoDB (status: `INTERRUPTED`)
  4. Runs `STAR --genomeLoad Remove` to clean shared memory
- Sample is reprocessed from scratch by another worker (faster than implementing checkpointing at $0.066/sample)

**Empirical interruption rates:** In the validated 7,216-file experiment, 138 interruptions occurred across 50 instances, still achieving 50% cost savings over On-Demand. [Source: performance]

### 6.5 Idempotency [Source: maintainability]

Before processing an SRA ID, the worker checks DynamoDB:
- If status = `COMPLETED`: delete SQS message, skip processing
- If status = `RUNNING` with timestamp < 3 hours ago: skip (another worker is handling it)
- If status = `RUNNING` with timestamp > 3 hours ago: treat as stale, reprocess

### 6.6 Systematic Failure Detection [Source: critical-review]

CloudWatch alarm: if failure rate exceeds 20% within any 1-hour window, alert operators. This catches systematic issues (NCBI outage, broken AMI) distinct from individual sample failures.

### 6.7 DynamoDB Status Tracking

```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "status": "COMPLETED",
  "quality": "PASS",
  "worker_instance_id": "i-0abc123",
  "start_time": 1742338200,
  "end_time": 1742340300,
  "mapping_rate": 87.3,
  "uniquely_mapped_pct": 82.1,
  "total_reads": 45000000,
  "sra_size_gb": 2.4,
  "star_duration_sec": 1234,
  "threshold_version": "v1.0",
  "error_message": null
}
```

The `threshold_version` field tracks which quality configuration was applied, enabling reproducibility. [Source: maintainability]

---

## 7. Data Flow and Storage Lifecycle

### 7.1 Per-Sample Data Flow

```
NCBI SRA (us-east-1)
  │ prefetch (download ~2.4 GB avg)
  ▼
/scratch/sra/{SRA_ID}.sra          [TEMPORARY — deleted after fasterq-dump]
  │ fasterq-dump (expand ~7.5x avg, up to 17x worst case)
  ▼
/scratch/fastq/{SRA_ID}_1.fastq.gz [TEMPORARY — deleted after STAR]
/scratch/fastq/{SRA_ID}_2.fastq.gz
  │ STAR alignment + gene counting
  ▼
/scratch/star_out/{SRA_ID}_ReadsPerGene.out.tab  → S3 (permanent)
/scratch/star_out/{SRA_ID}_Log.final.out         → S3 (permanent)
/scratch/star_out/{SRA_ID}_Aligned.*.bam         [DISCARDED]
```

### 7.2 BAM Retention Decision [Source: critical-review]

BAM files are **not uploaded to S3**. Rationale: storing 7,250 BAMs (~10 GB avg) = 72.5 TB in S3 costs ~$1,667/month. Re-running the entire alignment pipeline costs ~$480 and takes ~24 hours. **Re-computation is cheaper than storage** unless BAMs are needed more than once every 3.5 months.

### 7.3 Storage Budget Per Worker [Source: performance]

| Data | Typical | Worst Case |
|---|---|---|
| SRA file | 2.5 GB | 30 GB |
| FASTQ files (paired) | 18.75 GB | 510 GB |
| fasterq-dump temp | ~18 GB | ~500 GB |
| STAR output (BAM + counts) | ~5 GB | ~50 GB |
| **Peak concurrent** | **~45 GB** | **~550 GB** |

### 7.4 S3 Bucket Structure

```
s3://transcriptomics-atlas-results/
├── reference/
│   └── star_index_grch38_r111/          # Durable copy of STAR index
│       └── index_sha256.txt             # Integrity checksum
├── counts/
│   ├── adipose_tissue/
│   │   ├── SRR.../ReadsPerGene.out.tab
│   │   └── ...
│   └── ... (20 tissue directories)
├── logs/
│   ├── adipose_tissue/
│   │   ├── SRR.../Log.final.out
│   │   └── ...
│   └── ...
├── normalized/
│   ├── adipose_tissue_normalized_counts.tsv
│   └── ... (20 tissue files)
└── metadata/
    ├── sample_manifest.json             # Master list of all samples
    ├── pipeline_run_manifest.json       # Software versions, parameters, checksums
    └── quality_thresholds.yaml          # Filtering configuration used
```

### 7.5 Cleanup Policy

- **SRA files:** Deleted immediately after successful FASTQ conversion
- **FASTQ files:** Deleted immediately after successful STAR alignment
- **BAM files:** Discarded (not uploaded)
- **Per-worker /scratch:** Entire EBS volume destroyed on instance termination
- **S3 results:** Permanent; enable versioning and Object Lock
- **CloudWatch logs:** 30-day retention

---

## 8. Quality Filtering

### 8.1 Centralized Quality Configuration [Source: maintainability]

All quality thresholds defined in a single configuration file:

```yaml
# quality_thresholds.yaml (v1.0)
quality_thresholds:
  metadata_filtering:
    organism: "Homo sapiens"
    platform: "Illumina"
    library_layout: "PAIRED"
    library_strategy: "RNA-Seq"
    min_compressed_size_mb: 200
    max_compressed_size_gb: 30
    samples_per_tissue: 400
  early_stopping:
    min_pct_reads_processed: 0.10
    min_mapping_rate: 0.30
  post_alignment:
    min_uniquely_mapped_pct: 0.30
    min_total_reads: 1000000
    max_unmapped_too_short_pct: 0.60
  normalization:
    max_size_factor_zscore: 3.0
    min_samples_per_tissue: 100
    max_samples_per_tissue: 200
```

Each stage reads from this config. DynamoDB records store the threshold version used.

### 8.2 Multi-Layer Filtering

**Layer 1 — Pre-pipeline (metadata):** Query SRA for human, Illumina, paired-end, RNA-Seq. Select up to 400 per tissue (expect ~50% attrition).

**Layer 2 — During alignment (early stopping):** If mapping rate < 30% after 10% of reads → terminate STAR. Saves ~23% of total alignment compute.

**Layer 3 — Post-alignment:** Parse `Log.final.out`:
| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | < 30% | Discard |
| Total input reads | < 1,000,000 | Discard |
| % unmapped: too short | > 60% | Discard |
| % multi-mapped | > 50% | Flag for review |

**Layer 4 — Pre-normalization (per-tissue):** DESeq2 size factor outlier detection. Exclude samples with size factors > 3 SD from tissue median. PCA visualization for batch effect detection. [Source: maintainability]

### 8.3 Per-Tissue Sample Adequacy

- < 100 passing samples: query SRA for additional candidates
- 100–200 passing: proceed to normalization
- \> 200 passing: select top 200 by mapping rate

---

## 9. Cost Estimation

### 9.1 Compute Costs

**Workers (r7a.2xlarge Spot):**
- Spot price: ~$0.24–0.30/hr (50–60% discount from $0.6086 on-demand)
- Total node-hours: ~1,180 h (50 workers × 23.6 h)
- With early stopping (23% STAR time savings → ~16% total savings):

| Scenario | $/hr | Node-hours | Cost |
|---|---|---|---|
| On-Demand, no early stopping | $0.6086 | 1,180 | $718 |
| On-Demand + early stopping | $0.6086 | 991 | $603 |
| Spot (~$0.27) + early stopping | $0.27 | 991 | **$268** |

**NFS Server (c6in.xlarge On-Demand):** ~30 h × $0.2268/hr = **$7**

**Index generation (one-time):** ~1 h × $0.61 = **$1**

**DESeq2 normalization:** 20 tissues × 0.5 h × $0.30 = **$3**

### 9.2 Storage Costs

| Item | Cost |
|---|---|
| EBS gp3 (50 × 550 GiB, ~1 day) | ~$73 |
| EBS provisioned throughput (500 MiB/s) | ~$25 |
| S3 results (~38 GB, ongoing) | ~$0.87/month |
| NFS server EBS (50 GiB) | ~$0.13 |
| **Total storage** | **~$99** |

### 9.3 Data Transfer

| Item | Cost |
|---|---|
| SRA download (same-region S3) | $0 |
| Cross-AZ NFS index loading (60 workers × 29.5 GiB × $0.01/GB) | ~$18 |
| S3 uploads (same-region) | $0 |
| **Total transfer** | **~$18** |

### 9.4 Other Services

| Service | Cost |
|---|---|
| DynamoDB (on-demand, ~15K ops) | < $1 |
| SQS (~50K messages) | < $1 |
| CloudWatch (logs + metrics + dashboard) | ~$5 |
| ECR (image storage) | < $1 |
| **Total other** | **~$7** |

### 9.5 Total Cost Summary

| Component | Cost |
|---|---|
| EC2 Spot (workers + early stopping) | $268 |
| EC2 On-Demand (NFS + index gen) | $8 |
| DESeq2 normalization | $3 |
| EBS storage | $99 |
| Data transfer | $18 |
| Other services | $7 |
| **Subtotal** | **~$403** |
| Contingency (20% for retries, Spot replacements, testing) | $80 |
| **Total budget** | **~$483** |

**Per-sample cost: ~$0.066** — consistent with published results ($0.066 in Kica et al. 2025, $477 total for 7,216 files).

### 9.6 Cost Sensitivity Analysis [Source: performance]

| Scenario | Impact | New Total |
|---|---|---|
| Spot price increases to $0.36/hr (40% discount) | +$89 | ~$572 |
| No early stopping | +$58 | ~$541 |
| 100 workers instead of 50 | Wall-clock ~12h, +$30 retries | ~$513 |
| All On-Demand (no Spot) | +$335 | ~$818 |
| Dual-queue (200 GiB EBS for small files) | –$40 EBS savings | ~$443 |

### 9.7 Hidden Costs [Source: critical-review]

- Developer time to build, test, and debug: 40–100 hours (likely dwarfs infrastructure cost)
- Failed runs during development: $50–100 in wasted compute
- These make the total cost ~$500 + developer time, which is still remarkably low at ~$0.066/sample

---

## 10. Containerization and Reproducibility

### 10.1 Dual Strategy: AMI for Production + Docker for Reproducibility

**Production execution** uses a custom AMI for fastest boot and lowest cost. **Reproducibility** is ensured by also providing a Docker image that produces identical results.

### 10.2 Dockerfile

```dockerfile
FROM amazonlinux:2023

# Pin exact versions for reproducibility
ENV STAR_VERSION=2.7.10b
ENV SRA_TOOLKIT_VERSION=3.0.10
ENV R_VERSION=4.3.2

# Install system dependencies
RUN dnf install -y gcc gcc-c++ make wget tar gzip bzip2 \
    nfs-utils python3 python3-pip pigz bc jq

# Install STAR
RUN wget https://github.com/alexdobin/STAR/archive/refs/tags/${STAR_VERSION}.tar.gz && \
    tar xzf ${STAR_VERSION}.tar.gz && \
    cp STAR-${STAR_VERSION}/bin/Linux_x86_64_static/STAR /usr/local/bin/ && \
    rm -rf STAR-${STAR_VERSION}* && \
    # Verify binary checksum
    echo "EXPECTED_SHA256  /usr/local/bin/STAR" | sha256sum -c -

# Install SRA Toolkit
RUN wget https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/${SRA_TOOLKIT_VERSION}/sratoolkit.${SRA_TOOLKIT_VERSION}-centos_linux64.tar.gz && \
    tar xzf sratoolkit.${SRA_TOOLKIT_VERSION}-centos_linux64.tar.gz && \
    cp sratoolkit.${SRA_TOOLKIT_VERSION}-centos_linux64/bin/* /usr/local/bin/ && \
    rm -rf sratoolkit.*

# Install R + DESeq2
RUN dnf install -y R-core && \
    Rscript -e 'install.packages("BiocManager", repos="https://cran.r-project.org"); \
                 BiocManager::install("DESeq2", version="3.18")'

# Install Python dependencies
RUN pip3 install boto3 awscli

# Copy pipeline code
COPY worker/ /opt/pipeline/
COPY quality_thresholds.yaml /opt/pipeline/

# Metadata labels
LABEL star.version="${STAR_VERSION}" \
      sra_toolkit.version="${SRA_TOOLKIT_VERSION}" \
      ensembl.release="111" \
      pipeline.version="1.0.0"

ENTRYPOINT ["/opt/pipeline/orchestrator.py"]
```

### 10.3 Container Registry (ECR)

- Push Docker image to private ECR repository
- Use image **digests** (not mutable tags) for immutability: `ACCOUNT.dkr.ecr.us-east-1.amazonaws.com/atlas-pipeline@sha256:abc123...`
- Enable ECR image scanning for CVE detection [Source: security]

### 10.4 AMI Build Pipeline

Packer builds the production AMI from the same Dockerfile contents:

```hcl
# packer/star-worker.pkr.hcl
source "amazon-ebs" "star_worker" {
  ami_name      = "star-worker-{{timestamp}}"
  instance_type = "r7a.2xlarge"
  region        = "us-east-1"
  source_ami_filter {
    filters = {
      name                = "al2023-ami-*-x86_64"
      virtualization-type = "hvm"
    }
    owners      = ["amazon"]
    most_recent = true
  }
  tags = {
    STAR_Version       = "2.7.10b"
    SRA_Toolkit_Version = "3.0.10"
    Ensembl_Release    = "111"
    Pipeline_Version   = "1.0.0"
  }
}
```

### 10.5 Supply Chain Integrity [Source: security]

| Artifact | Verification |
|---|---|
| STAR binary | SHA-256 checksum from GitHub release |
| SRA Toolkit | SHA-256 checksum from NCBI |
| Base AMI | Verify Amazon owner account ID |
| STAR index | SHA-256 stored alongside index in S3 |
| Ensembl reference files | MD5 checksums from Ensembl FTP |

### 10.6 Reproducibility Framework

**Pipeline manifest** stored in S3 with every run:

```json
{
  "pipeline_version": "1.0.0",
  "run_id": "atlas-20260318",
  "star_version": "2.7.10b",
  "sra_toolkit_version": "3.0.10",
  "ensembl_release": 111,
  "genome_build": "GRCh38",
  "star_index_sha256": "a1b2c3...",
  "docker_image_digest": "sha256:abc123...",
  "ami_id": "ami-0xyz...",
  "quality_thresholds_sha256": "d4e5f6...",
  "star_parameters": {
    "runThreadN": 8,
    "quantMode": "GeneCounts",
    "twopassMode": "None",
    "limitBAMsortRAM": 10000000000
  }
}
```

**Bit-identical validation:** Run the same 10 samples on both AMI and Docker image. STAR `--quantMode GeneCounts` is deterministic regardless of thread count (unlike BAM output order). Gene count files must be byte-identical between runs.

**HPC baseline comparison:** Process a subset of samples (10 per tissue) through both the existing HPC SLURM pipeline and the AWS pipeline. Compare `ReadsPerGene.out.tab` files. Any differences must be attributable to documented parameter differences (e.g., STAR version, index version).

---

## 11. Testing and Migration Sequencing

### 11.1 Phase 1: Single-Sample Validation (1–2 hours, ~$0.50)

**Goal:** Verify end-to-end pipeline mechanics and scientific correctness.

1. Launch one r7a.2xlarge On-Demand instance manually
2. Process 3 known-good SRA samples (small, medium, large) + 1 known-bad sample (low mapping rate)
3. **Validate:**
   - FASTQ files correctly paired (equal line counts)
   - `ReadsPerGene.out.tab` has expected gene count format
   - Early stopping triggers on low-quality sample
   - Results upload to S3 with correct structure
   - DynamoDB record created with correct fields
4. **Scientific validation:** Compare gene counts against published results (ENCODE, GTEx) for the same sample. Must match within 5%.
5. **Reproducibility check [Source: critical-review]:** Run the same sample twice, verify identical gene counts.

### 11.2 Phase 2: Small-Batch Integration Test (4–6 hours, ~$10)

**Goal:** Validate orchestration (SQS, DynamoDB, S3, ASG, NFS).

1. Queue 50 SRA IDs (2–3 per tissue, mix of sizes, including deliberately broken inputs)
2. Launch ASG with 5 Spot workers
3. **Validate:**
   - SQS messages consumed correctly, visibility timeout behavior
   - DynamoDB deduplication (submit a duplicate message)
   - NFS index loading with 5 concurrent workers
   - Early stopping triggers on known-bad samples
   - DLQ receives persistently failing samples
   - S3 output structure matches specification
   - Spot interruption handling (manually terminate one worker mid-alignment)
4. Run DESeq2 normalization on one tissue subset
5. **Capture measurements [Source: performance]:**
   - Per-sample time breakdown (download, convert, align, upload)
   - Aggregate NCBI download bandwidth
   - EBS I/O metrics (throughput, IOPS, latency)
   - Memory high-water mark during STAR alignment

### 11.3 Phase 3: Medium-Scale Stress Test (12–18 hours, ~$40)

**Goal:** Validate at 10% scale, confirm cost model, identify bottlenecks.

1. Queue 700 SRA IDs (~35 per tissue) with 20 workers
2. Let pipeline run without manual intervention
3. **Analyze:**
   - Spot interruption count and recovery behavior
   - Per-sample completion time distribution (identify tail latency) [Source: performance]
   - Error rates by category
   - Early stopping trigger rate (expected ~4%)
   - NFS server load during index distribution burst
   - Per-tissue pass rates (are any tissues under-represented?)
   - Total cost vs. projection (~$48 expected)
4. Run DESeq2 normalization for all tissues
5. **Biological validation:** Verify known tissue-specific markers (albumin in liver, troponin in heart, insulin in pancreas)

### 11.4 Phase 4: Full-Scale Production Run (~24 hours, ~$400)

1. Populate SQS with all ~7,250 SRA IDs (sorted by size, largest first)
2. Launch ASG with 50 workers
3. **Monitor via CloudWatch dashboard:**
   - SQS queue depth (should decrease steadily)
   - Worker count and CPU utilization
   - DynamoDB completion rate by tissue
   - Error rate and DLQ depth
   - Estimated time to completion
4. Run DESeq2 normalization per tissue as each tissue's samples complete
5. **Post-run validation:**
   - All 7,250 SRA IDs have a DynamoDB record
   - Each tissue has 100–200 COMPLETED samples
   - DLQ is empty or contains only known-bad samples
   - Normalized matrices non-negative, expected dimensions (~60K genes × 100–200 samples)
   - Tissue-specific marker gene expression validated
   - Pipeline manifest archived to S3
6. `terraform destroy` all ephemeral infrastructure

### 11.5 Validation Criteria [Source: performance]

| Criterion | Target |
|---|---|
| Per-tissue sample count (after filtering) | ≥ 100 good-quality samples |
| Overall success rate | ≥ 95% COMPLETED or correctly EARLY_STOPPED |
| Mapping rate for COMPLETED samples | > 30% |
| Gene count matrix dimensions | ~60,000 genes × 100–200 samples per tissue |
| Normalized counts | All values ≥ 0, no NaN |
| Known tissue markers | Expected high expression confirmed |
| Total cost within 20% of estimate | < $580 |

### 11.6 Timeline [Source: critical-review]

| Week | Milestone |
|---|---|
| 1 | Infrastructure setup (Terraform), AMI build, worker script development, Docker image |
| 2 | Phase 1 + 2 testing (single sample + 50-sample batch) |
| 3 | Phase 3 testing (700-sample stress test), bug fixes |
| 4 | Full-scale run (all 20 tissues), monitoring, normalization |
| 5 | Post-processing, QC review, scientific validation, documentation |

---

## 12. Infrastructure as Code

### 12.1 Terraform Structure

```
terraform/
├── main.tf              # Provider, backend config (S3 + DynamoDB state lock)
├── variables.tf         # Configurable parameters
├── vpc.tf              # VPC, private/public subnets, NAT Gateway, security groups
├── endpoints.tf        # VPC endpoints for S3, DynamoDB, SQS
├── sqs.tf              # Job queue + dead-letter queue
├── dynamodb.tf         # Sample tracking table
├── s3.tf               # Results bucket (encryption, versioning, Object Lock, BlockPublicAccess)
├── iam.tf              # IAM roles and policies (least privilege)
├── ecr.tf              # Container registry
├── launch_template.tf  # Worker instance config (IMDSv2, EBS encryption)
├── asg.tf              # Auto Scaling Group with mixed instances
├── nfs.tf              # NFS server instance + EBS
├── lambda.tf           # Normalization trigger function
├── cloudwatch.tf       # Dashboards, alarms
└── outputs.tf          # Queue URL, bucket name, NFS IP
```

### 12.2 Terraform State Security [Source: security]

Store state in S3 with encryption, versioning, and DynamoDB state locking. The state file contains resource IDs and potentially sensitive outputs. Restrict access to the state bucket.

### 12.3 Deployment Sequence

1. `terraform apply` — creates all infrastructure
2. Build Docker image, push to ECR; build AMI with Packer
3. Build STAR index on dedicated instance, upload to NFS + S3
4. Verify index checksum
5. Populate SQS queue from manifest (sorted by file size)
6. Set ASG desired capacity — workers begin processing
7. Monitor until queue drained
8. Trigger DESeq2 normalization per tissue
9. Archive pipeline manifest to S3
10. `terraform destroy` — tear down ephemeral infrastructure

### 12.4 Resource Tagging

Tag all resources consistently for cost tracking:
```
Project: TranscriptomicsAtlas
Environment: production
Owner: <team>
RunID: atlas-20260318
```

---

## 13. Risk Register [Source: critical-review]

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Spot capacity shortage for r7a.2xlarge | Medium | High (slower) | Multi-AZ, fallback instance types (r6a, r7i), capacity-optimized allocation |
| NCBI SRA throttling at 50 concurrent downloads | Low | Medium (slowdown) | Exponential backoff + jitter, staggered startup |
| NFS server failure (SPOF) | Low | High (all workers stall) | EC2 auto-recovery; S3-backed index for re-provisioning; running workers unaffected |
| STAR OOM on outlier large samples | Low | Low (per-sample) | `--limitBAMsortRAM`; accept ~1% failure; over-sample 400/tissue |
| SRA metadata false positives > 50% | Medium | Medium | Over-sample; monitor per-tissue yield in real-time; add more candidates dynamically |
| Ensembl release version mismatch | Low | High (wrong results) | Document and checksum index; validate in Phase 1 testing |
| Cost overrun (2x estimate) | Low | Low ($900 still cheap) | Max spot price cap $0.40; CloudWatch billing alerts |
| Scientific validity questioned | Medium | High | Compare against GTEx/ENCODE references; archive full pipeline manifest |

### Open Questions Requiring Human Decision [Source: critical-review]

1. **Ensembl release version:** Release 111 (29.5 GB index, cheaper) vs Release 108 (85 GB index, more established)?
2. **Two-pass alignment:** Include `--twopassMode Basic`? Doubles STAR runtime, minimal benefit for gene counts.
3. **BAM retention policy:** Discard (saves ~$1,667/month) or keep for re-analysis?
4. **Mapping rate threshold:** 30% (aggressive) vs 50% (standard) vs post-hoc filtering?
5. **Target sample count per tissue:** Hard minimum at 100? What if only 80 pass for a rare tissue?
6. **Early stopping threshold:** 10% (conservative, catches only non-human) vs 30% (aggressive, more savings)?
7. **Orchestration choice confirmed:** Custom SQS+ASG vs AWS Batch? (This plan assumes custom.)

---

## 14. Monitoring and Operational Runbook

### 14.1 CloudWatch Dashboard

| Panel | Metric | Purpose |
|---|---|---|
| Queue Depth | SQS `ApproximateNumberOfMessagesVisible` | Remaining work |
| Throughput | SQS `NumberOfMessagesReceived` | Processing rate |
| Fleet Size | ASG `GroupInServiceInstances` | Active workers |
| Completion Rate | DynamoDB custom: COMPLETED count | Progress tracking |
| Error Rate | DynamoDB custom: FAILED + EARLY_STOPPED count | Quality signal |
| Per-Instance | CPU, Memory, Disk utilization | Resource health |
| Cost | Custom: `samples_processed_per_minute` | ETA calculation |

### 14.2 Alerting

| Alarm | Condition | Action |
|---|---|---|
| Worker count < 40 for > 30 min | Spot capacity shortage | Add fallback instance types or partial On-Demand |
| DLQ depth > 0 | Persistently failing samples | Investigate root cause |
| Error rate > 20% in 1 hour | Systematic failure | Pause ASG, investigate |
| NFS server unhealthy | EC2 status check failure | Auto-recover; alert operator |
| High DLQ depth > 50 in 1 hour | Potential NCBI outage | Check NCBI status, pause retries |

### 14.3 Pre-Flight Checklist

- [ ] Terraform state backend configured (S3 + DynamoDB lock)
- [ ] AMI built and tested with all tools at pinned versions
- [ ] Docker image built, pushed to ECR, scanned for CVEs
- [ ] STAR index built, checksummed (SHA-256), uploaded to NFS + S3
- [ ] SRA ID manifest generated and validated (20 tissues × ~400 IDs)
- [ ] Quality thresholds config committed and versioned
- [ ] IAM roles created with least privilege; worker policy verified
- [ ] VPC, private subnets, security groups deployed
- [ ] VPC endpoints for S3, DynamoDB, SQS created
- [ ] IMDSv2 enforced in launch template
- [ ] S3 bucket: encryption, BlockPublicAccess, versioning, Object Lock enabled
- [ ] `/dev/shm` size verified in AMI (≥ 34 GiB)
- [ ] CloudTrail enabled
- [ ] CloudWatch dashboard and alarms configured
- [ ] Phase 2 small-batch test passed successfully
- [ ] Pipeline manifest template prepared

### 14.4 Post-Run Checklist

- [ ] All ~7,250 SRA IDs have a DynamoDB record
- [ ] Each tissue has 100–200 COMPLETED samples
- [ ] DLQ is empty or contains only known-bad samples
- [ ] DESeq2 normalization completed for all 20 tissues
- [ ] Normalized matrices uploaded to S3
- [ ] Tissue-specific marker gene expression validated
- [ ] Pipeline manifest (versions, parameters, checksums) archived to S3
- [ ] Ephemeral infrastructure destroyed via `terraform destroy`
- [ ] Final cost report generated from AWS Cost Explorer

---

## 15. Resource Utilization Analysis [Source: performance]

From the validated large-scale experiment (Kica et al. 2025):

| Metric | Value | Assessment |
|---|---|---|
| Average CPU utilization (whole pipeline) | 58% | Moderate; download/convert phases are I/O-bound |
| Average CPU utilization (STAR only) | 78% | Good; STAR efficiently uses 8 cores |
| RAM utilization (93% of instances) | 45–55% of 64 GiB | Index (29.5 GiB) + working memory |
| RAM utilization (1.7% of instances) | > 60% of 64 GiB | Outlier BAM sorting |
| STAR share of total pipeline time | 71% | Dominant phase; early stopping has highest ROI |
| Disk utilization peak | ~45 GB typical, ~550 GB worst case | 550 GiB provisioning adequate |

**Improvement opportunities (future iterations):**
- Overlap download of next sample with alignment of current sample (pipeline parallelism) — requires careful disk space management
- Dual-queue with smaller EBS for 97% of files — saves ~$40 but adds complexity

---

## 16. Data Protection and Compliance [Source: security]

| Concern | Assessment |
|---|---|
| **HIPAA / PHI** | SRA data is publicly available and de-identified. No HIPAA requirements. If extended to dbGaP controlled-access data, HIPAA BAA required. |
| **GDPR** | Public SRA data is consented for public release. No additional GDPR obligations. |
| **Data residency** | All processing in us-east-1. Architecture replicable to eu-west-1 if required. |
| **Data retention** | Intermediate logs: 30 days. Normalized matrices + gene counts: indefinite. |
| **Encryption in transit** | S3, SQS, DynamoDB use TLS by default. NFS is unencrypted but confined to private VPC. |
| **Encryption at rest** | S3 SSE-S3/SSE-KMS, EBS encryption enabled, DynamoDB encryption default. |

---

## Phase 3 — Constitutional Review

### Principle 1: Cost projections must account for both compute and data transfer costs
**SATISFIED.** Section 9 includes compute ($268 Spot workers), EBS storage ($99), cross-AZ NFS transfer ($18), and S3 upload (free, same-region). Total $483 with 20% contingency. Sensitivity analysis covers 5 scenarios. Per-sample cost ($0.066) validated against published results.

### Principle 2: Spot instance strategies must include interruption handling
**SATISFIED.** Section 6.4 specifies: 2-minute warning handling, SIGTERM trap, SQS message preservation (not deleted), DynamoDB status update (INTERRUPTED), shared memory cleanup. Empirical interruption data cited (138 interruptions in 7,216-file run). ASG auto-replacement with capacity-optimized allocation and multiple fallback instance types.

### Principle 3: Containerization must guarantee reproducibility against HPC baselines
**SATISFIED.** Section 10 provides: Dockerfile with pinned versions, ECR with image digests, AMI build pipeline from same source, supply chain verification (SHA-256 checksums), pipeline manifest stored per run. Bit-identical validation specified (10 samples, AMI vs Docker). HPC baseline comparison protocol included (compare ReadsPerGene.out.tab from SLURM vs AWS).

### Principle 4: Hybrid execution must specify how results from HPC and AWS are merged
**PARTIALLY SATISFIED — REVISION ADDED.** The pipeline is designed as a full AWS migration (not hybrid). However, for validation:

**HPC/AWS Result Merging Protocol:** During Phase 1 testing, a subset of samples are processed on both HPC (existing SLURM pipeline) and AWS. Gene count files (`ReadsPerGene.out.tab`) are compared column-by-column. If STAR version and index are identical, counts must be byte-identical. If versions differ, document the delta and confirm it is attributable to known version differences (e.g., annotation changes between Ensembl releases). The AWS pipeline is the authoritative source for the final atlas; HPC results are used only for validation, not merged into the production output.

### Principle 5: Serverless recommendations must justify which stages are compatible
**SATISFIED.** Section 1.3 evaluates serverless options: Step Functions + Fargate rejected because Fargate's 30 GB RAM ceiling is insufficient for STAR's 29.5 GiB index + BAM sorting overhead. Lambda's 15-minute timeout is unsuitable for alignment (3–120 min). The only serverless component retained is Lambda for the normalization trigger (periodic DynamoDB query, lightweight, well within Lambda limits). SQS and DynamoDB are inherently serverless and used throughout.
