# Merged Plan

## AWS-Based RNA-seq Pipeline for the Human Transcriptomics Atlas: Comprehensive Implementation Plan

---

## 1. Executive Summary

This plan describes the migration of a SLURM-based RNA-seq pipeline to AWS for building a Transcriptomics Atlas across 20 human tissue types. The pipeline processes ~7,250 SRA files (~17 TB compressed) through three stages: SRA download/conversion, STAR alignment with gene counting, and DESeq2 normalization. The architecture uses EC2 Spot instances (r7a.2xlarge, 8 vCPU, 64 GiB RAM) in an AutoScaling Group, coordinated via SQS with a double-queue architecture (small/large files), with an NFS-served STAR genome index, encrypted EBS local storage, DynamoDB for comprehensive metadata tracking, and S3 for results. Key optimizations include `--outSAMtype None` (eliminating BAM sorting memory pressure), Ensembl Release 111 genome index (29.5 GiB, 12x faster than Release 108), early stopping of low-quality alignments (23% STAR time savings), double-queue file routing, and S3-protocol SRA downloads via VPC endpoint (eliminating ~$765 NAT Gateway cost). Estimated cost: ~$400–500 at scale with Spot pricing.

---

## 2. Justification: Why AWS — and Why Not Alternatives

### 2.1 Why AWS over other clouds

**Data locality is the primary driver.** The NCBI SRA repository is hosted on AWS in us-east-1. Processing 17 TB of input data in the same region eliminates cross-cloud egress fees ($0.09/GB on GCP/Azure = ~$1,530 for 17 TB) and reduces download latency from hours to minutes. This alone makes AWS the rational default. [Source: critical-review]

**Serverless service comparison (evaluated in Kica et al., CCGrid 2025):**

| Service | Max RAM | Max Storage | Max Runtime | Can Run STAR? |
|---|---|---|---|---|
| AWS ECS + Fargate | 120 GB | Block (TB+) + Ephemeral (<200 GiB) | 14 days | Yes |
| AWS Lambda | 10 GB | NFS or object | 15 min | No |
| Google Cloud Run | 32 GiB | NFS or object | 1h / 7 days (preview) | Only small genomes |
| Azure Functions | 1.5 GB | NFS or object | 10 min | No |

**Critical gap in the serverless comparison:** The evaluation only tested *serverless* offerings. GCP Compute Engine and Azure VMs were not benchmarked. Both can provision instances with 64+ GiB RAM and run STAR equivalently to EC2. The AWS choice is justified primarily by **SRA data locality**, not by compute capability exclusivity. [Source: critical-review]

**Portability note:** The architecture pattern (queue-driven autoscaling workers with NFS index) is portable to GCP Compute Engine or Azure VMs should data locality shift. Document this for future reference. [Source: critical-review]

### 2.2 EC2 vs. ECS Fargate

Benchmarking from Kica et al. (CCGrid 2025) shows that processing 1,000 SRA files took 207h on Fargate vs. 138.6h on EC2 — a 49% overhead. Fargate uses older-generation CPUs with no user control over CPU model, and costs $127 vs. $96 for EC2. The Fargate experiment also had 11 out of 1,000 files fail due to insufficient memory at 48 GB RAM allocation.

**Verdict:** EC2 is the correct choice for this scale (~7,250 files). Fargate is a valid alternative for smaller incremental updates where operational simplicity outweighs cost.

---

## 3. Architecture Overview

```
                                    NFS on EC2 instance
                                    ┌──────────────┐
                                    │  STAR index   │
                                    │  (29.5 GiB)   │
                                    └──────┬───────┘
                                           │ mount (read-only)
NCBI SRA ──► Metadata ──► SQS Queues ──► EC2 Spot Workers ──► S3 (results)
(us-east-1)   Query        (double-queue)  (AutoScaling Group)
via S3 VPC    System       small + large    r7a.2xlarge × 50      DynamoDB
Endpoint                                    Encrypted EBS          (metadata)
                                            GP3                    CloudWatch
                                                                   CloudTrail
```

### 3.1 Component inventory

| Component | AWS Service | Purpose | Security |
|---|---|---|---|
| Job queue (small files) | SQS Standard | Distribute SRA IDs < 10 GiB | SSE-SQS encryption |
| Job queue (large files) | SQS Standard | Distribute SRA IDs ≥ 10 GiB | SSE-SQS encryption |
| Compute workers | EC2 Spot (r7a.2xlarge) | Run download + alignment pipeline | IMDSv2, encrypted EBS, least-privilege IAM |
| STAR index storage | NFS on EC2 (c6in.xlarge) | Serve 29.5 GiB index to all workers | Read-only export, SG-restricted |
| Local scratch | EBS GP3 (encrypted) | SRA, FASTQ intermediates | AES-256 via KMS |
| Results storage | S3 bucket | GeneCounts TSV, logs, final matrices | SSE-KMS, secure transport policy |
| Metadata & tracking | DynamoDB | Per-sample status, metrics, deduplication | Encrypted at rest (AWS-owned or CMK) |
| Monitoring | CloudWatch | CPU, memory, disk utilization, custom metrics | — |
| Audit | CloudTrail | API-level audit trail | S3 Object Lock (WORM) |
| Infrastructure | Terraform | Reproducible deployment | State in S3 with DynamoDB locking |
| Normalization | Separate EC2 (r6a.xlarge) | R/DESeq2 on aggregated counts | — |

### 3.2 Key design principles

- **Stage independence**: Each stage reads from and writes to S3, with DynamoDB tracking per-sample status. Any stage can be rerun, updated, or debugged without re-executing prior stages. [Source: maintainability]
- **Per-sample granularity**: Every SRA ID is tracked individually. Failed samples can be resubmitted without resubmitting tissue batches. [Source: maintainability]
- **Version pinning**: Container images lock exact tool versions and reference data versions; changes require explicit image rebuild and validation. [Source: maintainability]
- **Idempotent processing**: Workers check DynamoDB before processing and mark completion atomically, preventing duplicate work. [Source: maintainability]
- **Defense-in-depth encryption**: All data encrypted at rest and in transit, even for publicly-derived data. [Source: security]

---

## 4. Resource Management and Instance Sizing

### 4.1 Memory budget analysis for r7a.2xlarge (64 GiB RAM)

The r7a.2xlarge was benchmarked as the fastest and cheapest instance type for STAR alignment (Kica et al., ICCS 2025):

| Instance | vCPU | Cores | RAM (GiB) | Total STAR time (50 files) | Total cost |
|---|---|---|---|---|---|
| r6a.2xlarge | 8 | 4 | 64 | 8.00h | $3.63 |
| r6i.2xlarge | 8 | 4 | 64 | 8.04h | $4.05 |
| **r7a.2xlarge** | **8** | **8** | **64** | **5.48h** | **$3.33** |
| r7i.2xlarge | 8 | 4 | 64 | 7.66h | $4.05 |

**Memory budget with `--outSAMtype None`** (recommended configuration): [Source: critical-review]

| Component | Typical | Worst-case | Notes |
|---|---|---|---|
| STAR genome index (Release 111) | 29.5 GiB | 29.5 GiB | Fixed; loaded into shared memory |
| STAR alignment working memory | 2–4 GiB | 6 GiB | Depends on read count and splice complexity |
| OS + SRA Toolkit | 1–2 GiB | 3 GiB | fasterq-dump memory + OS overhead |
| **Total** | **33–35.5 GiB** | **~38.5 GiB** | ~25 GiB headroom |

**Memory budget with `--outSAMtype BAM SortedByCoordinate`** (alternative configuration):

| Component | Typical | Worst-case | Notes |
|---|---|---|---|
| STAR genome index (Release 111) | 29.5 GiB | 29.5 GiB | Fixed; loaded into shared memory |
| STAR alignment working memory | 2–4 GiB | 6 GiB | Depends on read count and splice complexity |
| BAM sorting buffers | 1–2 GiB | 20.5 GiB | Outlier files with very high read counts |
| OS + SRA Toolkit | 1–2 GiB | 3 GiB | fasterq-dump memory + OS overhead |
| **Total** | **34–37.5 GiB** | **~59 GiB** | Only ~5 GiB headroom at worst case |

**Middle-ground option:** `--outSAMtype BAM Unsorted` eliminates the 20.5 GiB sorting buffer while still producing a BAM file, dropping worst-case to ~38.5 GiB. Use this if BAM files are needed but sorted BAM is not. [Source: critical-review]

**Rationale for `--outSAMtype None`:** The pipeline only needs `ReadsPerGene.out.tab` (GeneCounts), not BAM files. Using `--outSAMtype None` eliminates the BAM sorting buffer (up to 20.5 GiB), reducing worst-case memory from 59 GiB to 38.5 GiB. This eliminates the 1% OOM failure rate observed in the large-scale experiment, where all OOM events occurred during BAM sorting. [Source: critical-review]

**Trade-off acknowledged:** If BAM files are ever needed (e.g., for IGV visualization, variant calling), the pipeline can be reconfigured to `--outSAMtype BAM SortedByCoordinate` with `--limitBAMsortRAM 20000000000`. This reintroduces the 1% OOM risk and requires the r7a.4xlarge fallback path. [Source: critical-review]

### 4.2 Why not smaller or larger instances?

- **Smaller (r7a.xlarge, 32 GiB)**: Insufficient — the 29.5 GiB index alone leaves only ~2.5 GiB for everything else. [Source: performance]
- **Larger (r7a.4xlarge, 128 GiB)**: STAR scalability drops above 8 threads (84% efficiency at 16 threads). Double the cost for diminishing returns. Only justified for the ~1% OOM outliers when BAM output is enabled. [Source: performance]

### 4.3 Storage sizing — Double-queue EBS optimization

Each worker needs local scratch storage. The double-queue architecture optimizes EBS allocation: [Source: performance]

| Queue | SRA file size | EBS size | Workers | Rationale |
|---|---|---|---|---|
| **small-files** | < 10 GiB | 200 GiB | 45 | 97% of files; max FASTQ expansion: 10 × 17 = 170 GiB |
| **large-files** | ≥ 10 GiB | 550 GiB | 5 | 3% of files; max expansion: 30 × 17 ≈ 510 GiB |

**EBS configuration:** GP3, 500 MiB/s throughput, 3000 IOPS, **encrypted** (`encrypted = true` in launch template with KMS key). [Source: security]

**Cost savings:** Reducing EBS from 550 GiB to 200 GiB for 45 of 50 workers saves ~40% on EBS costs. [Source: performance]

**fasterq-dump temporary space analysis:** [Source: critical-review]
- fasterq-dump requires temporary space roughly equal to the output FASTQ size during sorting
- For a 30 GiB SRA file producing ~225 GiB FASTQ (7.5x average expansion): 30 GiB SRA + 225 GiB FASTQ + 225 GiB temp = **480 GiB peak**
- The 550 GiB large-file EBS accommodates this with ~70 GiB headroom
- For the small-file queue (< 10 GiB SRA): 10 GiB SRA + 75 GiB FASTQ + 75 GiB temp = **160 GiB peak** — well within the 200 GiB allocation
- Outlier files (17x expansion from a 10 GiB file = 170 GiB) would need careful routing; the controller should route files > 8 GiB to the large-file queue for safety margin

### 4.4 Thread allocation

STAR scalability analysis (Kica et al., ICCS 2025) shows efficiency drops significantly above 8 threads on SMT-enabled instances. The r7a.2xlarge has 8 physical AMD EPYC 9R14 cores without SMT, making it the ideal match: all 8 threads used by STAR with ~90% efficiency. [Source: critical-review]

---

## 5. Pipeline Orchestration

### 5.1 Orchestration approach: SQS-driven polling

**Chosen approach: SQS-driven polling with DynamoDB tracking.**

| Approach | Fault tolerance | Resumability | Complexity | Fit |
|---|---|---|---|---|
| **Custom SQS polling** (chosen) | Built-in (visibility timeout, DLQ) | Natural (messages stay in queue) | Low | Excellent — embarrassingly parallel |
| Nextflow | Retry policies, error handlers | Checkpoint/resume | Medium | Good, but overhead for simple DAG |
| AWS Batch | Job dependencies, retries | Array jobs | Medium | Good alternative |
| AWS Step Functions | Built-in state management | Full state persistence | Medium-High | Over-engineered |

**Justification:** This pipeline is embarrassingly parallel — each sample is fully independent through stages 1–2. SQS provides automatic retry via visibility timeout, dead-letter queue for permanently failed samples, no head node or orchestration server, and self-scaling workers. [Source: critical-review]

**Trade-off acknowledged:** This architecture lacks the workflow provenance, parameter versioning, and reproducibility features of Nextflow/Cromwell. For a one-time atlas build, SQS is pragmatically correct. For a recurring service, migrate to Nextflow with AWS Batch. [Source: critical-review]

### 5.2 Double-queue architecture [Source: performance]

Two SQS queues partition the workload by file size:

| Queue | SRA file size | Worker count | EBS size | Visibility timeout | Max receives |
|---|---|---|---|---|---|
| **small-files** | < 10 GiB | 45 | 200 GiB | 30 min | 3 |
| **large-files** | ≥ 10 GiB | 5 | 550 GiB | 120 min | 3 |

**Rationale:**
1. **Reduced tail latency**: Large files (60+ min processing) are isolated from small files (~8 min), preventing queue starvation.
2. **EBS optimization**: 97% of files can use 200 GiB EBS instead of 550 GiB, saving ~40% on storage costs.
3. **Spot interruption resilience**: Small files complete faster, reducing exposure to Spot interruptions.

**Queue population**: A Python controller script queries DynamoDB for unprocessed SRA IDs, routes by compressed file size (threshold: 10 GiB), and sends large-file messages in descending size order (largest first) to minimize tail latency. [Source: performance]

### 5.3 Python controller script [Source: maintainability]

```
┌──────────────────────────────────────────────────────┐
│                  Python Controller                    │
│                                                       │
│  1. Query NCBI SRA metadata → select SRA IDs          │
│  2. Populate SQS queues (small-files + large-files)   │
│  3. Launch AutoScaling Groups                         │
│  4. Monitor DynamoDB for completions                  │
│  5. Trigger Stage 3 normalization per tissue          │
│  6. Collect results, generate summary report          │
└──────────────────────────────────────────────────────┘
```

### 5.4 Worker lifecycle

Each EC2 Spot worker executes this loop after initialization:

```
1. Mount NFS share containing STAR index (read-only)
2. Load STAR index into shared memory (STAR --genomeLoad LoadAndExit)
   └── Takes ~8.3 minutes for 29.5 GiB index from NFS
3. Loop:
   a. Poll assigned SQS queue for next SRA ID (long-poll, 20s timeout)
   b. If no message after 5 consecutive empty polls → self-terminate
   c. Check DynamoDB for sample status (skip if already COMPLETED)
   d. Download SRA file (prefetch via S3 protocol)
   e. Checkpoint: record "downloaded" in DynamoDB
   f. Convert to FASTQ (fasterq-dump)
   g. Delete SRA file from EBS
   h. Run STAR alignment with early stopping monitor
   i. Upload GeneCounts + logs to S3
   j. Write completion metadata to DynamoDB
   k. Delete SQS message (acknowledge completion)
   l. Clean up local EBS (delete FASTQ files)
4. Unload genome from shared memory (STAR --genomeLoad Remove)
```

### 5.5 AutoScaling Group configuration

Two ASGs, one per queue: [Source: performance]

**Small-files ASG:**
```
Min: 0, Desired: 45, Max: 55
Instance: r7a.2xlarge (primary), r6a.2xlarge (fallback)
Allocation strategy: capacity-optimized
EBS: 200 GiB GP3, encrypted
```

**Large-files ASG:**
```
Min: 0, Desired: 5, Max: 10
Instance: r7a.2xlarge (primary), r6a.2xlarge (fallback)
Allocation strategy: capacity-optimized
EBS: 550 GiB GP3, encrypted
```

Mixed instances policy with r7a.2xlarge as primary and r6a.2xlarge / r7i.2xlarge as fallbacks to improve Spot availability (r7a had some unavailability at experiment start per Kica et al. Fig. 9). [Source: maintainability]

---

## 6. Detailed Per-Stage Design

### 6.1 Stage 1: Download and Convert (prefetch + fasterq-dump)

**Container image**: `star-pipeline/stage1-download:v1.0.0` [Source: maintainability]
- Base: Amazon Linux 2023
- Tools: SRA Toolkit 3.1.1 (pinned), pigz

**SRA download via S3 protocol (critical cost optimization):** [Source: security]

Configure SRA Toolkit to download from `s3://sra-pub-run-src/` via the S3 VPC Gateway Endpoint instead of HTTPS through the NAT Gateway. This eliminates ~$765 in NAT Gateway data transfer charges for 17 TB of downloads.

```bash
# Configure SRA Toolkit to use S3 source
vdb-config --set /repository/remote/main/CGI/resolver-cgi=https://trace.ncbi.nlm.nih.gov/Traces/names/names.fcgi
# Ensure prefetch uses the S3 data source
prefetch --type sra --max-size 35G "$SRA_ID"
```

**Checkpointing between prefetch and fasterq-dump:** [Source: critical-review]

```bash
# Phase 1: Download with checkpointing
prefetch --type sra --max-size 35G --output-directory /scratch/sra/ ${SRA_ID}
if [ $? -ne 0 ]; then
    log_failure "prefetch" ${SRA_ID}
    exit 1  # Message returns to queue via visibility timeout
fi

# Checkpoint: record successful download in DynamoDB
aws dynamodb put-item --table-name pipeline-status \
    --item '{"sra_id":{"S":"'${SRA_ID}'"},"stage":{"S":"downloaded"},"timestamp":{"N":"'$(date +%s)'"}}'

# Phase 2: Convert to FASTQ
fasterq-dump --split-files --threads 4 --temp /scratch/tmp/ \
    --outdir /scratch/fastq/ /scratch/sra/${SRA_ID}/${SRA_ID}.sra
if [ $? -ne 0 ]; then
    log_failure "fasterq-dump" ${SRA_ID}
    # SRA file is kept; on retry, skip prefetch if DynamoDB shows "downloaded"
    exit 1
fi

# Delete SRA file to reclaim space
rm -rf /scratch/sra/${SRA_ID}/
```

**On retry:** The worker checks DynamoDB before prefetch. If the SRA ID is marked "downloaded" and the `.sra` file exists on disk (same worker), it skips directly to fasterq-dump. [Source: critical-review]

**Disk space check:** Before `fasterq-dump`, verify available EBS space is at least 8× the SRA file size. If insufficient, skip and log. [Source: security]

**Download failure handling:**
- Network timeout: Retry up to 3 times with exponential backoff
- File corruption: Validate SRA file with `vdb-validate` before conversion
- SRA file not found: Mark as invalid in DynamoDB, skip (no retry)

**SRA Toolkit credential handling:** [Source: security]
- `prefetch` accesses public SRA data without authentication — no NCBI API tokens required for open-access data
- If NCBI API keys are used (to increase rate limits for large-scale downloads), store them in AWS Secrets Manager and retrieve at instance boot via the worker IAM role (add `secretsmanager:GetSecretValue` for the specific secret ARN)
- The SRA Toolkit cache directory (`~/.ncbi/`) resides on the encrypted EBS volume

### 6.2 Stage 2: STAR Alignment with Early Stopping

**Container image**: `star-pipeline/stage2-alignment:v1.0.0` [Source: maintainability]
- Base: Amazon Linux 2023
- Tools: STAR 2.7.10b (pinned)

**Core alignment command:**
```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --genomeLoad LoadAndKeep \
     --readFilesIn /scratch/fastq/${SRA_ID}_1.fastq /scratch/fastq/${SRA_ID}_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix /scratch/star_output/STAR_${SRA_ID}
```

**Rationale for `--outSAMtype None`:** Only GeneCounts (`ReadsPerGene.out.tab`) is needed for the atlas. Eliminating BAM output removes the 20.5 GiB BAM sorting buffer, reduces worst-case memory from 59 GiB to 38.5 GiB, eliminates the 1% OOM failure rate, and reduces EBS I/O. [Source: critical-review]

**Early stopping implementation:** [Source: critical-review]

```bash
# Background monitor
while true; do
    sleep 30
    if [ -f /scratch/star_output/STAR_${SRA_ID}Log.progress.out ]; then
        MAPPED=$(tail -1 Log.progress.out | awk '{print $8}')
        PROCESSED=$(tail -1 Log.progress.out | awk '{print $2}')
        TOTAL_READS=$(get_total_reads ${SRA_ID})

        PERCENT_DONE=$(echo "$PROCESSED / $TOTAL_READS * 100" | bc -l)

        if (( $(echo "$PERCENT_DONE > 10" | bc -l) )) && \
           (( $(echo "$MAPPED < $MAPPING_THRESHOLD" | bc -l) )); then
            kill $(pgrep -f "STAR.*${SRA_ID}")
            log_early_stop ${SRA_ID} ${MAPPED}
            break
        fi
    fi
done &
MONITOR_PID=$!
```

**Tissue-specific early stopping thresholds:** [Source: critical-review]

```json
{
  "default": {"early_stop_threshold": 30, "min_final_mapping_rate": 50},
  "lymphocytes": {"early_stop_threshold": 15, "min_final_mapping_rate": 40},
  "lymphoid tissue": {"early_stop_threshold": 15, "min_final_mapping_rate": 40}
}
```

**Rationale:** Mapping rates vary from 57% to 87% across tissues. The 30% threshold is a global floor, but immunological libraries (TCR repertoire sequencing) may have legitimately low mapping rates against the standard genome. [Source: critical-review]

**Early stopping impact:**
- **23% reduction** in total STAR execution time (validated on 7,216 files)
- 38 early terminations per 1,000 files, all confirmed as non-mRNA data
- Early-stopped samples are **not retried** — the quality issue is inherent to the data [Source: performance]

**Strandedness handling:** Record all four columns of `ReadsPerGene.out.tab`. Select the appropriate strand column during normalization based on the `strandedness` field in DynamoDB. [Source: critical-review, maintainability]

| Strandedness | STAR column |
|---|---|
| `unstranded` | Column 2 |
| `forward` | Column 3 |
| `reverse` | Column 4 |

### 6.3 Stage 3: DESeq2 Normalization

**Container image**: `star-pipeline/stage3-deseq2:v1.0.0` [Source: maintainability]
- Base: rocker/r-ver:4.3.2
- R packages: DESeq2 (pinned via renv lockfile), dplyr, aws.s3

Normalization runs **after** all per-sample alignments complete for a given tissue type. This is a batch operation, not per-sample.

**R script** (adapted from `DESeq2/salmon_deseq_tximport_export_atlas.R`): [Source: maintainability]
```r
library(DESeq2)

tissue <- commandArgs(trailingOnly = TRUE)[1]

# Read count files from S3 (downloaded locally)
count_files <- list.files(
  file.path("counts", tissue),
  pattern = "ReadsPerGene.out.tab",
  recursive = TRUE, full.names = TRUE
)

# Build count matrix from STAR GeneCounts (column based on strandedness config)
count_matrix <- build_count_matrix(count_files, strandedness = tissue_config$strandedness)

# Filter samples with low overall counts
col_sums <- colSums(count_matrix)
keep <- col_sums > quantile(col_sums, 0.05)  # Remove bottom 5%
count_matrix <- count_matrix[, keep]

# Create DESeq2 dataset
sample_info <- data.frame(
  condition = rep("baseline", ncol(count_matrix)),
  row.names = colnames(count_matrix)
)
dds <- DESeqDataSetFromMatrix(
  countData = count_matrix,
  colData = sample_info,
  design = ~ 1
)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(
  normalized_counts,
  file = paste0(tissue, "_normalized_counts.tsv"),
  sep = "\t", quote = FALSE, col.names = NA
)
```

**Key difference from original R script:** The original uses `tximport` with Salmon `quant.sf` files. Since this pipeline uses STAR `--quantMode GeneCounts`, we import `ReadsPerGene.out.tab` directly. [Source: maintainability]

**Compute**: Single r6a.xlarge (4 vCPU, 32 GiB RAM). DESeq2 normalization for 100–200 samples × ~60,000 genes requires ~4–8 GB RAM and completes in minutes. [Source: critical-review]

**Trigger**: A Lambda function or the Python controller queries DynamoDB to check if a tissue has reached its target of 100–200 successfully aligned samples. [Source: maintainability]

---

## 7. STAR Index Distribution

### 7.1 NFS approach (recommended)

**Setup:** A single c6in.xlarge instance (4 vCPU, 8 GiB RAM, up to 30 Gbps network) runs an NFS server hosting the 29.5 GiB STAR index on an encrypted GP3 EBS volume. [Source: security]

**NFS export configuration:** [Source: security]
```
/mnt/star-index  10.0.0.0/16(ro,sync,no_subtree_check,root_squash)
```

- **Read-only export** (`ro`): Workers cannot modify the index.
- **VPC-restricted**: NFS security group allows inbound port 2049 only from the worker security group ID.
- **`root_squash`**: Prevents root on workers from having root access to the NFS share.

**Worker initialization:** Each EC2 worker mounts the NFS share at boot and runs `STAR --genomeLoad LoadAndExit`. Loading takes ~8.3 minutes for 50 concurrent workers. [Source: critical-review]

**Cost:** NFS instance at $0.36/hr for ~24 hours = ~$8. Cross-AZ transfer: 50 × 29.5 GiB × $0.01/GB = $14.75. **Total: ~$23.** [Source: performance]

**Resilience:** The NFS server is only critical during initialization (~14 min). After index is loaded to RAM, NFS failure doesn't impact running alignments. Mitigation: launch NFS before ASG, health-check mount during init, retry 3x before worker self-terminates. [Source: performance]

### 7.2 Alternatives considered

| Method | Pros | Cons | Est. cost (50 workers) |
|---|---|---|---|
| **NFS on EC2** (chosen) | Simple, validated | Cross-AZ transfer, SPOF during init | ~$23 |
| **EFS** | Managed, multi-AZ | Higher latency, $0.30/GB/month | ~$35–50 |
| **Pre-baked AMI** | Zero network transfer | Slow boot (29.5 GiB AMI), rebuild on index change | ~$5 |
| **S3 Express One-Zone** | Low latency, no cross-AZ | Requires local copy, newer service | ~$15 |

**Recommendation:** NFS for current scale. Evaluate S3 Express One-Zone for 100+ workers. [Source: performance]

---

## 8. Data Encryption and Protection [Source: security]

### 8.1 Encryption in Transit

| Data path | Encryption | Details |
|---|---|---|
| SRA download (NCBI → EC2) | HTTPS/TLS 1.2+ or S3 VPC Endpoint | `prefetch` uses HTTPS by default; S3 protocol via VPC endpoint is encrypted |
| EC2 worker → S3 results | HTTPS/TLS 1.2+ | Enforce via S3 bucket policy denying non-secure transport |
| EC2 worker → DynamoDB | HTTPS/TLS 1.2+ | DynamoDB API always over HTTPS |
| EC2 worker → NFS (STAR index) | Unencrypted (VPC-internal) | Low confidentiality risk — public reference genome. For defense-in-depth, migrate to EFS with encryption in transit. |
| EC2 worker → SQS | HTTPS/TLS 1.2+ | Via VPC endpoint |

### 8.2 Encryption at Rest

| Storage | Encryption | Details |
|---|---|---|
| Worker EBS (200/550 GiB) | AES-256 via KMS | `encrypted = true` in launch template. No performance penalty (hardware-accelerated). |
| S3 results bucket | SSE-KMS | Dedicated KMS key for audit trail. Enforce with bucket policy. |
| DynamoDB table | AWS-owned keys (default) | Upgrade to CMK for full audit trail if needed. |
| NFS server EBS | AES-256 via KMS | Defense-in-depth for public reference data. |
| SQS queue messages | SSE-SQS | Prevents metadata leakage. |

### 8.3 Spot Instance Termination and Residual Data

When a Spot instance is reclaimed: [Source: security]
1. **Interruption handler** (systemd service polling metadata endpoint every 5s) kills running processes
2. **`DeleteOnTermination = true`** in launch template ensures EBS volume is destroyed
3. **Encrypted EBS** ensures residual data blocks are cryptographically inaccessible without KMS key
4. **Lambda sweep**: Daily scan for orphaned EBS volumes (state=available, project tag) as safety net

**Quantified risk:** 138 Spot interruptions observed in large-scale experiment. With encrypted EBS and `DeleteOnTermination`, residual data risk is mitigated. Without encryption, 138 volumes could retain unencrypted FASTQ data — this is why encryption is mandatory. [Source: security]

---

## 9. IAM and Access Control [Source: security]

### 9.1 IAM Role Architecture (Principle of Least Privilege)

**EC2 Worker Instance Profile — `PipelineWorkerRole`:**

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "SQSConsumeMessages",
      "Effect": "Allow",
      "Action": ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes", "sqs:ChangeMessageVisibility"],
      "Resource": ["arn:aws:sqs:us-east-1:ACCOUNT:star-pipeline-small", "arn:aws:sqs:us-east-1:ACCOUNT:star-pipeline-large"]
    },
    {
      "Sid": "S3UploadResults",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:PutObjectTagging"],
      "Resource": "arn:aws:s3:::transcriptomics-results-ACCOUNT/*"
    },
    {
      "Sid": "DynamoDBWriteMetadata",
      "Effect": "Allow",
      "Action": ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:ACCOUNT:table/transcriptomics-metadata"
    },
    {
      "Sid": "CloudWatchPublishMetrics",
      "Effect": "Allow",
      "Action": ["cloudwatch:PutMetricData", "logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "*"
    },
    {
      "Sid": "KMSDecryptForEBS",
      "Effect": "Allow",
      "Action": ["kms:Decrypt", "kms:GenerateDataKey"],
      "Resource": "arn:aws:kms:us-east-1:ACCOUNT:key/EBS-KEY-ID"
    }
  ]
}
```

**Key design decisions:** [Source: security]
- Workers **cannot read** from S3 results bucket — only upload. Prevents exfiltration.
- Workers **cannot send** to SQS — only receive and delete. Prevents queue poisoning.
- Workers **cannot scan/query** DynamoDB — only PutItem, UpdateItem, GetItem.
- **No broad wildcard permissions**.
- **IMDSv2 enforced**: `HttpTokens: required` in launch template, preventing SSRF-based credential theft.

### 9.2 NFS Server Role

Minimal: only CloudWatch log publishing and EBS access. No S3, SQS, or DynamoDB permissions. Security group: NFS (TCP/UDP 2049) only from worker SG. [Source: security]

### 9.3 VPC and Network Security [Source: security]

- **Private subnets**: All EC2 workers and NFS server — no public IPs
- **NAT Gateway**: For AWS API endpoints (minimized by VPC endpoints)
- **VPC Endpoints (Gateway)**: S3 and DynamoDB — free, traffic stays in AWS network
- **VPC Endpoints (Interface)**: SQS, CloudWatch Logs, KMS — private connectivity
- **Security groups**: Workers allow no inbound connections. NFS server allows TCP 2049 from worker SG only.

---

## 10. DynamoDB Schema and Metadata Tracking [Source: maintainability]

### 10.1 Table design

**Table**: `transcriptomics_atlas_samples`

| Attribute | Type | Description |
|---|---|---|
| `sra_id` (PK) | String | SRA accession (e.g., SRR13696760) |
| `tissue` | String | Tissue type |
| `sra_size_bytes` | Number | Compressed SRA file size |
| `stage1_status` | String | `PENDING` / `IN_PROGRESS` / `DOWNLOADED` / `COMPLETED` / `FAILED` |
| `stage1_timestamp` | String | ISO 8601 completion time |
| `stage1_worker_id` | String | EC2 instance ID |
| `stage1_duration_s` | Number | Processing time |
| `stage1_tool_version` | String | SRA Toolkit version |
| `fastq_s3_path` | String | S3 path (if FASTQ persistence enabled) |
| `stage2_status` | String | `PENDING` / `IN_PROGRESS` / `COMPLETED` / `EARLY_STOPPED` / `FAILED_OOM` / `SPOT_INTERRUPTED` |
| `stage2_timestamp` | String | ISO 8601 |
| `stage2_worker_id` | String | EC2 instance ID |
| `stage2_duration_s` | Number | STAR alignment time |
| `mapping_rate` | Number | Final uniquely mapped read percentage |
| `uniquely_mapped_reads` | Number | From Log.final.out |
| `star_version` | String | STAR version used |
| `index_version` | String | Ensembl release + STAR index version |
| `counts_s3_path` | String | S3 path to ReadsPerGene.out.tab |
| `stage3_status` | String | `PENDING` / `COMPLETED` / `EXCLUDED` |
| `quality_flag` | String | `GOOD` / `LOW_MAPPING` / `EARLY_STOPPED` / `ERROR` |
| `mapping_threshold` | Number | Per-sample override (optional) |
| `strandedness` | String | Per-sample override (optional) |
| `error_message` | String | Error details |
| `retry_count` | Number | Processing attempts |

**Global Secondary Indexes:** [Source: maintainability]
- `tissue-stage2_status-index`: PK=tissue, SK=stage2_status — efficient tissue-level queries for Stage 3 triggering
- `quality_flag-index`: PK=quality_flag — quality audits

### 10.2 Idempotent reprocessing [Source: maintainability]

Workers use DynamoDB conditional writes to prevent duplicate processing:

```python
dynamodb.update_item(
    Key={'sra_id': sra_id},
    UpdateExpression='SET stage2_status = :in_progress, stage2_worker_id = :worker',
    ConditionExpression='stage2_status <> :in_progress AND stage2_status <> :completed',
    ExpressionAttributeValues={
        ':in_progress': 'IN_PROGRESS',
        ':completed': 'COMPLETED',
        ':worker': instance_id
    }
)
```

### 10.3 Per-sample parameter overrides [Source: maintainability]

A `tissue_config.json` defines per-tissue defaults:
```json
{
  "liver tissues": {
    "mapping_threshold": 30,
    "strandedness": "unstranded",
    "target_samples": 150
  },
  "lymphocytes": {
    "mapping_threshold": 40,
    "strandedness": "reverse",
    "target_samples": 200,
    "early_stop_threshold": 15
  }
}
```

### 10.4 Reprocessing individual samples [Source: maintainability]

```bash
python controller.py reprocess --sra-id SRR13696760 --stage 2
python controller.py reprocess --tissue "liver tissues" --status FAILED --stage 2
```

---

## 11. Quality Filtering

### 11.1 Multi-stage filtering strategy

| Gate | Stage | Criterion | Action |
|---|---|---|---|
| Metadata pre-filter | Before Stage 1 | Human, Illumina, paired-end, 200 MB–30 GB | Exclude from input |
| Single-cell exclusion | Before Stage 1 | Exclude 10x Chromium etc. via SRA metadata | Exclude from input |
| Download validation | Stage 1 | `fasterq-dump` exit ≠ 0 | Mark FAILED |
| Disk space check | Stage 1 | Available EBS < 8× SRA size | Skip, log | [Source: security]
| Early stopping | Stage 2 | Mapping rate < threshold after 10% reads | Kill STAR, mark EARLY_STOPPED |
| Final mapping rate | Stage 2 | Mapping rate < tissue-specific threshold | Mark LOW_QUALITY |
| Uniquely mapped reads | Stage 2 | < 1 million | Exclude (insufficient coverage) | [Source: security]
| Multi-mapping rate | Stage 2 | > 60% | Flag for review (contamination) | [Source: security]
| Gene count validation | Stage 3 | Zero counts across all genes | Exclude from normalization |
| Count-level QC | Stage 3 | Total counts < 5th percentile for tissue | Exclude | [Source: performance]
| Per-tissue sample count | Stage 3 | < 100 good samples | Flag for manual review |
| PCA outlier detection | Stage 3 | > 3 SD from tissue mean | Exclude | [Source: critical-review]

### 11.2 Expected attrition

Based on the large-scale experiment (Kica et al., ICCS 2025):
- Input: ~7,250 SRA files (400 per tissue × 20 tissues)
- ~3.8% early-stopped (low mapping rate)
- ~0% OOM (with `--outSAMtype None`; ~1% if BAM output enabled)
- ~10–15% final mapping rate below threshold
- Expected yield: 100–200 good samples per tissue

---

## 12. Data Flow and Storage Lifecycle

### 12.1 Per-sample data flow

```
SRA (NCBI S3, us-east-1)                    S3 (results bucket, SSE-KMS)
    │ via S3 VPC Endpoint                        ▲
    ▼ prefetch                                   │ upload
┌──────────────── EBS (encrypted, 200/550 GiB) ────────────────┐
│                                                                │
│  /scratch/sra/SRR123.sra          (200 MB – 30 GB)           │
│       │ checkpoint to DynamoDB                                 │
│       ▼ fasterq-dump                                          │
│  /scratch/fastq/SRR123_1.fastq    (1.5 GB – 510 GB)         │
│  /scratch/fastq/SRR123_2.fastq                                │
│       │          ↑ delete SRA after conversion                 │
│       ▼ STAR (--outSAMtype None)                              │
│  /scratch/star/STAR_SRR123ReadsPerGene.out.tab (< 5 MB)      │
│  /scratch/star/STAR_SRR123Log.final.out        (< 1 MB)      │
│       │          ↑ delete FASTQ after alignment                │
│       ▼ upload to S3                                          │
│                  ↑ delete star output after upload             │
└────────────────────────────────────────────────────────────────┘
```

### 12.2 S3 bucket structure

```
s3://transcriptomics-atlas/
├── gene_counts/
│   ├── adipose_tissue/
│   │   ├── SRR123_ReadsPerGene.out.tab
│   │   └── ...
│   └── {tissue_name}/
├── logs/
│   ├── SRR123_Log.final.out
│   └── ...
├── normalized/
│   ├── adipose_tissue_normalized_counts.tsv
│   └── ...
├── reference/
│   └── star_index_r111/  (backup copy)
└── metadata/
    └── processing_summary.json
```

### 12.3 S3 lifecycle policies [Source: security]

```json
{
  "Rules": [
    {
      "ID": "TransitionToGlacier",
      "Status": "Enabled",
      "Filter": {"Prefix": "gene_counts/"},
      "Transitions": [{"Days": 90, "StorageClass": "GLACIER"}]
    },
    {
      "ID": "DeleteOldLogs",
      "Status": "Enabled",
      "Filter": {"Prefix": "logs/"},
      "Expiration": {"Days": 365}
    }
  ]
}
```

### 12.4 FASTQ persistence trade-off

FASTQ files are **not** persisted to S3 in production. Rationale: [Source: maintainability]
- ~7,250 samples × ~18 GiB average FASTQ = ~130 TB of FASTQ data
- S3 Standard storage: ~$3,000/month — unjustifiable for data that can be regenerated from SRA
- If Stage 2 fails and needs retry, Stage 1 re-downloads the SRA file (~5 minutes median) — acceptable since failures are rare (~1%)

**Optional debug mode:** For development or troubleshooting, enable FASTQ upload to S3 with a 30-day lifecycle policy by setting `PERSIST_FASTQ=true` in the worker environment. This allows re-running Stage 2 without Stage 1. [Source: maintainability]

---

## 13. Error Handling

### 13.1 Error taxonomy and response

| Error type | Detection | Response | Retry? |
|---|---|---|---|
| prefetch network timeout | Non-zero exit code | Retry 3× with exponential backoff | Yes (same worker) |
| prefetch file not found | Exit code + log | Mark invalid in DynamoDB, skip | No |
| fasterq-dump disk full | Exit code 1, disk check | Requeue to large-file queue | Yes (different worker) |
| fasterq-dump corrupt SRA | Non-zero exit, validation | Re-download (clear checkpoint) | Yes (once) |
| STAR OOM | Exit code 137 (SIGKILL) | Requeue to r7a.4xlarge (128 GiB) | Yes (larger instance) |
| STAR early stop (low mapping) | Monitor kills STAR | Record metrics, mark as filtered | **No** — data quality issue |
| STAR low final mapping rate | Post-alignment check | Exclude from normalization | No |
| Spot interruption | 2-min warning signal | Abandon sample; message returns to SQS | Yes (automatic) |
| S3 upload failure | AWS SDK error | Retry 3× | Yes |
| NFS mount failure | Mount returns error | Retry mount 3×, then self-terminate | Yes (new instance) |

### 13.2 Spot interruption handling [Source: security, performance]

1. Background process polls EC2 metadata endpoint every 5 seconds for interruption notices
2. On notice: kill running STAR/fasterq-dump, do NOT delete SQS message, write `SPOT_INTERRUPTED` to DynamoDB
3. Attempt to wipe intermediate files (`rm -f`) within 2-minute window
4. ASG automatically requests replacement instance
5. **Impact:** 138 interruptions across 7,216 files = 2.9% runtime waste. Acceptable given 50–60% Spot discount.

### 13.3 Dead-letter queue

Messages failing 3 times move to DLQ. After main run:
- OOM failures → reprocess on r7a.4xlarge
- Persistent download failures → exclude
- Unexpected errors → debug

### 13.4 Idempotency

Workers check DynamoDB before processing. If sample already `COMPLETED`, message is deleted without reprocessing. Conditional writes prevent two workers from processing the same sample. [Source: maintainability]

---

## 14. Version Pinning and Reproducibility [Source: maintainability]

### 14.1 Container image versioning

| Image | Current tag | Key pinned versions |
|---|---|---|
| `stage1-download` | `v1.0.0` | SRA Toolkit 3.1.1 |
| `stage2-alignment` | `v1.0.0` | STAR 2.7.10b |
| `stage3-deseq2` | `v1.0.0` | R 4.3.2, DESeq2 1.42.0 (renv lockfile) |

Images stored in Amazon ECR with explicit version pins in Dockerfiles.

### 14.2 STAR version upgrade process (2.7.10b → 2.8.x) [Source: maintainability]

1. Build new image `stage2-alignment:v2.0.0` with the new STAR version
2. Regenerate STAR index — STAR index format may change between major versions. Build a new index from the same reference genome and GTF annotation using the new STAR version. **Store alongside (not replacing) the existing index** in a versioned NFS directory (e.g., `/mnt/nfs/star_index_r111_star28/`). [Source: maintainability]
3. Validation run: Process 50 samples per tissue (1,000 total) with the new image and compare:
   - Gene count correlation (Pearson r ≥ 0.99 expected for minor version changes)
   - Mapping rate distribution (should not shift more than ±2%)
   - Number of detected genes per sample
4. **Parallel deployment**: Run new version alongside old version for a subset of samples. Both versions' results are stored with their `star_version` and `index_version` in DynamoDB. [Source: maintainability]
5. Cutover: Once validated, update ASG launch template to use new image and NFS path
6. Documentation: Record version change, validation results, and any gene count differences in a changelog

### 14.3 Ensembl annotation upgrade (Release 111 → 112+) [Source: maintainability]

1. Download new annotation
2. Build new STAR index, measure size (may affect instance sizing)
3. Validate: align 50 samples with old and new, compare gene sets
4. Deploy new NFS index in versioned directory (`/mnt/nfs/star_index_r112/`)
5. Workers record `index_version` in DynamoDB for provenance

### 14.4 Numerical reproducibility [Source: critical-review]

Using a single instance type (r7a.2xlarge → always AMD EPYC 9R14) ensures architectural consistency. GeneCounts are integer-based and stable across runs. This eliminates the reproducibility risk of Fargate's mixed CPU pool.

**Reproducibility metadata per run:**
- STAR version, Genome index version, GTF annotation version
- Instance type, SRA Toolkit version, R version, DESeq2 version
- Per-sample: SRA ID, file size, read count, mapping rate, GeneCounts checksum

---

## 15. Regulatory and Ethical Considerations [Source: security]

### 15.1 HIPAA Applicability

SRA open-access data is publicly available and de-identified — not PHI under HIPAA. However, combination of tissue type + disease state + sequencing data could theoretically re-identify individuals in rare-disease cohorts. The pipeline processes data in aggregate; individual BAM files are deleted after gene counting.

### 15.2 IRB Considerations

No IRB approval typically required for secondary analysis of public SRA data. Verify with institutional compliance office. Pipeline targets only open-access data; any dbGaP controlled-access accessions must be excluded.

### 15.3 Data Minimization

- Intermediate FASTQ/BAM deleted immediately after gene counting
- Only GeneCounts (aggregated, non-identifiable) and quality logs retained long-term
- S3 lifecycle policies enforce retention limits

---

## 16. Audit Trail and Monitoring [Source: security]

### 16.1 CloudTrail

- Management events + S3 data events (PutObject) + DynamoDB data events
- Logs delivered to separate S3 bucket with SSE-KMS + S3 Object Lock (WORM)
- CloudTrail Lake for SQL-based querying

### 16.2 CloudWatch Metrics and Alarms

| Metric/alarm | Source | Threshold | Action |
|---|---|---|---|
| SQS queue depth | SQS | Drives ASG scaling | Scale out/in |
| SQS oldest message age | SQS | > 2 hours | SNS alert (stuck messages) |
| DLQ messages > 0 | SQS DLQ | Any message | SNS alert |
| Worker count < target | ASG | < target for 10 min | SNS alert (Spot capacity) |
| CPU utilization < 20% | CloudWatch | 10 min sustained | Investigate idle workers |
| Custom: SamplesProcessed | Worker → CloudWatch | Throughput tracking | Dashboard |
| Custom: MappingRate | Worker → CloudWatch | Per-sample QC | Quality analysis |
| Orphaned EBS volumes | Lambda (daily) | count > 0 | Auto-delete |

### 16.3 Structured logging [Source: maintainability]

Workers emit structured JSON logs to CloudWatch Logs:
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "stage": "alignment",
  "event": "completed",
  "mapping_rate": 0.82,
  "duration_s": 487,
  "star_version": "2.7.10b",
  "index_version": "ensembl_111",
  "instance_id": "i-0abcdef1234567890"
}
```

---

## 17. Secrets Management [Source: security]

| Secret type | Rotation mechanism | Frequency |
|---|---|---|
| EC2 instance profile credentials | Automatic (AWS STS) | ~6 hours |
| KMS keys | Automatic annual rotation | Annual |
| NCBI API key (if used) | AWS Secrets Manager | 90 days |
| SSH keys for NFS server | AWS Systems Manager Session Manager (no SSH keys) | N/A |

- **No long-lived access keys**: EC2 workers use instance profiles with auto-rotating STS credentials
- **IMDSv2 enforced**: Prevents SSRF-based credential theft
- **No credentials in AMI**: All credentials come from instance profile at runtime

---

## 18. Cost Estimation

### 18.1 Compute costs

Based on validated large-scale experiment (Kica et al., ICCS 2025): 7,216 files in 1,102.5 node-hours on 50 × r7a.2xlarge Spot instances.

| Item | Calculation | Cost |
|---|---|---|
| EC2 Spot (r7a.2xlarge, ~$0.24–0.30/hr) | 1,102.5 hrs × $0.27 | ~$298 |
| NFS server (c6in.xlarge, on-demand, ~24 hrs) | 24 hrs × $0.36 | ~$9 |
| r7a.4xlarge for OOM retries (~10 files with `--outSAMtype None`) | 20 hrs × $0.60 × 0.5 | ~$6 |
| Stage 3 normalization (r6a.xlarge) | 20 tissues × 0.5 hr × $0.23 | ~$2 |
| Controller (t3.medium) | 24 hr × $0.04 | ~$1 |
| **Compute subtotal** | | **~$316** |

**Pricing note:** Spot pricing for r7a.2xlarge varies over time ($0.18–$0.30/hr observed). This estimate uses $0.27/hr as a mid-range assumption. The c6in.xlarge NFS server uses on-demand pricing at the published rate. Actual costs will depend on Spot market conditions at execution time.

### 18.2 Storage costs

| Item | Calculation | Cost |
|---|---|---|
| EBS GP3 (45 × 200 GiB + 5 × 550 GiB, ~22 hrs) | (9,000 + 2,750) GiB × $0.08/GiB-month × (22/730) | ~$28 |
| S3 (GeneCounts + logs, ~50 GiB) | $0.023/GiB-month | ~$1 |
| NFS EBS (50 GiB) | negligible | < $1 |
| **Storage subtotal** | | **~$30** |

**Note:** The double-queue EBS optimization reduces storage costs from ~$73 (all 550 GiB) to ~$28 — a 62% reduction. [Source: performance]

### 18.3 Data transfer costs

| Item | Calculation | Cost |
|---|---|---|
| SRA download (S3 VPC Endpoint, same region) | 17 TB | **$0** |
| NFS → workers (cross-AZ) | 50 × 29.5 GiB × $0.01/GB | ~$15 |
| S3 upload (same region, free) | ~50 GB | $0 |
| **Transfer subtotal** | | **~$15** |

**CRITICAL:** Using the S3 VPC Gateway Endpoint with SRA Toolkit S3 protocol eliminates ~$765 in NAT Gateway charges. Without this optimization, total cost would be ~$1,100+. [Source: security]

### 18.4 Other costs

| Item | Cost |
|---|---|
| DynamoDB (on-demand) | ~$1 |
| CloudWatch (metrics, logs) | ~$5 |
| Spot interruption waste (~2.9%) | ~$9 |
| **Other subtotal** | **~$15** |

### 18.5 Total estimated cost

| Category | Cost | % |
|---|---|---|
| Compute | ~$316 | 84% |
| Storage (EBS) | ~$30 | 8% |
| Data transfer | ~$15 | 4% |
| Other | ~$15 | 4% |
| **Total** | **~$376** | |

**Per-sample cost:** $376 / 7,250 = **~$0.052 per SRA file**

**Comparison:** The Kica et al. experiment reported $477 total. Our lower estimate reflects: (1) double-queue EBS optimization, (2) S3 VPC endpoint eliminating NAT costs, (3) `--outSAMtype None` reducing OOM retries. Actual costs may be $400–500 depending on Spot pricing variance.

### 18.6 Cost sensitivity analysis [Source: performance]

**Scaling model across fleet sizes** (assuming S3 VPC + double-queue + `--outSAMtype None`): [Source: performance]

| Metric | 25 workers | 50 workers | 100 workers |
|---|---|---|---|
| Total node-hours | ~1,103 | ~1,103 | ~1,103 |
| Wall-clock time | ~44 h | ~22 h | ~11 h |
| EC2 Spot compute (~$0.27/h) | ~$298 | ~$298 | ~$298 |
| EBS (double-queue optimized) | ~$56 | ~$28 | ~$14 |
| NFS server ($0.36/h) | ~$16 | ~$8 | ~$4 |
| NFS data transfer ($0.01/GB × 29.5 GiB × N) | ~$7 | ~$15 | ~$30 |
| Other (S3, DynamoDB, CloudWatch) | ~$7 | ~$7 | ~$7 |
| Spot interruption waste (~2.9%) | ~$9 | ~$9 | ~$9 |
| **Total** | **~$393** | **~$365** | **~$362** |

*EBS is charged per provisioned GiB-hour: fewer workers running longer costs more in EBS than more workers running shorter.

**Configuration sensitivity:**

| Scenario | Total cost (50 workers) |
|---|---|
| Optimized (S3 VPC + double-queue + `--outSAMtype None`) | ~$376 |
| Without double-queue EBS optimization | ~$418 |
| Without S3 VPC endpoint (NAT Gateway) | ~$1,141 |
| Without Spot (on-demand pricing) | ~$700 |

---

## 19. STAR Genome Index Preparation

### 19.1 One-time index generation

```bash
# Run on a single r7a.4xlarge (128 GiB RAM)
STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir /data/star_index_r111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --sjdbOverhang 100 \
     --limitGenomeGenerateRAM 60000000000
```

**Use Ensembl Release 111 (not 108).** Release 111's toplevel genome produces a 29.5 GiB index (vs. 85 GiB for Release 108), runs 12x faster, and has < 1% difference in mapping rates. This is the single most impactful optimization. [Source: critical-review]

**GTF annotation:** Use matching Ensembl GTF (`Homo_sapiens.GRCh38.111.gtf`). Mismatches between FASTA and GTF produce incorrect counts.

**Backup:** Upload index to S3: `aws s3 sync /data/star_index_r111 s3://transcriptomics-atlas/reference/star_index_r111/`

---

## 20. Alternative Aligners [Source: critical-review]

### 20.1 Why STAR over HISAT2

| Criterion | STAR | HISAT2 |
|---|---|---|
| Memory | ~32 GiB (index + working) | ~8 GiB |
| Accuracy | Higher for novel junctions | Good for known junctions |
| Speed | Faster per-read | Slower per-read |
| GeneCounts | Built-in | Requires separate featureCounts |
| Cloud cost | Needs 64 GiB instance | Could use 16 GiB instance |

**STAR's accuracy advantage** for novel splice junctions is important for a reference atlas capturing tissue-specific splicing breadth.

### 20.2 Salmon pseudo-alignment

Salmon is dramatically faster and uses ~13 GB RAM, but quantifies at the transcript level. Valid as a parallel validation track but not a replacement for STAR in a reference atlas. [Source: critical-review]

---

## 21. Testing Approach

### 21.1 Phase 1: Single-sample smoke test (1 hour)

- Launch 1 On-Demand r7a.2xlarge
- Process 5 known-good SRA IDs (one per tissue, e.g., SRR13696760)
- Verify:
  - prefetch/fasterq-dump produce valid paired-end FASTQs
  - STAR completes with expected mapping rate (> 50%)
  - GeneCounts has ~60,000 gene rows
  - S3 upload succeeds with SSE-KMS encryption
  - DynamoDB entry created correctly
  - EBS encryption active (`aws ec2 describe-volumes`)
  - Early stopping triggers on a known-bad SRA ID
- **Cost:** ~$3–5

### 21.2 Phase 2: Integration test (2–4 hours)

- Deploy full Terraform infrastructure with ASG size = 5
- Queue 50 SRA IDs (mixed sizes, include 5 known-bad IDs, include 2 files > 10 GiB)
- Verify:
  - Double-queue routing (small vs. large files)
  - Workers process in parallel without conflicts
  - SQS message flow (receive, process, delete, DLQ routing)
  - Spot interruption handling (terminate one instance mid-alignment)
  - NFS index distribution to 5 workers
  - DynamoDB conditional writes prevent duplicates
  - IAM permissions are sufficient and minimal (test workers cannot read S3)
  - Checkpointing between prefetch and fasterq-dump works
- **Cost:** ~$5–10

### 21.3 Phase 3: Medium-scale validation (8–12 hours)

- Queue 200–500 SRA IDs across all 20 tissues (10–25 per tissue)
- Launch 20 workers
- Verify:
  - ASG scaling behavior
  - Mapping rate distributions within expected ranges per tissue
  - Resource utilization (CPU, memory, disk) via CloudWatch
  - Double-queue with mixed file sizes
  - DESeq2 normalization on resulting counts
  - Cross-architecture reproducibility: compare GeneCounts between r7a.2xlarge and one r6i.2xlarge sample [Source: critical-review]
  - Cost tracking against $0.066/sample target
- **Cost:** ~$30–50

### 21.4 Phase 4: Full-scale execution (~24 hours)

**Go/no-go criteria from Phase 3:** [Source: critical-review]
- < 5% OOM failure rate (should be ~0% with `--outSAMtype None`)
- Spot interruption rate < 10% of total instance-hours
- Per-sample cost within 20% of $0.066 target
- All 20 tissues have ≥ 80 passing samples
- EBS encryption verified active
- No orphaned EBS volumes after test completion

**Execution:**
- Queue all ~7,250 SRA IDs
- Launch 50 workers (45 small + 5 large)
- Monitor via CloudWatch dashboard
- Expected duration: ~22 hours
- Run DESeq2 normalization per tissue upon completion
- **Expected cost:** ~$400–500

### 21.5 Regression testing for version upgrades [Source: maintainability]

Maintain a "golden set" of 50 reference samples. When upgrading STAR, SRA Toolkit, Ensembl annotations, or DESeq2:
1. Process golden set with old and new versions
2. Compare gene count correlation (Pearson r ≥ 0.99)
3. Document differences in version upgrade report
4. Store both outputs under versioned S3 paths

---

## 22. Infrastructure as Code (Terraform)

### 22.1 Module structure [Source: critical-review]

```
├── main.tf
├── variables.tf
├── outputs.tf
├── modules/
│   ├── networking/          # VPC, subnets, security groups, VPC endpoints
│   ├── compute/
│   │   ├── nfs_server.tf    # c6in.xlarge, NFS exports, encrypted EBS
│   │   ├── worker_asg.tf    # Launch templates (small + large), ASGs, Spot config
│   │   └── ami.tf           # Packer build for worker AMI
│   ├── storage/
│   │   ├── s3.tf            # Results bucket, lifecycle policies, encryption
│   │   └── ebs.tf           # EBS volume specs in launch templates
│   ├── messaging/
│   │   ├── sqs.tf           # Small-files + large-files queues + DLQs
│   │   └── dynamodb.tf      # Metadata table + GSIs
│   ├── security/
│   │   ├── iam.tf           # Worker role, NFS role, admin role
│   │   ├── kms.tf           # KMS keys for EBS, S3
│   │   └── security_groups.tf
│   └── monitoring/
│       ├── cloudwatch.tf    # Dashboards, alarms, custom metrics
│       └── cloudtrail.tf    # Audit trail configuration
```

### 22.2 Key Terraform resources [Source: security]

```hcl
# Launch template with encrypted EBS and IMDSv2
resource "aws_launch_template" "worker_small" {
  image_id      = var.worker_ami_id
  instance_type = "r7a.2xlarge"

  metadata_options {
    http_tokens   = "required"  # IMDSv2 enforced
    http_endpoint = "enabled"
  }

  block_device_mappings {
    device_name = "/dev/sda1"
    ebs {
      volume_size           = 200  # Small-file workers
      volume_type           = "gp3"
      throughput            = 500
      iops                  = 3000
      encrypted             = true
      kms_key_id            = aws_kms_key.ebs.arn
      delete_on_termination = true
    }
  }

  iam_instance_profile {
    arn = aws_iam_instance_profile.worker.arn
  }

  vpc_security_group_ids = [aws_security_group.worker.id]
  user_data              = base64encode(file("worker-init-small.sh"))
}

# SQS queues with encryption
resource "aws_sqs_queue" "small_files" {
  name                       = "star-pipeline-small"
  visibility_timeout_seconds = 1800  # 30 min
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.small_dlq.arn
    maxReceiveCount     = 3
  })
}

resource "aws_sqs_queue" "large_files" {
  name                       = "star-pipeline-large"
  visibility_timeout_seconds = 7200  # 2 hours
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.large_dlq.arn
    maxReceiveCount     = 3
  })
}

# S3 bucket with KMS encryption
resource "aws_s3_bucket_server_side_encryption_configuration" "results" {
  bucket = aws_s3_bucket.results.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.s3.arn
    }
  }
}
```

---

## 23. Timeline and Milestones

| Week | Activity | Deliverable |
|---|---|---|
| 1 | Infrastructure: Terraform, AMI build, index generation, security config | Working infrastructure, STAR index on NFS, IAM policies verified |
| 1 | Phase 1 + Phase 2 testing | Validated single-sample and parallel processing |
| 2 | Phase 3 medium-scale validation | Validated resource sizing, cost model, security controls |
| 2 | Phase 4 full-scale execution | 7,250 samples processed |
| 3 | DESeq2 normalization, quality review, atlas assembly | 20 tissue-specific normalized count matrices |

---

## 24. Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Spot capacity unavailable for r7a.2xlarge | Medium | Delayed processing | Mixed instance ASG with r6a.2xlarge/r7i.2xlarge fallbacks |
| NFS server failure during init | Low | Workers stalled | Run NFS in single-instance ASG with auto-recovery; workers retry 3× |
| NCBI rate limiting on prefetch | Low | Slower downloads | Rate-limit SQS dispatch; use S3 protocol for direct S3 access |
| > 50% samples fail quality filters | Low | Insufficient atlas coverage | Expand to 600 samples per tissue |
| EBS IOPS bottleneck for large files | Medium | Slow fasterq-dump | io2 volumes for large-file queue workers |
| Spot price spike | Low | Higher cost | Set max Spot price; fallback to on-demand |
| Orphaned EBS volumes | Low | Cost/security leak | Lambda sweep + `DeleteOnTermination` |
| NAT Gateway misconfiguration | Medium | $765+ unexpected cost | Verify S3 VPC endpoint + SRA Toolkit S3 config in Phase 1 testing |

---

## 25. Comparison Table: Dimension Winners

| Dimension | Weight | Winner | Justification |
|---|---|---|---|
| Infrastructure and Portability | 3 | Maintainability + Critical-review | Maintainability's container versioning + stage independence combined with Critical-review's portability documentation |
| Fault Tolerance and Reliability | 3 | Critical-review | `--outSAMtype None` eliminates OOM risk; DynamoDB checkpointing; tissue-specific thresholds |
| Cost and Performance Optimization | 2 | Performance + Security | Performance's double-queue + scaling model; Security's NAT Gateway cost discovery |
| Data Management and Storage | 1 | Maintainability + Security | Maintainability's DynamoDB schema; Security's encryption + lifecycle policies |
| Migration Sequencing and Testing | 1 | All plans (complementary) | Critical-review's go/no-go criteria; Security's encryption verification; Maintainability's golden set regression; Performance's double-queue validation |

---
