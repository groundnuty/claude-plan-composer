# Merged Plan

## HPC-to-Cloud Migration: Bulk RNA-Seq Atlas Pipeline on AWS

This plan describes a complete migration of a bulk RNA-seq alignment and normalization pipeline from an HPC/SLURM environment to AWS, processing ~7,250 SRA samples across 20 tissues to produce a gene expression atlas.

---

## 1. Infrastructure Design

### 1.1 Core Architecture

The pipeline uses **SQS + EC2 Spot Auto Scaling Group + S3 + DynamoDB** as its core architecture, orchestrated via **Terraform**.

| Component | Service | Purpose |
|-----------|---------|---------|
| Job queue | SQS (Standard) | Distribute SRA IDs to workers |
| Workers | EC2 Spot (r7a.2xlarge) | Download, align, upload |
| Index storage | Custom AMI or NFS (see §1.4) | STAR genome index |
| Results | S3 Standard | Gene count files, logs |
| Metadata | DynamoDB | Idempotency, progress tracking |
| IaC | Terraform | All infrastructure as code |

**Worker instance: r7a.2xlarge** (8 vCPU, 64 GiB RAM)
- AMD EPYC 9R14: 8 physical cores without SMT — full efficiency at 8 STAR threads
- 31% faster than r6a.2xlarge (5.48h vs 8.00h for 50 files)
- On-demand $0.6086/h; Spot ~$0.24/h (~60% discount)
- Spot allocation: capacity-optimized strategy across r7a.2xlarge, r6a.2xlarge, r7i.2xlarge

**EBS volumes:** 550 GiB GP3 per worker, provisioned at 500 MiB/s throughput and 3,000 IOPS (sized for worst-case 30 GB SRA × 17x FASTQ expansion).

### 1.2 Network Architecture

**VPC layout:**
- Public subnet: NAT Gateway (or workers with public IPs — see §1.3)
- Private subnets: Workers, NFS server (if used)
- VPC Gateway Endpoints: S3, DynamoDB
- VPC Interface Endpoints: SQS, CloudWatch

**Security groups:**
| SG | Inbound | Outbound |
|----|---------|----------|
| Workers | None | HTTPS (443), NFS (2049 to NFS SG) |
| NFS server | TCP 2049 from Workers SG only | None |
| Normalization | SSH from bastion only | HTTPS (443) |

**Security hardening:** [Source: security]
- Workers have no public IPs (when using NAT Gateway path) — all internet access via NAT Gateway
- No SSH access to workers — use SSM Session Manager for debugging
- IMDSv2 enforced (`http_tokens=required`, `hop_limit=1`) to prevent SSRF credential theft
- VPC Flow Logs enabled for forensic analysis
- Dedicated IAM roles per component with least-privilege: workers have write-only S3 access (cannot read results bucket), receive-only from SQS

### 1.3 Network Path for SRA Downloads — Trade-off

Downloading ~17 TB of SRA data requires choosing a network path carefully, as the NAT Gateway data processing charge can reach **$765** and more than double the pipeline cost. [Source: security, critical-review]

| Option | Security | Cost | Complexity |
|--------|----------|------|------------|
| **A: Public subnet, no inbound rules** | Moderate — workers have public IPs but no inbound rules; strict outbound SGs | **$0** NAT cost | Low |
| **B: Private subnet + NAT Gateway** | High — workers fully private | **~$765** for 17 TB | Low |
| **C: S3 mirror via VPC Gateway Endpoint** | High — no public internet | **$0** if using `s3://sra-pub-run-odp/` via VPC endpoint | Medium — not all files available |

**Recommendation:** Use **Option A** (public subnet, no inbound rules) as the primary approach for cost reasons. Workers download from the **NCBI S3 mirror** (`s3://sra-pub-run-odp/`) using `aws s3 cp`, falling back to `prefetch` via HTTPS for files not in the mirror. [Source: critical-review] This avoids NCBI rate limits and eliminates NAT Gateway costs. If regulatory or institutional policy requires fully private workers, use Option B but budget $765 extra.

**Cross-dimension impact:** This network decision directly affects cost (§2) — choosing Option B adds ~$765 to the total.

### 1.4 STAR Index Distribution — Trade-off

The 29.5 GiB STAR genome index must be available on every worker at alignment time. Six alternatives were analyzed [Source: critical-review]:

| Method | Boot time | Cost | Operational risk | Scaling |
|--------|-----------|------|------------------|---------|
| **Custom AMI (pre-baked index)** | ~0s (already on disk) | ~$0 | Very low | Unlimited |
| **EBS snapshot (fast restore)** | ~10s | $0.075/AZ/hr/snap | Low | Unlimited |
| **NFS server (c6in.xlarge)** | 8-14 min (50 workers) | ~$15 data transfer | **SPOF** — if NFS dies, all workers stall | Saturates at 50-100 workers |
| EFS with TLS | ~8-14 min | ~$6/MiB/s/month provisioned | Low | Auto-scales |
| S3 download | ~5-10 min per worker | ~$0 | Low | Unlimited |
| FSx for Lustre | ~seconds (lazy load) | High for short-lived pipeline | Low | Auto-scales |

**Recommendation:** Use **Custom AMI with pre-loaded index** as the primary method. For a fixed genome release (Ensembl 111), baking the index into the AMI is the simplest, cheapest, and most reliable approach. It eliminates NFS as a single point of failure, removes the 8-14 minute boot penalty, and scales to any worker count. [Source: critical-review]

**Fallback:** If multiple genome releases must be supported simultaneously, use **EBS snapshot with Fast Snapshot Restore** ($0.075/AZ/hr/snapshot). Note: without FSR enabled, lazy-loading causes high first-access latency. [Source: critical-review]

NFS remains viable for development/testing where AMI rebuild time is costly, but should not be used in production at scale. If NFS is used: c6in.xlarge, exports restricted with `root_squash` and `ro`, stagger worker launches for >50 workers. [Source: security, performance]

**Cross-dimension impact:** Choosing custom AMI affects Containerization (§4) — AMI rebuild takes ~10 min vs ~1 min Docker build, reducing iteration speed during development.

### 1.5 Worker Script Architecture — Trade-off

| Approach | Strengths | Weaknesses |
|----------|-----------|------------|
| **Modular (4 scripts + orchestrator)** [Source: maintainability] | Independently testable; clear interfaces; quality gates swappable via config | Slightly more complex; inter-module data contracts needed |
| **Single function** [Source: performance, critical-review] | Simple; fewer failure modes; DynamoDB conditional writes for idempotency | Monolithic; harder to test filtering logic independently |

**Recommendation:** Use **modular architecture** with four scripts (`download.sh`, `align.sh`, `quality_gate.sh`, `upload.sh`) and a thin orchestrator. The testing and maintainability benefits outweigh the marginal complexity. Each module has explicit inputs/outputs. The quality gate follows a plugin interface: input is log directory, output is pass/fail + reason — making early-stopping and mapping-rate checks swappable via config. [Source: maintainability]

DynamoDB conditional writes for idempotency should be used regardless of script architecture. [Source: critical-review]

### 1.6 Orchestration: Custom SQS+ASG vs AWS Batch — Trade-off

| Approach | Strengths | Weaknesses |
|----------|-----------|------------|
| **Custom SQS+ASG** | Amortized index loading across samples on same worker; full control over polling and scale-down; proven in paper | Custom polling logic; manual ASG management; more code to maintain |
| **AWS Batch** [Source: critical-review] | Managed scheduling; eliminates custom polling; native Spot support; retry logic built-in | Less control over index caching; each job may re-load index; vendor lock-in |

**Recommendation:** Use **custom SQS+ASG** for this pipeline. The key advantage is amortized index loading — once a worker loads the 29.5 GiB index into memory (~5-10 min), it processes many samples sequentially. AWS Batch would restart the index load per job unless using multi-node parallel jobs (which adds complexity). [Source: performance]

However, **nf-core/rnaseq should be the default starting point for new bulk RNA-seq pipelines**. The burden of proof is on the custom solution to justify its advantages. For this specific migration, the custom approach is justified by: (1) amortized index loading, (2) the paper already validated this architecture, (3) specific optimizations like early stopping and double-queue sizing. [Source: critical-review]

**Worker polling and scale-down:** Workers poll SQS with long polling (20s). After **3 consecutive empty polls**, worker sets ASG instance to unhealthy and self-terminates, enabling clean scale-down. ASG uses SQS-based target tracking on backlog-per-instance metric. [Source: performance]

### 1.7 SQS Configuration

**Visibility timeout: 4 hours.** This covers the worst-case scenario of a 30 GB SRA file requiring extended download + alignment time. Shorter timeouts risk duplicate processing of large files. [Source: performance]

The maintainability variant recommended 60 minutes (configurable) and security recommended 45 minutes, but these are insufficient for the long-tail distribution of file sizes. The 4-hour timeout wastes at most 4 hours on a failed message before retry, which is acceptable given the alternative of duplicate processing.

**Double-queue architecture** (implemented as Terraform module parameter `queue_variant = standard | large`): [Source: maintainability]
- Standard queue: files <10 GiB (97% of samples) — workers use 300 GiB EBS
- Large queue: files >=10 GiB — workers use 550 GiB EBS

This saves ~$40-50 in EBS costs. See §2 for full cost analysis.

---

## 2. Cost Analysis

### 2.1 Cost Summary

| Category | Optimized (Spot) | Conservative (On-Demand) |
|----------|-------------------|--------------------------|
| **Compute** (50 workers) | ~$260-340 | ~$680 |
| **EBS storage** | ~$100-147 | ~$147 |
| **EBS provisioned throughput** | ~$33 | ~$33 |
| **NFS/index server** | ~$0 (AMI) to $15 (NFS) | ~$0-15 |
| **NAT Gateway** | ~$0 (public subnet) to $765 | ~$0-765 |
| **SQS/DynamoDB/S3** | ~$5-10 | ~$5-10 |
| **Total** | **~$340-500** | **~$680-1,200** |

**Benchmark:** Paper reported $477. Reconstructed estimate from first principles: ~$356. The ~$120 gap is explained by higher Spot prices at experiment time, failed/retried samples, and possible on-demand fallback. [Source: critical-review]

**Budget recommendation: $534** (1.5x the $356 base estimate) to account for Spot price variability and retries. [Source: critical-review]

**Cost per sample:** ~$0.049-0.07 depending on scenario.

### 2.2 Key Cost Drivers and Optimizations

1. **Spot instances** — highest impact: 50-70% savings over on-demand (~$260 vs $680 compute)
2. **NAT Gateway avoidance** — use public subnet or S3 mirror (saves up to $765)
3. **--outSAMtype None** — eliminates BAM writing, saves ~$30-50 on EBS, 15-25% on compute time
4. **Double-queue EBS sizing** — 300 GiB for 97% of files saves ~$40-50
5. **Ensembl 111 index** — 3x smaller index enables 64 GiB instances instead of 128+ GiB [Source: performance]
6. **Same-AZ deployment** — avoids ~$15 cross-AZ NFS transfer [Source: all]
7. **EBS provisioned throughput** — adds $33 for 500 MiB/s; dropping to GP3 baseline 125 MiB/s could save cost but needs validation during testing [Source: performance]

### 2.3 Ongoing Storage Costs

**BAM file retention warning:** If BAMs are retained for all 7,250 samples, ongoing S3 cost is **$830-2,500/month** (~36-109 TB at S3 Standard rates). This is the single biggest cost/complexity reduction available — use `--outSAMtype None` if BAMs are not needed downstream. [Source: critical-review]

**Final results:** Gene count files (~1-2 MB each) and normalized matrices are negligible on S3 (~$0.50/month).

**Long-term tiering:**
- S3 Intelligent-Tiering after 90 days for any retained large files
- S3 Glacier Instant Retrieval (~$0.004/GB-month) for BAMs if needed [Source: maintainability]
- Delete pipeline logs after 1 year [Source: security]

### 2.4 Total Cost Stability Across Worker Counts

Total cost is relatively stable across worker counts because total CPU-hours is constant — more workers mean shorter wall-clock time but the same total cost. [Source: maintainability, performance]

| Workers | Wall-clock | Total cost (Spot) |
|---------|------------|-------------------|
| 20 | ~55h | ~$395 |
| 50 | ~22h | ~$385 |
| 100 | ~11h | ~$380 |

---

## 3. Data Management

### 3.1 Data Flow

```
NCBI SRA (s3://sra-pub-run-odp/)
  → Worker EBS: .sra file
  → fasterq-dump → .fastq files (DELETE .sra)
  → STAR alignment → ReadsPerGene.out.tab + logs (DELETE .fastq)
  → Upload to S3 (DELETE local results)
  → DynamoDB metadata update
```

### 3.2 Per-Worker Disk Lifecycle

| Stage | Files | Peak size (max) | Action after |
|-------|-------|-----------------|-------------|
| 1. Download | .sra | 30 GB | Keep until stage 2 done |
| 2. fasterq-dump | .fastq + temp | 520 GiB | DELETE .sra immediately |
| 3. STAR align | Gene counts, logs | ~50 MB | DELETE .fastq immediately |
| 4. Upload | - | - | DELETE local results |

**Critical constraint:** fasterq-dump temp space equals FASTQ output. Peak usage for a 30 GB SRA file can reach 520 GiB, which is why 550 GiB EBS is required for the large queue.

### 3.3 Cleanup and Failure Handling

Every stage must clean up intermediate files even on failure:

- **Bash trap handler** for cleanup-on-exit to prevent disk-full errors on subsequent samples. [Source: maintainability]
- **Signal-safe cleanup wrapper** that catches SIGTERM/SIGINT and cleans up partial files from killed fasterq-dump. fasterq-dump killed mid-conversion leaves partial FASTQ files requiring explicit cleanup. [Source: critical-review]
- **Pre-stage disk check:** Run `df` before each stage to verify sufficient space. [Source: critical-review]
- **Explicit `rm` commands** between stages, not deferred cleanup. [Source: performance]

### 3.4 SRA Download Source — Trade-off

| Method | Speed | Reliability | Cost |
|--------|-------|-------------|------|
| **`aws s3 cp` from `s3://sra-pub-run-odp/`** | Fastest (S3 within region) | Not all files available | $0 via VPC endpoint |
| **`prefetch` via HTTPS** | Moderate | Subject to NCBI rate limits | $0 (public subnet) or NAT cost |

**Recommendation:** Use `aws s3 cp` from the NCBI S3 mirror as primary, falling back to `prefetch` for files not available in the mirror. [Source: critical-review] This is faster, avoids NCBI rate limiting under concurrent load, and can use VPC Gateway Endpoint for $0 data transfer.

### 3.5 BAM File Decision — Trade-off

| Option | Disk | RAM | Time | Ongoing cost |
|--------|------|-----|------|-------------|
| **`--outSAMtype None`** | Saves 2-20 GB/sample | Saves 20+ GiB (no sort buffer) | 15-25% faster | $0 |
| **`--outSAMtype BAM SortedByCoordinate`** | 2-20 GB/sample | Needs `--limitBAMsortRAM` | Baseline | $830-2,500/month if retained |

**Recommendation:** Use `--outSAMtype None` as the default. Make this a configurable parameter (`KEEP_BAM=true|false`) so BAM generation can be enabled if needed downstream. BAMs can be regenerated later from FASTQ + index. [Source: performance, maintainability, critical-review]

**Cross-dimension impact:** This decision is the single biggest cost/complexity reduction across the entire pipeline, affecting Cost (§2), Performance (§1.1), and Data Management storage requirements.

### 3.6 Data Protection [Source: security]

**Encryption at rest:**
- S3: SSE-S3 (AES-256) default encryption; upgrade to SSE-KMS if audit requirements demand key rotation tracking
- EBS: encrypted with AWS-managed KMS key (default EBS encryption enabled at account level)
- DynamoDB: encryption at rest enabled by default

**Encryption in transit:**
- All AWS API calls use TLS 1.2+
- SRA downloads via HTTPS
- NFS traffic (if used) is unencrypted — accepted risk for public reference genome data. Use EFS with in-transit encryption if handling sensitive data. [Source: security]

**Data integrity:**
- Content-MD5 header on every S3 upload to detect corruption during transfer [Source: security]
- S3 bucket versioning enabled to prevent accidental/malicious overwrites [Source: security]
- S3 Object Lock (Governance mode) for final normalized matrices [Source: security]

**Supply chain integrity:**
- Verify SHA256 checksums for STAR and SRA Toolkit binaries [Source: security]
- Record Ensembl release (111), genome checksum, and STAR index checksum in pipeline manifest [Source: security]
- STAR index is deterministic given same FASTA + parameters — store the index checksum for verification [Source: security]

### 3.7 S3 Path Convention [Source: maintainability]

Establish the following path structure as a **contract** that downstream consumers depend on:

```
s3://bucket/
  {tissue}/
    {sra_id}/
      ReadsPerGene.out.tab
      Log.final.out
      Log.progress.out
  normalized/
    {tissue}/
      normalized_counts.tsv
      size_factors.tsv
  logs/
    {sra_id}/
      worker.log
  manifests/
    run_manifest.json
```

### 3.8 Data Lifecycle

| Data | Retention | Tier |
|------|-----------|------|
| Gene count files | Permanent | S3 Standard |
| Normalized matrices | Permanent, Object Lock | S3 Standard |
| Worker logs | 1 year | S3 Standard → delete |
| BAMs (if generated) | As needed | S3 Glacier Instant Retrieval |
| Pipeline manifests | Permanent | S3 Standard |

---

## 4. Containerization and Reproducibility

### 4.1 Version Pinning

| Component | Version | Verification |
|-----------|---------|-------------|
| STAR | 2.7.10b | SHA256 from GitHub releases |
| SRA Toolkit | 3.0.x | SHA256 from NCBI |
| R | 4.x | Pinned via container/AMI |
| DESeq2 | Pinned Bioconductor release | `renv.lock` for R dependencies [Source: maintainability] |
| Ubuntu | 22.04 | Pinned base image |
| Ensembl | Release 111 | Config parameter, MD5/SHA256 verified |

**Critical optimization:** Ensembl **release 111** (not 108): index is 29.5 GiB vs 85 GiB (3x smaller), alignment is **12x faster** on average, mapping rate difference <1%. This single optimization has the largest performance impact. [Source: performance]

### 4.2 Deployment Format — Trade-off

| Format | Build time | Index inclusion | Iteration speed | Reproducibility |
|--------|-----------|-----------------|-----------------|-----------------|
| **Custom AMI (Packer/Image Builder)** | ~10 min | Yes (pre-baked) | Slow rebuild cycle | AMI ID + build commit hash |
| **Container image (multi-stage Dockerfile)** | ~1 min | No (too large for layer) | Fast iteration | Docker image hash |

**Recommendation:** Use **Custom AMI** for production (with pre-baked STAR index for zero-boot-time index access) and **Container image** for development/testing (faster iteration). [Source: performance, maintainability]

**AMI hardening:** [Source: security]
- Minimal surface — no unnecessary packages
- Scan with Amazon Inspector for CVEs before deployment
- Tag with build commit hash; store build scripts in version control

**Container architecture** (for development): [Source: maintainability]
- Multi-stage Dockerfile: `base` (OS + tools) → `biotools` (STAR + SRA Toolkit) → `pipeline` (scripts + config)
- Enables reuse of base image for non-STAR pipelines
- `renv.lock` for DESeq2 R dependency reproducibility

### 4.3 STAR Parameter Corrections

**Critical bug:** The original SLURM scripts include `--soloType CB_UMI_Simple` and `--soloCBwhitelist None` — these are **single-cell parameters** that must be removed for bulk RNA-seq. [Source: performance, critical-review]

Corrected STAR command (key parameters):
```bash
STAR \
  --runThreadN 8 \
  --genomeDir /path/to/index \
  --readFilesIn sample_1.fastq sample_2.fastq \
  --readFilesCommand zcat \
  --outSAMtype None \
  --quantMode GeneCounts \
  --outFileNamePrefix /output/path/
```

### 4.4 DESeq2 Normalization Corrections

**Critical bug #1:** The existing R script uses `design = ~ condition` which compares stimulus vs control. For the atlas, there is no experimental condition — all samples are baseline. Must use `design = ~ 1` (intercept-only) and only call `estimateSizeFactors()`. Running the full DESeq2 differential expression pipeline is unnecessary and incorrect. [Source: critical-review]

**Critical bug #2:** The existing script uses `tximport`/Salmon, which is incompatible with STAR `GeneCounts` output. Must rewrite to use `DESeqDataSetFromMatrix()` reading from `ReadsPerGene.out.tab` files. [Source: maintainability, performance]

Corrected approach:
```r
# Read count matrices from ReadsPerGene.out.tab files
count_matrix <- # ... load from all samples for one tissue
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = sample_info,
                               design = ~ 1)  # intercept-only
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)
```

### 4.5 Tissue Metadata Reliability [Source: critical-review]

SRA metadata for tissue type is notoriously unreliable. After normalization, run unsupervised clustering (PCA/UMAP) to detect tissue misclassification before publishing the atlas. Samples that cluster with the wrong tissue group should be flagged for manual review.

### 4.6 Reproducibility Record

Every pipeline run must record: [Source: all]
- STAR version + binary checksum
- Ensembl release + FASTA/GTF checksums
- STAR index checksum
- SRA Toolkit version
- R version + DESeq2 version + `renv.lock`
- Docker image hash or AMI ID + build commit hash
- STAR alignment parameters
- SRA ID manifest with per-sample metadata

---

## 5. Migration Sequencing

### 5.1 Overview

| Phase | Scope | Duration | Est. Cost | Workers |
|-------|-------|----------|-----------|---------|
| 0 | Local/laptop testing | 1-2 days | $0 | 0 |
| 1 | Smoke test | 1-2 hours | ~$2 | 1 |
| 2 | Integration test | 4-6 hours | ~$15 | 3 |
| 3 | Scale test | 12-24 hours | ~$50 | 20-50 |
| 4 | Full-scale run | 22-24 hours | ~$385-500 | 50 |
| 5 | Normalization + validation | 2-4 hours | ~$5 | 1 |

### 5.2 Phase 0 — Local/Laptop Testing (No AWS Cost) [Source: maintainability]

- Test each script module (`download.sh`, `align.sh`, `quality_gate.sh`, `upload.sh`) with synthetic data
- Verify early-stopping logic with recorded `Log.progress.out` fixture files
- Validate DESeq2 R script with synthetic count matrices (confirm `design = ~1`)
- Run `shellcheck` / linting on all bash scripts
- Design worker to optionally read SRA IDs from local file and write to local directory (enables local execution without AWS) [Source: maintainability]

### 5.3 Phase 1 — Smoke Test (~$2, 1-2 hours)

- 5 SRA IDs: 3 known-good, **1 deliberately bad** (for early stopping verification), 1 medium-large (~5 GB)
- Single worker, full infrastructure (SQS, DynamoDB, S3)
- Verify: download, alignment, quality gate, upload, DynamoDB metadata, cleanup
- Verify Spot interruption handling by manually terminating the instance [Source: critical-review]

### 5.4 Phase 2 — Integration Test (~$15, 4-6 hours)

- 50 SRA IDs across multiple tissues, 3 workers
- Verify: concurrent NFS/index access (if using NFS), SQS message handling, no duplicate processing
- Verify: disk cleanup between samples, early stopping, DynamoDB idempotency
- **Include at least 2-3 files >15 GB** to stress-test disk handling for the long-tail distribution [Source: critical-review]

### 5.5 Phase 3 — Scale Test (~$50, 12-24 hours)

- **500 SRA IDs** (50 per tissue × 10 tissues), 20-50 workers
- Validate sustained throughput (~1 sample/worker/hour)
- Measure NFS/index bottleneck during scale-up (if applicable)
- Test Spot interruption handling under load
- Measure NCBI concurrent download throughput [Source: performance]

**Missing benchmarks to collect:** [Source: performance]
1. NCBI concurrent download throughput limits
2. `--outSAMtype None` compatibility verification
3. `fasterq-dump` temp space for files >10 GB
4. STAR `--genomeLoad` stability across 50+ alignments per worker
5. Spot interruption rate for r7a.2xlarge family

**Go/no-go gate:** [Source: performance]
- Cost per sample × 7,250 must be within budget ($534)
- Failure rate must be < 5%
- Mapping rate must be in 57-87% range
- >95% of samples processed without error

### 5.6 Phase 4 — Full-Scale Run (~$385-500, 22-24 hours)

- All 7,250 SRA IDs, 50 workers
- Monitor via CloudWatch dashboards: SQS queue depth, worker count, failure rate, cost
- DynamoDB tracks per-sample status for restart capability

### 5.7 Phase 5 — Normalization and Validation

- Run DESeq2 normalization per tissue on a single instance
- **Biological sanity check:** Verify known tissue-specific expression patterns (e.g., liver should show high albumin/ALB expression). Cross-reference with tissue PCA/UMAP clustering. [Source: critical-review]
- Validate that tissue clusters are coherent; flag outlier samples for review
- Upload normalized matrices to S3 with Object Lock

### 5.8 Security Testing Phase [Source: security]

Execute before Phase 3:
- IAM Access Analyzer audit for overly permissive policies
- S3 bucket policy review — verify no public access, no wildcard principals
- VPC endpoint policy verification — restrict to specific bucket and DynamoDB table
- IMDSv2 verification — attempt IMDSv1 access (should fail)
- NFS export verification (if used) — attempt mount from non-worker IP (should fail)

### 5.9 Incident Response Runbook [Source: security]

| Incident | Detection | Response |
|----------|-----------|----------|
| Mass Spot interruptions | ASG instance count drops; SQS backlog grows | Increase ASG max; add on-demand capacity |
| NCBI outage / rate limiting | Download failures spike | Pause queue; retry with exponential backoff |
| Compromised worker | Anomalous S3 writes; unusual outbound traffic | Isolate instance; revoke IAM role; forensic review |
| Queue poisoning (bad SRA IDs) | DLQ depth increases | Inspect DLQ; correct manifest; resubmit |
| EBS full | Worker failures; df alerts | Check cleanup logic; increase volume size |

### 5.10 Preparation Checklist (One-Time)

- [ ] Build STAR index (Ensembl 111) — verify checksum
- [ ] Build custom AMI with STAR, SRA Toolkit, AWS CLI, CloudWatch agent, worker scripts, and pre-loaded index
- [ ] Prepare SRA ID manifest (JSON/CSV) with tissue classification for all 7,250 samples
- [ ] Rewrite DESeq2 script: `DESeqDataSetFromMatrix()` with `design = ~1`
- [ ] Write Terraform modules for VPC, SQS (double-queue), ASG, DynamoDB, S3
- [ ] Create CloudWatch dashboards and alarms

### 5.11 Alternative Frameworks Considered [Source: critical-review]

| Alternative | Verdict | Rationale |
|-------------|---------|-----------|
| **nf-core/rnaseq** | Default for new projects | Well-tested, community-maintained; for this migration the custom approach is justified by amortized index loading and specific optimizations |
| **AWS Batch** | Not selected | Eliminates custom polling but complicates index caching; less control over scale-down |
| **ECS Fargate** | Not selected | No local EBS; 200 GB ephemeral limit insufficient for large SRA files |

---

## 6. Operational Considerations

### 6.1 Manifest-Driven Execution [Source: maintainability]

The entire run is defined by a single JSON/CSV manifest containing all SRA IDs, tissue assignments, and configuration parameters. This enables:
- Reproducible queue population
- Restart from any point (cross-reference with DynamoDB)
- Audit trail for which samples were processed

### 6.2 Configuration Separation [Source: maintainability]

All pipeline parameters externalized from AMI/scripts:
- STAR parameters (thread count, genome directory)
- Quality thresholds (mapping rate, early stopping)
- Instance types and EBS sizes
- Queue names and S3 paths
- `KEEP_BAM` flag

### 6.3 Monitoring

- **CloudWatch Metrics:** SQS queue depth, ASG instance count, DynamoDB write throttles
- **CloudWatch Alarms:** >10% failure rate, queue stalled (no messages processed in 30 min), Spot price spike
- **DynamoDB Dashboard:** Per-tissue progress, per-sample status, failure reasons

### 6.4 Teardown

After full-scale run completion:
- Verify all samples processed (DynamoDB scan)
- Terminate ASG (set desired=0, then delete)
- Delete NFS server (if used)
- Delete SQS queues
- Retain: S3 results bucket, DynamoDB table (for audit), CloudWatch logs
- Delete VPC infrastructure via `terraform destroy`
