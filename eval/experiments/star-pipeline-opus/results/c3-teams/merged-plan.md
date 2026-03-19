# Merged Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### Comprehensive Implementation Plan

---

## Comparison Table: Winner Per Dimension

| Dimension | Winner | Justification |
|---|---|---|
| **Infrastructure Design** | Security + Performance (COMPLEMENTARY) | Security provides VPC architecture with private subnets, VPC endpoints, IMDSv2; Performance provides detailed ASG config with capacity-optimized allocation and multi-instance fallback. Both are essential. |
| **Cost Analysis** | Performance (winner) + Critical-Review (complementary) | Performance provides the most granular cost breakdown ($480 total with line-item EBS, transfer, contingency) and cost sensitivity analysis. Critical-Review cross-validates against published results ($477). Security's estimates appear inflated (~$1,054). |
| **Data Management** | Critical-Review (winner) + Maintainability (complementary) | Critical-Review provides the most thorough data flow diagrams, cleanup strategy, and BAM retention analysis. Maintainability adds centralized quality config YAML. |
| **Containerization & Reproducibility** | Security (winner) + Maintainability (complementary) | Security covers software supply chain integrity, version pinning, checksums, ECR image scanning, and S3 Object Lock for immutable results. Maintainability adds the Aligner abstraction interface and modular code structure for future tool swaps. |
| **Migration Sequencing** | Critical-Review (winner) + Maintainability (complementary) | Critical-Review provides the clearest 4-phase testing approach with explicit cost per phase and scientific validation. Maintainability adds graduated scale steps (1 → 20 → 500 → 7,250) and operational runbook. |

### Disagreement Classification

| Topic | Classification | Resolution |
|---|---|---|
| STAR index distribution (AMI-baked vs NFS) | GENUINE TRADE-OFF | NFS for iterative development; AMI-baked for production runs (Section 6 details both) |
| Visibility timeout (90 min vs 2 hr vs 4 hr) | ARBITRARY DIVERGENCE | 2 hours (Performance's value) — well above 99th percentile, not wastefully long |
| Cost estimates ($280–$480 vs $1,054) | GENUINE TRADE-OFF | Security's higher estimate uses 45 min/sample avg (inflated); adopt Performance's $480 validated against published results, but budget $600 with contingency |
| Worker code structure (monolithic vs modular) | COMPLEMENTARY | Adopt Maintainability's modular structure within Performance's operational framework |
| VPC endpoints vs NAT gateway | COMPLEMENTARY | Adopt Security's VPC endpoint approach — saves NAT costs and improves security |
| Early stopping threshold (10% vs 30%) | GENUINE TRADE-OFF | Use Critical-Review's two-tier approach: 10% for abort, 10–30% for flagging, >30% for full processing |
| Dual-queue for large files | COMPLEMENTARY | Adopt Performance's dual-queue as an optimization for Phase 4+ |
| Quality thresholds (distributed vs centralized config) | COMPLEMENTARY | Adopt Maintainability's centralized YAML config |
| `--twopassMode Basic` | ARBITRARY DIVERGENCE | Skip it (Critical-Review's recommendation) — doubles cost with minimal impact on gene-level counts |

---

## 1. Executive Summary

This plan describes a scalable, cost-efficient, security-hardened AWS pipeline that processes ~7,250 RNA-seq samples from the NCBI Sequence Read Archive (SRA) into uniformly normalized gene expression matrices covering 20 human tissue types. The architecture uses EC2 Spot instances, SQS-based work distribution, NFS-hosted STAR index distribution, and application-level optimizations (early stopping, right-sized instances) to achieve an estimated total cost of ~$480 and a wall-clock time of ~24 hours with 50 parallel workers.

The pipeline processes samples through three sequential stages per sample: **Download/Convert → STAR Alignment → DESeq2 Normalization**. The first two stages are embarrassingly parallel per-sample; normalization is a per-tissue batch operation that runs after all qualifying samples in a tissue group complete.

**Key design principles:**
- Favor simplicity over sophistication — at ~$0.066/sample, the entire pipeline costs less than a single hour of engineer time [Source: critical-review]
- Security by default — private subnets, VPC endpoints, IMDSv2, least-privilege IAM [Source: security]
- Modular code for maintainability — separated concerns with clear interfaces [Source: maintainability]
- Performance-validated decisions — instance types, thread counts, and optimizations backed by published benchmarks [Source: performance]

---

## 2. Architecture Overview

### 2.1 High-Level Components

```
                                    +----------------+
                                    |  NFS Instance  |
                                    | (STAR Index)   |
                                    |  c6in.xlarge   |
                                    +-------+--------+
                                            | NFS mount (port 2049)
+--------------+    +-----------+    +------+------------------+    +---------+
| NCBI SRA     |    |   SQS     |    | EC2 Auto Scaling Group |    |   S3    |
| (S3,us-east-1)|<--| Queue     |<---| r7a.2xlarge x 50 Spot  |--->| Bucket  |
+--------------+    | (SRA IDs) |    | 8 vCPU, 64 GiB RAM     |    +---------+
                    +-----------+    | 550 GB GP3 EBS each     |        |
                                     | Custom AMI              |        v
                                     +------+------------------+    +----------+
                                            |                       | DESeq2   |
                                 +----------+-----------+           | (R step) |
                                 | DynamoDB  | CloudWatch|           +----------+
                                 | (metadata)| (metrics) |
                                 +-----------+-----------+
```

### 2.2 AWS Services Used

| Service | Role |
|---|---|
| **EC2 Spot Instances** (r7a.2xlarge) | Worker nodes running the three-stage per-sample pipeline |
| **EC2 On-Demand** (c6in.xlarge) | NFS server hosting the STAR genome index |
| **Auto Scaling Group (ASG)** | Manages worker fleet size, replaces terminated Spot instances |
| **SQS** | Work queue distributing SRA IDs to workers; at-least-once delivery with visibility timeout |
| **S3** | Persistent storage for results (gene counts, normalized matrices, logs, STAR index backup) |
| **DynamoDB** | Per-sample processing status, deduplication, alignment metrics |
| **CloudWatch** | Real-time monitoring, dashboards, alerting |
| **EBS (GP3)** | Block storage on each worker for intermediate files (SRA, FASTQ, BAM) |
| **VPC Endpoints** | Gateway endpoints for S3/DynamoDB, Interface endpoint for SQS — keeps traffic off internet [Source: security] |
| **AWS Systems Manager Parameter Store** | Configuration and secrets management [Source: security] |
| **Terraform** | Infrastructure-as-code for reproducible deployment |

### 2.3 VPC Architecture [Source: security]

```
VPC (10.0.0.0/16) — us-east-1
+-- Private Subnet A (10.0.1.0/24) — us-east-1a
|   +-- EC2 Workers (ASG)
|   +-- NFS Server (same AZ to avoid cross-AZ charges)
+-- Private Subnet B (10.0.2.0/24) — us-east-1b  [fallback AZ for Spot capacity]
+-- Public Subnet (10.0.100.0/24)
|   +-- NAT Gateway (for NCBI SRA downloads if not using S3 path)
+-- S3 Gateway Endpoint
+-- DynamoDB Gateway Endpoint
+-- SQS Interface Endpoint
```

**Network security rules:**
- Workers in private subnets only — no public IPs
- NFS security group restricts port 2049 to worker security group only
- Worker outbound restricted to: NFS server, VPC endpoints, NCBI endpoints
- IMDSv2 enforced in launch template (`HttpTokens = required`) to prevent SSRF credential theft [Source: security]

---

## 3. Pipeline Stages: Detailed Design

### 3.1 Stage 0: Infrastructure Setup (One-Time)

**STAR Genome Index Generation**
- Build from `Homo_sapiens.GRCh38.dna.toplevel.fa` (Ensembl release 111) and corresponding GTF
- Use Ensembl Release 111 (not 108): produces 29.5 GiB index vs 85 GiB, enabling 64 GB instances instead of 128 GB — cuts compute costs roughly in half [Source: critical-review]
- Between releases 109 and 110, many unlocalized scaffolds were assigned to chromosomes, simplifying the index. The newer release using primary assembly chromosomes is actually preferable for most RNA-seq analyses [Source: critical-review]

```bash
STAR --runThreadN 8 --runMode genomeGenerate \
     --genomeDir /index/hg38_release111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --sjdbOverhang 100 \
     --limitGenomeGenerateRAM 60000000000
```

- Compute and store SHA-256 checksum of the index after generation [Source: security]
- Archive to S3 for durability and reproducibility

**NFS Server Setup**
- Launch `c6in.xlarge` (4 vCPU, 8 GiB RAM, up to 25 Gbps network)
- Attach 50 GB GP3 EBS volume, copy index from S3
- Export index directory via NFS (read-only)
- A single c6in.xlarge serves the 29.5 GiB index to 50 workers in ~14 minutes [Source: performance]

**Custom AMI (built with Packer)**
- Base: Amazon Linux 2023
- Pre-installed: STAR 2.7.10b, SRA Toolkit 3.0.x, R with DESeq2, Python 3 (orchestration), pigz, AWS CLI v2, CloudWatch agent, NFS client
- All tool versions pinned and recorded [Source: security]
- Build via Packer CI/CD pipeline producing versioned AMIs tagged with software versions [Source: maintainability]

**SQS Queue Population**
- Query NCBI SRA metadata for 20 tissue types: human origin, Illumina platform, paired-end, 200 MB–30 GB compressed
- Select up to 400 SRA IDs per tissue (~8,000 total candidates) to yield 100–200 good-quality samples per tissue after filtering
- Push as individual SQS messages with tissue-type metadata

### 3.2 Stage 1: Download and Convert (Per-Sample)

```bash
# Download SRA file from NCBI (hosted on S3 in us-east-1, co-located)
prefetch --max-size 35G "$SRA_ID" -O /scratch/sra/

# Validate download integrity [Source: security]
vdb-validate /scratch/sra/"$SRA_ID"/"$SRA_ID".sra

# Convert to paired-end FASTQ
fasterq-dump --split-files --threads 8 --temp /scratch/tmp \
    /scratch/sra/"$SRA_ID"/"$SRA_ID".sra -O /scratch/fastq/

# Clean up SRA file immediately
rm -rf /scratch/sra/"$SRA_ID"
```

**Resource profile:**
- Network-bound (downloading from NCBI S3 in same region — $0 data transfer)
- `fasterq-dump` is I/O-intensive; requires temp space up to 3x the SRA file size [Source: critical-review]
- Duration: 2–15 minutes per sample depending on file size

### 3.3 Stage 2: Alignment with STAR (Per-Sample)

```bash
STAR --runThreadN 8 \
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
     --limitBAMsortRAM 20000000000 \
     --outFileNamePrefix /scratch/star_out/"${SRA_ID}"_
```

**Key parameter decisions:**
- `--runThreadN 8`: All 8 physical cores. Beyond 8 threads, STAR shows diminishing returns (84% efficiency at 16 threads) [Source: performance]
- `--genomeLoad LoadAndKeep`: Keeps index in shared memory between samples, saving ~2 min reload per sample [Source: critical-review]. Requires `/dev/shm` ≥ 30 GB (default 50% of 64 GB = 32 GB — verify with `df -h /dev/shm`) [Source: critical-review]
- `--limitBAMsortRAM 20000000000`: Caps BAM sorting at 20 GB to prevent OOM on outlier files [Source: performance]
- **No `--twopassMode Basic`**: Doubles alignment time with minimal impact on gene-level counts for atlas building [Source: critical-review]
- `--quantMode GeneCounts`: Produces `ReadsPerGene.out.tab` — the primary output for DESeq2

**Early stopping optimization (saves ~23% of total STAR compute time):**

A monitoring process reads STAR's `Log.progress.out` during alignment:

1. Wait until at least 10% of total reads have been processed
2. If uniquely mapped rate < 10%: abort immediately — clearly non-human or severely degraded [Source: critical-review]
3. If 10–30%: complete alignment but flag as `LOW_QUALITY` for review [Source: critical-review]
4. If ≥ 30%: full processing

```python
# Early stopping monitor (simplified) [Source: maintainability]
import time, os, signal

def monitor_star(star_pid, progress_file, config):
    """Monitor STAR alignment and trigger early stopping if mapping rate is too low."""
    threshold_abort = config['quality_thresholds']['early_stopping']['abort_mapping_rate']  # 0.10
    threshold_flag = config['quality_thresholds']['early_stopping']['flag_mapping_rate']    # 0.30
    min_pct = config['quality_thresholds']['early_stopping']['min_pct_reads_processed']    # 0.10

    while True:
        time.sleep(30)
        if not os.path.exists(progress_file):
            continue
        mapping_rate, pct_processed = parse_progress(progress_file)
        if pct_processed >= min_pct and mapping_rate < threshold_abort:
            os.kill(star_pid, signal.SIGTERM)
            return "early_stopped", mapping_rate
    return "completed", mapping_rate
```

### 3.4 Stage 3: Upload Results and Cleanup

```bash
# Upload gene counts and alignment log to S3
aws s3 cp /scratch/star_out/"${SRA_ID}"_ReadsPerGene.out.tab \
    s3://${RESULTS_BUCKET}/counts/${TISSUE}/${SRA_ID}/ReadsPerGene.out.tab
aws s3 cp /scratch/star_out/"${SRA_ID}"_Log.final.out \
    s3://${RESULTS_BUCKET}/logs/${TISSUE}/${SRA_ID}/Log.final.out

# Clean up all intermediates
rm -rf /scratch/fastq/"${SRA_ID}"* /scratch/star_out/"${SRA_ID}"* /scratch/tmp/*
```

**BAM retention decision:** BAM files are NOT uploaded (~10–50 GB each). Storing all BAMs would cost ~$5,000–10,000/month in S3 (72.5 TB). Re-running the entire pipeline costs only ~$480 and takes 2 days. Re-computation is far cheaper than ongoing storage [Source: critical-review].

### 3.5 Stage 4: DESeq2 Normalization (Per-Tissue, Batch)

Runs once per tissue type after all qualifying samples complete alignment.

```r
library(DESeq2)

# Import gene count matrices from S3 for one tissue
count_files <- list.files(path = tissue_dir, pattern = "ReadsPerGene.out.tab")
count_matrix <- build_count_matrix(count_files)  # genes x samples

# Intercept-only design — normalization only, no differential expression
col_data <- data.frame(sample = colnames(count_matrix), row.names = colnames(count_matrix))
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = col_data, design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts,
            file = paste0(tissue_name, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

**Normalization trigger:** A Lambda function (15-minute schedule) queries DynamoDB per tissue. When ≥N samples reach COMPLETED with mapping rate ≥ threshold, it launches an on-demand instance to run DESeq2.

**Staleness check:** If a sample has been RUNNING for > 3 hours, mark it FAILED and re-queue — prevents the normalization trigger from never firing due to stuck samples [Source: critical-review].

---

## 4. Pipeline Orchestration

### 4.1 Worker Loop (Modular Structure) [Source: maintainability]

```
worker/
+-- orchestrator.py      # SQS polling loop, error handling, DynamoDB
+-- stages/
|   +-- download.py      # prefetch + fasterq-dump + vdb-validate
|   +-- align.py         # STAR execution + early stopping monitor
|   +-- upload.py        # S3 upload + cleanup
+-- config.py            # Reads from centralized quality_thresholds.yaml
+-- aligner.py           # Aligner abstraction interface (future-proofing)
+-- tests/
    +-- test_download.py
    +-- test_align.py
    +-- test_upload.py
```

**Aligner abstraction interface** (enables future tool swaps with minimal code changes) [Source: maintainability]:

```python
class Aligner:
    def load_index(self, index_path): ...
    def align(self, fastq_r1, fastq_r2, output_dir, threads): ...
    def get_gene_counts(self, output_dir) -> str: ...
    def supports_early_stopping(self) -> bool: ...
```

### 4.2 Worker Lifecycle

1. **Boot** from custom AMI (all software pre-installed)
2. **Mount NFS** share from index server; verify index checksum [Source: security]
3. **Load STAR index** into shared memory (`--genomeLoad LoadAndKeep`, 5–10 min one-time)
4. **Processing loop:**
   - Poll SQS (long polling, 20s wait)
   - Check DynamoDB for deduplication (skip if COMPLETED)
   - Update status to RUNNING with worker ID and timestamp
   - Execute pipeline stages: download → validate → convert → align → upload
   - On success: delete SQS message, update DynamoDB to COMPLETED
   - On failure: let visibility timeout expire (message returns to queue), log error
5. **Shutdown:** After 5 consecutive empty polls (~100s), self-terminate. Use `--genomeLoad Remove` to clean up shared memory [Source: critical-review]

### 4.3 SQS Configuration

| Parameter | Value | Rationale |
|---|---|---|
| Visibility timeout | 120 minutes | Well above 99th percentile processing time; extend programmatically for very large files [Source: critical-review] |
| Message retention | 14 days | Allows for restarts and debugging |
| Receive wait time | 20 seconds | Long polling reduces empty responses and cost |
| Dead letter queue | After 3 receives | Captures persistently failing samples |

**Queue message format:**
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "sra_size_mb": 2400
}
```

**Dual-queue optimization (optional, for Phase 4+):** [Source: performance]
- "Large" queue (SRA > 10 GiB) and "small" queue (< 10 GiB)
- Process large queue first to avoid tail-latency effects where most workers idle while a few process large files
- Small-file workers could use 200 GB EBS (saving ~$40)

### 4.4 DynamoDB Schema

```
Table: pipeline_status
  Partition key: sra_id (String)
  Attributes:
    - tissue_type (String)
    - status (String): QUEUED | DOWNLOADING | ALIGNING | COMPLETED | FAILED | EARLY_STOPPED | LOW_QUALITY
    - worker_id (String)
    - start_time, end_time (Number, epoch)
    - mapping_rate (Number)
    - uniquely_mapped_reads (Number)
    - input_reads (Number)
    - sra_size_bytes (Number)
    - star_duration_seconds (Number)
    - error_message (String, optional)
    - quality_threshold_version (String)  # tracks which config was used [Source: maintainability]
```

### 4.5 Auto Scaling Group Configuration

```hcl
resource "aws_autoscaling_group" "star_workers" {
  desired_capacity = 50
  max_size         = 100
  min_size         = 0

  mixed_instances_policy {
    instances_distribution {
      on_demand_base_capacity                  = 0
      on_demand_percentage_above_base_capacity = 0
      spot_allocation_strategy                 = "capacity-optimized"
    }
    launch_template {
      launch_template_specification {
        launch_template_id = aws_launch_template.star_worker.id
      }
      override { instance_type = "r7a.2xlarge" }   # primary
      override { instance_type = "r6a.2xlarge" }   # fallback
      override { instance_type = "r7i.2xlarge" }   # fallback
    }
  }
}
```

- `capacity-optimized` allocation reduces Spot interruption risk [Source: performance]
- Multiple instance types for broader Spot pool [Source: security]
- Health check grace period: 15 minutes (index loading time) [Source: performance]
- Workers self-terminate gracefully on empty queue

---

## 5. Resource Management

### 5.1 Instance Selection: Why r7a.2xlarge

Based on validated benchmarks (Kica et al. 2025, Table 1) [Source: performance]:

| Instance | vCPU | Cores | RAM | On-demand $/h | STAR time (50 files) | Total cost (50 files) |
|---|---|---|---|---|---|---|
| r6a.2xlarge | 8 | 4 | 64 GiB | $0.4536 | 8.00 h | $3.63 |
| **r7a.2xlarge** | **8** | **8** | **64 GiB** | **$0.6086** | **5.48 h** | **$3.33** |
| r7i.2xlarge | 8 | 4 | 64 GiB | $0.5292 | 7.66 h | $4.05 |

r7a.2xlarge (AMD EPYC 9R14, 8 physical cores, no SMT) is both fastest and cheapest per sample.

### 5.2 Memory Allocation [Source: critical-review]

| Process | RAM Usage |
|---|---|
| STAR index loading | 29.5 GiB (Release 111) |
| STAR alignment working memory | ~5–10 GiB |
| BAM sorting (`--limitBAMsortRAM`) | up to 20 GiB (capped) |
| fasterq-dump | ~1–2 GiB |
| OS + overhead | ~2 GiB |
| **Typical peak** | **~40–45 GiB** |
| **Worst-case peak** | **~55 GiB** |

With 64 GiB on r7a.2xlarge: ~10–20 GiB headroom for typical samples. 1.7% of samples may exceed 60% of RAM during BAM sorting — these fail gracefully and are acceptable losses given 400 candidates per tissue [Source: performance].

### 5.3 Storage per Worker

| Parameter | Value | Rationale |
|---|---|---|
| Volume type | gp3 | |
| Size | 550 GiB | Worst case: 30 GB SRA x 17x = 510 GB FASTQ + temp space |
| Throughput | 500 MiB/s | Sufficient for STAR I/O patterns |
| IOPS | 3,000 | GP3 baseline; adequate for sequential patterns |
| Lifecycle | DeleteOnTermination: true | No orphaned volumes |

**Note:** 97% of files are <10 GB compressed, producing <75 GB FASTQ. The 550 GB provisioning handles the worst-case 3% [Source: performance].

---

## 6. STAR Genome Index Distribution

### 6.1 Primary Strategy: NFS Server

| Parameter | Value |
|---|---|
| Instance type | c6in.xlarge (4 vCPU, 8 GiB RAM, up to 25 Gbps) |
| Storage | 50 GiB GP3 EBS |
| Loading time | ~14 min for 50 concurrent workers |
| Cost | ~$5.44 for 24-hour experiment |

Workers mount NFS share at `/mnt/nfs/star_index` (read-only). STAR loads index from NFS into shared memory once per worker boot. Running workers are unaffected if NFS server goes down since the index is already in RAM.

**Scalability ceiling:** Beyond ~80 workers, loading time exceeds 20 minutes. At 200 workers, ~56 minutes. For larger scale, consider multiple NFS replicas, EFS, or S3 Express One Zone [Source: performance].

### 6.2 Options Analysis [Source: critical-review]

| Strategy | Pros | Cons | Best For |
|---|---|---|---|
| **NFS server (recommended)** | Simple, fast, validated, cheap | SPOF; cross-AZ transfer ~$15 | Standard runs (≤80 workers) |
| **Custom AMI with baked-in index** | No network dependency, no SPOF, fastest startup | AMI rebuild on index change; 30+ GB AMI slower to launch | Production runs with stable index |
| **S3 download at boot** | No persistent infra | 2–4 min download per worker | Fallback if NFS fails |
| **EFS** | Managed, multi-AZ, no SPOF | Higher cost, potential throttling | Large-scale (>100 workers) |

**Fallback path:** Worker boot script: if NFS mount fails, download index from S3 to local EBS [Source: maintainability].

### 6.3 NFS Server Resilience [Source: security]

- NFS server in same AZ as workers (avoids cross-AZ charges)
- NFS security group restricts port 2049 to worker security group only
- Index backed up to S3; automated re-provisioning via Lambda on health check failure
- Workers verify index checksum after mount before loading

---

## 7. Quality Filtering

### 7.1 Centralized Quality Configuration [Source: maintainability]

All quality thresholds defined in a single configuration file:

```yaml
quality_thresholds:
  version: "1.0"
  metadata_filtering:
    organism: "Homo sapiens"
    platform: "Illumina"
    library_layout: "PAIRED"
    library_strategy: "RNA-Seq"
    min_size_mb: 200
    max_size_gb: 30
    samples_per_tissue: 400
  early_stopping:
    min_pct_reads_processed: 0.10
    abort_mapping_rate: 0.10       # clearly non-human [Source: critical-review]
    flag_mapping_rate: 0.30        # complete but flag for review
  post_alignment:
    min_uniquely_mapped_pct: 0.30
    min_total_reads: 1000000
    max_multimapped_pct: 0.50
    max_unmapped_too_short_pct: 0.60
    max_mismatch_rate_per_base: 0.02
  normalization:
    max_size_factor_zscore: 3.0
    min_gene_detection_zscore: -2.0
    min_samples_per_tissue: 100
```

Each pipeline stage reads from this config. The DynamoDB record stores the threshold version used, enabling reproducibility [Source: maintainability].

### 7.2 Multi-Layer Filtering Strategy

**Layer 1: Pre-pipeline (metadata filtering)**
- Query SRA metadata via Entrez/BigQuery
- File size filter: 200 MB–30 GB (excludes empty runs and abnormally large files)
- Over-sample: ~400 accessions per tissue for ~50% attrition [Source: critical-review]

**Layer 2: During alignment (early stopping — two-tier)** [Source: critical-review]
- After 10% of reads processed:
  - Mapping rate < 10%: abort immediately (non-human or severely degraded)
  - Mapping rate 10–30%: complete alignment but flag as LOW_QUALITY
  - Mapping rate ≥ 30%: full processing

**Layer 3: Post-alignment (per-sample QC)**
- Parse `Log.final.out` for: uniquely mapped %, multi-mapped %, input reads, mismatch rate [Source: critical-review]
- Samples failing thresholds: FLAGGED with reason

**Layer 4: Pre-normalization (per-tissue QC)** [Source: critical-review]
- Remove outliers: gene detection > 2 SD below tissue mean
- DESeq2 size factor outlier detection (> 3 SD from median) [Source: maintainability]
- PCA visualization to detect batch effects or mislabeled tissues [Source: maintainability]
- Require ≥ 100 samples per tissue; if below, dynamically add more accessions

---

## 8. Error Handling

### 8.1 Failure Taxonomy and Responses

| Failure Mode | Detection | Response | Expected Frequency |
|---|---|---|---|
| **Download failure** (network timeout) | Non-zero `prefetch` exit code | Retry up to 3 times with exponential backoff + jitter | ~1–2% |
| **Corrupt SRA file** | `vdb-validate` failure [Source: security] | Re-download once; if fails again, mark FAILED | <1% |
| **Disk full during conversion** | `fasterq-dump` ENOSPC error | Log critical error (should not occur with 550 GB) | Near 0% |
| **Low mapping rate** | Early stopping monitor | Two-tier: abort (<10%) or flag (10–30%) | ~15–25% |
| **STAR OOM** | Exit code / OOM killer in dmesg | Mark FAILED; these are outlier files exceeding 64 GiB headroom | ~1% |
| **STAR crash / segfault** | Non-zero exit code | Retry once via SQS; then DLQ | Rare |
| **Timeout (>2 hours)** | Wrapper script timer [Source: performance] | Kill STAR, mark FAILED | Rare |
| **Spot interruption** | 2-min warning from EC2 metadata | Mark INTERRUPTED in DynamoDB, don't delete SQS message | ~2–3% of instance-hours |
| **Stale worker** (hung process) | CloudWatch: no DynamoDB writes for >1 hour | ASG health check terminates instance | Rare |

### 8.2 Spot Instance Interruption Handling

- AWS provides 2-minute warning via instance metadata (IMDSv2) [Source: security]
- Worker traps SIGTERM, stops current process, logs partial progress to DynamoDB
- SQS message becomes visible again after visibility timeout; another worker retries from scratch
- No checkpoint needed: mean per-sample processing time is ~8 minutes, re-processing is cheap [Source: performance]
- In validated large-scale experiment: 138 interruptions still saved 50% on compute costs [Source: performance]

### 8.3 Retry Storm Prevention [Source: critical-review]

- Add jitter to retry delays when SRA servers are throttling
- Stagger worker startup slightly (30-second intervals) to avoid thundering herd on NCBI [Source: performance]
- CloudWatch alarm if failure rate exceeds 20% within any 1-hour window (systematic issue detection)

### 8.4 Idempotency [Source: maintainability]

Before processing an SRA ID, the worker checks DynamoDB:
- If COMPLETED: delete SQS message without processing
- If RUNNING with recent timestamp: skip (another worker handling it)
- This prevents duplicate work and ensures exactly-once-ish processing

---

## 9. Data Flow and Storage Lifecycle

### 9.1 Per-Sample Data Flow

```
                     Worker Instance (r7a.2xlarge, 550 GB EBS)
                    +--------------------------------------------+
SRA Archive         |                                            |
(us-east-1) ------> /scratch/SRRxxxxx.sra  (200MB-30GB)         |
                    |       |                                    |
                    |       v  vdb-validate + fasterq-dump       |
                    | /scratch/SRRxxxxx_1.fastq  }               |
                    | /scratch/SRRxxxxx_2.fastq  } (2-200GB)     |
                    |       |                                    |
                    |       v  STAR (index from shared memory)   |
                    | /scratch/star_out/ReadsPerGene.out.tab     |---> S3
                    | /scratch/star_out/Log.final.out            |---> S3
                    | /scratch/star_out/Aligned.*.bam            |     (discarded)
                    |       |                                    |
                    |       v  cleanup                           |
                    |  rm -rf /scratch/SRRxxxxx*                 |
                    +--------------------------------------------+

NFS/EFS ----------> /mnt/nfs/star_index/ (read-only, 29.5 GB)
```

### 9.2 S3 Bucket Structure [Source: security]

```
s3://transcriptomics-atlas-results/
+-- reference/
|   +-- star_index_grch38_r111/              # Durable copy of STAR index
|   +-- index_checksum.sha256               # Integrity verification
+-- counts/
|   +-- {tissue}/
|       +-- {SRA_ID}/ReadsPerGene.out.tab   (~1 MB each)
+-- logs/
|   +-- {tissue}/
|       +-- {SRA_ID}/Log.final.out          (~5 KB each)
+-- normalized/
|   +-- {tissue}_normalized_counts.tsv      (~50 MB per tissue)
|   +-- {tissue}_sample_metadata.tsv
+-- metadata/
    +-- sample_manifest.json                # Master list of all samples
    +-- pipeline_run_manifest.json          # Software versions, params, checksums [Source: security]
    +-- quality_thresholds.yaml             # Config used for this run [Source: maintainability]
```

### 9.3 S3 Storage Totals

| Data | Size | Retention |
|---|---|---|
| Gene count files (7,250 x ~1 MB) | ~7.3 GB | Permanent |
| Alignment logs (7,250 x ~5 KB) | ~36 MB | Permanent |
| Normalized matrices (20 x ~50 MB) | ~1 GB | Permanent |
| STAR index archive | 29.5 GB | Permanent |
| **Total** | **~38 GB** | — |

### 9.4 Cleanup Strategy [Source: critical-review]

- **SRA files:** Deleted immediately after FASTQ conversion succeeds
- **FASTQ files:** Deleted immediately after STAR alignment succeeds
- **BAM files:** NOT uploaded (re-computation at ~$480 is far cheaper than ~$5,000/month storage)
- **Gene count files and logs:** Kept permanently (~38 GB total, negligible cost)
- **EBS volumes:** Destroyed automatically on instance termination

---

## 10. Cost Estimation

### 10.1 Compute Costs

**EC2 Spot Workers (r7a.2xlarge):** [Source: performance]

| Parameter | Value |
|---|---|
| Samples to process | 7,250 |
| Average processing time per sample | ~11.5 min (download: 1.5 min, convert: 1.5 min, align: 8 min, upload: 0.5 min) |
| Total node-hours | ~1,180 h |
| Spot price (avg) | ~$0.27/h (55% discount) |
| **Spot compute cost** | **$318.60** |

**With early stopping savings (~23% of STAR time, which is 71% of total → ~16% savings):**
- Effective compute cost: ~$267

**NFS Server (c6in.xlarge, On-Demand):** ~$6.80 (30 hours)

**DESeq2 normalization (20 tissues):** < $5 total

### 10.2 Storage Costs [Source: performance]

| Item | Cost |
|---|---|
| EBS GP3 (50 workers x 550 GB x ~1 day) | ~$73 |
| EBS provisioned throughput (500 MiB/s) | ~$25 |
| S3 results (38 GB, permanent) | ~$0.87/month |
| **Total storage (experiment)** | **~$98** |

### 10.3 Data Transfer Costs

| Item | Cost |
|---|---|
| SRA download (within us-east-1, from NCBI S3) | $0 (same-region) |
| S3 upload (from EC2, same region) | $0 |
| Cross-AZ NFS traffic (60 worker inits x 29.5 GiB) | ~$18 |
| S3 PUT requests (7,250 x 2 files) | ~$0.07 |
| **Total transfer** | **~$18** |

### 10.4 Other Services

| Service | Cost |
|---|---|
| DynamoDB (on-demand, ~15K operations) | < $1 |
| SQS (~50K messages) | < $1 |
| CloudWatch (metrics + dashboards) | ~$3 |
| VPC Endpoints | ~$5 (Interface endpoint hourly charges) |
| **Total other** | **~$10** |

### 10.5 Total Cost Summary

| Category | Cost | % |
|---|---|---|
| EC2 Spot (workers) | $267–$319 | 56–66% |
| EC2 On-Demand (NFS + normalization) | ~$12 | 2% |
| EBS storage | ~$98 | 20% |
| Data transfer | ~$18 | 4% |
| Other services | ~$10 | 2% |
| **Contingency buffer (10% for Spot retries)** | ~$40 | 8% |
| **Total estimated** | **~$445–$497** | 100% |

**Per-sample cost:** ~$0.066 — validated against published results ($477 total, $0.066/sample in Kica et al. 2025) [Source: critical-review + performance].

**Implication:** At this cost, the entire pipeline costs less than one hour of developer time. Favor simplicity over complex optimization. Re-running the entire pipeline is cheaper than most engineering efforts to prevent re-runs [Source: critical-review].

### 10.6 Cost Sensitivity Analysis [Source: performance]

| Scenario | Change | Impact |
|---|---|---|
| Spot price increases to $0.36/h | +$106 | Total ~$586 |
| No early stopping | +$73 | Total ~$553 |
| 100 workers instead of 50 | Wall-clock ~12h, +$40 retries | Total ~$520 |
| On-demand instead of Spot | +$395 | Total ~$875 |
| Dual-queue with 200 GB EBS for small files | -$40 | Total ~$440 |

### 10.7 Hidden Costs [Source: critical-review]

- Developer time to build, test, and debug (~40–100 hours, dwarfing infrastructure cost)
- Failed runs during development and testing ($50–100 in wasted compute)
- S3 request costs (negligible: ~$0.04 per 1000 PUTs)

---

## 11. Security and Compliance

### 11.1 Confidentiality [Source: security]

| Concern | Risk Level | Mitigation |
|---|---|---|
| SRA data is public | Low | No patient-level confidentiality concerns for input |
| S3 bucket exposure | Medium | `BlockPublicAccess` enabled; bucket policy restricts to pipeline IAM role |
| EBS volumes at rest | Medium | EBS encryption enabled via launch template (`encrypted = true`) |
| Secrets in AMI | **High** | Never bake credentials into AMIs — use IAM instance profiles exclusively |

### 11.2 Integrity [Source: security]

| Concern | Risk Level | Mitigation |
|---|---|---|
| SRA data corruption | Medium | `vdb-validate` after download; checksums at each stage transition |
| STAR index tampering | Medium | SHA-256 checksum verification after NFS mount |
| Result tampering in S3 | Medium | S3 Object Lock (governance mode) for immutable results |
| Reference version mismatch | **High** | All workers use exact same index; document build command and parameters |
| Pipeline code integrity | Medium | Pin tool versions, use container image digests, sign IaC commits |

### 11.3 Authentication and Authorization [Source: security]

**IAM Worker Role (least privilege):**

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
      "Resource": "arn:aws:dynamodb:us-east-1:ACCOUNT:table/pipeline_status"
    },
    {
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:us-east-1:ACCOUNT:log-group:/star-pipeline/*"
    }
  ]
}
```

**Additional controls:**
- IMDSv2 enforced (`HttpTokens = required`) — prevents SSRF credential theft
- SQS queue policy: `SendMessage` restricted to coordinator role only
- SSH access via Systems Manager Session Manager (no SSH keys needed)
- NFS security group: port 2049 restricted to worker security group only

### 11.4 Accountability and Auditing [Source: security]

- AWS CloudTrail enabled for all API call logging
- DynamoDB records include `worker_instance_id` for per-sample traceability
- AWS Cost Allocation Tags on all resources: `Project: TranscriptomicsAtlas`, `Owner: <team>`
- Pipeline run manifest archived to S3: AMI ID, STAR version, index checksum, Ensembl release, quality thresholds

### 11.5 Supply Chain Security [Source: security]

- Download STAR and SRA Toolkit from official sources only; verify checksums
- Use official Amazon Linux 2023 AMI as base; verify AMI owner account ID
- Terraform state in S3 with encryption, versioning, and DynamoDB state locking
- Git repository: protected main branch, PR reviews required, no committed secrets

### 11.6 Compliance [Source: security]

- SRA data is publicly available and de-identified — no HIPAA/GDPR obligations
- If later extended to controlled-access dbGaP data, HIPAA BAA required
- All processing in us-east-1; replicate in eu-west-1 if EU data residency required
- NFS traffic unencrypted but confined to private VPC; consider NFS over TLS for stronger guarantees

---

## 12. Testing Approach

### Phase 1: Single-Sample Smoke Test (1–2 hours, ~$0.50) [Source: critical-review]

**Goal:** Verify complete pipeline works end-to-end for one sample.

1. Pick one well-characterized SRA accession (e.g., from ENCODE project)
2. Run manually on a single r7a.2xlarge On-Demand instance (no SQS, no ASG)
3. Process 3 known-good samples (small, medium, large) + 1 known-bad (triggers early stopping) [Source: performance]
4. Verify:
   - `prefetch` downloads successfully; `vdb-validate` passes
   - `fasterq-dump` produces valid paired-end FASTQ (check read count, file size)
   - STAR produces `ReadsPerGene.out.tab` with expected gene count distribution
   - Mapping rate matches expectations (within 5% of published value)
   - All files upload to S3 correctly; DynamoDB record created
5. **Scientific validation:** Compare gene counts against a reference (e.g., ENCODE quantification, GTEx) [Source: critical-review]
6. **Reproducibility test:** Run same sample twice, verify identical gene counts (STAR GeneCounts is deterministic regardless of thread count) [Source: critical-review]

### Phase 2: Small Batch Test (4–6 hours, ~$5–10)

**Goal:** Validate orchestration, SQS flow, error handling, and worker lifecycle.

1. Load 50 SRA accessions into SQS (mix of known-good, known-bad, various sizes)
2. Launch ASG with 5 workers
3. Verify:
   - SQS message consumption and visibility timeout behavior
   - Known-bad samples correctly marked FAILED or EARLY_STOPPED
   - DynamoDB contains all records with correct statuses
   - Spot interruption handling (simulate by terminating instance mid-job)
   - Worker auto-replacement works
4. **Measurements to capture** [Source: performance]: per-sample time breakdown, NFS load time, NCBI download bandwidth, EBS I/O metrics, memory high-water mark
5. Run DESeq2 normalization on passing samples; validate matrix dimensions and value ranges

### Phase 3: Medium-Scale Validation (12–18 hours, ~$30–50)

**Goal:** Validate at ~10% scale, confirm cost model, identify scaling issues.

1. Queue 500–700 SRA IDs across 3–4 diverse tissues
2. Launch ASG with 15–20 workers
3. Analyze [Source: performance]:
   - Spot interruption count and impact
   - Distribution of processing times (identify tail latency)
   - Error rates by category
   - Early stopping trigger rate (~4% expected)
   - NFS server load during index distribution burst
   - Total cost vs. extrapolated estimate (target: within 20%)
4. Run DESeq2 for all represented tissues
5. **Biological validation:** Review gene expression matrices — housekeeping genes (GAPDH, ACTB) show consistent expression; tissue-specific markers validated [Source: critical-review + maintainability]

### Phase 4: Full-Scale Run (~24 hours, ~$480)

1. Populate SQS with all ~7,250 SRA IDs
2. Launch ASG with 50 workers
3. Monitor via CloudWatch dashboard
4. Progressive normalization: run DESeq2 for each tissue as it completes
5. Post-run: review DLQ, verify per-tissue sample counts ≥ 100, generate cost report

### Validation Criteria [Source: performance]

| Criterion | Target |
|---|---|
| Per-tissue sample count (after filtering) | ≥ 100 good-quality samples |
| Overall success rate | ≥ 95% either COMPLETED or correctly EARLY_STOPPED |
| Gene count matrix dimensions | ~60,000 genes x 100–200 samples per tissue |
| Normalized counts | All values ≥ 0 |
| Known tissue markers | Tissue-specific genes show expected expression |
| Total cost | Within 20% of estimate (< $576) |

---

## 13. Performance Analysis and Bottleneck Identification [Source: performance]

### 13.1 Time Behavior

**Per-sample processing time breakdown** (from large-scale experiment, n=7,216):

| Phase | Mean Duration | % of Total | Variance |
|---|---|---|---|
| Download (prefetch) | ~1.5 min | ~12% | High (file size and NCBI throughput) |
| Convert (fasterq-dump) | ~1.5 min | ~12% | Proportional to file size |
| Alignment (STAR) | ~8 min | ~71% | High (3 to 120 min) |
| Upload results to S3 | ~0.5 min | ~5% | Low |
| **Total per-sample** | **~11.5 min** | **100%** | — |

**Wall-clock estimate (50 workers):** ~23.6 hours including initialization

### 13.2 Identified Bottlenecks [Source: performance]

| Bottleneck | Impact | Mitigation |
|---|---|---|
| **Large file tail effect** | 1–2 hours added to wall-clock | Sort SQS by file size (largest first); dual-queue architecture |
| **NFS distribution at scale** | Ceiling at ~80 workers | Multiple NFS replicas or EFS for >80 workers |
| **NCBI download throttput** | Could double download phase | Exponential backoff; staggered worker starts |
| **EBS I/O for largest files** | 500 GB FASTQ writes at 500 MiB/s = ~17 min | Provision higher throughput for large-file workers |
| **Spot availability** | Ramp-up delay | Multi-AZ, multi-instance-type, capacity-optimized |
| **BAM sorting memory outliers** | 1% OOM failures | `--limitBAMsortRAM 20GB`; acceptable loss rate |

### 13.3 Resource Utilization [Source: performance]

| Metric | Value | Assessment |
|---|---|---|
| Average CPU utilization (whole pipeline) | 58% | Non-STAR phases are I/O-bound |
| Average CPU utilization (STAR only) | 78% | Good core utilization |
| RAM utilization (93% of instances) | 45–55% | Index + modest working memory |
| STAR share of total pipeline time | 71% | Dominant phase; optimizations here have highest impact |

### 13.4 Future Optimization: Pipelining [Source: performance]

CPU underutilization during download/convert phases (24% of time at low CPU) could be addressed by overlapping download of the next sample with alignment of the current sample. This requires careful disk space management and adds complexity — recommend only if re-running the pipeline frequently.

---

## 14. Infrastructure as Code

### 14.1 Terraform Structure

```
terraform/
+-- main.tf              # Provider, backend config (S3 + DynamoDB state locking)
+-- variables.tf         # Configurable: instance type, ASG size, EBS size, etc.
+-- vpc.tf               # VPC, private/public subnets, NAT gateway, security groups
+-- endpoints.tf         # VPC endpoints for S3, DynamoDB, SQS [Source: security]
+-- sqs.tf               # Job queue + dead letter queue
+-- dynamodb.tf          # Sample tracking table
+-- s3.tf                # Results bucket (BlockPublicAccess, SSE, Object Lock)
+-- iam.tf               # Least-privilege IAM roles and policies [Source: security]
+-- nfs.tf               # NFS server instance, security group, EBS
+-- launch_template.tf   # Worker config (IMDSv2, encrypted EBS, user data)
+-- asg.tf               # Auto Scaling Group, Spot config, health checks
+-- lambda.tf            # Normalization trigger function
+-- cloudwatch.tf        # Dashboards, alarms, cost alerts
+-- cloudtrail.tf        # Audit logging [Source: security]
+-- outputs.tf           # Queue URL, bucket name, NFS IP, etc.
```

### 14.2 Deployment Sequence

1. `terraform apply` — creates all infrastructure
2. Build AMI with Packer (STAR, SRA Toolkit, worker scripts, pinned versions)
3. Build STAR index on dedicated instance; upload to S3 + NFS server
4. Verify index checksum [Source: security]
5. Populate SQS queue from manifest CSV
6. Set ASG desired capacity → workers begin processing
7. Monitor via CloudWatch dashboard
8. Run DESeq2 normalization per tissue as each completes
9. Post-run validation (DLQ review, sample counts, biological plausibility)
10. `terraform destroy` — tear down all ephemeral infrastructure

---

## 15. Operational Runbook

### 15.1 Pre-Flight Checklist [Source: security + maintainability]

- [ ] Terraform state backend configured (S3 + DynamoDB lock)
- [ ] AMI built and tested with all tools at pinned versions
- [ ] STAR index built, checksummed, and uploaded to S3
- [ ] SRA ID manifest generated and validated (20 tissues x ~400 IDs)
- [ ] IAM roles created with least privilege
- [ ] VPC, subnets, security groups, VPC endpoints deployed
- [ ] IMDSv2 enforced in launch template
- [ ] S3 bucket encryption and BlockPublicAccess enabled
- [ ] CloudTrail enabled
- [ ] CloudWatch dashboard configured
- [ ] Quality thresholds config reviewed and versioned
- [ ] Small-batch test (Phase 2) passed successfully

### 15.2 Monitoring Dashboard

CloudWatch dashboard with:
- SQS: `ApproximateNumberOfMessagesVisible` (remaining work), `NumberOfMessagesReceived`
- ASG: `GroupInServiceInstances` (active workers)
- DynamoDB: custom metric for completion count by status
- Per-instance: CPU utilization, memory usage, disk I/O
- Custom: `samples_processed_per_minute`, per-tissue completion progress
- Cost: billing alerts at 50%, 80%, 100% of budget

### 15.3 Alerting

| Alarm | Condition | Action |
|---|---|---|
| Worker count < 40 for > 30 min | ASG cannot fill Spot capacity | Add fallback instance types or partial on-demand |
| DLQ message count > 50 in 1 hour | Systematic failure | Investigate (NCBI outage? metadata error?) |
| Error rate > 20% in 1-hour window | Something fundamentally wrong | Pause ASG, investigate root cause [Source: critical-review] |
| NFS server unhealthy | EC2 status check failure | Auto-recover; workers retry with S3 fallback |
| Worker crash loop | Instance replaced > 3 times in 30 min | Check AMI, NFS, security group config |

### 15.4 Post-Run Validation [Source: security]

- [ ] All 7,250 SRA IDs have a DynamoDB record
- [ ] Each tissue has ≥ 100 COMPLETED samples
- [ ] DLQ is empty or contains only known-bad samples
- [ ] DESeq2 normalization completed for all 20 tissues
- [ ] Tissue-specific marker genes validated (albumin in liver, troponin in heart)
- [ ] Pipeline manifest (versions, parameters, checksums) archived to S3
- [ ] Ephemeral infrastructure destroyed via `terraform destroy`
- [ ] Final cost report generated from AWS Cost Explorer

---

## 16. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Spot capacity unavailable for r7a.2xlarge | Medium | High (pipeline stalls) | Multi-AZ, fallback types (r6a.2xlarge, r7i.2xlarge), capacity-optimized allocation [Source: performance] |
| SRA download throttling at scale | Medium | Medium (slowdown) | Rate-limit to 20 concurrent; exponential backoff with jitter; staggered starts [Source: critical-review + performance] |
| NFS server failure (SPOF) | Low | High (workers stall) | EC2 auto-recovery; S3 fallback path; CloudWatch alarm [Source: security + maintainability] |
| STAR OOM on large samples | Low | Low (per-sample) | `--limitBAMsortRAM 20GB`; acceptable loss rate (~1%) with 400 candidates/tissue [Source: performance] |
| SRA metadata false positives | High | Low | Early stopping catches cheaply; over-sample per tissue [Source: critical-review] |
| Scientific validity questioned | Medium | High | Compare against GTEx/ENCODE; document all parameters; reproducibility tests [Source: critical-review] |
| Cost overrun (2x estimate) | Low | Low ($900 still cheap) | Max spot price cap $0.40/hr; CloudWatch billing alerts [Source: critical-review] |
| SQS queue poisoning | Medium | Medium | `SendMessage` restricted to coordinator IAM role only [Source: security] |
| Reference genome version mismatch | Low | **Critical** | Index checksum verification; document build command [Source: security] |
| Terraform state file compromise | Medium | High | S3 encryption + versioning + DynamoDB locking; restricted access [Source: security] |

---

## 17. Alternative Architectures Considered [Source: critical-review]

### AWS Batch
**Pros:** Managed job scheduling, built-in retry, native spot, job dependencies.
**Cons:** Higher abstraction, less control over instance lifecycle, job startup latency.
**Verdict:** Strong alternative for teams with Batch experience. Custom SQS+ASG provides more control but requires more engineering.

### Nextflow + AWS Batch (nf-core/rnaseq)
**Pros:** Production-grade community pipeline, handles all tools, QC reporting.
**Cons:** Less cost optimization (no early stopping), may include unnecessary steps.
**Verdict:** Best for minimal engineering effort. Custom pipeline provides ~30% savings through early stopping and fine-tuned sizing.

### AWS Step Functions + Lambda + Fargate
**Pros:** Fully serverless.
**Cons:** Fargate RAM limits barely fit STAR index (no headroom for BAM sorting).
**Verdict:** Not recommended for STAR workloads.

**The custom SQS+ASG approach is justified when:** (a) early stopping is critical, (b) team has AWS infra expertise, (c) pipeline will be re-run multiple times [Source: critical-review].

---

## 18. Open Questions Requiring Human Decision

1. **Ensembl release version:** Release 111 (29.5 GB index, cheaper) vs Release 108 (85 GB, more established)? 2x cost impact. [Source: critical-review]
2. **BAM retention:** Discard after counting (saves ~$5,000/month) or keep? Re-run cost is ~$480. [Source: critical-review]
3. **Mapping rate threshold strategy:** Two-tier (10%/30%) recommended. Override? [Source: critical-review]
4. **Target samples per tissue:** Is 100 the hard minimum? Fallback if only 80 pass for a rare tissue? [Source: critical-review]
5. **Orchestration choice:** Custom SQS+ASG (this plan) vs AWS Batch vs Nextflow? [Source: critical-review]
6. **Dual-queue optimization:** Implement from the start or add after pilot? [Source: performance]

---

## Appendix A: Unique Insights by Source Plan

| Insight | Source |
|---|---|
| Re-running entire pipeline (~$480) is cheaper than storing BAMs (~$5,000/month) — favor re-computation over storage | critical-review |
| Two-tier early stopping (10% abort / 30% flag) instead of single threshold preserves optionality | critical-review |
| `--twopassMode Basic` doubles STAR runtime with minimal gene-level count impact — skip for atlas building | critical-review |
| `--genomeLoad LoadAndKeep` requires `/dev/shm` verification (default 50% of RAM = 32 GB, barely sufficient for 29.5 GB index) | critical-review |
| Staleness check: mark samples RUNNING > 3 hours as FAILED — prevents normalization trigger from never firing | critical-review |
| Modular worker structure (orchestrator.py + stages/) with Aligner abstraction interface for future tool swaps | maintainability |
| Centralized quality_thresholds.yaml with version tracking in DynamoDB for reproducibility | maintainability |
| NFS fallback path: if mount fails, download from S3 to local EBS | maintainability |
| Cost allocation tags per tissue type in DynamoDB for per-tissue cost tracking | maintainability |
| Dual-queue architecture for large files (>10 GB) to avoid tail-latency effects | performance |
| Detailed resource utilization analysis: 58% avg CPU, 78% during STAR, 45–55% RAM | performance |
| NFS scalability ceiling quantified: ~80 workers max before loading > 20 min | performance |
| Cost sensitivity table: Spot price, early stopping, worker count, on-demand scenarios | performance |
| IMDSv2 enforcement prevents SSRF-based credential theft on EC2 workers | security |
| S3 Object Lock (governance mode) for immutable result protection | security |
| SQS queue poisoning risk: restrict SendMessage to coordinator role | security |
| Supply chain: verify PGP signatures on STAR/SRA Toolkit downloads; pin container image digests | security |
| VPC endpoints eliminate NAT gateway costs for AWS service calls and improve security posture | security |
| Terraform state security: S3 encryption + versioning + DynamoDB locking | security |

---

## Appendix B: Quality Principles Verification

| Principle | Status | Where Addressed |
|---|---|---|
| Cost projections account for both compute and data transfer | **PASS** | Section 10: compute ($267–319), EBS ($98), cross-AZ NFS ($18), S3 PUTs ($0.07) |
| Spot instance strategies include interruption handling | **PASS** | Section 8.2: 2-min warning, SIGTERM trap, SQS message re-delivery, no checkpoint needed |
| Containerization guarantees reproducibility against HPC baselines | **PASS** | Section 12 Phase 1: compare gene counts vs HPC/ENCODE reference; version pinning in AMI; index checksums (Section 11.2) |
| Hybrid execution specifies how HPC and AWS results merge | **N/A** | This is a full AWS migration, not hybrid. If partial HPC runs exist, merge via DynamoDB status tracking — skip already-completed samples |
| Serverless recommendations justify stage compatibility | **PASS** | Section 17: Fargate rejected for STAR (insufficient RAM headroom); Lambda used only for normalization trigger (short-lived, low-resource) |
