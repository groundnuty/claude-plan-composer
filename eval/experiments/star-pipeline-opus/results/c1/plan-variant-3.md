# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### 1. Architecture Overview

The pipeline processes ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three sequential stages: download/convert, STAR alignment, and DESeq2 normalization. The architecture follows the proven cloud-native design from the NearData/Sano project, using EC2 spot instances as workers coordinated via SQS, with an NFS server distributing the STAR genome index.

**Key architectural components:**

| Component | AWS Service | Role |
|---|---|---|
| Job queue | Amazon SQS | Distributes SRA IDs to workers |
| Worker pool | EC2 Auto Scaling Group (spot) | Runs download → alignment pipeline per sample |
| STAR index server | EC2 instance + NFS | Serves the 29.5 GiB genome index to all workers |
| Results storage | Amazon S3 | Stores gene count files, BAM files, normalized matrices |
| Metadata & tracking | DynamoDB | Tracks per-sample processing status and metrics |
| Monitoring | CloudWatch | Instance-level CPU/memory metrics, alarms |
| Infrastructure | Terraform | Infrastructure-as-code deployment |
| Container image | Amazon ECR + custom AMI | Pre-installed SRA Toolkit, STAR 2.7.10b, R + DESeq2 |

**Data flow diagram:**

```
NCBI SRA (S3, us-east-1)
        │
        ▼
   ┌─────────┐     ┌──────────┐     ┌───────────┐
   │ prefetch │ ──▶ │fasterq-  │ ──▶ │   STAR    │ ──▶ GeneCounts
   │ (download│     │dump      │     │ alignment │     (ReadsPerGene.out.tab)
   │ .sra)    │     │(.fastq)  │     │ (.bam)    │
   └─────────┘     └──────────┘     └───────────┘
                                          │
                                          ▼
                                    S3 (per-sample
                                     count files)
                                          │
                                          ▼
                                   ┌────────────┐
                                   │  DESeq2    │ ──▶ Normalized
                                   │(per tissue)│     expression
                                   └────────────┘     matrices (TSV)
```

---

### 2. Pipeline Orchestration

#### 2.1 Job distribution via SQS

A controller script queries the NCBI SRA metadata database for each of the 20 tissue types, selecting up to 400 SRA accession IDs per tissue (to yield 100–200 good-quality samples after quality filtering). The selected SRA IDs are pushed as messages into an SQS queue, one message per SRA ID, with a message attribute indicating the tissue type.

**SQS configuration:**
- Visibility timeout: 90 minutes (exceeds the maximum expected per-sample processing time to prevent duplicate processing)
- Message retention: 14 days
- Dead-letter queue (DLQ): after 3 receive attempts, failed messages move to DLQ for manual review
- FIFO queue is not required; standard queue with at-least-once delivery is sufficient since DynamoDB tracks completed samples

#### 2.2 Worker loop

Each EC2 worker instance executes the following loop after initialization:

```
1. Mount NFS share containing STAR index
2. Load STAR genome index into shared memory (--genomeLoad LoadAndKeep)
3. Loop:
   a. Poll SQS for next SRA ID (long polling, 20s)
   b. If no message after timeout → terminate self (scale-in)
   c. Download SRA file:  prefetch <SRA_ID> --max-size 35G
   d. Convert to FASTQ:  fasterq-dump <SRA_ID> --split-files --threads 6
   e. Delete .sra file (reclaim disk space)
   f. Run STAR alignment with early stopping monitor
   g. Check mapping rate → if < 30%, mark as failed, skip to cleanup
   h. Upload ReadsPerGene.out.tab to S3: s3://<bucket>/<tissue>/counts/<SRA_ID>/
   i. Upload Log.final.out to S3: s3://<bucket>/<tissue>/logs/<SRA_ID>/
   j. Write metadata to DynamoDB (status, mapping rate, timing, file sizes)
   k. Delete all local intermediate files (FASTQ, BAM, temp)
   l. Delete SQS message (acknowledge completion)
4. On loop exit: signal Auto Scaling Group for termination
```

#### 2.3 Stage dependencies

- **Stages 1–2 (download/convert → alignment)** run sequentially within each worker for each sample. There is no cross-sample dependency; all samples are processed independently in parallel across the worker pool.
- **Stage 3 (normalization)** runs once per tissue type after all samples for that tissue have completed alignment. A separate lightweight process (Lambda function or small EC2 instance) monitors DynamoDB, and when all samples for a tissue are marked complete (or failed), it triggers the DESeq2 normalization step.

#### 2.4 DESeq2 normalization orchestration

For each tissue type:
1. A Lambda function queries DynamoDB for all successfully processed samples for the tissue (mapping rate ≥ 30%)
2. Downloads the ReadsPerGene.out.tab count files from S3
3. Launches a small EC2 instance (or ECS Fargate task) running R with DESeq2
4. Constructs a count matrix from all per-sample STAR GeneCounts files
5. Runs DESeq2 size factor normalization (adapted from the existing R script, replacing tximport/Salmon with direct STAR count import via `DESeqDataSetFromMatrix`)
6. Exports normalized count matrix as TSV to S3: `s3://<bucket>/<tissue>/atlas/<tissue>_normalized_counts.tsv`

**Adapted DESeq2 script (STAR GeneCounts path):**
```r
library(DESeq2)

# Read all ReadsPerGene.out.tab files for this tissue
count_files <- list.files(count_dir, pattern = "ReadsPerGene.out.tab", recursive = TRUE, full.names = TRUE)

# Build count matrix from STAR gene counts (column 2 = unstranded counts)
count_matrix <- do.call(cbind, lapply(count_files, function(f) {
  d <- read.table(f, header = FALSE, skip = 4)  # skip STAR summary lines
  setNames(d$V2, d$V1)
}))

# Create DESeq2 dataset and normalize
coldata <- data.frame(sample = colnames(count_matrix), row.names = colnames(count_matrix))
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = coldata, design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)
write.table(normalized_counts, file = output_path, sep = "\t", quote = FALSE, col.names = NA)
```

---

### 3. Resource Management

#### 3.1 Worker instances (alignment)

Based on the findings from Kica et al. (ICCS 2025), the optimal instance configuration is:

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | **r7a.2xlarge** | 8 vCPU (physical, no SMT), 64 GiB RAM, AMD EPYC 9R14. Fastest and cheapest for STAR alignment ($0.6086/hr on-demand). Best cost-efficiency among tested types. |
| Purchase model | **Spot instances** | 50–60% discount over on-demand. r7a.2xlarge has low interruption rate (~5 interruptions per 1000 files in experiments). |
| EBS volume | **550 GB gp3** | 500 MiB/s throughput, 3000 IOPS. Sufficient for largest FASTQ files (up to ~220 GB expanded from 30 GB SRA). |
| STAR threads | **8** | Matches physical core count. Efficiency drops above 8 threads on 8-core instances. |
| Worker count | **50** | Proven configuration; processes ~7,200 files in ~22 hours. |

**Why r7a.2xlarge:**
- STAR is memory-intensive: the 29.5 GiB index must reside in RAM, plus BAM sorting can require up to 20 GiB. The 64 GiB RAM provides sufficient headroom.
- 8 physical cores (no SMT) gives the best per-thread efficiency for STAR. SMT instances (e.g., m6a.4xlarge with 16 vCPUs on 8 physical cores) show reduced efficiency above 8 threads.
- The r7a family has 7th-gen AMD EPYC processors, which are the fastest available for this workload.

#### 3.2 NFS index server

| Parameter | Value |
|---|---|
| Instance type | c6in.xlarge (4 vCPU, 8 GiB RAM, up to 30 Gbps network) |
| EBS volume | 50 GB gp3 |
| Role | Hosts STAR genome index (29.5 GiB, Ensembl release 111 toplevel) via NFS |

A single c6in.xlarge can serve the 29.5 GiB index to 50 workers in ~14 minutes (initial load phase). Workers mount the NFS share and load the index directly into shared memory using STAR's `--genomeLoad LoadAndKeep` option. This avoids copying the index to each worker's local disk.

**Cost:** Running for the full experiment duration (~24 hours) costs ~$5 — negligible relative to the worker fleet.

**Alternative (future optimization):** Amazon EFS or S3 Express One-Zone could eliminate the need for a dedicated NFS server and reduce cross-AZ data transfer costs.

#### 3.3 DESeq2 normalization instance

| Parameter | Value |
|---|---|
| Instance type | r6a.large (2 vCPU, 16 GiB RAM) |
| Runtime | ~5–10 minutes per tissue type |

DESeq2 normalization is lightweight compared to alignment. A single small instance processes each tissue type sequentially (20 tissues × ~10 min = ~3.3 hours). Total cost: <$1.

#### 3.4 Storage provisioning

| Storage | Type | Size | Purpose | Lifecycle |
|---|---|---|---|---|
| Worker local disk | EBS gp3 | 550 GB per worker | SRA, FASTQ, BAM intermediates | Terminated with instance |
| Results bucket | S3 Standard | ~50 GB total | Gene count files, logs, normalized matrices | Permanent |
| NFS index volume | EBS gp3 | 50 GB | STAR genome index | Terminated after experiment |
| STAR index (shared memory) | RAM | 29.5 GiB per worker | Loaded from NFS at startup | Freed on instance termination |

---

### 4. Error Handling

#### 4.1 Download failures

| Scenario | Detection | Action |
|---|---|---|
| `prefetch` network timeout | Non-zero exit code | Retry up to 3 times with exponential backoff (30s, 60s, 120s) |
| SRA file not found / access denied | `prefetch` error message | Log to DynamoDB as `DOWNLOAD_FAILED`, delete SQS message, move to next |
| Corrupted SRA file | `fasterq-dump` failure | Log as `CONVERSION_FAILED`, clean up, proceed |
| Disk space exhaustion | Pre-check: verify ≥100 GB free before starting each sample | Skip oversized files (>25 GB SRA); if disk is full, log error and terminate gracefully |

#### 4.2 Alignment failures

| Scenario | Detection | Action |
|---|---|---|
| STAR crash / out of memory | Non-zero exit code, or BAM sorting OOM | Log as `ALIGNMENT_FAILED`. 1% of files may fail due to BAM sorting memory (observed in large-scale experiment). Record in DynamoDB. |
| Low mapping rate (early stopping) | Monitor `Log.progress.out` during alignment. After 10% of reads are processed, if mapping rate < 30%, kill STAR process. | Log as `LOW_MAPPING_RATE` with the observed rate. This optimization saves ~23% of total STAR compute time. |
| STAR hangs (no progress) | Watchdog timer: if no update to `Log.progress.out` for 30 minutes, kill process | Log as `ALIGNMENT_TIMEOUT` |

**Early stopping implementation:**
```bash
# Background monitor process
while STAR is running; do
  if Log.progress.out exists && processed_reads > 10% of total; then
    mapping_rate=$(parse Log.progress.out)
    if mapping_rate < 30%; then
      kill STAR_PID
      echo "Early stopped: mapping rate ${mapping_rate}% < 30%"
      break
    fi
  fi
  sleep 10
done
```

#### 4.3 Spot instance interruptions

| Scenario | Detection | Action |
|---|---|---|
| Spot interruption (2-min warning) | EC2 metadata endpoint polling or CloudWatch event | The interrupted sample's SQS message becomes visible again after the visibility timeout expires (90 min). Another worker picks it up. |
| Repeated interruptions | Auto Scaling Group health checks | ASG automatically replaces terminated instances. Instance diversification (multiple AZs) reduces correlated interruptions. |

**Impact:** In the large-scale experiment (7,216 files, 50 workers), 138 interruptions occurred but resulted in only 2.9% wasted compute time. The per-file mean processing time of ~8 minutes means most interrupted work is small.

#### 4.4 DynamoDB idempotency

Before processing, workers check DynamoDB for the SRA ID status. If already marked `COMPLETED`, the message is deleted without reprocessing. This handles the at-least-once delivery semantics of SQS standard queues.

---

### 5. Data Flow and Intermediate Storage Lifecycle

#### 5.1 Per-sample file lifecycle on worker local disk

```
Step 1: prefetch
  Creates: /data/<SRA_ID>/<SRA_ID>.sra           (200 MB – 30 GB)

Step 2: fasterq-dump
  Creates: /data/<SRA_ID>/<SRA_ID>_1.fastq        (1.5 – 220 GB)
           /data/<SRA_ID>/<SRA_ID>_2.fastq        (1.5 – 220 GB)
  Deletes: /data/<SRA_ID>/<SRA_ID>.sra            ← reclaim immediately
  Note: FASTQ files are on average 7.5× larger than the SRA file,
        with outliers up to 17×. fasterq-dump also needs temp space
        during conversion.

Step 3: STAR alignment
  Creates: /data/<SRA_ID>/STAR_<SRA_ID>Aligned.sortedByCoord.out.bam
           /data/<SRA_ID>/STAR_<SRA_ID>ReadsPerGene.out.tab
           /data/<SRA_ID>/STAR_<SRA_ID>Log.final.out
           /data/<SRA_ID>/STAR_<SRA_ID>Log.progress.out
  Deletes: /data/<SRA_ID>/*_1.fastq, *_2.fastq   ← reclaim after STAR starts reading
                                                     (or after STAR completes)

Step 4: Upload & cleanup
  Uploads: ReadsPerGene.out.tab → S3
           Log.final.out → S3
  Deletes: ALL files in /data/<SRA_ID>/           ← full cleanup
```

**Peak disk usage per sample:** up to 550 GiB for the largest files (30 GB SRA → ~220 GB per FASTQ pair + BAM + temp). The 550 GB gp3 EBS volume accommodates this. 97% of files are under 10 GB SRA, resulting in peak disk usage under 150 GB.

#### 5.2 S3 bucket structure

```
s3://transcriptomics-atlas/
├── index/
│   └── star_index_grch38_r111/          # Pre-built STAR index (backup)
├── tissues/
│   ├── adipose_tissue/
│   │   ├── counts/
│   │   │   ├── SRR.../ReadsPerGene.out.tab
│   │   │   └── ...
│   │   ├── logs/
│   │   │   ├── SRR.../Log.final.out
│   │   │   └── ...
│   │   └── atlas/
│   │       └── adipose_tissue_normalized_counts.tsv
│   ├── breast_cells/
│   │   └── ...
│   └── ... (20 tissue directories)
└── metadata/
    └── processing_summary.json
```

---

### 6. STAR Genome Index Distribution

#### 6.1 Index generation (one-time)

Build the STAR genome index using Ensembl release 111 (GRCh38 toplevel genome). This is a one-time operation.

```bash
STAR --runMode genomeGenerate \
     --runThreadN 8 \
     --genomeDir /index/star_grch38_r111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 60000000000
```

**Key insight from Kica et al.:** Using Ensembl release 111 (vs. release 108) produces a dramatically smaller index: **29.5 GiB vs. 85 GiB**. This is because many unlocalized scaffolds were assigned to chromosomes between releases 109–111, simplifying the genome. The smaller index yields **12× faster** alignment on average with nearly identical mapping rates (<1% difference).

Run index generation on a single r7a.2xlarge instance (takes ~1–2 hours). Upload the resulting index to S3 as a backup, and copy it to the NFS server's EBS volume.

#### 6.2 NFS-based distribution to workers

1. Launch a c6in.xlarge instance in us-east-1, attach a 50 GB gp3 EBS volume
2. Install and configure NFS server, export the index directory
3. Workers mount the NFS share at boot time (via user data script in the launch template)
4. Each worker runs `STAR --genomeLoad LoadAndKeep` which loads the index from the NFS mount into shared memory
5. Index load takes ~5–10 minutes per worker; with 50 workers loading concurrently, all are ready within ~14 minutes

**Advantages:**
- Workers read the index directly into memory without local disk copy
- Simple, portable, vendor-neutral
- A single c6in.xlarge handles 50 concurrent readers comfortably
- Cost: ~$0.30 per worker for cross-AZ data transfer ($15 total for 50 workers)

#### 6.3 STAR alignment command

```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --genomeLoad LoadAndKeep \
     --readFilesIn ${SRA_ID}_1.fastq ${SRA_ID}_2.fastq \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix STAR_${SRA_ID} \
     --limitBAMsortRAM 20000000000
```

---

### 7. Quality Filtering

#### 7.1 Pre-alignment filtering (metadata-based)

Before submitting SRA IDs to the queue:
- **Organism filter:** Human origin (taxon ID 9606) — but SRA metadata queries return false positives
- **Platform filter:** Illumina sequencing only
- **Library layout:** Paired-end reads only
- **File size filter:** Compressed SRA size between 200 MB and 30 GB (excludes trivially small or impractically large files)
- **Oversampling:** Select up to 400 SRA IDs per tissue type to account for ~50% loss to quality filtering, aiming for 100–200 good-quality samples per tissue

#### 7.2 During-alignment filtering (early stopping)

Monitor STAR's `Log.progress.out` file in real time:
- **Checkpoint:** After ≥10% of total reads have been processed
- **Threshold:** If mapping rate < 30% at checkpoint, terminate STAR immediately
- **Savings:** Eliminates processing of non-human data (false positives from SRA queries), single-cell data mislabeled as bulk RNA-seq, and other low-quality inputs
- **Impact:** Reduces total STAR alignment time by ~23% (from large-scale experiment)

#### 7.3 Post-alignment filtering

After STAR completes, check `Log.final.out`:
- **Uniquely mapped reads:** Must be ≥ 30% of total input reads
- **Total mapped reads:** Record for downstream quality assessment
- Samples failing the threshold are logged in DynamoDB as `LOW_MAPPING_RATE` and excluded from DESeq2 normalization

#### 7.4 Post-normalization QC

During DESeq2 processing per tissue:
- Inspect size factors for extreme outliers (> 5× median)
- Optionally exclude samples with highly atypical gene count distributions (PCA outlier detection)
- Final atlas includes only samples passing all filters

---

### 8. Cost Estimation

#### 8.1 Compute costs

| Component | Instances | Hours | Spot price/hr | Total |
|---|---|---|---|---|
| Workers (r7a.2xlarge spot) | 50 | ~22 hrs each = 1,100 instance-hours | ~$0.27 (55% discount) | **$297** |
| NFS server (c6in.xlarge) | 1 | ~24 hrs | $0.227 | **$5** |
| DESeq2 instance (r6a.large) | 1 | ~4 hrs | $0.113 | **$0.50** |
| Spot interruption waste (~3%) | — | ~33 instance-hours | $0.27 | **$9** |
| **Compute subtotal** | | | | **~$312** |

#### 8.2 Storage costs

| Component | Size | Duration | Cost |
|---|---|---|---|
| EBS gp3 (50 workers × 550 GB) | 27.5 TB | ~22 hours | **$55** (provisioned hours) |
| NFS EBS volume (50 GB) | 50 GB | 24 hours | **$0.10** |
| S3 results storage | ~50 GB | Ongoing | **$1.15/month** |
| S3 data transfer (intra-region) | — | — | **$0** (same region) |
| **Storage subtotal** | | | **~$56** |

#### 8.3 Data transfer costs

| Transfer | Volume | Cost |
|---|---|---|
| Cross-AZ (NFS index to workers) | 29.5 GiB × 50 workers = 1.475 TB | **$15** |
| SRA downloads (NCBI S3 → EC2, same region) | ~17 TB | **$0** (free within us-east-1) |
| S3 uploads (results) | ~50 GB | **$0** (free inbound) |
| **Data transfer subtotal** | | **~$15** |

#### 8.4 Other services

| Service | Cost |
|---|---|
| SQS (~7,250 messages + polling) | **<$1** |
| DynamoDB (7,250 writes + reads) | **<$1** |
| CloudWatch (metrics, logs) | **~$5** |
| **Other subtotal** | **~$7** |

#### 8.5 Total estimated cost

| Category | Cost |
|---|---|
| Compute | $312 |
| Storage | $56 |
| Data transfer | $15 |
| Other services | $7 |
| **Total** | **~$390** |

**Per-sample cost:** ~$0.054 per SRA file processed

**Comparison with prior experiments:**
- Kica et al. (ICCS 2025) reported ~$477 for 7,216 files with optimizations enabled. The cost included higher data transfer costs due to cross-AZ NFS traffic and slightly higher EBS provisioning.
- This plan's lower estimate reflects the use of gp3 volumes (cheaper than gp2) and potential single-AZ deployment to reduce cross-AZ transfer.

**Without spot instances:** Costs would roughly double (~$780), as spot provides 50–60% savings on r7a.2xlarge.

---

### 9. Testing Approach

#### 9.1 Phase 1: Single-sample smoke test (1–2 hours)

**Goal:** Validate the entire pipeline end-to-end on a single sample.

1. Launch 1 r7a.2xlarge instance manually (on-demand)
2. Build or download the STAR genome index (Ensembl release 111)
3. Process 1 known-good SRA file through all stages:
   - `prefetch SRR13696760`
   - `fasterq-dump --split-files SRR13696760`
   - STAR alignment with `--quantMode GeneCounts`
   - Verify `ReadsPerGene.out.tab` is produced with expected gene count format
4. Run DESeq2 normalization on the single sample (degenerate case — validates script execution)
5. Verify output file format matches expectations

**Validation checks:**
- FASTQ files have matching read counts (_1 and _2)
- STAR `Log.final.out` shows reasonable mapping rate (>50% for a known-good sample)
- `ReadsPerGene.out.tab` contains ~60,000 gene rows
- No disk space issues on 550 GB volume

#### 9.2 Phase 2: Small-scale integration test (4–6 hours)

**Goal:** Validate the full cloud architecture with queue, autoscaling, and error handling.

1. Deploy full infrastructure via Terraform (SQS, ASG, NFS server, DynamoDB, S3)
2. Submit 20 SRA IDs to SQS (1 per tissue type, selecting known-good samples)
3. Launch Auto Scaling Group with 5 workers
4. Monitor:
   - Workers poll SQS and process samples
   - Results appear in S3 with correct directory structure
   - DynamoDB records are created for each sample
   - Workers terminate when queue is empty
5. Intentionally include 2–3 known-bad SRA IDs (e.g., non-human, very small files) to test:
   - Early stopping triggers correctly
   - Failed samples are logged properly
   - DLQ receives messages after 3 retries (if applicable)
6. Run DESeq2 on tissues with ≥2 completed samples

**Validation checks:**
- All good samples produce count files in S3
- Bad samples are correctly flagged in DynamoDB
- No orphaned SQS messages
- EBS disk usage stays within bounds
- Spot interruption handling (optional: manually terminate one instance)

#### 9.3 Phase 3: Medium-scale validation (8–12 hours)

**Goal:** Validate at representative scale with cost and performance monitoring.

1. Submit 200 SRA IDs (10 per tissue type) to SQS
2. Launch ASG with 10 workers (spot)
3. Enable CloudWatch dashboards for CPU, memory, disk, network
4. Collect timing data per sample from DynamoDB
5. Run DESeq2 normalization for all 20 tissues

**Validation checks:**
- Per-sample processing time distribution matches expectations (~8 min mean)
- Mapping rate distribution is reasonable (57–87% mean per tissue expected)
- Early stopping fires for ~3–5% of samples
- Spot interruptions are handled gracefully (if any occur)
- DESeq2 produces valid normalized matrices for all 20 tissues
- Extrapolate total cost and time for full run

#### 9.4 Phase 4: Full-scale production run (~22–24 hours)

1. Submit all ~7,250 SRA IDs to SQS
2. Launch ASG with 50 workers (spot)
3. Monitor via CloudWatch dashboards
4. After completion, run DESeq2 normalization for all 20 tissues
5. Generate final processing summary report from DynamoDB

---

### 10. Infrastructure Deployment

#### 10.1 Custom AMI

Build a custom AMI containing:
- Amazon Linux 2023 base
- SRA Toolkit 3.0.x (`prefetch`, `fasterq-dump`)
- STAR 2.7.10b (compiled from source)
- R 4.x + DESeq2, dplyr, readr packages
- NFS client utilities
- AWS CLI v2
- Pipeline worker script (bash)
- CloudWatch agent

#### 10.2 EC2 Launch Template

```
Instance type: r7a.2xlarge
AMI: custom pipeline AMI
EBS: 550 GB gp3, 500 MiB/s throughput, 3000 IOPS
IAM role: allows SQS, S3, DynamoDB, CloudWatch access
Security group: allows NFS (port 2049) from VPC
User data script:
  - Mount NFS share from index server
  - Start STAR genome load
  - Begin worker polling loop
Spot options:
  - Spot allocation strategy: capacity-optimized
  - Instance interruption behavior: terminate
```

#### 10.3 Auto Scaling Group

```
Min capacity: 0
Max capacity: 50
Desired capacity: 50 (set at launch, returns to 0 when work complete)
Health check type: EC2
Availability zones: prefer single AZ (reduces NFS cross-AZ costs);
                    fall back to multi-AZ if spot capacity is insufficient
```

#### 10.4 Terraform modules

```
modules/
├── vpc/              # VPC, subnets, security groups
├── sqs/              # Job queue + dead-letter queue
├── dynamodb/         # Processing status table
├── s3/               # Results bucket
├── nfs_server/       # NFS EC2 instance + EBS + NFS exports
├── worker_asg/       # Launch template + Auto Scaling Group
├── iam/              # Roles and policies
└── monitoring/       # CloudWatch dashboards + alarms
```

---

### 11. Monitoring and Observability

| Metric | Source | Alert threshold |
|---|---|---|
| Active instances | ASG/CloudWatch | <5 when queue is non-empty |
| SQS queue depth | CloudWatch | Not decreasing for 30 minutes |
| DLQ message count | CloudWatch | >0 (investigate failed samples) |
| Per-instance CPU | CloudWatch agent | <20% sustained (instance may be stuck) |
| Per-instance disk usage | CloudWatch agent | >90% (risk of disk full) |
| Processed samples count | DynamoDB scan | Dashboard counter per tissue |
| Spot interruptions | EC2 events | Logged, counted for cost tracking |

---

### 12. Summary of Key Design Decisions

1. **EC2 spot over Fargate/Lambda:** STAR requires 64 GiB RAM and high-throughput disk, exceeding Lambda limits. Fargate works but is ~33% more expensive than EC2 spot and uses older CPUs (Kica et al., CCGrid 2025: $127 Fargate vs. $96 EC2 for 1000 files). EC2 spot on r7a.2xlarge provides the best cost-performance ratio.

2. **NFS over S3 for index:** Workers need the 29.5 GiB index in RAM. NFS allows direct memory-mapping without local disk copy. A single c6in.xlarge serves 50 workers in 14 minutes. S3 Express One-Zone is a promising alternative for future optimization.

3. **Ensembl release 111 over 108:** The newer genome release produces a 29.5 GiB index (vs. 85 GiB), giving 12× faster alignment with <1% difference in mapping rates. This is the single most impactful optimization.

4. **Early stopping at 30% mapping rate:** Monitoring `Log.progress.out` and killing STAR after 10% of reads if mapping rate is below threshold saves ~23% of total alignment time by avoiding processing of non-human or single-cell data that passed metadata filters.

5. **8-vCPU instances (no SMT):** STAR's per-thread efficiency drops significantly above 8 threads, especially with SMT. Using 8 physical cores on r7a.2xlarge maximizes cost-efficiency.

6. **SQS + DynamoDB for coordination:** Simple, serverless, scalable. No workflow orchestrator needed for the embarrassingly parallel per-sample processing. DynamoDB provides idempotency and status tracking. DLQ handles persistent failures.

7. **Single-AZ preference:** Reduces cross-AZ data transfer costs for NFS index distribution. Falls back to multi-AZ only if spot capacity is constrained.
