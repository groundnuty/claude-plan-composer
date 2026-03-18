# Merged Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### Implementation Plan for Processing ~7,250 SRA Samples Across 20 Human Tissue Types

---

## Comparative Analysis

### Dimension 1: Infrastructure Design

| Aspect | Variant-1 | Variant-2 | Variant-3 | Variant-4 |
|---|---|---|---|---|
| **Core Architecture** | SQS + EC2 Spot ASG + NFS + S3 + DynamoDB | Same | Same | Same |
| **Worker Instance** | r7a.2xlarge (50 workers) | r7a.2xlarge (20-30 workers initially) | r7a.2xlarge (50 workers) | r7a.2xlarge (50 workers) |
| **NFS Server** | c6in.xlarge | c6in.xlarge | c6in.xlarge | c6in.xlarge |
| **Memory Budget** | Detailed breakdown (30+8-12+2-20+2 GiB) | Referenced but not itemized | Referenced per-stage resource profiles | Referenced but not itemized |
| **Mixed Instance Policy** | Not mentioned | r6a.2xlarge, r7i.2xlarge, r6i.2xlarge fallbacks with capacity-optimized allocation | Mentioned multi-AZ fallback | r6a.2xlarge fallback |
| **Operational Runbook** | Deployment timeline only | Full runbook (deploy, restart, scale) | Deployment sequence | Reproducibility/re-run section |
| **DynamoDB GSI** | No | tissue-status-index GSI | No | No |
| **Strengths** | Most detailed memory budget | Best operational guidance, mixed instance fallback, capacity rebalancing | Best per-stage resource profiling | Good re-run/extensibility design |
| **Weaknesses** | No fallback instance types | Lower initial worker count | Less operational detail | Less operational detail |

**Disagreement Classification:** COMPLEMENTARY — Variant-1's memory budget, Variant-2's operational runbook and mixed instance policy, and Variant-3's per-stage resource profiles all address different sub-aspects.

**WINNER: Variant-2** — Best operational completeness with mixed instance policy, capacity rebalancing, DynamoDB GSI, and full runbook.

---

### Dimension 2: Cost Analysis

| Aspect | Variant-1 | Variant-2 | Variant-3 | Variant-4 |
|---|---|---|---|---|
| **Total Estimate** | ~$385-400 (spot) | ~$267 (spot+early stopping) | ~$390 | ~$425 |
| **Compute** | $298 (spot) / $673 (on-demand) | $188 (spot+early stopping applied) | $312 (spot+interruption waste) | $303 (spot) |
| **Storage** | $73 (EBS only) | $31 (EBS) | $56 (EBS) | $100 (EBS + throughput add-on) |
| **Data Transfer** | $0-15 | $9 | $15 | $15 |
| **Per-Sample Cost** | ~$0.055 | ~$0.037 | ~$0.054 | ~$0.059 |
| **EBS Throughput Cost** | Not itemized | Not itemized | Not itemized | $25 (explicitly calculated) |
| **Spot Interruption Waste** | Mentioned (~2.9%) | Not separately costed | $9 (explicitly costed) | Not separately costed |
| **Strengths** | Spot vs. on-demand comparison | Lowest total; applies early stopping savings | Includes interruption waste cost | Most conservative; includes EBS throughput add-on |
| **Weaknesses** | Missing EBS throughput costs | May underestimate (aggressive assumptions) | Middle of range | Highest estimate |

**Disagreement Classification:** GENUINE TRADE-OFF — Variant-2 is optimistic (applies early stopping savings multiplicatively), Variant-4 is conservative (includes EBS throughput add-on). The actual cost depends on execution. Present range with both perspectives.

**WINNER: Variant-4** — Most conservative and complete, explicitly includes EBS throughput add-on costs that others miss, and aligns closest with published experimental results ($477).

---

### Dimension 3: Data Management

| Aspect | Variant-1 | Variant-2 | Variant-3 | Variant-4 |
|---|---|---|---|---|
| **Cleanup Strategy** | Most detailed (step-by-step with size estimates at each stage) | Clear per-stage lifecycle | Good per-sample lifecycle with file size table | Clear lifecycle with size/lifetime table |
| **FASTQ Expansion** | 7.5x avg, 17x outlier | 7.5x avg, 17x outlier | 7.5x avg, 17x outlier | 7.5x avg, 17x outlier |
| **S3 Structure** | counts/logs/normalized/index directories | gene_counts/normalized/logs per tissue | tissues/<name>/counts/logs/atlas hierarchy | results/<tissue>/gene_counts/logs/normalized |
| **BAM Retention** | Not retained (explicit decision) | Not retained | Not retained | Not retained (with rationale: saves 36-145 TB) |
| **Peak Disk Analysis** | 550 GiB detailed | 550 GiB | 550 GiB with 97% under 150 GB note | 550 GiB |
| **Strengths** | Most granular cleanup documentation | Clean data flow diagram | Best file size/lifetime table | BAM storage savings quantified |
| **Weaknesses** | S3 structure slightly flat | Less detail on intermediate sizes | Similar to others | Similar to others |

**Disagreement Classification:** ARBITRARY DIVERGENCE on S3 structure (all functionally equivalent). COMPLEMENTARY on cleanup documentation details.

**WINNER: Variant-1** — Most granular per-stage cleanup documentation with explicit size estimates at each step, combined with clear S3 bucket structure.

---

### Dimension 4: Containerization and Reproducibility

| Aspect | Variant-1 | Variant-2 | Variant-3 | Variant-4 |
|---|---|---|---|---|
| **AMI Definition** | Lists components; no build instructions | References Packer; lists systemd service | Lists components; no build instructions | Lists components; no build instructions |
| **Dockerfile** | None | None | None | None |
| **Terraform Detail** | Resource list only | Module structure with file listing | Module directory structure | HCL snippet (comments only) |
| **Version Pinning** | STAR 2.7.10b, SRA Toolkit 3.0+, R 4.x | STAR 2.7.10b, SRA Toolkit 3.x | STAR 2.7.10b, SRA Toolkit 3.0.x, R 4.x | STAR 2.7.10b, SRA Toolkit 3.x |
| **Strengths** | Lists all AMI components | Mentions Packer and systemd service | Most specific SRA Toolkit version | Lists worker script as AMI component |
| **Weaknesses** | No build procedure | Still no actual Packer file | No build procedure | No build procedure |

**Disagreement Classification:** ARBITRARY DIVERGENCE — All plans fail this dimension equally. Variant-2 is marginally better for mentioning Packer and systemd.

**WINNER: Variant-2** — Only plan to reference Packer for AMI building and include systemd service for worker auto-start, though still insufficient. The merged plan must add concrete build specifications.

---

### Dimension 5: Migration Sequencing

| Aspect | Variant-1 | Variant-2 | Variant-3 | Variant-4 |
|---|---|---|---|---|
| **Test Phases** | 5 phases (1, 10, 100, 50-resilience, full) | 4 phases (1, 50, 400, full) | 4 phases (1, 20, 200, full) | 4 phases (1, 20, 725, full) |
| **Resilience Testing** | Dedicated Phase 4 (spot interruption test) | Included in Phase 2 | Mentioned in Phase 2 | Included in Phase 2 |
| **Validation Criteria** | Per-phase checks listed | Per-phase checks listed | Per-phase checks listed | Summary validation criteria table |
| **Timeline** | 5-6 days end-to-end | Not explicitly stated | Not explicitly stated | Not explicitly stated |
| **Deliverables** | 6 explicit deliverables listed | Implied | Implied | Implied |
| **HPC Migration** | Limited | Limited | Limited | Limited |
| **Strengths** | Most thorough testing; dedicated resilience phase; explicit timeline and deliverables | Includes biological validation (GTEx comparison) | Good normalization trigger logic | Quantified validation criteria table |
| **Weaknesses** | No HPC migration strategy | No HPC migration strategy | No HPC migration strategy | No HPC migration strategy |

**Disagreement Classification:** COMPLEMENTARY — Variant-1's dedicated resilience phase and deliverables list complement Variant-4's validation criteria table and Variant-2's biological validation checks.

**WINNER: Variant-1** — Most thorough with 5 distinct phases, dedicated resilience testing, explicit timeline (5-6 days), and enumerated deliverables.

---

### Unique Insights by Plan

| Insight | Source | Included? | Rationale |
|---|---|---|---|
| Double queue strategy (small/large files) | Variant-1, Variant-4 | Yes | Reduces EBS costs for 97% of files |
| STAR genome loading strategy (LoadAndKeep) | Variant-1 | Yes | Critical optimization for sequential processing |
| Mixed instance policy with 4 fallback types | Variant-2 | Yes | Improves spot availability |
| DynamoDB GSI (tissue-status-index) | Variant-2 | Yes | Enables efficient normalization triggering |
| Capacity rebalancing for at-risk instances | Variant-2 | Yes | Proactive spot interruption handling |
| Operational runbook (deploy/restart/scale) | Variant-2 | Yes | Essential for production operation |
| Packer AMI build reference + systemd service | Variant-2 | Yes | Better reproducibility |
| ECR for Docker image hosting | Variant-2 | Yes | Containerization improvement |
| STAR hangs watchdog timer (30 min) | Variant-3 | Yes | Catches edge case not in other plans |
| S3 Express One-Zone as future alternative | Variant-3 | No | Speculative; not actionable now |
| vdb-validate for corrupted downloads | Variant-4 | Yes | Improves download reliability |
| Post-run analytics queries from DynamoDB | Variant-4 | Yes | Useful for post-experiment analysis |
| Extending the atlas (adding tissues/samples) | Variant-4 | Yes | Important for long-term value |
| EBS throughput add-on cost calculation | Variant-4 | Yes | More accurate cost estimate |
| BAM storage savings quantified (36-145 TB) | Variant-4 | Yes | Justifies design decision |

---

## 1. Architecture Overview

The pipeline processes ~7,250 publicly available RNA-seq samples from the NCBI Sequence Read Archive (SRA) into uniformly normalized gene expression matrices covering 20 human tissue types. It follows a cloud-native, SQS-driven worker pool architecture validated by Kica et al. (IEEE Cluster 2024; ICCS 2025; CCGrid 2025), which processed 7,216 files on 50 EC2 spot instances for ~$477.

### 1.1 High-Level Architecture

```
                          ┌─────────────────┐
                          │  NFS Instance    │
                          │  (STAR index)    │
                          │  c6in.xlarge     │
                          └────────┬────────┘
                                   │ NFS mount
┌──────────┐   ┌─────────┐   ┌────┴────────────────┐   ┌─────────┐
│ NCBI SRA │   │   SQS   │──>│  EC2 Spot Workers    │──>│   S3    │
│(us-east-1)│  │  Queue   │   │  (AutoScaling Group) │   │ Results │
└──────────┘   └─────────┘   │  r7a.2xlarge × 50    │   └─────────┘
                              └─────────┬───────────┘
                                        │
                              ┌─────────┴─────────┐
                              │    DynamoDB        │
                              │  (status tracker)  │
                              └───────────────────┘
```

### 1.2 AWS Services

| Service | Role |
|---|---|
| **EC2 Spot Instances** (r7a.2xlarge) | Worker nodes: download, align, count per sample |
| **EC2 On-Demand** (c6in.xlarge) | NFS server hosting the STAR genome index |
| **Amazon SQS** | Job queue distributing SRA IDs to workers; dead-letter queue for failures |
| **Amazon S3** | Storage for gene count files, normalized matrices, logs, index backup |
| **Amazon DynamoDB** | Per-sample status tracking, metrics, idempotency, normalization triggering |
| **Amazon ECR** | Hosts Docker image with pipeline tools (base for AMI) [Source: variant-2] |
| **Amazon CloudWatch** | Monitoring dashboards, alarms, custom metrics |
| **AWS Auto Scaling** | Manages EC2 spot worker fleet with mixed instance policy |
| **Terraform** | Infrastructure-as-code for all resources |
| **Packer** | Builds reproducible custom AMI from Docker base [Source: variant-2] |

### 1.3 Region Selection

All infrastructure is deployed in **us-east-1** to colocate with NCBI SRA data hosted on AWS, eliminating cross-region data transfer costs. Single-AZ deployment is preferred to minimize cross-AZ NFS data transfer costs; multi-AZ is used as fallback only if spot capacity is constrained.

---

## 2. Pipeline Stages — Detailed Design

### 2.1 Stage 0: Preparation (One-Time)

#### 2.1.1 Build the STAR Genome Index

Build the index once on a high-memory instance (e.g., `r7a.4xlarge`, 16 vCPU, 128 GiB RAM):

```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir /data/star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 120000000000
```

**Key decisions:**
- Use **Ensembl release 111** of the GRCh38 toplevel genome. This produces a **29.5 GiB index** (versus 85 GiB for release 108), is **12x faster** for alignment with nearly identical mapping rates (<1% difference). This is the single most impactful optimization, validated experimentally by Kica et al.
- Include the GTF annotation with `--sjdbGTFfile` so splice junctions are incorporated at index-build time, enabling `--quantMode GeneCounts` during alignment.
- Store the finished index on the NFS instance and archive to S3 for disaster recovery.
- Generation takes ~1-2 hours.

#### 2.1.2 Prepare the SRA ID Manifest

For each of the 20 tissue types, query the NCBI SRA metadata database:
- Filter: `organism="Homo sapiens"`, `platform="ILLUMINA"`, `library_layout="PAIRED"`, `source="TRANSCRIPTOMIC"`
- Size filter: compressed SRA file between 200 MB and 30 GB
- Sample up to 400 SRA Run IDs per tissue (to yield 100-200 after quality filtering)
- Store the manifest as CSV: `(sra_id, tissue_type, expected_size_gb)`

**Target tissues** (20 types): adipose tissue, breast cells, endometrium, endothelium, epithelium, fibrocytes, heart muscle, intestine, kidney cells, liver tissues, lymphocytes, lymphoid tissue, nervous cells, neutrophiles, ovarian cells, prostate tissue, retina, smooth muscle, thyroid cells, urinary bladder.

**Limitation:** NCBI metadata can contain false positives (e.g., non-human data labeled as human, single-cell mislabeled as bulk). These are caught downstream during alignment via early stopping.

#### 2.1.3 Build the Custom AMI (Packer)

Build a reproducible Amazon Machine Image using Packer [Source: variant-2]:

**Base:** Amazon Linux 2023 (x86_64)

**Pre-installed software (pinned versions):**
- SRA Toolkit 3.0.10 (`prefetch`, `fasterq-dump`, `vdb-validate`)
- STAR 2.7.10b (compiled from source)
- R 4.3.x with DESeq2 1.40.x, dplyr, readr
- Python 3.11+ with boto3
- NFS client utilities (`nfs-utils`)
- AWS CLI v2
- CloudWatch agent (pre-configured for custom metrics)
- `pigz` for parallel gzip compression
- `jq` for JSON parsing

**Pipeline components baked into AMI:**
- Worker script at `/opt/pipeline/worker.sh`
- Early stopping monitor at `/opt/pipeline/early_stop_monitor.py`
- S3 upload/DynamoDB logging utilities
- Systemd service `transcriptomics-worker.service` — auto-starts the worker loop on boot [Source: variant-2]

**Packer build specification:**

```hcl
# packer/worker-ami.pkr.hcl
source "amazon-ebs" "worker" {
  ami_name      = "transcriptomics-atlas-worker-{{timestamp}}"
  instance_type = "r7a.2xlarge"
  region        = "us-east-1"
  source_ami_filter {
    filters = { "name" = "al2023-ami-*-x86_64" }
    owners  = ["amazon"]
  }
  ssh_username = "ec2-user"
}

build {
  sources = ["source.amazon-ebs.worker"]

  provisioner "shell" {
    scripts = [
      "scripts/install_sra_toolkit.sh",
      "scripts/install_star.sh",
      "scripts/install_r_deseq2.sh",
      "scripts/install_pipeline.sh",
      "scripts/configure_cloudwatch_agent.sh"
    ]
  }
}
```

**Concrete next step:** Create the `packer/` directory with the above `.pkr.hcl` file and accompanying install scripts. Each install script should pin exact versions and verify checksums.

**Trade-off — AMI vs. Docker on ECS:**
- *AMI (chosen):* Faster boot time (~60s vs. ~120-180s for container pull), no container orchestration overhead, full OS control for NFS mounts and shared memory.
- *Docker on ECS/Fargate:* Better portability and version isolation, but Fargate is ~33% more expensive than EC2 Spot and uses older CPUs (Kica et al., CCGrid 2025). ECS on EC2 adds orchestration complexity with minimal benefit for this workload.
- *Hybrid approach:* Build a Docker image (pushed to ECR) as the canonical software definition, then use Packer to bake it into an AMI for production execution. This provides both reproducibility and performance.

#### 2.1.4 Provision Infrastructure with Terraform

Deploy all resources via Terraform (see Section 8 for full module structure):
- VPC, subnet, security groups (single AZ in us-east-1)
- SQS queue + dead-letter queue
- DynamoDB table with GSI
- S3 results bucket
- NFS server instance with STAR index on EBS
- Launch template + Auto Scaling Group for workers
- IAM roles and policies
- CloudWatch dashboards and alarms

### 2.2 Stage 1: Download and Convert (Per Sample)

**Tools**: `prefetch` + `fasterq-dump` (SRA Toolkit 3.0.10)

Each worker pulls an SRA ID from the SQS queue and executes:

```bash
# Validate download integrity [Source: variant-4]
prefetch --max-size 35G "$SRA_ID" -O /data/sra/
vdb-validate /data/sra/"$SRA_ID"/"$SRA_ID".sra

# Convert SRA to paired-end FASTQ
fasterq-dump --split-files --threads 4 \
    /data/sra/"$SRA_ID"/"$SRA_ID".sra \
    -O /data/fastq/ \
    --temp /data/tmp/

# Compress FASTQs (STAR can read .gz)
pigz -p 4 /data/fastq/"$SRA_ID"_1.fastq /data/fastq/"$SRA_ID"_2.fastq

# Clean up the SRA file immediately
rm -rf /data/sra/"$SRA_ID"/
```

**Resource profile** [Source: variant-3]:
- CPU: Low-moderate (I/O bound)
- Memory: ~2-4 GiB
- Disk: SRA file (0.2-30 GB) + FASTQ output (average 7.5x SRA size, outliers up to 17x)
- Network: Downloads from NCBI's S3 bucket in us-east-1 (same region = free transfer)
- Duration: Typically 2-15 minutes

### 2.3 Stage 2: STAR Alignment (Per Sample)

**Tool**: STAR 2.7.10b

```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --genomeLoad LoadAndKeep \
     --readFilesIn /data/fastq/"${SRA_ID}"_1.fastq.gz \
                   /data/fastq/"${SRA_ID}"_2.fastq.gz \
     --readFilesCommand zcat \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /data/star_out/"${SRA_ID}"_ \
     --outTmpDir /data/tmp/star_"${SRA_ID}" \
     --limitBAMsortRAM 20000000000
```

**Key parameters:**
- `--quantMode GeneCounts` produces `ReadsPerGene.out.tab` with per-gene read counts, eliminating the need for HTSeq or featureCounts.
- `--runThreadN 8` — optimal for 8-vCPU instances; efficiency drops beyond 8 threads per scalability analysis.
- `--genomeLoad LoadAndKeep` — reuses the index in shared memory across sequential alignments on the same worker.
- `--limitBAMsortRAM 20000000000` — caps BAM sorting memory to prevent OOM on outlier files.

**Resource profile** [Source: variant-3]:
- CPU: High (all 8 vCPUs during alignment)
- Memory: ~32-36 GiB during alignment (29.5 GiB index + working memory); BAM sorting can spike to 50+ GiB for large files
- Disk: FASTQ input + BAM output + temp; up to 550 GiB for largest files
- Duration: 3-30 minutes per sample (STAR accounts for ~71% of total pipeline time)

**Early stopping optimization:**
Monitor `Log.progress.out` during alignment. After 10% of reads have been processed, check the intermediate mapping rate. If below 30%, terminate STAR immediately. This saves ~23% of total STAR compute time.

```python
# Early stopping monitor (/opt/pipeline/early_stop_monitor.py)
import subprocess, time, re, os

def monitor_star(proc, sra_id, star_out_dir):
    log_path = os.path.join(star_out_dir, f"{sra_id}_Log.progress.out")
    while proc.poll() is None:
        time.sleep(10)
        if os.path.exists(log_path):
            progress = parse_log_progress(log_path)
            if progress.pct_done >= 10 and progress.mapping_rate < 0.30:
                proc.terminate()
                return "early_stopped", progress.mapping_rate
    return "completed", None
```

**Watchdog timer** [Source: variant-3]: If `Log.progress.out` shows no update for 30 minutes, kill the STAR process and mark as `ALIGNMENT_TIMEOUT`. This catches rare hangs.

### 2.4 Stage 3: DESeq2 Normalization (Per Tissue, Batch)

Normalization runs **once per tissue type** after all samples for that tissue have been aligned. This is a barrier synchronization point.

```r
library(DESeq2)

# Read all ReadsPerGene.out.tab files for this tissue
count_files <- list.files(count_dir, pattern = "ReadsPerGene.out.tab",
                          recursive = TRUE, full.names = TRUE)

# Build count matrix from STAR gene counts (column 2 = unstranded counts)
count_matrix <- do.call(cbind, lapply(count_files, function(f) {
  d <- read.table(f, header = FALSE, skip = 4)  # skip STAR summary lines
  setNames(d$V2, d$V1)
}))

# Create DESeq2 dataset and normalize
coldata <- data.frame(sample = colnames(count_matrix),
                      row.names = colnames(count_matrix))
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = coldata,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts,
            file = paste0(tissue_name, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

**Resource profile:** Runs on a single small instance (r7a.xlarge, 4 vCPU, 32 GiB RAM). DESeq2 normalization for 100-200 samples completes in minutes per tissue. Total: ~2-3 hours for all 20 tissues. Cost: <$1.

---

## 3. Pipeline Orchestration

### 3.1 Job Distribution via SQS

**Queue setup:**

| Parameter | Value | Rationale |
|---|---|---|
| Queue type | Standard | At-least-once delivery sufficient; DynamoDB provides idempotency |
| Visibility timeout | 90 minutes | Exceeds maximum per-sample processing time (~60 min for largest files) |
| Message retention | 14 days | Allows time for full processing and retries |
| Dead-letter queue | After 3 receives | Messages failing 3 times move to DLQ for manual inspection |
| Long-poll wait time | 20 seconds | Reduces empty polls and API costs |

**Message format:**
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "sra_size_gb": 2.5
}
```

**Dual Queue Strategy (optimization)** [Source: variant-1]:
Separate samples by size into two queues to optimize EBS provisioning:
- **Standard queue**: SRA files < 10 GB (97% of files). Workers use 200 GB EBS gp3.
- **Large queue**: SRA files 10-30 GB (3% of files). Workers use 550 GB EBS gp3, possibly on-demand instances to avoid spot interruption waste on long-running jobs.

**Trade-off:** The dual queue adds operational complexity (two ASGs, two launch templates) but reduces EBS costs by ~60% for the standard queue. For a first run, a single queue with 550 GB volumes is simpler. The dual queue is recommended for repeated or production use.

**Queue population:** A setup script reads the SRA manifest and enqueues all ~7,250 messages. Runs in seconds.

### 3.2 Worker Lifecycle

Each EC2 worker instance executes:

```
1. BOOT: Launch from custom AMI (systemd starts worker service)
2. INIT:
   a. Mount NFS share: mount nfs-server:/export/star_index /mnt/nfs/star_index
   b. Load STAR index into shared memory: STAR --genomeLoad LoadAndExit (~5-10 min)
3. LOOP:
   a. Poll SQS for next SRA ID (long polling, 20s)
   b. If no message for 5 minutes → self-terminate (scale-in)
   c. Check DynamoDB: if sra_id status is COMPLETED → delete SQS message, skip
   d. Update DynamoDB status to PROCESSING
   e. Download SRA → validate → convert to FASTQ (Stage 1)
   f. Delete .sra file (reclaim disk)
   g. Run STAR alignment with early stopping + watchdog monitors (Stage 2)
   h. Check mapping rate from Log.final.out:
      - If ≥ 30%: upload ReadsPerGene.out.tab + Log.final.out to S3
      - If < 30%: mark as LOW_MAPPING_RATE in DynamoDB
   i. Record status + metrics to DynamoDB
   j. Delete all local intermediate files (SRA, FASTQ, BAM, temp)
   k. Delete SQS message (acknowledge completion)
   l. Go to step (a)
4. SHUTDOWN: Instance terminates via ASG scale-in
```

**STAR genome loading strategy:** On first alignment, `--genomeLoad LoadAndKeep` loads the 29.5 GiB index into shared memory. Subsequent alignments on the same worker reuse the loaded index instantly. This is critical: each worker processes many samples sequentially, amortizing the ~8 min index load cost.

### 3.3 Stage Dependencies

```
Per-sample (embarrassingly parallel, no cross-instance dependency):
  Download/Convert → Alignment → Upload counts to S3

Per-tissue (barrier synchronization):
  All samples for tissue_X complete → DESeq2 normalization for tissue_X
```

### 3.4 Normalization Trigger

A lightweight Lambda function (or cron on the orchestrator) periodically scans DynamoDB using the **tissue-status-index GSI** [Source: variant-2]:
- For each tissue, count samples with status `COMPLETED` and mapping rate >= 30%
- When a tissue reaches the target (>=100 good samples), trigger DESeq2 normalization
- Normalization downloads count files from S3, runs DESeq2, uploads the normalized matrix

### 3.5 Orchestration Script

A Python orchestrator running on a small EC2 instance (or locally) manages the pipeline lifecycle:

```python
def run_pipeline():
    # Phase 1: Ensure index is built and on NFS
    ensure_star_index()

    # Phase 2: Load SRA IDs into SQS
    manifest = load_manifest("sra_manifest.csv")
    for sra_id, tissue, size_gb in manifest:
        sqs.send_message(QueueUrl=QUEUE_URL,
                         MessageBody=json.dumps({
                             "sra_id": sra_id,
                             "tissue": tissue,
                             "sra_size_gb": size_gb
                         }))

    # Phase 3: Launch workers
    asg.update(DesiredCapacity=50)

    # Phase 4: Monitor progress
    while not all_tissues_complete():
        stats = query_dynamodb_progress()
        log_progress(stats)
        publish_cloudwatch_metrics(stats)

        for tissue in TISSUES:
            if tissue_complete(tissue) and not tissue_normalized(tissue):
                run_deseq2_normalization(tissue)

        time.sleep(300)

    # Phase 5: Scale down
    asg.update(DesiredCapacity=0)
```

---

## 4. Resource Management

### 4.1 Instance Selection

| Component | Instance Type | vCPU | RAM | Rationale |
|---|---|---|---|---|
| **Worker nodes** | r7a.2xlarge (primary) | 8 | 64 GiB | Best cost-efficiency for STAR; AMD EPYC 9R14; 8 physical cores (no SMT) |
| **Worker fallbacks** | r6a.2xlarge, r7i.2xlarge, r6i.2xlarge | 8 | 64 GiB | Same spec, different hardware; improves spot availability [Source: variant-2] |
| **NFS index server** | c6in.xlarge | 4 | 8 GiB | 25 Gbps network; serves 29.5 GiB index to 50 workers in ~14 min |
| **Normalization** | r7a.xlarge | 4 | 32 GiB | Sufficient for DESeq2 on 200 samples |

**Why r7a.2xlarge:** STAR requires >=64 GiB RAM (29.5 GiB index + working memory + BAM sorting overhead). 8 physical cores with no SMT provides the best per-thread STAR efficiency. Spot discount of 50-60% reduces the $0.61/hr on-demand price to ~$0.24-0.30/hr.

### 4.2 Memory Budget (Per Worker)

| Component | RAM |
|---|---|
| STAR genome index (shared memory) | ~30 GiB |
| STAR alignment working memory | ~8-12 GiB |
| BAM sorting overhead | ~2-20 GiB (file-dependent) |
| OS + other processes | ~2 GiB |
| **Headroom** | ~0-22 GiB |
| **Total instance RAM** | **64 GiB** |

The 64 GiB is sufficient for 99% of files. The ~1% that fail with OOM during BAM sorting are logged and can be retried on a larger instance (r7a.4xlarge, 128 GiB).

### 4.3 Storage Configuration

| Storage | Type | Size | Purpose | Lifecycle |
|---|---|---|---|---|
| Worker local disk (standard queue) | EBS gp3 | 200 GB | SRA + FASTQ for files < 10 GB | Destroyed with instance |
| Worker local disk (large queue) | EBS gp3 | 550 GB | SRA + FASTQ for files 10-30 GB | Destroyed with instance |
| NFS index volume | EBS gp3 | 50 GB | 29.5 GiB STAR index | Destroyed after experiment |
| Results bucket | S3 Standard | ~1 GB total | Gene counts, logs, normalized matrices | Permanent |
| Index backup | S3 Standard | ~30 GB | STAR index archive | Permanent |

**EBS gp3 configuration:** 500 MiB/s throughput, 3,000 IOPS. The throughput add-on (375 MiB/s above 125 MiB/s baseline) is an explicit cost component [Source: variant-4].

**Note:** 97% of input files are < 10 GB SRA (< 170 GB FASTQ). Using 200 GB EBS for the standard queue and 550 GB only for the large queue significantly reduces storage costs.

### 4.4 Auto Scaling Group Configuration

| Parameter | Value | Rationale |
|---|---|---|
| Min capacity | 0 | Scale to zero when queue is empty |
| Max capacity | 60 | Headroom for spot capacity fluctuations |
| Desired capacity | 50 | Processes ~7,250 files in ~22-24 hours |
| Instance types | r7a.2xlarge (primary), r6a.2xlarge, r7i.2xlarge, r6i.2xlarge | Mixed instance policy for spot availability [Source: variant-2] |
| Allocation strategy | capacity-optimized | Reduces spot interruptions |
| Capacity rebalancing | Enabled | Proactively replaces at-risk instances [Source: variant-2] |
| Health check | EC2 status checks | Replace unhealthy instances |
| Scale-in | Workers self-terminate when idle | No external scaling policy needed |

### 4.5 Spot Instance Configuration

- **Spot instances** provide 50-60% cost savings for r7a.2xlarge in us-east-1.
- **Interruption handling:** Spot instances give a 2-minute warning. Since mean per-sample processing time is ~8 minutes, interruptions affect at most the current sample. The SQS message becomes visible again after visibility timeout, and another worker retries. No checkpointing needed.
- **Observed interruption rate:** 138 interruptions across 50 instances processing 7,216 files = 2.9% of total runtime wasted — acceptable given 50%+ savings.
- **Fallback:** Mixed instance policy automatically falls back to alternative instance types if r7a.2xlarge capacity is limited. If all spot capacity is exhausted, temporarily include a small percentage of on-demand instances.

---

## 5. STAR Genome Index Distribution

### 5.1 Chosen Approach: NFS Server

A dedicated EC2 instance (c6in.xlarge, 25 Gbps network) hosts the 29.5 GiB STAR index on an attached EBS volume and exports via NFSv4.

**Worker initialization:**
1. Worker mounts NFS share: `mount nfs-server:/export/star_index /mnt/nfs/star_index`
2. STAR loads index from NFS mount directly into shared memory (~5-10 min per worker)
3. With 50 workers starting concurrently, the NFS server saturates for ~14 minutes

**Cost:** ~$0.23/hr running for 24 hours = ~$5.50 total (negligible). Cross-AZ data transfer: ~$0.30 per worker ($15 total for 50 workers). Mitigate by deploying all workers in the same AZ as the NFS server.

### 5.2 Alternatives Considered

| Alternative | Pros | Cons | Recommendation |
|---|---|---|---|
| **Amazon EFS (One Zone)** | Fully managed, no instance to maintain | Higher per-GB cost; adds EFS-specific pricing | Use if operational simplicity is prioritized |
| **S3 + Local Copy** | No NFS SPOF; resilient | Requires 30 GB additional disk per worker; ~3 min download per worker | Use if scaling beyond 50 workers |

**Recommendation:** Use NFS for the primary approach (proven at scale). If the NFS server becomes a bottleneck with >50 workers, switch to S3 + local copy or EFS One Zone.

---

## 6. Error Handling

### 6.1 Download Failures

| Failure Mode | Detection | Response |
|---|---|---|
| Network timeout | `prefetch` non-zero exit code | Retry up to 3x with exponential backoff (30s, 60s, 120s). `prefetch` supports resume. |
| SRA file not found / withdrawn | `prefetch` error message | Log to DynamoDB as `DOWNLOAD_FAILED`, delete SQS message, skip |
| Corrupted download | `vdb-validate` failure [Source: variant-4] | Re-download; after 3 failures mark as `DOWNLOAD_FAILED` |
| Disk full during `fasterq-dump` | Exit code / disk monitoring | Log error; likely oversized file. Move to DLQ for retry on large-queue worker |
| SRA Toolkit transient errors | Non-zero exit code | Retry up to 3x. If persistent, move to DLQ |

### 6.2 Alignment Failures

| Failure Mode | Detection | Response |
|---|---|---|
| Low mapping rate (< 30%) | Early stopping: `Log.progress.out` after 10% of reads | Terminate STAR, record as `LOW_MAPPING_RATE`. Saves ~23% of alignment time. |
| STAR out-of-memory | Exit code / OOM killer | Log as `OOM_FAILED`. Requeue to large-instance pool (r7a.4xlarge, 128 GiB). ~1% of samples. |
| STAR crash / segfault | Non-zero exit code | Retry once. If persistent, mark as `ALIGNMENT_FAILED`, move to DLQ. |
| STAR hangs | Watchdog: no `Log.progress.out` update for 30 min [Source: variant-3] | Kill process, mark as `ALIGNMENT_TIMEOUT` |
| Spot interruption | Instance termination | SQS message becomes visible after timeout; another worker retries. No special handling needed. |

### 6.3 Post-Alignment Quality Gate

After STAR completes, check `Log.final.out`:
- **Uniquely mapped reads %**: Must be >= 30%
- **Total reads**: Flag samples < 1 million reads as low-quality
- **Multi-mapped reads**: Flag if > 30% (potential DNA contamination)
- Passing samples: counts uploaded to S3, status `COMPLETED`
- Failing samples: status `QC_FAILED`, excluded from normalization

### 6.4 Idempotency and Reprocessing

- Workers check DynamoDB before processing. If status is `COMPLETED`, the SQS message is deleted without reprocessing.
- This handles spot interruptions, retries, and duplicate SQS deliveries.
- To reprocess a specific sample: reset its DynamoDB status and re-enqueue.
- Samples with `LOW_MAPPING_RATE` or `NON_HUMAN` are not re-processed (data quality issues, not infrastructure failures) [Source: variant-4].

### 6.5 Dead-Letter Queue Analysis

After the main run:
1. Export DLQ messages
2. Cross-reference with DynamoDB for failure reasons
3. Categorize: OOM (retry on larger instance), download failures (may be withdrawn SRA entries), persistent alignment failures (exclude)
4. Re-enqueue recoverable failures with adjusted parameters

---

## 7. Quality Filtering

Quality filtering occurs at multiple stages:

### 7.1 Pre-Pipeline (Metadata Filtering)

Applied during manifest creation:
- **Species**: Only `organism="Homo sapiens"` (taxon ID 9606)
- **Platform**: Illumina only
- **Library layout**: Paired-end only
- **File size**: 200 MB - 30 GB compressed
- **Source**: `TRANSCRIPTOMIC` only
- **Oversampling**: 400 SRA IDs per tissue to yield 100-200 after filtering

### 7.2 During Alignment (Early Stopping)

- **Checkpoint**: After >=10% of total reads processed
- **Threshold**: Mapping rate < 30% triggers STAR termination
- **Catches**: Non-human data (false positives), single-cell libraries mislabeled as bulk, severely degraded samples
- **Impact**: Terminates ~3.8% of samples, saves ~23% of total alignment compute

### 7.3 Post-Alignment

From `Log.final.out`:
- Uniquely mapped reads >= 30%
- Total reads >= 1 million
- Multi-mapped reads < 30%

### 7.4 Pre-Normalization (Per Tissue)

Before running DESeq2:
- Verify >= 100 good-quality samples per tissue
- If insufficient, expand manifest with additional SRA IDs and re-process
- Optionally: PCA on raw count matrix to detect mislabeled tissue samples (outlier removal)

### 7.5 Expected Yield

Based on published results:
- Average mapping rates per tissue: 57-87%
- ~99% of samples process without errors
- ~1% fail due to OOM during BAM sorting
- ~3.8% caught by early stopping
- Expected good-quality yield: 100-200 samples per tissue from 400 candidates

---

## 8. Data Flow and Storage Lifecycle

### 8.1 Per-Sample Data Flow on Worker

```
/data/
├── sra/                      # Stage 1: prefetch downloads here
│   └── SRR12345678/
│       └── SRR12345678.sra   (0.2-30 GB)       <- DELETED after FASTQ conversion
├── fastq/                    # Stage 1: fasterq-dump outputs here
│   ├── SRR12345678_1.fastq.gz (1.5-225 GB)     <- DELETED after alignment
│   └── SRR12345678_2.fastq.gz
├── tmp/                      # Temp space for fasterq-dump and STAR
│   └── ...                                      <- DELETED after each step
└── star_out/                 # Stage 2: STAR outputs here
    ├── SRR12345678_Aligned.sortedByCoord.out.bam <- DELETED (not retained)
    ├── SRR12345678_ReadsPerGene.out.tab           <- UPLOADED to S3, then deleted
    ├── SRR12345678_Log.final.out                  <- UPLOADED to S3, then deleted
    └── SRR12345678_Log.progress.out               <- Used for early stopping
```

### 8.2 Intermediate File Sizes

| File Type | Typical Size | Maximum Size | Lifetime |
|---|---|---|---|
| SRA (compressed) | 2.5 GB avg | 30 GB | Deleted after FASTQ conversion |
| FASTQ (paired-end) | 19 GB avg | 220 GB per mate | Deleted after alignment |
| BAM (sorted) | 5 GB avg | 40 GB | Deleted after count extraction |
| Gene counts (TSV) | ~100 KB | ~200 KB | Uploaded to S3, then deleted |
| STAR logs | ~10 KB | ~50 KB | Uploaded to S3, then deleted |

**BAM files are not retained by default.** Storing BAMs would add 36-145 TB of S3 costs [Source: variant-4]. Gene counts are the needed output; BAMs can be regenerated from SRA if needed.

### 8.3 S3 Bucket Structure

```
s3://transcriptomics-atlas/
├── counts/
│   ├── adipose_tissue/
│   │   ├── SRR12345678_ReadsPerGene.out.tab
│   │   └── ...
│   ├── breast_cells/
│   │   └── ...
│   └── ... (20 tissue directories)
├── logs/
│   ├── SRR12345678_Log.final.out
│   └── ...
├── normalized/
│   ├── adipose_tissue_normalized_counts.tsv
│   ├── breast_cells_normalized_counts.tsv
│   └── ... (20 tissue files)
├── index/
│   └── star_index_grch38_r111.tar.gz   (backup)
└── metadata/
    └── processing_summary.json
```

### 8.4 Cleanup Strategy

**Aggressive cleanup** is essential:
1. After FASTQ conversion: **delete SRA file** immediately
2. After STAR alignment: **delete FASTQ files** immediately
3. After uploading counts+logs to S3: **delete BAM and all STAR outputs**
4. Worker disk is clean for next sample

EBS volumes have `deleteOnTermination = true`: no orphaned volumes on spot termination.

---

## 9. Infrastructure as Code

### 9.1 Terraform Module Structure

```
terraform/
├── main.tf              # Provider config, backend (S3 + DynamoDB for state)
├── variables.tf         # Configurable parameters
├── vpc.tf               # VPC, subnet, security groups (single AZ, us-east-1)
├── sqs.tf               # Job queue + dead-letter queue
├── dynamodb.tf          # Processing tracker table + GSI
├── s3.tf                # Results bucket
├── nfs_server.tf        # NFS EC2 instance for STAR index
├── ami.tf               # Packer-built AMI reference
├── asg.tf               # Auto Scaling Group + Launch Template (mixed instance policy)
├── iam.tf               # Instance profile (SQS, S3, DynamoDB, CloudWatch, ECR)
├── cloudwatch.tf        # Dashboards, alarms
└── outputs.tf           # Queue URL, bucket name, NFS IP
```

### 9.2 DynamoDB Table Schema

```
Table: transcriptomics_atlas_samples
  PK: sra_id (String)
  Attributes:
    tissue (String)
    status (String): QUEUED | PROCESSING | COMPLETED | LOW_MAPPING_RATE |
                     DOWNLOAD_FAILED | ALIGNMENT_FAILED | OOM_FAILED |
                     ALIGNMENT_TIMEOUT | QC_FAILED
    mapping_rate (Number)
    uniquely_mapped_reads (Number)
    star_time_seconds (Number)
    download_time_seconds (Number)
    worker_instance_id (String)
    sra_size_gb (Number)
    fastq_size_gb (Number)
    error_message (String)
    timestamp (String, ISO 8601)

GSI: tissue-status-index (PK: tissue, SK: status)
  — enables efficient queries for normalization triggering
```

[Source: variant-2 for GSI design]

### 9.3 IAM (Least Privilege)

Worker instance profile:
- `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility` on job queue
- `s3:PutObject` on results bucket
- `dynamodb:PutItem`, `dynamodb:UpdateItem`, `dynamodb:GetItem` on tracker table
- `cloudwatch:PutMetricData`, `logs:PutLogEvents`

### 9.4 Networking

- Single VPC in us-east-1 with a public subnet (workers need internet for NCBI SRA downloads)
- Security group for workers: outbound HTTPS (SRA, AWS APIs), outbound NFS to index server
- Security group for NFS server: inbound NFS (port 2049) from worker security group only
- **Trade-off:** A private subnet with NAT gateway is more secure but adds ~$0.045/hr + data processing charges. For a short-lived experiment, the public subnet with security groups is acceptable.

---

## 10. Cost Estimation

### 10.1 Compute Costs

| Resource | Quantity | Unit Cost | Duration | Total |
|---|---|---|---|---|
| r7a.2xlarge spot workers | 50 instances | ~$0.27/hr (spot) | ~22 hrs each = 1,100 inst-hrs | **$297** |
| Spot interruption waste (~3%) | — | — | ~33 inst-hrs | **$9** |
| c6in.xlarge NFS server | 1 instance | $0.23/hr | 24 hrs | **$6** |
| Normalization (r7a.xlarge) | 1 instance | $0.30/hr | 2 hrs | **$1** |
| Index generation (r7a.4xlarge) | 1 instance | $0.61/hr | 1.5 hrs | **$1** |
| **Compute subtotal** | | | | **~$314** |

*Note: Early stopping saves ~23% of alignment time. Without early stopping, worker compute would be ~$386.*

### 10.2 Storage Costs

| Resource | Size | Unit Cost | Duration | Total |
|---|---|---|---|---|
| EBS gp3 volumes (50 × 550 GB)* | 27,500 GB | $0.08/GB-month | ~1 day | **$73** |
| EBS gp3 throughput add-on (500 MiB/s) | 50 × 375 MiB/s above baseline | $0.040/MiB/s-month | ~1 day | **$25** |
| NFS EBS (50 GB) | 50 GB | $0.08/GB-month | 1 day | **<$1** |
| S3 results | <1 GB | $0.023/GB-month | ongoing | **<$1** |
| **Storage subtotal** | | | | **~$100** |

*With dual queue optimization: 48 workers × 200 GB + 2 workers × 550 GB = ~10,700 GB, reducing EBS costs to ~$30. Throughput add-on similarly reduced to ~$10. **Optimized storage subtotal: ~$42.**

### 10.3 Data Transfer Costs

| Transfer | Volume | Unit Cost | Total |
|---|---|---|---|
| SRA download (same-region S3) | ~17 TB | $0 (same region) | **$0** |
| NFS cross-AZ index distribution | 30 GB × 50 workers | $0.01/GB | **$15** |
| Results upload to S3 | <1 GB | $0 | **$0** |
| **Transfer subtotal** | | | **~$15** |

*With single-AZ deployment, NFS transfer drops to $0.*

### 10.4 Other Costs

| Service | Cost |
|---|---|
| SQS (~7,250 messages × ~10 API calls each) | <$1 |
| DynamoDB (on-demand, ~50K read/write units) | <$1 |
| CloudWatch (metrics, logs, dashboards) | ~$5 |
| **Other subtotal** | **~$7** |

### 10.5 Total Cost Summary

| Scenario | Compute | Storage | Transfer | Other | **Total** | **Per Sample** |
|---|---|---|---|---|---|---|
| **Conservative (single queue, cross-AZ)** | $314 | $100 | $15 | $7 | **~$436** | **~$0.060** |
| **Optimized (dual queue, single-AZ)** | $314 | $42 | $0 | $7 | **~$363** | **~$0.050** |
| **Without spot (on-demand)** | ~$680 | $100 | $15 | $7 | **~$802** | **~$0.111** |

**Comparison with published results:** Kica et al. (ICCS 2025) reported ~$477 for 7,216 files, where compute was 70%, storage 18.5%, and data transfer 11.5%. Our conservative estimate of ~$436 is in the same range, with the difference reflecting gp3 volumes (vs. gp2) and single-AZ potential.

### 10.6 Cost Optimization Levers

| Optimization | Savings | Complexity |
|---|---|---|
| Spot instances (already included) | ~50-60% of compute | Low |
| Early stopping (already included) | ~23% of alignment time | Low |
| Ensembl release 111 index (already included) | 12x faster, 3x smaller index | Low |
| Dual queue (standard/large files) | ~$58 on EBS | Medium |
| Single-AZ deployment | ~$15 on transfer | Low (but reduces spot availability) |
| Auto-scaling to zero | Prevents idle costs | Low |

---

## 11. Testing Approach

### 11.1 Phase 1: Single-Sample Smoke Test (1-2 hours, ~$1)

**Goal:** Verify all tools work end-to-end on one sample.

1. Launch one r7a.2xlarge on-demand instance from the custom AMI
2. Manually run the pipeline on one known-good SRA ID (e.g., `SRR13696760`)
3. Verify:
   - `prefetch` downloads successfully; `vdb-validate` passes
   - `fasterq-dump` produces two FASTQ files (paired-end)
   - STAR aligns with reasonable mapping rate (>50%)
   - `ReadsPerGene.out.tab` contains ~60,000 gene rows
   - Files upload to S3 with correct structure
   - DynamoDB record is written correctly
4. Check resource usage: peak RAM, disk usage, processing time
5. Compare gene counts against HPC results for the same sample to ensure consistency

### 11.2 Phase 2: Small-Scale Integration Test (10-20 samples, 2-3 hours, ~$5)

**Goal:** Validate full cloud architecture: SQS, ASG, NFS, DynamoDB, error handling.

1. Deploy full infrastructure via Terraform (ASG desired: 3 workers)
2. Enqueue 20 SRA IDs: 15 known-good (from 3+ tissues) + 3 known-low-quality + 2 edge cases (very large/small)
3. Verify:
   - Workers poll SQS and process different samples concurrently
   - Early stopping triggers on low-quality samples
   - DynamoDB records correct status for all samples
   - S3 bucket contains expected count files and logs
   - No duplicate processing (idempotency check: re-enqueue a completed sample)
4. Test error handling: enqueue a non-existent SRA ID; verify DLQ after 3 retries
5. Run DESeq2 normalization on completed samples to validate Stage 3

### 11.3 Phase 3: Medium-Scale Validation (100-200 samples, 1 tissue, 4-6 hours, ~$15-20)

**Goal:** Validate at realistic scale for one complete tissue, including normalization.

1. Select 200 SRA IDs for one tissue (e.g., liver tissues)
2. Launch 5-10 spot worker instances
3. Run full pipeline through normalization
4. Verify:
   - Processing completes for all samples (or fails gracefully)
   - Mapping rate distribution reasonable for the tissue
   - DESeq2 normalization produces valid output matrix
   - Normalized counts are biologically plausible: check known tissue-specific genes (ALB, AFP for liver; ACTB, GAPDH as housekeeping genes) [Source: variant-2]
   - Compare median expression levels against published references (e.g., GTEx) [Source: variant-2]
5. Measure actual throughput, resource utilization, and per-sample cost
6. Extrapolate total cost and time for full run

### 11.4 Phase 4: Spot Instance Resilience Test (50 samples, 2-3 hours, ~$5-10)

**Goal:** Validate spot interruption handling. [Source: variant-1]

1. Launch 5 spot instances, process 50 samples
2. Manually terminate 1-2 instances mid-processing (simulating spot interruption)
3. Verify:
   - Terminated samples' SQS messages become visible again
   - Replacement workers pick them up and reprocess
   - No data corruption or duplicate entries in DynamoDB
   - All 50 samples eventually complete

### 11.5 Phase 5: Full-Scale Production Run (~22-24 hours, ~$400-450)

1. Load all ~7,250 SRA IDs into SQS
2. Launch 50 spot instances
3. Monitor via CloudWatch dashboards and orchestrator script
4. After all tissues complete, run DESeq2 normalization for all 20 tissues
5. Final validation: spot-check normalized matrices, verify tissue sample counts

### 11.6 Validation Criteria [Source: variant-4]

| Metric | Expected Value |
|---|---|
| Overall success rate | >= 95% of samples complete without error |
| Mapping rate (successful samples) | 57-87% average depending on tissue |
| Early stopping terminations | ~3-5% of samples |
| OOM failures | < 2% of samples |
| Spot interruptions | < 3% of total compute time lost |
| Good-quality samples per tissue | >= 100 (from 400 candidates) |
| Total wall-clock time (50 workers) | ~22-24 hours |
| Total cost | ~$400-500 |

---

## 12. Monitoring and Observability

### 12.1 CloudWatch Dashboard

Key metrics:
- **SQS**: Messages visible (backlog), messages in-flight, DLQ depth, oldest message age
- **ASG**: Running instances, pending instances, spot interruptions
- **Custom metrics** (from worker scripts): Samples completed per hour, failure rate, mapping rate distribution, disk utilization per worker
- **Per-tissue progress**: Completion percentage heatmap

### 12.2 Alarms

| Alarm | Condition | Action |
|---|---|---|
| DLQ non-empty | Messages in DLQ > 0 | SNS notification for manual review |
| Worker count drop | Running instances < 40 for > 15 min with non-empty queue | Check spot capacity; consider fallback types |
| Queue stalled | Queue depth unchanged for 30 min with active workers | Investigate worker health |
| Disk usage critical | > 90% on any worker | SNS notification |
| High failure rate | > 10% of recent samples failing | Investigate error patterns |

### 12.3 Structured Worker Logs

Workers write JSON logs to CloudWatch Logs:
```json
{
  "sra_id": "SRR13696760",
  "stage": "alignment",
  "status": "completed",
  "mapping_rate": 87.3,
  "star_time_s": 842,
  "fastq_size_gb": 12.4,
  "worker_id": "i-0abc123def456",
  "timestamp": "2026-03-18T22:45:00Z"
}
```

### 12.4 Post-Run Analytics [Source: variant-4]

Query DynamoDB after completion to generate:
- Per-tissue mapping rate distributions
- Processing time histograms by SRA file size
- Failure categorization (download, low mapping, OOM, timeout, spot interruption)
- Cost attribution by tissue type

---

## 13. Operational Runbook [Source: variant-2]

### 13.1 Deployment Sequence

1. `terraform apply` — creates VPC, SQS, DynamoDB, S3, NFS server, ASG (desired=0)
2. Build STAR index on the NFS server (one-time, ~1-2 hours)
3. Run SRA ID population script to fill the SQS queue
4. Set ASG desired capacity to 50 to start workers
5. Monitor dashboard; adjust capacity as needed
6. When queue drains, workers self-terminate; ASG scales to 0
7. Run DESeq2 normalization for each tissue
8. `terraform destroy` (after confirming results are in S3)

### 13.2 Restarting After Failure

- Pipeline is fully idempotent: re-running and re-enqueueing is safe
- DynamoDB prevents duplicate processing of completed samples
- To retry DLQ samples: move messages from DLQ to main queue via AWS CLI

### 13.3 Scaling Adjustments

- If spot capacity is limited: mixed instance policy automatically falls back to r6a.2xlarge, r7i.2xlarge, r6i.2xlarge
- If NCBI throttles downloads: reduce worker count or add delays between retries
- For faster completion: increase max capacity (diminishing returns beyond ~50 due to NFS contention during initial index loading; stagger launches in batches of 10-15)

### 13.4 Extending the Atlas [Source: variant-4]

To add new tissues or additional samples:
- Add new SRA IDs to the SQS queue
- Launch workers (infrastructure is reusable)
- Run DESeq2 normalization on updated tissue collections
- STAR index, AMI, and all infrastructure can be reused without changes

---

## 14. Timeline and Deliverables

### 14.1 Execution Schedule

| Phase | Duration | Dependencies |
|---|---|---|
| Infrastructure setup (Terraform + Packer AMI) | 1 day | None |
| STAR index generation | 2-3 hours | Infrastructure ready |
| Manifest preparation (SRA metadata queries) | 1 day | None (parallel with infra) |
| Testing Phases 1-4 | 2 days | AMI + index ready |
| Full-scale execution | ~22-24 hours | All tests passed |
| DESeq2 normalization (all 20 tissues) | 2-3 hours | All samples processed |
| Validation and cleanup | 1 day | Normalization complete |
| **Total** | **~5-6 days** | |

### 14.2 Deliverables

1. **20 normalized gene expression matrices** (TSV files, one per tissue) — the Transcriptomics Atlas
2. **Per-sample metadata table** (DynamoDB export) with mapping rates, processing times, quality flags
3. **Terraform configuration** for reproducible infrastructure deployment
4. **Packer configuration + install scripts** for reproducible AMI build
5. **Pipeline scripts** (worker loop, early stopping monitor, orchestrator, DESeq2 normalization)
6. **Processing report**: sample counts per tissue, mapping rate distributions, quality filtering results, total costs, spot interruption statistics

---

## 15. Key Design Decisions Summary

| Decision | Choice | Rationale | Trade-off |
|---|---|---|---|
| Compute model | EC2 Spot (r7a.2xlarge) | Best cost-efficiency; 50-60% savings; validated at scale | Risk of interruption (~3% waste); mitigated by mixed instance policy |
| Index distribution | NFS on c6in.xlarge | Simple, fast (14 min for 50 workers), proven | Single point of failure; mitigated by S3 backup and EFS fallback option |
| Job distribution | Amazon SQS | Decoupled, fault-tolerant, serverless | At-least-once delivery requires DynamoDB idempotency check |
| Genome reference | Ensembl release 111 (toplevel) | 12x faster, 3x smaller index vs. release 108; <1% mapping rate difference | Newer release; less community validation than release 108 |
| Thread count | 8 per STAR job | Optimal cost-efficiency; efficiency drops beyond 8 threads (especially with SMT) | Could be faster with more cores but at worse cost-efficiency |
| Quality threshold | 30% mapping rate | Filters non-human/single-cell while retaining bulk RNA-seq | May exclude some legitimate but degraded samples |
| Early stopping | After 10% of reads | Saves ~23% alignment time | Small risk of false positives (samples that would improve beyond 10%) |
| BAM retention | Not stored | Saves 36-145 TB of S3 costs | Requires reprocessing from SRA if BAMs are needed later |
| Normalization | DESeq2 per tissue, batch | Requires cross-sample size factor estimation | Barrier synchronization point; all samples must complete before normalization |
| EBS sizing | 550 GB (or 200 GB with dual queue) | Accommodates worst-case FASTQ expansion (17x) | 97% of files need < 200 GB; single-queue approach over-provisions |

---

## Constitutional Review

### 1. Every trade-off explicitly acknowledged with pros and cons
**SATISFIED.** Trade-offs are documented for: AMI vs. Docker (Section 2.1.3), NFS vs. EFS vs. S3 (Section 5.2), single vs. dual queue (Section 3.1), single-AZ vs. multi-AZ (Section 1.3), public vs. private subnet (Section 9.4), and all key design decisions (Section 15).

### 2. No section purely aspirational — each has a concrete next step
**SATISFIED.** Each section includes actionable specifications: Packer build file (Section 2.1.3), Terraform module structure (Section 9.1), STAR commands (Section 2.3), DESeq2 R code (Section 2.4), worker loop pseudocode (Section 3.2), and testing phases with specific sample counts and durations (Section 11).

### 3. Risks identified in any source plan appear in the merged plan
**SATISFIED.** All identified risks are present: spot interruptions (Section 4.5), OOM failures (Section 6.2), STAR hangs (Section 6.2, from variant-3), NCBI metadata false positives (Section 2.1.2), disk exhaustion (Section 6.1), NFS single point of failure (Section 5.2), cross-AZ transfer costs (Section 5.1), and BAM storage costs if retained (Section 8.2).

### 4. Self-consistent — no section contradicts another
**SATISFIED.** Verified: EBS sizing (550 GB) is consistent across Sections 4.3, 8.1, and 10.2. Worker count (50) is consistent across Sections 1.1, 4.4, 10.1, and 11.5. Cost estimates reference the same unit prices throughout. The dual queue optimization is presented as optional in all mentions.

### 5. When resolving disagreement, correction verified in every section
**SATISFIED.** The cost estimate uses variant-4's conservative approach (including EBS throughput add-on) consistently in Section 10. The mixed instance policy from variant-2 appears in both Section 4.4 (ASG config) and Section 13.3 (scaling adjustments). The DynamoDB GSI from variant-2 appears in both Section 3.4 (normalization trigger) and Section 9.2 (schema).
