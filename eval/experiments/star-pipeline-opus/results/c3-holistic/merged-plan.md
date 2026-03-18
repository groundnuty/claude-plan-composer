# Merged Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Consolidated Implementation Plan

---

# Phase 1: Cross-Plan Analysis

## Dimension 1: Infrastructure Design

| Aspect | critical-review | maintainability | performance | security |
|---|---|---|---|---|
| **Core arch** | SQS+ASG+DynamoDB+S3 | SQS+ASG+DynamoDB+S3 | SQS+ASG+DynamoDB+S3 | SQS+ASG+DynamoDB+S3 |
| **Instance type** | r7a.2xlarge | r7a.2xlarge | r7a.2xlarge | r7a.2xlarge |
| **Index distribution** | AMI-baked (recommended) | NFS (c6in.xlarge) | NFS (c6in.xlarge) | NFS (c6in.xlarge) |
| **Network design** | Not specified | Not specified | Not specified | Private subnets, VPC endpoints, NAT GW |
| **ASG fallback types** | r7a, r6a, r6i, m7a | r6a, r7i | r6a, r7i | r6a, r7i |
| **Alternatives discussed** | AWS Batch, Nextflow, Step Functions | Containers (future) | Dual-queue by file size | ECR-based containers |
| **Strengths** | Deepest alternative analysis; AMI-baked index eliminates SPOF | Modular worker design with abstract aligner interface | Dual-queue large/small files; detailed bottleneck analysis | Only plan with VPC design, VPC endpoints, IMDSv2 |
| **Weaknesses** | No network/VPC design | Weak on network security | No network security detail | Overestimates per-sample time (45 min vs ~15 min) |

**Disagreements:**
- *Index distribution (AMI-baked vs NFS)*: **GENUINE TRADE-OFF.** AMI eliminates SPOF but slows iteration; NFS is validated and simpler for one-time runs. Merged plan presents both with guidance.
- *VPC/network design*: **COMPLEMENTARY.** Only security plan provides this; merge it in.
- *Dual-queue architecture*: **COMPLEMENTARY.** Performance plan's unique insight; include as an optimization option.
- *Fallback instance types*: **ARBITRARY DIVERGENCE.** critical-review includes m7a.2xlarge which may not have 64 GiB; use performance/security list (r6a, r7i) plus r6i.

**WINNER: security** for network architecture + **performance** for compute design. Security provides the only production-grade VPC layout; performance provides the best bottleneck analysis and compute sizing rationale.

---

## Dimension 2: Cost Analysis

| Aspect | critical-review | maintainability | performance | security |
|---|---|---|---|---|
| **Total (spot)** | $330–$475 | $250–$296 | ~$480 | ~$1,054 |
| **Per-sample time** | ~15 min | ~11.5 min (extrapolated) | ~11.5 min | ~45 min (appears inflated) |
| **EBS costs** | ~$7 (underestimates) | ~$80 | ~$98 (most detailed) | ~$22 (underestimates duration) |
| **Early stopping savings** | 23% STAR time → ~$70 saved | 16-17% total → ~$49 saved | 16% total → ~$73 saved | Mentioned but not costed |
| **Data transfer** | $0–$55 | ~$15 | ~$18 | ~$15 |
| **Hidden costs** | Developer time, failed test runs | — | 10% contingency buffer | NAT Gateway not costed |
| **Strengths** | Cross-validates against paper ($477); notes hidden costs | Range by scenario | Most complete EBS costing; sensitivity analysis | Includes NAT GW mention |
| **Weaknesses** | Underestimates EBS | Inconsistent extrapolation | — | 45 min/sample estimate inflates compute 3x |

**Disagreements:**
- *Per-sample processing time*: **ARBITRARY DIVERGENCE.** The paper reports ~8 min STAR + ~3–4 min download/convert = ~11–15 min. Security plan's 45 min is an error. Use ~11.5–15 min.
- *EBS costing*: **COMPLEMENTARY.** Performance plan's detailed EBS calculation ($98) is most accurate; others undercount.
- *Contingency buffer*: **COMPLEMENTARY.** Performance plan's 10% buffer and critical-review's hidden costs are both valuable.

**WINNER: performance** for primary cost model, supplemented by **critical-review** for hidden cost awareness and cross-validation. Performance has the most rigorous EBS costing and sensitivity analysis; security's estimate is flawed due to incorrect per-sample time.

---

## Dimension 3: Data Management

| Aspect | critical-review | maintainability | performance | security |
|---|---|---|---|---|
| **S3 structure** | Detailed tree with counts/normalized/logs/metadata | Similar structure | Similar, adds reference/ | Most detailed tree with reference/ |
| **BAM retention** | Detailed trade-off: discard (re-run $477 vs store $5K/mo) | Discard; mentions re-run option | Discard | Discard |
| **Cleanup strategy** | Explicit per-stage deletion order | Same | Same with timing | Same |
| **EBS sizing** | 500 GB | 550 GB | 550 GB with rationale | 550 GB |
| **Peak disk analysis** | ~300 GB worst case | Worst case noted | Detailed table: 550 GB worst case, 45 GB typical | ~540 GB worst case |
| **Data lifecycle** | Permanent for counts; notes BAM trade-off | EBS deleted on termination | Detailed lifecycle table | S3 Object Lock for results |
| **Strengths** | BAM retention cost analysis | Clean lifecycle description | Best per-worker storage budget table | S3 Object Lock, versioning |
| **Weaknesses** | 500 GB may be tight | — | — | — |

**Disagreements:**
- *EBS size (500 vs 550 GB)*: **ARBITRARY DIVERGENCE.** 550 GB provides better margin for 17x FASTQ expansion edge cases. Use 550 GB.
- *S3 Object Lock*: **COMPLEMENTARY.** Only security plan mentions this; include it.

**WINNER: performance** for storage sizing and lifecycle detail, supplemented by **critical-review** for BAM trade-off analysis and **security** for S3 Object Lock.

---

## Dimension 4: Containerization and Reproducibility

| Aspect | critical-review | maintainability | performance | security |
|---|---|---|---|---|
| **Approach** | Custom AMI | Custom AMI (Packer) + future containers | Custom AMI (Packer) | Custom AMI + ECR for Docker images |
| **Version pinning** | Mentions STAR version | AMI contains pinned versions | Pins STAR 2.7.10b, SRA Toolkit 3.0.x | Pins versions; mentions image digests |
| **Reproducibility** | Suggests running same 10 samples twice | Notes STAR is deterministic; caches SRA files for testing | Records full config for reproducibility | Pipeline manifest with checksums |
| **HPC comparison** | Compare gene counts against reference | Compare against known HPC result | Compare against published results | Compare against known tissue markers |
| **Strengths** | Reproducibility test (run twice) | Aligner abstraction interface for future flexibility | — | Checksums at every stage; pipeline manifest |
| **Weaknesses** | No container strategy | Container mentioned as future only | No container discussion | ECR mentioned but not developed |

**Disagreements:**
- *AMI vs containers*: **GENUINE TRADE-OFF.** AMI is faster to boot and validated; containers enable faster iteration. For a one-time atlas build, AMI wins. Note container path for ongoing use.
- *Reproducibility artifacts*: **COMPLEMENTARY.** Security's checksums + critical-review's re-run validation + maintainability's aligner abstraction all add value.

**WINNER: security** for reproducibility practices (checksums, manifests, version pinning), supplemented by **maintainability** for the aligner abstraction and Packer pipeline.

---

## Dimension 5: Migration Sequencing

| Aspect | critical-review | maintainability | performance | security |
|---|---|---|---|---|
| **Phases** | 4 phases: 1→50→400→7250 samples | 4 phases: 1→20→500→7250 | 4 phases: 3→50→700→7250 | 4 phases: 1→20→200→7250 |
| **Timeline** | 5-week schedule with milestones | Not specified | Not specified | Not specified |
| **Scientific validation** | Compare against ENCODE; tissue-specific markers | PCA plots, known gene patterns | Tissue-specific markers | Tissue-specific markers |
| **What to measure** | General verification | Detailed integration checks | Best: per-sample breakdown, NFS load, NCBI throughput, EBS I/O, memory high-water | CloudWatch metrics |
| **Cost per phase** | $0.50, $10, $30, $400 | $0.50, $5, $40, full | Implied | Not specified |
| **Pre-flight checklist** | — | Operational runbook | — | Detailed security pre-flight checklist |
| **Strengths** | Only plan with week-by-week timeline; explicit cost per test phase | Best operational runbook | Best measurement criteria for pilots | Security-focused pre-flight checklist |
| **Weaknesses** | Missing measurement specifics | No timeline | No timeline | No timeline |

**Disagreements:**
- *Phase sizing*: **ARBITRARY DIVERGENCE.** Performance's Phase 3 at 700 files (10%) is most useful for cost extrapolation. Use that.
- *Measurement criteria*: **COMPLEMENTARY.** Performance plan's specific metrics + critical-review's scientific validation + security's pre-flight checklist.

**WINNER: critical-review** for timeline and phase structure, supplemented by **performance** for measurement criteria and **security** for pre-flight checklists.

---

## Unique Insights by Plan

### critical-review only:
- **`--genomeLoad LoadAndKeep` saves ~240 hours of index loading** — included [Source: critical-review]
- **`--twopassMode Basic` doubles runtime for minimal gene-count benefit** — included [Source: critical-review]
- **Developer time (40–100 hours) dwarfs infrastructure cost** — included [Source: critical-review]
- **Re-running entire pipeline ($477) cheaper than storing BAMs ($5K/mo)** — included [Source: critical-review]
- **Step Functions cost analysis ($0.54 for 7,250 samples)** — excluded (Step Functions not recommended)
- **`/dev/shm` must be ≥30 GB for `--genomeLoad LoadAndKeep`** — included [Source: critical-review]

### maintainability only:
- **Aligner abstraction interface (`class Aligner`)** — included [Source: maintainability]
- **Centralized quality threshold config YAML** — included [Source: maintainability]
- **Modular worker directory structure** — included [Source: maintainability]
- **Automated summary report via post-processing Lambda** — included [Source: maintainability]
- **Cost allocation tags per tissue type** — included [Source: maintainability]

### performance only:
- **Dual-queue architecture (large vs small files)** — included as optimization [Source: performance]
- **Large-file tail effect adds 1–2 hours** — included [Source: performance]
- **NFS scalability ceiling at ~80 workers** — included [Source: performance]
- **CPU utilization 58% overall, 78% during STAR** — included [Source: performance]
- **Sensitivity analysis table (spot price, early stopping, worker count)** — included [Source: performance]

### security only:
- **IMDSv2 enforcement** — included [Source: security]
- **VPC endpoint architecture (Gateway for S3/DynamoDB, Interface for SQS)** — included [Source: security]
- **STAR index checksum verification on mount** — included [Source: security]
- **S3 Object Lock for result immutability** — included [Source: security]
- **SQS queue poisoning risk** — included [Source: security]
- **NFS-over-TLS mention (stunnel)** — excluded (overkill for public data in private VPC)
- **HIPAA/GDPR analysis** — included briefly [Source: security]

---

# Phase 2: Synthesized Merged Plan

---

## 1. Architecture Overview

The pipeline processes ~7,250 SRA files (~17 TB compressed, expanding to ~130 TB FASTQ) across 20 human tissue types through three sequential stages per sample: **Download/Convert -> STAR Alignment -> DESeq2 Normalization**. Stages 1–2 are embarrassingly parallel per-sample; normalization is a per-tissue batch operation.

### High-Level Architecture

```
                                        ┌───────────────┐
                                        │  NFS Instance  │
                                        │  (STAR Index)  │
                                        │  c6in.xlarge   │
                                        └──────┬────────┘
                                               │ NFS mount (port 2049)
┌──────────────┐    ┌───────────┐    ┌─────────┴────────────────┐    ┌─────────┐
│ NCBI SRA     │───>│   SQS     │───>│  EC2 Spot Worker Pool    │───>│   S3    │
│ (us-east-1)  │    │   Queue   │    │  ASG: r7a.2xlarge x 50   │    │ Results │
└──────────────┘    └───────────┘    │  8 vCPU, 64 GiB RAM      │    └─────────┘
                                     │  550 GB gp3 EBS each     │
                                     └─────────┬────────────────┘
                                               │
                                   ┌───────────┴───────────┐
                                   │ DynamoDB  │ CloudWatch │
                                   │ (tracking)│ (metrics)  │
                                   └───────────────────────┘
```

### AWS Services

| Service | Role |
|---|---|
| **EC2 Spot Instances** (r7a.2xlarge) | Worker nodes: download, convert, align |
| **EC2 On-Demand** (c6in.xlarge) | NFS server for STAR genome index |
| **Auto Scaling Group** | Elastic worker fleet with spot interruption recovery |
| **Amazon SQS** | Job queue distributing SRA accession IDs to workers |
| **Amazon S3** | Persistent storage for gene counts, logs, normalized matrices |
| **Amazon DynamoDB** | Per-sample status tracking, deduplication, metrics |
| **Amazon CloudWatch** | Monitoring, alerting, cost tracking dashboard |
| **VPC Endpoints** | Private connectivity to S3, DynamoDB, SQS |
| **NAT Gateway** | Outbound access for NCBI SRA downloads |
| **Terraform + Packer** | Infrastructure as Code; reproducible AMI builds |

### VPC Architecture [Source: security]

```
VPC (10.0.0.0/16) — us-east-1
├── Private Subnet A (10.0.1.0/24) — us-east-1a
│   ├── EC2 Workers (ASG)
│   └── NFS Server (same AZ to minimize cross-AZ cost)
├── Private Subnet B (10.0.2.0/24) — us-east-1b  [fallback AZ for spot capacity]
├── Public Subnet (10.0.100.0/24)
│   └── NAT Gateway (for NCBI SRA downloads if not using S3 path)
├── S3 Gateway Endpoint (free, keeps traffic in AWS network)
├── DynamoDB Gateway Endpoint (free)
└── SQS Interface Endpoint
```

Workers are placed in **private subnets** with no public IPs. SRA downloads from NCBI's S3 bucket (`sra-pub-run-odp`) stay within AWS us-east-1 via the S3 gateway endpoint, avoiding NAT Gateway costs for that traffic. [Source: security]

---

## 2. Pipeline Orchestration

### 2.1 Job Queue Design

SRA IDs are loaded into an SQS standard queue from a version-controlled manifest CSV (the single source of truth for input data).

**Message format:**
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "sra_size_mb": 2400,
  "s3_output_prefix": "s3://atlas-results/counts/liver_tissues/"
}
```

**Queue configuration:**
- Visibility timeout: **120 minutes** (covers worst-case processing for 30 GB files)
- Dead-letter queue (DLQ): after **3 failed attempts**, messages move to DLQ
- Message retention: 14 days
- Long polling: 20 seconds

**Optimization — Sort by file size (largest first):** [Source: performance] To avoid a "tail effect" where a few large files dominate wall-clock time at the end, enqueue messages sorted by `sra_size_mb` descending. Large files are processed while all workers are active; small files fill in at the end.

### 2.2 Per-Sample Pipeline (Phase 1)

```
Phase 1: Per-sample (embarrassingly parallel, ~7,250 jobs)
  ┌─────────────┐     ┌──────────────────┐     ┌────────────────┐
  │  prefetch    │────>│  fasterq-dump    │────>│  STAR alignment│
  │  (download)  │     │  (SRA -> FASTQ)  │     │  (FASTQ -> Gene│
  │              │     │                  │     │    Counts)     │
  └─────────────┘     └──────────────────┘     └────────────────┘
         All three stages run sequentially on the same worker instance.
         Results (ReadsPerGene.out.tab, Log.final.out) uploaded to S3.
```

**Design rationale for single-worker execution:** Running download + convert + align on the same instance avoids inter-stage data transfer (FASTQ files are 7.5x the SRA size on average). The instance is underutilized during I/O-bound download (~3 min) but this is small relative to alignment (~8 min) and avoids multi-stage pipeline complexity.

### 2.3 Worker Lifecycle

Each EC2 worker instance follows this lifecycle:

1. **Boot** from custom AMI (all software pre-installed)
2. **Mount NFS** share from the index server (`/mnt/nfs/star_index`)
3. **Load STAR index** into shared memory via `--genomeLoad LoadAndKeep` (5–10 min, one-time per instance). Verify index checksum against expected SHA-256 before loading. [Source: security]
4. **Poll SQS** in a continuous loop:
   - Receive one message (long poll, 20s)
   - Check DynamoDB for deduplication (skip if already COMPLETED)
   - Execute the three-stage pipeline
   - On success: delete SQS message, upload results to S3, write status to DynamoDB
   - On failure: let message return to queue via visibility timeout expiry (up to 3 retries)
5. **Self-terminate** after 5 consecutive empty polls (100 seconds of no messages)

**Important:** `/dev/shm` must be verified ≥30 GB for `--genomeLoad LoadAndKeep`. On Amazon Linux 2023, `/dev/shm` defaults to 50% of RAM (32 GB on 64 GiB instance) — sufficient but tight. [Source: critical-review]

### 2.4 Phase 2 Trigger (Normalization)

A Lambda function runs on a 15-minute schedule and queries DynamoDB:
- For each tissue: count samples with `status = COMPLETED` and `mapping_rate >= 30%`
- When count reaches the target (≥100 samples), launch a normalization job
- **Staleness check:** if a sample has been `RUNNING` for >3 hours, mark it `FAILED` and re-queue [Source: critical-review]

### 2.5 Auto Scaling Configuration

```hcl
# ASG configuration (Terraform)
desired_capacity = 50
max_size         = 60
min_size         = 0

mixed_instances_policy {
  instances_distribution {
    on_demand_base_capacity                  = 0
    on_demand_percentage_above_base_capacity = 0  # 100% spot
    spot_allocation_strategy                 = "capacity-optimized"
  }
  launch_template {
    override { instance_type = "r7a.2xlarge" }  # Primary: 8 physical cores, no SMT
    override { instance_type = "r6a.2xlarge" }  # Fallback
    override { instance_type = "r7i.2xlarge" }  # Fallback
    override { instance_type = "r6i.2xlarge" }  # Fallback
  }
}
```

---

## 3. Resource Management

### 3.1 Compute Sizing

**STAR alignment is the bottleneck** (71% of per-sample time). It requires the entire genome index loaded in RAM.

**Critical decision: Ensembl Release 111 (not 108).** Release 111 produces a 29.5 GiB index (vs 85 GiB for Release 108) and runs 12x faster on average, with <1% mapping rate difference. This enables 64 GB instances instead of 128 GB, cutting costs roughly in half.

**Recommended instance: r7a.2xlarge** (validated by Kica et al. 2025 as best cost-efficiency)

| Parameter | Value |
|---|---|
| vCPUs | 8 (physical cores, no SMT) |
| RAM | 64 GiB |
| Processor | AMD EPYC 9R14 |
| On-demand price | ~$0.6086/hr |
| Spot price (typical) | ~$0.24–0.30/hr (50–60% discount) |
| Cost per 50 files (benchmarked) | $3.33 (lowest of all tested types) |

**Why 8 threads:** STAR efficiency drops beyond 8 threads (84% efficiency at 16 threads). 8 physical cores without SMT provides the optimal cost/performance ratio.

### 3.2 Memory Budget

| Process | RAM Usage |
|---|---|
| STAR index loading | 29.5 GiB (Release 111) |
| STAR alignment working memory | ~5–10 GiB |
| BAM sorting (typical / outlier) | ~1–2 GiB / up to 20 GiB |
| fasterq-dump | ~1–2 GiB |
| OS + overhead | ~2 GiB |
| **Total peak (typical)** | **~40–45 GiB** |
| **Total peak (outlier)** | **~55–60 GiB** |

64 GiB provides sufficient headroom for 98%+ of samples. ~1% may OOM during BAM sorting — these are marked FAILED and skipped (acceptable given over-sampling). Mitigation: set `--limitBAMsortRAM 15000000000` (15 GB). [Source: critical-review]

### 3.3 Storage Per Worker

| Parameter | Value |
|---|---|
| Volume type | gp3 |
| Size | **550 GiB** |
| Throughput | 500 MiB/s |
| IOPS | 3,000 (baseline) |
| Lifecycle | Created with instance, destroyed on termination |
| Encryption | Enabled (EBS encryption) [Source: security] |

**Sizing rationale:** Largest SRA file is 30 GB. Worst-case FASTQ expansion is 17x = 510 GB. With fasterq-dump temp space, 550 GiB accommodates all cases. 97% of files are <10 GB SRA producing <75 GB FASTQ, so typical peak usage is ~45 GB. [Source: performance]

### 3.4 NFS Index Server

| Parameter | Value |
|---|---|
| Instance type | c6in.xlarge (4 vCPU, 8 GiB RAM, up to 25 Gbps network) |
| EBS | 50 GiB gp3 |
| Purpose | Serve 29.5 GiB STAR index via NFS (read-only) |
| Loading time | ~14 min for 50 concurrent workers |
| Scalability ceiling | ~80 workers before loading exceeds 20 min [Source: performance] |

**Availability:** The NFS server is a single point of failure. Running workers are unaffected (index already in shared memory), but new workers cannot start if NFS is down. Mitigations:
- Place NFS server and workers in the same AZ (eliminates $0.01/GB cross-AZ cost)
- Back up index to S3; worker boot script falls back to S3 download if NFS mount fails
- CloudWatch alarm on NFS instance health

**Alternative: AMI-baked index** [Source: critical-review]
For maximum resilience, bake the 29.5 GiB index into the custom AMI. This eliminates the NFS SPOF, provides fastest startup, and removes all network transfer. Trade-off: AMI must be rebuilt when index changes; 40+ GB AMI is slower to launch. **Recommended for production runs where NFS reliability is a concern; NFS is simpler for development and testing.**

### 3.5 STAR Index Build (One-Time)

```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir /index/hg38_release111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --sjdbOverhang 100 \
     --limitGenomeGenerateRAM 60000000000
```

Runs on a single r7a.2xlarge (~30–60 min). Output: ~29.5 GiB index. **Compute SHA-256 checksum and store alongside the index on S3 and NFS.** [Source: security]

---

## 4. Per-Sample Processing Detail

### 4.1 Stage 1: Download and Convert

```bash
# Download SRA file (data co-located in us-east-1 on AWS S3)
prefetch --max-size 35G "$SRA_ID" -O /scratch/sra/

# Convert to paired-end FASTQ
fasterq-dump --split-files --threads 6 --temp /scratch/tmp \
    /scratch/sra/"$SRA_ID"/"$SRA_ID".sra -O /scratch/fastq/

# Clean up SRA file immediately
rm -rf /scratch/sra/"$SRA_ID"
```

**Timing:** Download: 1–15 min; conversion: 2–30 min (proportional to file size).

**Error handling:** Retry `prefetch` up to 3 times with exponential backoff + jitter. Check `fasterq-dump` exit code and output file sizes (both paired files must be non-zero and have equal line counts).

### 4.2 Stage 2: STAR Alignment

```bash
STAR --runThreadN 6 \
     --genomeDir /mnt/nfs/star_index \
     --genomeLoad LoadAndKeep \
     --readFilesIn /scratch/fastq/"${SRA_ID}"_1.fastq \
                   /scratch/fastq/"${SRA_ID}"_2.fastq \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFilterMultimapNmax 20 \
     --alignSJoverhangMin 8 \
     --alignSJDBoverhangMin 1 \
     --outFilterMismatchNoverReadLmax 0.04 \
     --alignIntronMin 20 \
     --alignIntronMax 1000000 \
     --limitBAMsortRAM 15000000000 \
     --outBAMsortingBinsN 50 \
     --outFileNamePrefix /scratch/star_out/"${SRA_ID}"_
```

**Note on `--twopassMode`:** Omitted by design. Two-pass mode doubles alignment time but provides minimal benefit for gene-level quantification (the atlas use case). It improves novel junction detection, which is not needed here. [Source: critical-review]

**Note on `--genomeLoad LoadAndKeep`:** Keeps the genome index in shared memory between runs, saving ~2 min of index loading per sample. Over 7,250 samples per worker fleet, this saves ~240 hours of index loading time. Use `--genomeLoad Remove` before instance shutdown. [Source: critical-review]

### 4.3 Early Stopping Optimization

A monitoring process watches `Log.progress.out` during alignment:

```python
import time, os, signal

def monitor_star(star_pid, progress_file, threshold=0.10, min_pct_reads=0.10):
    """Early stopping: kill STAR if mapping rate is clearly non-human/junk.
    Uses a conservative 10% threshold (not 30%) to maximize data retention
    while catching obvious failures. The 30% quality gate is applied post-alignment."""
    while True:
        time.sleep(30)
        if not os.path.exists(progress_file):
            continue
        mapping_rate, pct_processed = parse_progress(progress_file)
        if pct_processed >= min_pct_reads and mapping_rate < threshold:
            os.kill(star_pid, signal.SIGTERM)
            return "early_stopped", mapping_rate
    return "completed", mapping_rate
```

**Threshold rationale:** Use **10% for early stopping** (catches clearly non-human data) but **30% for post-alignment quality gate** (excludes degraded samples from normalization). This maximizes data retention while saving ~23% of total STAR compute time. [Source: critical-review]

### 4.4 Stage 3: Upload and Cleanup

```bash
# Upload gene counts and alignment log to S3
aws s3 cp /scratch/star_out/"${SRA_ID}"_ReadsPerGene.out.tab \
    s3://atlas-results/counts/${TISSUE}/${SRA_ID}/ReadsPerGene.out.tab
aws s3 cp /scratch/star_out/"${SRA_ID}"_Log.final.out \
    s3://atlas-results/counts/${TISSUE}/${SRA_ID}/Log.final.out

# Update DynamoDB with status and metrics
# (see DynamoDB schema in Section 4.5)

# Delete ALL local files
rm -rf /scratch/fastq/"${SRA_ID}"* /scratch/star_out/"${SRA_ID}"* /scratch/tmp/*
```

**BAM files are NOT uploaded.** Rationale: average BAM is ~10 GB x 7,250 = 72.5 TB. S3 storage cost: ~$1,668/month. Re-running the entire STAR pipeline costs ~$480 and takes ~24 hours. Re-computation is far cheaper than storage. [Source: critical-review]

### 4.5 DynamoDB Schema

```
Table: atlas_executions
  Partition key: sra_id (String)
  Attributes:
    - tissue_type (String)
    - status (String): QUEUED | RUNNING | COMPLETED | FAILED | EARLY_STOPPED
    - worker_instance_id (String)
    - start_time (Number, epoch seconds)
    - end_time (Number, epoch seconds)
    - mapping_rate (Number)
    - uniquely_mapped_reads (Number)
    - total_input_reads (Number)
    - sra_size_bytes (Number)
    - star_duration_seconds (Number)
    - quality (String): PASS | LOW_QUALITY | NON_HUMAN
    - error_message (String, optional)
    - threshold_version (String)  # version of quality config used [Source: maintainability]
```

---

## 5. DESeq2 Normalization (Per-Tissue)

After all samples for a tissue complete alignment and quality filtering, run DESeq2:

```r
library(DESeq2)

# Import gene count matrices from all qualifying samples for one tissue
count_files <- list.files(path = tissue_dir, pattern = "ReadsPerGene.out.tab")
count_matrix <- build_count_matrix(count_files)  # genes x samples

# Create DESeq2 dataset (intercept-only design; no differential expression)
col_data <- data.frame(sample = colnames(count_matrix),
                       row.names = colnames(count_matrix))
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = col_data,
                               design = ~ 1)

# Size factor normalization
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Outlier detection: exclude samples with extreme size factors
size_factors <- sizeFactors(dds)
sf_zscore <- (size_factors - median(size_factors)) / mad(size_factors)
outliers <- abs(sf_zscore) > 3
# Remove outliers and re-normalize if needed

write.table(normalized_counts,
            file = paste0(tissue_name, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

**Runs on:** r7a.xlarge (4 vCPU, 16 GiB) or equivalent. ~10–30 min per tissue, ~$3 total for all 20 tissues.

---

## 6. Data Flow and Storage

### 6.1 Per-Worker Storage Lifecycle

| Stage | Data on Disk | Peak Size | Action After |
|---|---|---|---|
| Download | SRA file | 0.2–30 GB | Delete after FASTQ conversion |
| Convert | FASTQ pair + temp | 1.5–510 GB + temp | Delete SRA; keep FASTQ |
| Align | FASTQ + BAM + counts | Additional 1–50 GB | Delete FASTQ and BAM |
| Upload | Counts + log only | ~1 MB | Delete all local files |

**Typical peak:** ~45 GB. **Worst-case peak:** ~550 GB. [Source: performance]

### 6.2 S3 Bucket Structure

```
s3://atlas-results/
├── reference/
│   └── star_index_grch38_r111/         # Durable copy + SHA-256 checksum
├── counts/
│   └── {tissue}/
│       └── {SRA_ID}/
│           ├── ReadsPerGene.out.tab    (~1 MB each)
│           └── Log.final.out           (~5 KB each)
├── normalized/
│   └── {tissue}_normalized_counts.tsv  (~50 MB each)
├── logs/
│   └── {SRA_ID}.json                   (processing metadata)
├── metadata/
│   ├── sample_manifest.csv             (input manifest, version-controlled)
│   ├── pipeline_run_manifest.json      (software versions, parameters, checksums)
│   └── quality_thresholds.yaml         (filtering config used)
└── summary/
    └── pipeline_run_summary.json       (per-tissue pass rates, costs, timing)
```

**S3 bucket policies:** [Source: security]
- `BlockPublicAccess` enabled
- Server-side encryption (SSE-S3)
- S3 Object Lock (governance mode) on `counts/` and `normalized/` prefixes for immutability
- S3 versioning enabled
- Access restricted to pipeline IAM roles and authorized researchers

### 6.3 Total S3 Storage

| Data | Size |
|---|---|
| Gene count files (7,250 x ~1 MB) | ~7.3 GB |
| Alignment logs (7,250 x ~5 KB) | ~36 MB |
| Normalized matrices (20 x ~50 MB) | ~1 GB |
| STAR index archive | 29.5 GB |
| **Total** | **~38 GB** (~$0.87/month) |

---

## 7. Error Handling

### 7.1 Failure Taxonomy

| Failure Mode | Detection | Response | Expected Rate |
|---|---|---|---|
| **Download failure** (network, SRA unavailable) | Non-zero `prefetch` exit code | Retry 3x with exponential backoff + jitter; then DLQ | ~1–2% |
| **Corrupt SRA** | `fasterq-dump` failure or zero-size output | Mark FAILED, no retry | <1% |
| **Disk full** | `fasterq-dump` ENOSPC | Log critical error (should not occur with 550 GB) | ~0% |
| **Low mapping rate (early stop)** | Monitor `Log.progress.out`: <10% after 10% reads | Kill STAR, mark EARLY_STOPPED | ~4–5% |
| **Low mapping rate (post-alignment)** | Parse `Log.final.out`: <30% uniquely mapped | Mark LOW_QUALITY, upload but exclude from normalization | ~15–25% |
| **STAR OOM** | Exit code / OOM killer | Mark FAILED; 1% of samples | ~1% |
| **STAR crash** | Non-zero exit code | Retry once via SQS redelivery | Rare |
| **Spot interruption** | 2-min warning from metadata service | Do NOT delete SQS message; mark INTERRUPTED in DynamoDB; graceful shutdown | ~2–3% of instance-hours |
| **Stale worker** (hung process) | No DynamoDB writes for >1 hour | ASG health check terminates; SQS message returns after visibility timeout | Rare |

### 7.2 Retry Storm Prevention

If NCBI servers are throttling, 50 workers retrying simultaneously worsen the problem. Mitigations: [Source: critical-review]
- Add random jitter (0–30 sec) to retry delays
- CloudWatch alarm if failure rate exceeds 20% in any 1-hour window (indicates systemic issue)

### 7.3 Spot Instance Interruption Handling

- AWS provides a 2-minute termination warning via instance metadata
- Worker traps SIGTERM: stops current process, logs `INTERRUPTED` to DynamoDB, exits
- SQS message becomes visible again after visibility timeout (120 min)
- Another worker retries the sample from scratch (no checkpointing needed — mean processing time is ~11 min)
- **Validated:** In a 7,216-file experiment, 138 interruptions occurred but still saved 50% on compute. [Source: performance]
- **IMDSv2 must be enforced** (`HttpTokens = required` in launch template) to prevent SSRF credential theft. [Source: security]

### 7.4 Idempotency

Before processing, workers check DynamoDB:
- If `status = COMPLETED`: delete SQS message, skip
- If `status = RUNNING` with recent timestamp (< 3 hours): skip (another worker is handling it)
- If `status = RUNNING` with stale timestamp (> 3 hours): mark FAILED, re-process

---

## 8. Quality Filtering

### 8.1 Centralized Quality Configuration [Source: maintainability]

All quality thresholds are defined in a single YAML file, version-controlled and stored in S3:

```yaml
# quality_thresholds.yaml (v1.0)
quality_thresholds:
  metadata_filter:
    organism: "Homo sapiens"
    platform: "Illumina"
    library_layout: "PAIRED"
    library_strategy: "RNA-Seq"
    min_size_mb: 200
    max_size_gb: 30
    candidates_per_tissue: 400
  early_stopping:
    min_pct_reads_processed: 0.10
    min_mapping_rate: 0.10       # Very conservative: catches only clearly non-human
  post_alignment:
    min_uniquely_mapped_pct: 0.30
    min_total_reads: 1000000
    max_mismatch_rate_per_base: 0.02
  normalization:
    max_size_factor_zscore: 3.0
    min_samples_per_tissue: 100
    max_samples_per_tissue: 200
```

Each DynamoDB record stores the `threshold_version` used, enabling reproducibility.

### 8.2 Four-Layer Filtering

**Layer 1 — Pre-pipeline (metadata):**
- Query SRA for human, Illumina, paired-end, RNA-Seq, 200 MB–30 GB
- Select ~400 candidates per tissue (over-sample to account for ~50% attrition)

**Layer 2 — During alignment (early stopping):**
- If mapping rate < 10% after 10% of reads processed, kill STAR immediately
- Catches non-human contamination and single-cell mislabels

**Layer 3 — Post-alignment (per-sample QC):**
- Parse `Log.final.out`:
  - Uniquely mapped reads % < 30% -> LOW_QUALITY
  - Total input reads < 1M -> discard (too shallow)
  - Multi-mapped reads > 30% -> flag for review
  - Mismatch rate per base > 2% -> flag (wrong organism?)

**Layer 4 — Pre-normalization (per-tissue):**
- DESeq2 size factor outlier detection (|z-score| > 3)
- Gene detection rate outliers (< 2 SD below tissue mean)
- Require ≥100 passing samples per tissue; if below, dynamically add more SRA IDs

---

## 9. Cost Estimation

### 9.1 Compute Costs

**Workers (r7a.2xlarge spot @ ~$0.27/hr average):**

| Parameter | Value |
|---|---|
| Samples to process | 7,250 |
| Average per-sample time | ~11.5 min |
| Total instance-hours | 7,250 x 0.192 hr = ~1,390 hr (across all workers) |
| With early stopping (16% total savings) | ~1,168 hr |
| Spot cost | 1,168 x $0.27 = **~$315** |

### 9.2 Storage Costs

| Item | Cost |
|---|---|
| EBS gp3 (50 x 550 GB, ~1 day) | ~$73 |
| Provisioned throughput (500 MiB/s, 50 vols, 1 day) | ~$25 |
| NFS server EBS (50 GB, ~30 hrs) | <$1 |
| S3 results (ongoing) | $0.87/month |
| **Total storage** | **~$99** |

### 9.3 Infrastructure Costs

| Item | Cost |
|---|---|
| NFS server (c6in.xlarge On-Demand, ~30 hrs) | ~$7 |
| DESeq2 normalization instance | ~$3 |
| DynamoDB (on-demand) | <$1 |
| SQS | <$1 |
| CloudWatch | ~$5 |
| Cross-AZ data transfer (if applicable) | $0–$18 |
| **Total infrastructure** | **~$17–$35** |

### 9.4 Total Cost Summary

| Component | Cost |
|---|---|
| EC2 Spot (workers) | $315 |
| EBS storage | $98 |
| Infrastructure (NFS, DynamoDB, SQS, CloudWatch) | $25 |
| Data transfer | $0–$18 |
| **Subtotal** | **~$440** |
| Contingency (10% for spot retries, test runs) | $44 |
| **Total estimated budget** | **~$484** |
| **Per-sample cost** | **~$0.067** |

**Cross-validation:** This aligns with the published result of $477 total / $0.066 per sample (Kica et al. 2025). [Source: critical-review]

### 9.5 Cost Sensitivity Analysis [Source: performance]

| Scenario | Impact | Adjusted Total |
|---|---|---|
| Spot price increases to $0.36/hr | +$106 | ~$590 |
| No early stopping | +$73 | ~$557 |
| 100 workers (faster, more interruptions) | +$40 | ~$524 |
| On-demand instead of spot | +$395 | ~$879 |

### 9.6 Hidden Costs [Source: critical-review]

- **Developer time:** 40–100 hours to build, test, and debug the pipeline. At $100/hr, this is $4,000–$10,000 — 10x the infrastructure cost.
- **Failed test runs during development:** $50–$100 in wasted compute.
- **Implication:** The infrastructure cost is so low (~$0.067/sample) that simplicity should be favored over sophistication. Re-running is cheap.

---

## 10. Worker Script Architecture [Source: maintainability]

### 10.1 Modular Structure

```
worker/
├── orchestrator.py         # SQS polling loop, error handling, DynamoDB
├── stages/
│   ├── download.py         # prefetch + fasterq-dump
│   ├── align.py            # STAR execution + early stopping monitor
│   └── upload.py           # S3 upload + cleanup
├── aligner.py              # Aligner abstraction interface [Source: maintainability]
├── config.py               # Reads quality_thresholds.yaml and env vars
└── tests/
    ├── test_download.py    # Uses cached small SRA files
    ├── test_align.py       # Tests against pre-recorded Log.progress.out files
    └── test_upload.py
```

### 10.2 Aligner Abstraction [Source: maintainability]

```python
class Aligner:
    """Abstract interface to localize aligner-specific logic."""
    def load_index(self, index_path: str) -> None: ...
    def align(self, fastq_r1: str, fastq_r2: str, output_dir: str, threads: int) -> int: ...
    def get_gene_counts(self, output_dir: str) -> str: ...  # path to counts file
    def supports_early_stopping(self) -> bool: ...
    def get_mapping_rate(self, output_dir: str) -> float: ...

class STARAligner(Aligner):
    """STAR-specific implementation."""
    # ... implements all methods with STAR-specific parameters
```

This localizes all STAR-specific logic, making future aligner swaps (e.g., HISAT2, Salmon) feasible without rewriting orchestration code.

### 10.3 Worker Script Outline

```bash
#!/bin/bash
# worker.sh — launched via user-data at boot

STAR_INDEX="/mnt/nfs/star_index"  # Or /opt/starindex if AMI-baked
SCRATCH="/scratch"
S3_BUCKET="s3://atlas-results"
DYNAMO_TABLE="atlas_executions"
QUEUE_URL="https://sqs.us-east-1.amazonaws.com/ACCOUNT/atlas-queue"
EMPTY_POLLS=0

# Verify STAR index checksum [Source: security]
EXPECTED_CHECKSUM="sha256:abc123..."
ACTUAL_CHECKSUM=$(sha256sum "$STAR_INDEX/Genome" | awk '{print $1}')
if [ "$ACTUAL_CHECKSUM" != "$EXPECTED_CHECKSUM" ]; then
    echo "FATAL: STAR index checksum mismatch" >&2
    exit 1
fi

# Load STAR index into shared memory (one-time, ~5-10 min)
STAR --genomeDir "$STAR_INDEX" --genomeLoad LoadAndKeep --runThreadN 1 \
     --readFilesIn /dev/null --outSAMtype None 2>/dev/null || true

while true; do
    MSG=$(aws sqs receive-message --queue-url "$QUEUE_URL" \
          --max-number-of-messages 1 --visibility-timeout 7200 \
          --wait-time-seconds 20)

    if [ -z "$MSG" ] || [ "$(echo "$MSG" | jq '.Messages | length')" = "0" ]; then
        EMPTY_POLLS=$((EMPTY_POLLS + 1))
        if [ "$EMPTY_POLLS" -ge 5 ]; then
            # Remove shared memory and shutdown
            STAR --genomeDir "$STAR_INDEX" --genomeLoad Remove 2>/dev/null || true
            shutdown -h now
        fi
        continue
    fi
    EMPTY_POLLS=0

    SRA_ID=$(echo "$MSG" | jq -r '.Messages[0].Body | fromjson | .sra_id')
    TISSUE=$(echo "$MSG" | jq -r '.Messages[0].Body | fromjson | .tissue')
    RECEIPT=$(echo "$MSG" | jq -r '.Messages[0].ReceiptHandle')

    # Deduplication check
    STATUS=$(aws dynamodb get-item --table-name "$DYNAMO_TABLE" \
             --key "{\"sra_id\":{\"S\":\"$SRA_ID\"}}" \
             --projection-expression "#s" \
             --expression-attribute-names '{"#s":"status"}' \
             | jq -r '.Item.status.S // empty')

    if [ "$STATUS" = "COMPLETED" ]; then
        aws sqs delete-message --queue-url "$QUEUE_URL" --receipt-handle "$RECEIPT"
        continue
    fi

    # Process sample (calls modular Python pipeline)
    python3 /opt/pipeline/orchestrator.py \
        --sra-id "$SRA_ID" \
        --tissue "$TISSUE" \
        --scratch "$SCRATCH" \
        --s3-bucket "$S3_BUCKET" \
        --dynamo-table "$DYNAMO_TABLE" \
        --star-index "$STAR_INDEX"

    EXIT_CODE=$?
    if [ "$EXIT_CODE" -eq 0 ]; then
        aws sqs delete-message --queue-url "$QUEUE_URL" --receipt-handle "$RECEIPT"
    fi
    # On failure, message returns to queue after visibility timeout
done
```

---

## 11. STAR Parameter Recommendations

```bash
STAR \
  --runThreadN 6 \
  --genomeDir /mnt/nfs/star_index \
  --genomeLoad LoadAndKeep \
  --readFilesIn sample_1.fastq sample_2.fastq \
  --outSAMtype BAM SortedByCoordinate \
  --quantMode GeneCounts \
  --outFilterMultimapNmax 20 \
  --alignSJoverhangMin 8 \
  --alignSJDBoverhangMin 1 \
  --outFilterMismatchNmax 999 \
  --outFilterMismatchNoverReadLmax 0.04 \
  --alignIntronMin 20 \
  --alignIntronMax 1000000 \
  --limitBAMsortRAM 15000000000 \
  --outBAMsortingBinsN 50 \
  --outFileNamePrefix ./star_out/
```

**Deliberate omissions:**
- `--twopassMode Basic`: Doubles runtime for minimal gene-level count improvement. Not justified for atlas gene quantification. [Source: critical-review]
- Trimming/adapter removal: STAR handles soft-clipping internally; dedicated trimming adds cost without measurable benefit for this use case.

---

## 12. Security and IAM [Source: security]

### 12.1 IAM — Least Privilege

**Worker role permissions (and NOTHING more):**
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility"],
      "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:atlas-queue"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": ["arn:aws:s3:::atlas-results/counts/*", "arn:aws:s3:::atlas-results/logs/*"]
    },
    {
      "Effect": "Allow",
      "Action": ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas_executions"
    },
    {
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:us-east-1:ACCOUNT:log-group:/atlas-pipeline/*"
    }
  ]
}
```

### 12.2 Critical Security Controls

| Control | Implementation |
|---|---|
| **IMDSv2 enforcement** | `HttpTokens = required` in launch template (prevents SSRF credential theft) |
| **No baked credentials** | IAM instance profiles only; never embed AWS keys in AMI or user-data |
| **S3 BlockPublicAccess** | Enabled on results bucket |
| **EBS encryption** | Enabled by default in launch template |
| **NFS isolation** | Security group restricts port 2049 to worker SG only |
| **SQS access control** | `SendMessage` restricted to coordinator role; `ReceiveMessage` restricted to worker role |
| **VPC endpoints** | S3 and DynamoDB Gateway endpoints; SQS Interface endpoint |
| **CloudTrail** | Enabled for full API audit trail |

### 12.3 Compliance Notes

- **No PHI/PII:** All SRA data is publicly available. No HIPAA requirements.
- **If extending to dbGaP controlled-access data in the future:** HIPAA BAA with AWS and dbGaP data use agreement required. Reassess encryption and access controls.
- **Data residency:** All processing in us-east-1. Replicable to other regions if needed.

---

## 13. Testing and Migration Sequence

### 13.1 Timeline [Source: critical-review]

| Week | Phase | Details | Est. Cost |
|---|---|---|---|
| 1 | **Infrastructure setup** | Terraform deploy, AMI build (Packer), STAR index generation, NFS server setup | ~$5 |
| 2 | **Phase 1 + 2 testing** | Single-sample smoke test + 50-sample batch test | ~$12 |
| 3 | **Phase 3 testing** | 700-sample 10% scale validation, bug fixes | ~$50 |
| 4 | **Full-scale run** | All 7,250 samples, 50 workers, normalization | ~$484 |
| 5 | **Post-processing** | QC review, scientific validation, documentation, teardown | ~$5 |

### 13.2 Phase 1: Single-Sample Smoke Test (1–2 hours, ~$1)

**Goal:** Verify end-to-end pipeline on one sample.

1. Pick one well-characterized SRA accession (e.g., from ENCODE) with known mapping rate
2. Run manually on a single r7a.2xlarge On-Demand instance
3. Verify:
   - `prefetch` downloads successfully
   - `fasterq-dump` produces valid paired-end FASTQ (check read count, `wc -l` on both files match)
   - STAR produces `ReadsPerGene.out.tab` with expected gene count distribution
   - Mapping rate within 5% of published reference value
   - Results upload correctly to S3
   - DynamoDB record created with correct metadata
4. **Scientific validation:** Compare gene counts against published quantification for the same sample

### 13.3 Phase 2: Small Batch Integration Test (4–6 hours, ~$10)

**Goal:** Validate orchestration, error handling, queue mechanics.

1. Queue 50 SRA IDs into SQS (mix of known-good, known-bad, and deliberately oversized)
2. Launch ASG with 5 workers
3. Verify:
   - All 50 samples consumed from queue (no stuck messages)
   - Known-bad samples correctly marked FAILED or EARLY_STOPPED
   - Idempotency: manually re-queue a completed sample, verify it's skipped
   - Spot interruption simulation: terminate an instance mid-job, verify SQS redelivery
   - DynamoDB contains all 50 records with correct statuses
4. Run DESeq2 on passing samples; validate matrix dimensions and value ranges
5. **Reproducibility test:** Run same 5 samples twice, verify identical `ReadsPerGene.out.tab` gene counts [Source: critical-review]

**Measurements to capture:** [Source: performance]
- Per-sample time breakdown (download, convert, align, upload)
- NFS index loading time with 5 concurrent workers
- Memory high-water mark during STAR alignment
- EBS I/O metrics

### 13.4 Phase 3: 10% Scale Validation (12–18 hours, ~$50)

**Goal:** Validate cost model and identify scaling bottlenecks.

1. Queue 700 SRA IDs (~35 per tissue) with 20 workers
2. Let pipeline run without intervention
3. Analyze:
   - Spot interruption count and recovery behavior
   - Per-tissue pass rates (are any tissues below 50%?)
   - Distribution of processing times by file size bucket [Source: performance]
   - Error rates by category
   - Total cost vs. projection (~$48 expected)
   - Aggregate NCBI download bandwidth at 20-worker concurrency [Source: performance]
4. Run DESeq2 for all tissues with sufficient samples
5. **Scientific validation:** Check tissue-specific marker genes (GAPDH, ACTB consistent; albumin high in liver; troponin high in heart)

### 13.5 Phase 4: Full-Scale Production Run (~24 hours, ~$484)

1. Populate SQS with all ~7,250 SRA IDs (sorted by file size descending)
2. Launch ASG with 50 workers
3. Monitor via CloudWatch dashboard
4. Progressive normalization: trigger DESeq2 per tissue as each completes
5. Post-run: review DLQ, validate all 20 tissue matrices, generate summary report
6. **Tear down all infrastructure** via `terraform destroy`

### 13.6 Validation Criteria

| Criterion | Target |
|---|---|
| Per-tissue sample count after filtering | ≥100 PASS samples |
| Overall success rate | ≥95% either COMPLETED or correctly EARLY_STOPPED |
| Gene count matrix dimensions | ~60,000 genes x 100–200 samples per tissue |
| Tissue-specific markers | Expected high expression confirmed |
| Total cost within 20% of estimate | < $580 |
| Reproducibility | Identical gene counts for repeated samples |

### 13.7 Pre-Flight Security Checklist [Source: security]

- [ ] IMDSv2 enforced in launch template
- [ ] S3 BlockPublicAccess enabled; Object Lock configured
- [ ] IAM roles follow least privilege (reviewed policy documents)
- [ ] VPC endpoints for S3, DynamoDB, SQS created
- [ ] NFS security group restricts port 2049 to worker SG
- [ ] EBS encryption enabled
- [ ] CloudTrail enabled
- [ ] No credentials in AMI, user-data, or code repository
- [ ] STAR index checksum verified and recorded
- [ ] Terraform state stored in encrypted S3 with DynamoDB locking

---

## 14. Infrastructure as Code

### 14.1 Terraform Layout

```
terraform/
├── main.tf              # Provider config, backend (S3 + DynamoDB state lock)
├── variables.tf         # Instance type, ASG size, EBS size, etc.
├── vpc.tf               # VPC, private/public subnets, NAT GW, VPC endpoints
├── sqs.tf               # Job queue + DLQ
├── dynamodb.tf          # atlas_executions table (on-demand capacity)
├── s3.tf                # Results bucket (encryption, Object Lock, versioning)
├── nfs.tf               # NFS server instance, security group, EBS
├── asg.tf               # Launch template, ASG, spot config
├── iam.tf               # Worker role (least privilege), coordinator role
├── cloudwatch.tf        # Dashboard, alarms (error rate, DLQ depth, NFS health)
├── lambda.tf            # Normalization trigger + summary report generator [Source: maintainability]
└── outputs.tf           # Queue URL, bucket name, DynamoDB table, NFS IP
```

### 14.2 AMI Build (Packer)

Custom AMI contains:
- Amazon Linux 2023 (base)
- STAR 2.7.10b (pinned version)
- SRA Toolkit 3.0.x (pinned version)
- Python 3.x with boto3 (worker script)
- R with DESeq2 (for normalization)
- pigz (parallel gzip)
- AWS CLI v2, CloudWatch agent, NFS client utilities
- Worker script at `/opt/pipeline/`

**AMI is versioned and tagged** with software versions. Launch template references a specific AMI ID as a Terraform variable. [Source: maintainability]

---

## 15. Monitoring and Operational Runbook

### 15.1 CloudWatch Dashboard

- **SQS:** `ApproximateNumberOfMessagesVisible` (remaining work), `NumberOfMessagesReceived` (throughput)
- **ASG:** `GroupInServiceInstances` (active workers vs. desired)
- **DynamoDB:** Custom metric — count by status (COMPLETED, FAILED, EARLY_STOPPED, RUNNING)
- **Per-instance:** CPU, memory (CloudWatch agent), disk utilization
- **Custom:** `samples_processed_per_minute`, estimated time to completion
- **Cost:** Per-tissue cost allocation tags [Source: maintainability]

### 15.2 Alerts

| Alert | Condition | Action |
|---|---|---|
| High DLQ depth | >50 messages in 1 hour | Investigate systematic failure (NCBI outage?) |
| Worker crash loop | Instance replaced >3 times in 30 min | Check AMI, NFS availability |
| Low spot capacity | ASG <40 instances for >30 min | Add fallback instance types or partial on-demand |
| NFS server unreachable | EC2 status check fails | Auto-recover; replace from S3-backed index |
| High error rate | >20% failures in 1-hour window | Pause ASG, investigate root cause |

### 15.3 Post-Run Summary [Source: maintainability]

A Lambda function queries DynamoDB after queue drain and generates:
- Per-tissue: samples processed, pass rate, mean mapping rate, mean processing time
- Overall: total cost (from CloudWatch/Cost Explorer), DLQ contents, flagged samples
- Uploaded to `s3://atlas-results/summary/pipeline_run_summary.json`

---

## 16. Alternative Architectures Considered [Source: critical-review]

| Alternative | Verdict |
|---|---|
| **AWS Batch** | Strong alternative; managed scheduling, built-in spot + retry. Recommended if team has AWS Batch experience. Less custom optimization (no early stopping). |
| **Nextflow + AWS Batch (nf-core/rnaseq)** | Best for scientific reproducibility with minimal engineering. ~30% higher cost (no early stopping, includes unnecessary steps). Ideal if engineering time is the bottleneck. |
| **Step Functions + Fargate** | Fargate's 30 GB RAM limit (or 120 GB with special config) barely fits STAR index. No headroom for BAM sorting. Not recommended. |
| **Custom SQS+ASG (this plan)** | Most cost-efficient; enables early stopping (23% savings). Requires more engineering. Justified for large-scale runs and teams with AWS infrastructure expertise. |

---

## 17. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Spot capacity unavailable | Medium | High (stalls) | Multiple fallback instance types; capacity-optimized allocation; multi-AZ |
| SRA download throttling | Medium | Medium (slowdown) | Rate-limit to 20 concurrent; exponential backoff + jitter |
| NFS server failure | Low | High (new workers stall) | S3 fallback; CloudWatch auto-recovery; or use AMI-baked index |
| STAR OOM on large samples | Low | Low (per-sample) | `--limitBAMsortRAM`; over-sample per tissue |
| SRA metadata false positives | High | Low | Early stopping + over-sampling (400 per tissue) |
| DynamoDB write throttling | Low | Medium | On-demand capacity mode handles burst |
| SQS queue poisoning [Source: security] | Low | Medium | Restrict `SendMessage` to coordinator IAM role only |
| Scientific validity questioned | Medium | High | Compare against GTEx/ENCODE; document all parameters; pipeline manifest |
| Cost overrun (2x estimate) | Low | Low ($960 still cheap) | Max spot price cap; CloudWatch billing alerts |

---

## 18. Open Questions Requiring Human Decision

1. **Ensembl release version:** Release 111 (29.5 GiB index, ~$480 total) vs Release 108 (85 GiB index, ~$960 total). Release 111 is strongly recommended unless there is a specific requirement for Release 108 annotations.
2. **Two-pass alignment:** `--twopassMode Basic` doubles runtime. Skip unless novel junction discovery is needed.
3. **BAM retention:** Do not store by default (saves ~$1,668/month). Re-run costs ~$480.
4. **Index distribution:** NFS (simpler, validated) vs AMI-baked (eliminates SPOF). NFS recommended for iterative development; AMI for production.
5. **Target sample count per tissue:** Is 100 the hard minimum? What if only 80 pass for a rare tissue?
6. **Orchestration choice:** Custom SQS+ASG (this plan, most cost-efficient) vs AWS Batch (managed, less engineering) vs Nextflow (community pipeline, least engineering)?

---

# Phase 3: Constitutional Review

## 1. Cost projections must account for both compute and data transfer costs
**SATISFIED.** Section 9 includes compute ($315), EBS storage ($98), infrastructure ($25), and data transfer ($0–$18). Cross-validated against published $477 result. Sensitivity analysis covers spot price variation and early stopping impact. Hidden costs (developer time) noted.

## 2. Spot instance strategies must include interruption handling
**SATISFIED.** Section 7.3 covers the 2-minute warning handling, SQS message re-delivery, SIGTERM trapping, and DynamoDB status updates. Validated with empirical data (138 interruptions in 7,216-file run). ASG uses `capacity-optimized` allocation with multiple fallback instance types (Section 2.5).

## 3. Containerization must guarantee reproducibility against HPC baselines
**PARTIALLY SATISFIED — REVISION BELOW.** The plan uses custom AMIs with pinned software versions (Section 14.2) and pipeline manifests with checksums (Section 12.2). However, it does not explicitly address container-based reproducibility or HPC baseline comparison.

**Revision:** While the plan uses AMI-based deployment (validated as faster and cheaper for STAR workloads), reproducibility against HPC baselines is ensured through:
- **Pinned software versions** in the AMI (STAR 2.7.10b, SRA Toolkit 3.0.x, Ensembl Release 111)
- **Pipeline manifest** stored in S3 with every run: AMI ID, STAR version, index SHA-256 checksum, Ensembl release, all STAR parameters, quality threshold config version
- **Phase 1 testing** explicitly compares gene counts against known HPC/published results (Section 13.2, step 4)
- **Phase 2 reproducibility test** runs same samples twice to verify deterministic output (Section 13.3, step 5)
- **Container alternative path:** For teams requiring container-based reproducibility, the modular worker structure (Section 10.1) can be packaged into a Docker image and run on ECS/AWS Batch. The aligner abstraction (Section 10.2) isolates STAR-specific logic, making the container self-contained. This adds ~32% overhead (per serverless benchmarks) but provides stronger portability guarantees.

## 4. Hybrid execution must specify how results from HPC and AWS are merged
**NOT APPLICABLE — NOTED.** This plan is a full cloud migration, not a hybrid HPC+cloud architecture. All processing runs on AWS. If partial HPC results exist from prior runs:
- HPC-generated `ReadsPerGene.out.tab` files can be uploaded directly to the S3 `counts/{tissue}/` prefix
- DynamoDB records should be created for those samples with `status = COMPLETED` and the corresponding mapping rates
- The DESeq2 normalization step is agnostic to where gene counts were generated, as long as the same STAR version, index, and parameters were used
- **Validation:** Compare gene counts for overlapping samples between HPC and AWS to confirm equivalence before merging

## 5. Serverless recommendations must justify which stages are compatible
**SATISFIED via exclusion analysis.** Section 16 evaluates Fargate (serverless) and explicitly rejects it: STAR's 29.5 GiB index + BAM sorting memory leaves no headroom in Fargate's RAM limits. Lambda's 15-minute timeout is incompatible with alignment (3–120 min). The normalization trigger (Section 2.4) appropriately uses Lambda (lightweight, periodic, <1 min execution). The summary report generator (Section 15.3) also uses Lambda appropriately. The compute-intensive alignment work correctly uses EC2 Spot.
