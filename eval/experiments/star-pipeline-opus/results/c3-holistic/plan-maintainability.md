# Plan

## AWS-Based RNA-seq Pipeline for the Human Transcriptomics Atlas

### 1. Architecture Overview

The pipeline processes ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three sequential stages: download/convert, STAR alignment, and DESeq2 normalization. The architecture uses AWS-native services in us-east-1 (co-located with NCBI SRA data) to minimize data transfer costs and latency.

**Core AWS services:**

| Service | Role |
|---|---|
| Amazon SQS | Job queue holding SRA IDs to process |
| EC2 Spot Instances (Auto Scaling Group) | Worker nodes running the per-sample pipeline |
| Amazon S3 | Persistent storage for results (gene counts, logs, normalized matrices) |
| Amazon DynamoDB | Sample tracking, processing metadata, idempotency |
| NFS server (EC2 instance) | Distribution of the STAR genome index to workers |
| Amazon CloudWatch | Metrics collection, alarms, dashboards |
| Terraform | Infrastructure-as-code for all resources |

**Data flow summary:**

```
NCBI SRA (S3, us-east-1)
    │
    ▼
┌─────────────────────────────────────────────────────────┐
│  SQS Queue (SRA IDs, grouped by tissue)                 │
└────────────────────┬────────────────────────────────────┘
                     │  poll
                     ▼
┌─────────────────────────────────────────────────────────┐
│  EC2 Spot Workers (Auto Scaling Group)                  │
│  ┌───────────────────────────────────────────────────┐  │
│  │ 1. prefetch SRA → local EBS                       │  │
│  │ 2. fasterq-dump SRA → FASTQ on local EBS          │  │
│  │ 3. STAR align FASTQ → GeneCounts (index via NFS)  │  │
│  │ 4. Upload ReadsPerGene.out.tab + logs → S3        │  │
│  │ 5. Record metadata → DynamoDB                     │  │
│  │ 6. Delete local intermediates                     │  │
│  └───────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────┘
                     │
                     ▼
┌─────────────────────────────────────────────────────────┐
│  S3 Bucket: per-tissue gene count files                 │
└────────────────────┬────────────────────────────────────┘
                     │  after all samples complete
                     ▼
┌─────────────────────────────────────────────────────────┐
│  DESeq2 normalization (single R job per tissue)         │
│  → Normalized expression matrices (TSV) → S3            │
└─────────────────────────────────────────────────────────┘
```

---

### 2. Pipeline Orchestration

#### 2.1 Job Queue Design

SRA IDs are loaded into an SQS queue, organized by tissue type. Each message contains:

```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "attempt": 1
}
```

**Queue configuration:**
- Visibility timeout: 90 minutes (exceeds the worst-case single-sample processing time for the largest 30 GB files)
- Dead-letter queue (DLQ): after 3 failed attempts, messages move to DLQ for manual inspection
- Message retention: 14 days

A Python orchestration script populates the queue from a manifest CSV listing all ~7,250 SRA IDs with tissue labels. The manifest is version-controlled and serves as the single source of truth for the input dataset.

#### 2.2 Worker Lifecycle

Each EC2 worker instance follows this lifecycle:

1. **Boot** from a custom AMI containing all pre-installed software (SRA Toolkit, STAR 2.7.10b, Python worker script)
2. **Mount NFS** share from the index server to access the STAR genome index
3. **Load STAR index** into shared memory (5-10 minutes, one-time cost per instance)
4. **Poll SQS** in a loop:
   - Receive one message
   - Execute the three-stage pipeline for that SRA ID
   - On success: delete the message, upload results to S3, write metadata to DynamoDB
   - On failure: let the message return to the queue (visibility timeout expiry) or explicitly release it
5. **Shutdown** when the queue is empty (checked by polling; after N consecutive empty receives, the worker self-terminates by signaling the Auto Scaling Group)

**Key design decision:** Each worker processes one sample at a time in a sequential loop. This simplifies error handling and resource management. Parallelism comes from running many workers concurrently, not from within a single worker. Based on experimental results from the research papers, 8 vCPUs dedicated to a single STAR alignment provides the best cost-efficiency; additional threads yield diminishing returns, especially with SMT.

#### 2.3 Dependencies Between Stages

**Per-sample stages** (stages 1-2) are strictly sequential and run within a single worker. There is no benefit to separating download and alignment onto different machines because:
- The FASTQ intermediate files are large (7.5x the SRA file on average, up to 17x for outliers), making network transfer between stages expensive
- The STAR index must already be in memory, so there is no advantage to using a cheaper instance for downloads
- Local-disk I/O is faster than any network transfer for intermediate files

**Cross-sample stage** (stage 3, normalization) depends on all per-sample stages completing for a given tissue type. This dependency is managed by:
- Querying DynamoDB for completion status per tissue
- A lightweight coordinator Lambda or cron job that checks tissue completeness and triggers normalization when all qualifying samples for a tissue are done

#### 2.4 Auto Scaling

The Auto Scaling Group (ASG) is configured with:
- **Min capacity:** 0
- **Max capacity:** 50 (adjustable; matches NFS distribution capacity)
- **Desired capacity:** set to target parallelism (e.g., 40 workers for the production run)
- **Scaling policy:** SQS-based. Scale in when ApproximateNumberOfMessagesVisible approaches 0. Workers self-terminate gracefully after draining work.

Spot instance interruption handling: workers catch the 2-minute Spot termination notice, abandon the current SRA message (making it visible again in SQS), and shut down cleanly. The sample will be retried by another worker.

---

### 3. Resource Management

#### 3.1 Instance Sizing for Workers

Based on the benchmarking results from Kica et al. (2025), the recommended instance type is:

| Parameter | Value |
|---|---|
| Instance type | **r7a.2xlarge** |
| vCPUs | 8 |
| Physical cores | 8 (no SMT) |
| RAM | 64 GiB |
| On-demand price | ~$0.6086/hr |
| Spot price (typical) | ~$0.18-0.25/hr (60-70% discount) |

**Why r7a.2xlarge:**
- 64 GiB RAM is sufficient for the STAR index (~29.5 GiB for Ensembl release 111) plus working memory for alignment (typically 1-2 GiB for BAM sorting, up to 20 GiB for outliers), plus space for OS and other processes
- 8 physical cores (AMD EPYC) without SMT avoids the efficiency degradation observed at higher thread counts
- High memory-per-CPU ratio matches STAR's resource profile, avoiding CPU idle time during the memory-dominated alignment phase
- Latest-generation AMD processors provide the fastest per-core performance in this memory class

#### 3.2 Storage per Worker

Each worker attaches an EBS volume:

| Parameter | Value |
|---|---|
| Volume type | gp3 |
| Size | 550 GiB |
| Throughput | 500 MiB/s |
| IOPS | 3,000 |

**Sizing rationale:**
- Largest SRA file: 30 GB compressed
- FASTQ expansion: up to 17x in outlier cases → 510 GB
- fasterq-dump needs temporary space during conversion
- 550 GiB accommodates the worst case with margin

The EBS volume is created at instance launch and destroyed at termination. Using gp3 with explicit throughput/IOPS provisioning ensures consistent I/O performance for fasterq-dump (I/O-intensive) and STAR (sequential read patterns).

#### 3.3 NFS Index Server

| Parameter | Value |
|---|---|
| Instance type | c6in.xlarge |
| Purpose | Serve the 29.5 GiB STAR index to all workers via NFS |
| Network | Up to 30 Gbps (enhanced networking) |
| Storage | 100 GiB gp3 EBS for the index files |

The NFS server hosts the pre-computed STAR genome index (Ensembl release 111, toplevel). Workers mount this NFS share at boot and STAR loads the index from NFS directly into RAM. A single c6in.xlarge can distribute the index to 50 concurrent workers in approximately 14 minutes.

**Why NFS over alternatives:**
- Workers load the index into memory once and then process many samples; the NFS server is only heavily utilized during the startup burst
- Simpler than baking the index into the AMI (which would make the AMI 30+ GiB and slow to launch)
- Simpler than S3 download-to-local-disk (which adds per-worker EBS cost and startup time)
- Amazon EFS would work but is significantly more expensive for burst read patterns

**Availability note:** The NFS server is a single point of failure. For production, place it in the same availability zone as the ASG workers. If it goes down, workers cannot start — but running workers are unaffected since the index is already in memory. For added resilience, a standby NFS instance in a second AZ can be pre-configured.

#### 3.4 STAR Index Build (One-Time)

The genome index is built once before any alignment:

```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir /index/hg38_release111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 60000000000
```

This runs on any instance with 64+ GiB RAM and takes approximately 30-60 minutes. The resulting index (~29.5 GiB) is stored on the NFS server's EBS volume and also backed up to S3.

**Important:** Use Ensembl release 111 (not 108). Release 111 produces an index that is 29.5 GiB versus 85 GiB for release 108, and alignment is 12x faster on average, with nearly identical mapping rates (<1% difference). This is because between releases 109 and 110, many unlocalized scaffolds were assigned to chromosomes, simplifying the index.

---

### 4. Per-Sample Processing Detail

#### 4.1 Stage 1: Download and Convert

```bash
# Download SRA file from NCBI (data is on S3 in us-east-1)
prefetch --max-size 35G ${SRA_ID} -O /data/sra/

# Convert to paired-end FASTQ
fasterq-dump --split-files --threads 8 --temp /data/tmp \
    /data/sra/${SRA_ID}/${SRA_ID}.sra -O /data/fastq/

# Compress FASTQ files (optional, saves disk space before alignment)
# Not strictly necessary if disk is large enough; STAR can read uncompressed

# Clean up SRA file
rm -rf /data/sra/${SRA_ID}
```

**Error handling:**
- Network failures during prefetch: retry up to 3 times with exponential backoff (prefetch has built-in retry logic; supplement with wrapper script)
- Corrupt or empty SRA files: detect by checking fasterq-dump exit code and output file sizes; log and skip
- Disk space exhaustion: check available space before starting; skip files estimated to exceed capacity (based on SRA metadata size field)

**Timing:** Download takes 1-15 minutes depending on file size; fasterq-dump conversion takes 2-30 minutes.

#### 4.2 Stage 2: Alignment with STAR

```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/index/hg38_release111 \
     --readFilesIn /data/fastq/${SRA_ID}_1.fastq /data/fastq/${SRA_ID}_2.fastq \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /data/star_output/${SRA_ID}_
```

**Key parameters:**
- `--runThreadN 8`: use all 8 physical cores
- `--quantMode GeneCounts`: produce `ReadsPerGene.out.tab` with per-gene read counts (the primary output needed for DESeq2)
- `--outSAMtype BAM SortedByCoordinate`: produce sorted BAM (useful for QC; can be omitted if only counts are needed, which would significantly reduce disk I/O and runtime)

**Early stopping optimization (critical for cost savings):**

A monitoring sidecar process reads STAR's `Log.progress.out` file during alignment. This file reports the intermediate mapping rate as reads are processed. The early stopping logic is:

1. Wait until at least 10% of total reads have been processed
2. If the uniquely mapped rate is below 30%, terminate the STAR process
3. Log the termination reason and mark the sample as "low_mapping_rate" in DynamoDB

This optimization saves approximately 23% of total alignment compute time across the full dataset. The 30% threshold is appropriate for the Transcriptomics Atlas use case; samples below this threshold are typically single-cell data that passed metadata filters or genuinely non-human contamination.

```python
# Early stopping monitor (simplified)
import time, os, signal

def monitor_star(star_pid, progress_file, threshold=0.30, min_pct_reads=0.10):
    while True:
        time.sleep(30)
        if not os.path.exists(progress_file):
            continue
        # Parse Log.progress.out for current mapping rate
        mapping_rate, pct_processed = parse_progress(progress_file)
        if pct_processed >= min_pct_reads and mapping_rate < threshold:
            os.kill(star_pid, signal.SIGTERM)
            return "early_stopped", mapping_rate
    return "completed", mapping_rate
```

**Timing:** Alignment takes 5-120 minutes depending on file size (median ~15 minutes for a typical 2-5 GiB SRA file).

#### 4.3 Stage 3: Upload and Cleanup

After alignment:

1. Upload `${SRA_ID}_ReadsPerGene.out.tab` to `s3://atlas-results/{tissue}/counts/`
2. Upload `${SRA_ID}_Log.final.out` to `s3://atlas-results/{tissue}/logs/`
3. Write metadata to DynamoDB:
   - SRA ID, tissue, processing status, mapping rate, number of input reads, number of uniquely mapped reads, total time, instance ID, timestamp
4. Delete all local files: FASTQ, BAM, STAR outputs

**Storage lifecycle:** No intermediate files persist on the worker between samples. The EBS volume is reused for the next sample in the polling loop.

---

### 5. Normalization (Stage 3: DESeq2)

Normalization is a cross-sample operation that runs once per tissue type after all qualifying samples have been aligned.

#### 5.1 Trigger

A coordinator process (AWS Lambda on a 15-minute schedule, or a manual trigger) checks DynamoDB:
- For each tissue: count samples with status = "completed" and mapping_rate >= 30%
- When the count reaches the target (100-200 qualifying samples per tissue), trigger normalization

#### 5.2 Execution

Run on a single instance (e.g., r7a.large, 2 vCPU, 16 GiB RAM) or as an ECS Fargate task with an R environment:

```r
library(DESeq2)

# Read all ReadsPerGene.out.tab files for a tissue
# STAR GeneCounts output has 4 columns: gene_id, unstranded, sense, antisense
# Select the appropriate strand column based on library preparation

count_files <- list.files("s3://atlas-results/{tissue}/counts/", full.names=TRUE)
count_matrix <- build_count_matrix(count_files)  # genes x samples

# Create DESeq2 dataset (minimal design, no differential expression)
col_data <- data.frame(sample = colnames(count_matrix), row.names = colnames(count_matrix))
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = col_data, design = ~ 1)

# Size factor normalization
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(normalized_counts,
            file = paste0(tissue, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

**Note on design formula:** The existing DESeq2 script uses `~ condition` with stimulus/control groups and tximport for Salmon. For the atlas, we use STAR's GeneCounts directly (not Salmon/tximport) and a `~ 1` intercept-only design since normalization does not require a contrast — we only need size-factor-normalized counts as baseline expression levels.

#### 5.3 Output

Per-tissue TSV files uploaded to `s3://atlas-results/{tissue}/normalized/`:
- `{tissue}_normalized_counts.tsv` — genes (rows) x samples (columns), DESeq2 size-factor normalized
- `{tissue}_sample_metadata.tsv` — SRA IDs, mapping rates, read counts, processing timestamps

---

### 6. Error Handling

#### 6.1 Error Categories and Responses

| Error | Detection | Response |
|---|---|---|
| **Download failure** (network timeout, SRA unavailable) | Non-zero exit code from prefetch | Retry (SQS re-delivery, up to 3 attempts) |
| **Corrupt SRA file** | fasterq-dump fails or produces empty FASTQ | Mark as "corrupt" in DynamoDB, send to DLQ |
| **Disk space exhaustion** | Pre-flight size check or fasterq-dump failure | Skip file, log warning; consider larger EBS for retry |
| **Low mapping rate** | Early stopping monitor detects < 30% after 10% of reads | Terminate STAR, mark "low_mapping_rate", delete message (not a retry candidate) |
| **STAR crash / OOM** | Non-zero exit code, no output files | Retry once; if persistent, mark "star_failure" in DynamoDB |
| **Spot interruption** | EC2 metadata service 2-minute warning | Abandon SQS message (it becomes visible again), graceful shutdown |
| **NFS unavailable** | Mount failure at boot or I/O error during index load | Worker cannot start; ASG replaces instance; alert via CloudWatch |

#### 6.2 Idempotency

Before processing an SRA ID, the worker checks DynamoDB:
- If the SRA ID already has status "completed", delete the SQS message without processing (handles duplicate deliveries)
- If it has status "in_progress" with a recent timestamp, skip (another worker is handling it)
- This prevents duplicate work and ensures exactly-once processing semantics

#### 6.3 Dead Letter Queue

After 3 failed attempts, messages move to the DLQ. A periodic review process examines DLQ contents to identify:
- Systematic issues (e.g., NCBI service outage affecting many downloads)
- Individual problematic SRA IDs (corrupt files, unexpectedly large files)

---

### 7. Quality Filtering

Quality filtering happens at multiple stages:

#### 7.1 Pre-pipeline (Metadata-Level)

- SRA metadata queries filter for: human origin, Illumina platform, paired-end layout, compressed size 200 MB–30 GB
- Up to 400 SRA IDs sampled per tissue to account for ~50% attrition through quality filtering
- Known false-positive patterns (single-cell libraries mislabeled as bulk RNA-seq) are excluded where identifiable from metadata

#### 7.2 During Alignment (Early Stopping)

- Monitor `Log.progress.out` during STAR alignment
- Terminate if mapping rate < 30% after processing >= 10% of reads
- This catches non-human contamination, single-cell data, and severely degraded samples
- Saves ~23% of total alignment compute time

#### 7.3 Post-Alignment (Final Filtering)

- From `Log.final.out`, extract: uniquely mapped %, multi-mapped %, total reads
- Exclude samples with:
  - Uniquely mapped reads < 30% (final, not just early estimate)
  - Total input reads < 1 million (too shallow for meaningful expression quantification)
  - Abnormal read length distribution (suggests trimming issues or adapter contamination)
- Target: retain 100-200 high-quality samples per tissue from the initial 400 candidates

#### 7.4 During Normalization

- DESeq2's size factor estimation can identify extreme outlier samples
- Inspect size factors; exclude samples with size factors > 3 standard deviations from the tissue median
- PCA visualization of normalized counts to detect batch effects or mislabeled tissues

---

### 8. Cost Estimation

#### 8.1 Compute Costs (Alignment Workers)

Based on experimental data from Kica et al.:
- 1,000 SRA files (2.35 TB) on 20 r7a.2xlarge EC2 instances: 138.6 hours total wall-clock, ~$96 (on-demand) including $11 EBS
- Extrapolating to 7,250 files (~17 TB): approximately 7.25x the compute

| Component | On-Demand | Spot (~65% discount) |
|---|---|---|
| EC2 compute (r7a.2xlarge) | ~$616 | ~$216 |
| EBS volumes (gp3, 550 GiB per worker) | ~$80 | ~$80 |
| **Subtotal (alignment)** | **~$696** | **~$296** |

With early stopping optimization (23% savings on alignment time, which is 70-75% of total pipeline time), effective compute savings are approximately 16-17% of the total:

| | On-Demand | Spot |
|---|---|---|
| Without early stopping | ~$696 | ~$296 |
| With early stopping | ~$580 | ~$247 |

#### 8.2 Infrastructure Costs

| Component | Estimated Cost |
|---|---|
| NFS server (c6in.xlarge, ~24-48 hours) | $8-16 |
| SQS (7,250 messages, minimal) | < $1 |
| DynamoDB (7,250 writes + reads, on-demand) | < $1 |
| S3 storage (gene counts, ~5 GB total) | < $1/month |
| S3 storage (logs, ~2 GB total) | < $1/month |
| Data transfer (within us-east-1) | ~$15 (NFS cross-AZ index distribution) |
| DESeq2 normalization (20 tissue runs) | < $5 |
| CloudWatch | < $5 |

#### 8.3 Total Estimated Cost

| Scenario | Estimated Total |
|---|---|
| On-demand instances, no optimizations | ~$720 |
| On-demand + early stopping | ~$600 |
| Spot instances + early stopping | **~$280** |
| Spot + early stopping + aggressive filtering | ~$250 |

**Wall-clock time** (at 40 concurrent workers): approximately 24-36 hours for the full dataset.

---

### 9. Testing Approach

#### 9.1 Unit Test: Single Sample (1 file)

**Goal:** Validate end-to-end pipeline mechanics on a single SRA file.

- Select one known-good SRA ID (e.g., from the existing SLURM runs)
- Run on a single r7a.2xlarge instance manually (no SQS, no ASG)
- Verify: SRA download, FASTQ conversion, STAR alignment with GeneCounts, expected output files
- Compare `ReadsPerGene.out.tab` against the known result from the HPC pipeline
- Check: mapping rate, gene count values, file formats

**Cost:** ~$0.10-0.50

#### 9.2 Integration Test: Small Batch (10-20 files, 1-2 tissues)

**Goal:** Validate the orchestration layer (SQS, DynamoDB, S3, ASG).

- Load 10-20 SRA IDs (mix of known-good and known-bad files) into SQS
- Launch ASG with 2-3 workers
- Verify:
  - SQS messages consumed correctly
  - DynamoDB records created with correct metadata
  - Results uploaded to correct S3 paths
  - Early stopping triggers on low-quality files
  - Failed downloads retry and eventually reach DLQ
  - Spot interruption handling (can simulate by terminating an instance mid-processing)
- Run DESeq2 normalization on the resulting counts

**Cost:** ~$2-5

#### 9.3 Medium-Scale Validation (200-500 files, 3-4 tissues)

**Goal:** Validate performance at moderate scale, estimate full-run costs, identify bottlenecks.

- Load 200-500 SRA IDs across 3-4 diverse tissues
- Launch ASG with 10-15 workers
- Monitor:
  - Worker utilization (CloudWatch CPU, memory, disk I/O)
  - NFS server load during index distribution burst
  - SQS message processing rate
  - Spot interruption frequency and recovery
  - Total cost vs. extrapolated estimate
- Validate normalization output quality (PCA plots, known gene expression patterns)

**Cost:** ~$20-40

#### 9.4 Full Production Run (7,250 files, 20 tissues)

- Load all SRA IDs
- Launch ASG with 40 workers
- Active monitoring via CloudWatch dashboard
- Expected duration: 24-36 hours
- Manual review of DLQ contents after completion

---

### 10. Infrastructure as Code

All infrastructure is defined in Terraform:

```
terraform/
├── main.tf              # Provider, backend configuration
├── variables.tf         # Configurable parameters (instance type, ASG size, etc.)
├── vpc.tf               # VPC, subnets, security groups
├── sqs.tf               # Job queue + dead-letter queue
├── dynamodb.tf          # Sample tracking table
├── s3.tf                # Results bucket
├── nfs.tf               # NFS server instance + EBS
├── asg.tf               # Auto Scaling Group, launch template
├── iam.tf               # IAM roles (EC2 → SQS, S3, DynamoDB)
├── cloudwatch.tf        # Dashboards, alarms
├── ami.tf               # AMI build specification (Packer)
└── outputs.tf           # SQS URL, S3 bucket name, etc.
```

The worker AMI is built with Packer and contains:
- SRA Toolkit 3.x
- STAR 2.7.10b
- Python 3.x with boto3 (worker script)
- NFS client utilities
- CloudWatch agent

---

### 11. Maintainability Assessment

#### 11.1 Modularity Strengths

**Well-separated concerns with clear interfaces:**

1. **Input selection** (manifest CSV) is fully decoupled from processing. Changing the tissue list, adding new SRA IDs, or adjusting selection criteria requires only editing the manifest — no pipeline code changes.

2. **Per-sample processing** is stateless and independent. Each worker processes one SRA ID at a time with no cross-sample dependencies. This makes it trivially parallelizable and easy to test in isolation.

3. **Queue-based decoupling** between the job submission layer and the worker layer means either side can be modified independently. The SQS message format is the contract.

4. **Normalization** is a separate stage that only depends on the S3 output format of the alignment stage. It can be re-run independently (e.g., with different filtering criteria) without reprocessing alignment.

5. **Infrastructure and application are separated.** Terraform manages AWS resources; the worker script manages bioinformatics logic. Either can evolve independently.

#### 11.2 Modularity Weaknesses and Risks

**Tight coupling: Worker script encompasses too many responsibilities.**

The worker script (Python) currently handles SQS polling, SRA download, FASTQ conversion, STAR execution, early stopping monitoring, S3 upload, DynamoDB writes, error handling, and cleanup. This monolithic worker script is the most likely source of maintenance problems. A bug in S3 upload logic requires redeploying the entire AMI.

*Mitigation:* Structure the worker as a set of composable shell scripts or Python modules, each handling one pipeline stage. The orchestration loop calls them sequentially. Each module can be tested independently.

```
worker/
├── orchestrator.py      # SQS polling loop, error handling, DynamoDB
├── stages/
│   ├── download.py      # prefetch + fasterq-dump
│   ├── align.py         # STAR execution + early stopping
│   └── upload.py        # S3 upload + cleanup
├── config.py            # All configurable parameters
└── tests/
    ├── test_download.py
    ├── test_align.py
    └── test_upload.py
```

**Tight coupling: NFS server as a single point of failure.**

The NFS index server is a runtime dependency for worker initialization. If it fails, no new workers can start. There is no automated failover.

*Mitigation:* Back up the index to S3. Add a fallback path in the worker boot script: if NFS mount fails, download the index from S3 to local EBS (slower startup but functional). For a future iteration, consider Amazon FSx for Lustre which can be backed by S3 and provides automated redundancy.

**Unclear boundary: Quality filtering logic is distributed across multiple stages.**

Filtering decisions are made during metadata selection (pre-pipeline), during alignment (early stopping), after alignment (mapping rate thresholds), and during normalization (outlier detection). There is no single place that defines "what constitutes a good sample." Changing quality criteria requires modifications in multiple locations.

*Mitigation:* Define all quality thresholds in a single configuration file:

```yaml
quality_thresholds:
  early_stopping:
    min_pct_reads_processed: 0.10
    min_mapping_rate: 0.30
  post_alignment:
    min_uniquely_mapped_pct: 0.30
    min_total_reads: 1000000
  normalization:
    max_size_factor_zscore: 3.0
```

Each stage reads from this config. The DynamoDB record stores the threshold version used, enabling reproducibility.

**Decision that will make future changes expensive: Custom AMI.**

The AMI bakes in specific software versions (STAR 2.7.10b, SRA Toolkit 3.x). Updating any tool version requires rebuilding the AMI and updating the launch template. This is a deliberate trade-off for faster instance boot times, but it increases the cost of software updates.

*Mitigation:* Use a Packer build pipeline (triggered by CI/CD) that produces versioned AMIs. Tag each AMI with the software versions it contains. The launch template references a specific AMI ID stored as a Terraform variable, making version changes explicit and auditable.

*Alternative for future consideration:* Container-based workers (ECS/Fargate) would allow faster iteration on software versions by pushing new Docker images, at the cost of slightly higher per-task overhead and more complex resource management (as shown in the serverless paper: ECS Fargate was ~32% more expensive due to older CPUs and less precise resource control).

**Decision that will make future changes expensive: STAR-specific architecture.**

The entire pipeline is optimized for STAR's unique resource profile (large shared memory index, specific thread scaling behavior). If the project needed to switch to an alternative aligner (HiSat2, Salmon, or a future tool), the instance sizing, NFS infrastructure, early stopping logic, and memory allocation would all need to change.

*Mitigation:* This coupling is largely unavoidable — the optimizations are valid precisely because they exploit STAR's specific characteristics. However, abstract the aligner interface:

```python
class Aligner:
    def load_index(self, index_path): ...
    def align(self, fastq_r1, fastq_r2, output_dir, threads): ...
    def get_gene_counts(self, output_dir) -> str: ...  # path to counts file
    def supports_early_stopping(self) -> bool: ...
```

This would localize aligner-specific logic and make it feasible to swap aligners for experimentation (e.g., comparing STAR results to Salmon pseudoalignment on the same inputs).

#### 11.3 Reusability

**What is reusable:**
- The SQS → ASG → DynamoDB orchestration pattern is generic and applicable to any embarrassingly parallel bioinformatics pipeline (variant calling, ChIP-seq, ATAC-seq)
- The Terraform modules for VPC, SQS, DynamoDB, and ASG
- The spot instance interruption handling logic
- The early stopping pattern (monitoring a progress file and terminating a subprocess) is applicable to any long-running aligner that reports intermediate metrics

**What is not reusable:**
- STAR-specific parameters (thread count, memory sizing, index distribution via NFS)
- The specific SRA download logic (SRA Toolkit is NCBI-specific)
- DESeq2 normalization approach (atlas-specific; other pipelines may need differential expression analysis)

#### 11.4 Analyzability

**Strengths:**
- DynamoDB provides a complete audit trail: every sample's processing status, timing, mapping rate, and error details
- CloudWatch metrics enable real-time monitoring of worker fleet health
- Per-sample logs in S3 enable post-hoc analysis of any individual failure

**Gaps:**
- No built-in cost tracking per tissue type (CloudWatch metrics don't natively tag EC2 costs by SQS message content). *Mitigation:* Add cost allocation tags to instances and log instance-hours per tissue in DynamoDB.
- No automated summary report. *Mitigation:* Add a post-processing Lambda that queries DynamoDB and generates a summary: samples processed per tissue, success rates, average mapping rates, total cost, and any samples in the DLQ.

#### 11.5 Testability

**Strengths:**
- Per-sample processing is fully deterministic given the same input SRA file and STAR index → results are reproducible
- Each pipeline stage can be tested independently on a local machine (no AWS dependencies for the bioinformatics logic)
- The graduated testing approach (1 → 20 → 500 → 7,250 files) de-risks the production run

**Gaps:**
- No mock/stub for SRA download in local testing (requires network access to NCBI). *Mitigation:* Cache a few small SRA files locally for integration testing.
- Early stopping logic is difficult to unit test because it requires a running STAR process. *Mitigation:* Test against pre-recorded `Log.progress.out` files from known-good and known-bad samples.

---

### 12. Operational Runbook

#### 12.1 Launching a Production Run

1. Verify NFS server is running and index is accessible: `showmount -e {nfs-ip}`
2. Load SRA IDs into SQS: `python load_queue.py --manifest manifest.csv --queue-url {url}`
3. Set ASG desired capacity: `aws autoscaling set-desired-capacity --auto-scaling-group-name atlas-workers --desired-capacity 40`
4. Monitor CloudWatch dashboard for worker count, SQS depth, error rate
5. When SQS reaches 0 and all workers self-terminate, verify DynamoDB completion counts
6. Review DLQ for failed samples
7. Trigger normalization for completed tissues

#### 12.2 Monitoring Alerts

| Alert | Condition | Action |
|---|---|---|
| High DLQ depth | > 50 messages in DLQ within 1 hour | Investigate systematic failure (NCBI outage?) |
| Worker crash loop | Instance terminated and replaced > 3 times in 30 min | Check AMI, NFS availability |
| Spot capacity unavailable | ASG cannot fulfill desired capacity for > 1 hour | Consider adding fallback instance types (r6a.2xlarge, r7i.2xlarge) or partial on-demand |
| NFS server unreachable | Health check fails | Restart or replace from backed-up index |

---

### 13. Summary of Key Design Decisions

| Decision | Rationale | Trade-off |
|---|---|---|
| EC2 Spot over On-Demand | 60-70% cost reduction | Risk of interruption (mitigated by SQS retry) |
| r7a.2xlarge (8 vCPU, 64 GiB) | Best cost-efficiency per benchmarks | Larger instances could process big files faster but waste resources on small files |
| NFS for index distribution | Simple, fast, avoids per-worker download | Single point of failure |
| Ensembl release 111 | 29.5 GiB index (vs 85 GiB), 12x faster alignment | Must ensure GTF annotation version matches |
| SQS for job queue | Managed, durable, handles retries natively | No built-in job dependencies (normalization triggered separately) |
| One sample per worker at a time | Simple resource management, predictable behavior | Cannot overlap download of next file with alignment of current file |
| Early stopping at 30% mapping rate | 23% alignment time savings | Risk of false termination (mitigated by 10% minimum reads threshold) |
| Custom AMI (not containers) | Fastest boot, best performance, lowest cost | Slower iteration on software versions |
| gp3 EBS (550 GiB) per worker | Handles worst-case FASTQ expansion | Over-provisioned for 97% of files (most are < 10 GiB SRA) |
