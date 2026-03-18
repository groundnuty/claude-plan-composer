# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

This plan describes a scalable AWS architecture for uniformly processing ~7,250 publicly available RNA-seq samples from the NCBI SRA into normalized gene expression matrices across 20 human tissue types. The design is informed by the existing SLURM-based HPC scripts and published optimizations from Kica et al. (IEEE Cluster 2024, ICCS 2025, CCGrid 2025).

---

## 1. Architecture Overview

The pipeline uses a queue-driven, embarrassingly parallel architecture on AWS. Each sample is processed independently through three sequential stages (download → alignment → per-sample counting), and a final batch normalization step aggregates results per tissue type.

**Core AWS Services:**

| Service | Role |
|---|---|
| Amazon SQS | Job queue holding SRA IDs to process |
| EC2 Spot Instances (AutoScaling Group) | Worker nodes running the per-sample pipeline |
| EC2 On-Demand Instance (NFS server) | Hosts the STAR genome index for distribution |
| Amazon S3 | Stores final results (gene counts, normalized matrices, logs) |
| Amazon DynamoDB | Tracks per-sample processing status, metrics, and metadata |
| Amazon CloudWatch | Instance-level metrics, alarms, and operational dashboards |
| Terraform | Infrastructure-as-code for reproducible deployment |

**Architecture Diagram (logical):**

```
                          ┌─────────────────┐
                          │  NFS Instance    │
                          │  (STAR index)    │
                          │  c6in.xlarge     │
                          └────────┬────────┘
                                   │ NFS mount
┌──────────┐   SRA IDs   ┌────────┴────────┐     Results    ┌─────────┐
│ Metadata │────────────►│  Amazon SQS     │               │ S3      │
│ Query    │             │  (job queue)    │               │ Bucket  │
│ System   │             └────────┬────────┘               └─────────┘
└──────────┘                      │ poll                        ▲
                          ┌───────┴────────┐                   │
                          │ EC2 Spot ASG   │───────────────────┘
                          │ r7a.2xlarge    │   upload counts
                          │ (50 workers)   │──────────┐
                          └────────────────┘          ▼
                                              ┌──────────────┐
                                              │  DynamoDB    │
                                              │  (metadata)  │
                                              └──────────────┘
```

---

## 2. Pipeline Stages in Detail

### Stage 1: Download and Convert (SRA → FASTQ)

**Tools:** `prefetch` and `fasterq-dump` from the SRA Toolkit (v3.0+)

**Process per sample:**
1. Worker polls SQS for next SRA ID
2. `prefetch <SRA_ID>` downloads the compressed SRA file to local EBS storage
3. `fasterq-dump --split-files --threads 8 <SRA_ID>` converts to paired-end FASTQ files
4. Delete the intermediate `.sra` file to reclaim disk space

**Key considerations:**
- SRA data is hosted on AWS in us-east-1 — all infrastructure must run in us-east-1 to avoid cross-region transfer costs and maximize download speed
- `fasterq-dump` requires temporary disk space; the output FASTQ is on average 7.5× larger than the compressed SRA file (outliers up to 17×)
- For the largest input file (30 GB compressed), worst-case FASTQ output can reach ~510 GB; the EBS volume must accommodate this plus the SRA file simultaneously
- Maximum disk space needed per sample: ~550 GiB (SRA + FASTQ + fasterq-dump temp files)

### Stage 2: Alignment (FASTQ → Gene Counts)

**Tool:** STAR v2.7.10b with `--quantMode GeneCounts`

**Process per sample:**
1. STAR loads the genome index from NFS into shared memory (first alignment only; ~5–10 min)
2. Alignment runs with 8 threads:
   ```bash
   STAR --runThreadN 8 \
        --genomeDir /mnt/nfs/star_index \
        --readFilesIn sample_1.fastq sample_2.fastq \
        --quantMode GeneCounts \
        --outSAMtype BAM SortedByCoordinate \
        --outFileNamePrefix STAR_<SRA_ID>_
   ```
3. Early stopping monitor checks `Log.progress.out` — if mapping rate < 30% after 10% of reads processed, STAR is terminated to save compute
4. On successful completion: extract `ReadsPerGene.out.tab` (the gene count file), record alignment metrics
5. Upload gene count file and `Log.final.out` to S3
6. Delete all local intermediate files (FASTQ, BAM, STAR temp files)

**Key considerations:**
- STAR requires the entire genome index loaded in RAM before alignment begins; with Release 111 of the Ensembl toplevel genome, the index is ~29.5 GiB
- STAR also needs additional RAM for BAM sorting (typically 1–2 GiB, outliers up to 20 GiB)
- Total RAM requirement: ~29.5 GiB (index) + ~20 GiB (alignment + BAM sort) + OS overhead ≈ 55–60 GiB; 64 GiB instances provide sufficient headroom for 99% of samples
- Using 8 threads provides the best cost-efficiency based on scalability analysis (efficiency drops noticeably beyond 8 threads due to SMT overhead)
- The `--quantMode GeneCounts` option produces per-gene read counts directly, eliminating the need for a separate counting step

### Stage 3: Normalization (Gene Counts → Expression Matrices)

**Tool:** DESeq2 in R

**Process (per tissue type, batch operation):**
1. After all samples for a tissue type have been aligned, collect all `ReadsPerGene.out.tab` files from S3
2. Import gene counts into DESeq2:
   ```R
   library(DESeq2)
   # Build count matrix from all STAR GeneCounts files for this tissue
   count_matrix <- read_and_merge_star_counts(gene_count_files)
   sample_info <- data.frame(condition = rep("baseline", ncol(count_matrix)))
   dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                                  colData = sample_info,
                                  design = ~ 1)
   dds <- estimateSizeFactors(dds)
   normalized_counts <- counts(dds, normalized = TRUE)
   write.table(normalized_counts,
               file = paste0(tissue_name, "_normalized_counts.tsv"),
               sep = "\t", quote = FALSE, col.names = NA)
   ```
3. Upload normalized count matrix (TSV) to S3
4. Record normalization metadata in DynamoDB

**Key considerations:**
- This step runs once per tissue type (20 total), not per sample
- Memory requirements are modest (a few GiB for 100–200 samples × ~60,000 genes)
- Can run on a single small instance (e.g., r7a.large) or even locally
- The existing R script uses tximport for Salmon; for STAR GeneCounts, import directly via `DESeqDataSetFromMatrix` instead

---

## 3. Pipeline Orchestration

### Job Queue Architecture

**Amazon SQS** serves as the central work queue:
- A single SQS standard queue holds all SRA IDs to be processed
- Visibility timeout set to 120 minutes (sufficient for the largest files; prevents re-processing of in-progress samples)
- Dead letter queue (DLQ) configured after 3 receive attempts to capture persistently failing samples
- Messages include SRA ID and tissue type metadata

**Worker loop (runs on each EC2 instance):**
```
1. Mount NFS share containing STAR index
2. Load STAR genome index into shared memory (--genomeLoad LoadAndKeep)
3. Loop:
   a. Poll SQS for next message
   b. If no message → graceful shutdown (instance terminates)
   c. Download SRA file (prefetch)
   d. Convert to FASTQ (fasterq-dump)
   e. Delete SRA file
   f. Run STAR alignment with early stopping monitor
   g. If mapping rate ≥ 30%: upload gene counts to S3, record success in DynamoDB
   h. If mapping rate < 30%: record as filtered in DynamoDB, skip upload
   i. Clean up all local files
   j. Delete SQS message
```

### Dependency Management

| Dependency | Resolution |
|---|---|
| STAR index must exist before alignment | One-time index build job runs first (separate EC2 instance, ~1 hour); index stored on NFS server |
| NFS server must be running before workers start | Terraform dependency: ASG launch depends on NFS instance being healthy |
| All samples for a tissue must finish before normalization | DynamoDB query counts completed samples per tissue; normalization triggered when count reaches target |
| SQS message only deleted after successful processing | Ensures failed samples are retried automatically |

### Parallelism Strategy

- **50 EC2 Spot instances** process samples concurrently (matching the validated large-scale experiment configuration)
- Each instance processes one sample at a time, sequentially, to maximize resource utilization per sample
- The AutoScaling Group scales down automatically as the queue drains (instances poll, find no messages, and self-terminate)
- The SQS-based design is inherently load-balanced: faster instances process more samples

### Consideration: Dual-Queue Architecture

For improved efficiency, split the workload into two SQS queues:
- **Small queue**: SRA files < 10 GiB (97% of samples) — can use smaller EBS volumes (200 GiB)
- **Large queue**: SRA files ≥ 10 GiB (3% of samples) — requires 550 GiB EBS volumes

This reduces EBS costs for the majority of samples and reduces spot interruption impact (large files take longer, are more vulnerable to interruption).

---

## 4. Resource Management

### Compute — EC2 Instance Selection

**Worker instances: r7a.2xlarge (recommended)**

| Attribute | Value |
|---|---|
| vCPU | 8 |
| Physical cores | 8 (no SMT) |
| RAM | 64 GiB |
| Processor | AMD EPYC 9R14 (Zen 4) |
| On-demand price | ~$0.6086/hr |
| Spot price (typical) | ~$0.24–0.30/hr (50–60% discount) |

**Rationale** (from Kica et al. ICCS 2025):
- r7a.2xlarge was identified as the fastest and cheapest instance type for STAR alignment in benchmarks
- 8 vCPU without SMT provides the best per-core efficiency for STAR
- 64 GiB RAM accommodates the 29.5 GiB index + alignment working memory
- AMD EPYC 9R14 provides the fastest available CPU for this workload
- r7a instances have demonstrated low spot interruption rates (~5 interruptions per 1000-file experiment)

**NFS server: c6in.xlarge**

| Attribute | Value |
|---|---|
| vCPU | 4 |
| RAM | 8 GiB |
| Network | Up to 30 Gbps |
| On-demand price | ~$0.2856/hr |

Sufficient to distribute the 29.5 GiB index to 50 workers in ~14 minutes.

**Normalization instance: r7a.large**

| Attribute | Value |
|---|---|
| vCPU | 2 |
| RAM | 16 GiB |
| On-demand price | ~$0.15/hr |

Runs DESeq2 normalization for each tissue type sequentially. Runtime is minimal.

### Storage

| Storage | Type | Size | Purpose |
|---|---|---|---|
| Worker EBS | GP3 (500 MiB/s, 3000 IOPS) | 550 GiB per worker | SRA download, FASTQ conversion, STAR temp files |
| NFS server EBS | GP3 | 50 GiB | STAR genome index |
| S3 bucket | Standard | ~50 GiB total | Gene count files, normalized matrices, logs |
| S3 bucket (optional) | Glacier | Archive | Long-term archival of intermediate BAM files if needed |

**EBS sizing rationale:**
- Largest SRA file: 30 GB compressed
- Worst-case FASTQ expansion: 17× → ~510 GiB
- Plus SRA file and fasterq-dump temp space → 550 GiB is conservative
- For the dual-queue approach: 200 GiB for the small queue (97% of files), 550 GiB for the large queue

### Custom AMI

Build a custom Amazon Machine Image containing:
- SRA Toolkit (v3.0+)
- STAR (v2.7.10b)
- R with DESeq2 package (for optional per-worker normalization checks)
- NFS client (`nfs-utils`)
- Worker script (Python or Bash) that implements the processing loop
- CloudWatch agent for metrics collection
- AWS CLI for S3 uploads

---

## 5. STAR Genome Index Distribution

### Approach: NFS Server with Shared Memory Loading

**One-time index generation:**
1. Launch a temporary r7a.2xlarge instance
2. Download `Homo_sapiens.GRCh38.dna.toplevel.fa` (Ensembl Release 111) and the corresponding GTF annotation
3. Run STAR genome generation:
   ```bash
   STAR --runThreadN 8 \
        --runMode genomeGenerate \
        --genomeDir /data/star_index \
        --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
        --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
        --limitGenomeGenerateRAM 60000000000
   ```
4. Upload the generated index (~29.5 GiB) to the NFS server's EBS volume
5. Terminate the temporary instance

**Why Release 111 (not 108):**
- Release 111 index is 29.5 GiB vs 85 GiB for Release 108
- Alignment is 12× faster on average with Release 111
- Mapping rate difference < 1% — negligible accuracy impact
- Smaller index enables use of smaller, cheaper instances (64 GiB RAM is sufficient)

**Distribution mechanism:**
1. A dedicated c6in.xlarge instance runs an NFS server exporting the index directory
2. Each worker mounts the NFS share at startup: `mount -t nfs nfs-server:/data/star_index /mnt/nfs/star_index`
3. STAR loads the index directly from NFS into memory using `--genomeLoad LoadAndKeep`
4. After the first load (~5–10 min), the index resides in shared memory and is reused for all subsequent alignments on that instance

**Advantages:**
- Workers load the index directly into memory without copying to local disk
- NFS server cost is negligible (~$0.29/hr for the entire experiment duration)
- Solution is portable and vendor-independent
- Single c6in.xlarge can serve 50 workers simultaneously

**Cross-AZ transfer cost:**
- ~$0.01/GB × 29.5 GiB × 50 workers = ~$15 for index distribution
- Mitigated by placing NFS server and workers in the same availability zone where possible

**Alternative (future optimization):** Amazon EFS or S3 Express One-Zone could eliminate cross-AZ transfer costs and simplify operations, at modestly higher per-GB cost.

---

## 6. Error Handling

### Download Failures

| Failure mode | Detection | Response |
|---|---|---|
| `prefetch` network timeout | Non-zero exit code | Retry up to 3 times with exponential backoff; on persistent failure, leave message in SQS for retry (visibility timeout expires) |
| SRA file not found / access denied | `prefetch` error message | Log to DynamoDB as `DOWNLOAD_FAILED`, delete SQS message, move to next sample |
| Disk full during download | Exit code / disk monitoring | Should not occur with 550 GiB provisioning; if it does, log error and skip sample |

### Alignment Failures

| Failure mode | Detection | Response |
|---|---|---|
| Low mapping rate (< 30%) | Early stopping: monitor `Log.progress.out` after 10% of reads | Kill STAR process, record as `FILTERED_LOW_MAPPING` in DynamoDB, delete SQS message |
| STAR out-of-memory (BAM sorting) | STAR error in `Log.final.out` | Record as `OOM_ERROR` in DynamoDB; ~1% of samples may hit this on 64 GiB instances |
| STAR crash / segfault | Non-zero exit code | Retry once on same instance; if persistent, record as `ALIGNMENT_FAILED` |
| Non-human data (false positive from SRA query) | Very low mapping rate (< 5%) | Caught by early stopping; recorded as filtered |

### Spot Instance Interruptions

| Event | Detection | Response |
|---|---|---|
| 2-minute termination notice | EC2 metadata endpoint polling or CloudWatch event | Worker stops current processing; SQS message visibility timeout expires and becomes available for another worker |
| Instance terminated mid-alignment | SQS message not deleted | Another worker picks up the same SRA ID after visibility timeout |
| Multiple instances terminated simultaneously | ASG replaces instances automatically | New instances mount NFS, load index, resume polling |

**Observed interruption rate:** In the large-scale experiment (Kica et al. ICCS 2025), 138 interruptions occurred across 50 instances processing 7,216 files, wasting only 2.9% of total instance runtime. The pipeline's stateless, queue-driven design makes it inherently resilient to interruptions.

### Worker Health Monitoring

- CloudWatch alarms on: CPU utilization dropping to 0% (stalled worker), disk utilization > 90%, instance status checks
- DynamoDB provides a real-time dashboard of processing progress per tissue type
- Dead letter queue captures samples that fail 3 times for manual investigation

---

## 7. Data Flow and Storage Lifecycle

### Per-Sample Data Flow

```
NCBI SRA (S3, us-east-1)
    │
    │  prefetch (~2.5 GB avg)
    ▼
Local EBS: <SRA_ID>.sra
    │
    │  fasterq-dump (7.5× expansion avg)
    ▼
Local EBS: <SRA_ID>_1.fastq, <SRA_ID>_2.fastq
    │
    │  [delete .sra file]
    │
    │  STAR alignment
    ▼
Local EBS: STAR_<SRA_ID>_ReadsPerGene.out.tab  (gene counts, ~2 MB)
           STAR_<SRA_ID>_Log.final.out          (metrics, ~2 KB)
           STAR_<SRA_ID>_Aligned.sortedByCoord.out.bam  (BAM, GBs)
    │
    │  Upload gene counts + logs to S3
    │  Record metrics in DynamoDB
    │  [delete ALL local files]
    ▼
S3: s3://atlas-results/<tissue>/<SRA_ID>/ReadsPerGene.out.tab
    s3://atlas-results/<tissue>/<SRA_ID>/Log.final.out
```

### Storage Cleanup Policy

| Data | Retention | Action |
|---|---|---|
| `.sra` files on EBS | Deleted immediately after FASTQ conversion | Automated in worker script |
| FASTQ files on EBS | Deleted immediately after STAR completes | Automated in worker script |
| BAM files on EBS | Deleted immediately after gene counts extracted | Automated in worker script; BAM is not needed when using `--quantMode GeneCounts` |
| Gene count files on S3 | Permanent | Input to DESeq2 normalization |
| Normalized matrices on S3 | Permanent | Final output of the pipeline |
| Processing logs on S3 | Permanent | For audit and quality assessment |
| DynamoDB records | Permanent | Processing metadata and metrics |

### Aggregate Data Volumes

| Stage | Per-sample (avg) | Total (~7,250 samples) |
|---|---|---|
| SRA download | 2.5 GB | 17 TB (not stored; streamed) |
| FASTQ (transient) | ~19 GB | Never all stored simultaneously |
| Gene count files (S3) | ~2 MB | ~15 GB |
| Normalized matrices (S3) | ~10 MB per tissue | ~200 MB (20 tissues) |
| Logs (S3) | ~5 KB | ~36 MB |

---

## 8. Quality Filtering

### Pre-Alignment Filtering (Metadata-Based)

Applied during SRA ID selection, before any processing:
- **Species filter**: Human origin only (Homo sapiens) — SRA metadata query
- **Platform filter**: Illumina sequencing only — SRA metadata query
- **Library type**: Paired-end reads only
- **Size filter**: Compressed SRA file between 200 MB and 30 GB — filters out very small (likely failed) and very large (likely whole-genome) experiments
- **Sample count**: Up to 400 samples selected per tissue type (to yield 100–200 after quality filtering)

### During-Alignment Filtering (Early Stopping)

**Mechanism:** A monitoring process reads STAR's `Log.progress.out` file during alignment:
- After STAR has processed ≥ 10% of total reads, check the current mapping rate
- If mapping rate < 30%, terminate STAR immediately
- This catches non-human data (false positives from SRA metadata), single-cell data mislabeled as bulk RNA-seq, and severely degraded samples

**Impact (from Kica et al.):**
- ~3.8% of samples are early-terminated (38 out of 1000 in benchmark)
- Saves ~19.5–23% of total STAR execution time
- Terminated samples are overwhelmingly single-cell sequencing data that slipped through metadata filters

### Post-Alignment Filtering

Applied after STAR completes successfully:
- **Final mapping rate threshold**: Samples with uniquely mapped reads < 30% are excluded from the atlas (even if they weren't caught by early stopping)
- **Read count minimum**: Samples with total assigned gene counts below a minimum threshold (e.g., < 1 million) are excluded
- **Outlier detection**: During DESeq2 normalization, samples with extreme size factors may indicate library preparation issues and can be flagged for manual review

### Expected Yield

- Input: ~400 samples per tissue × 20 tissues = ~8,000 SRA IDs queued
- After quality filtering: 100–200 good-quality samples per tissue
- Final dataset: ~2,000–4,000 samples across 20 tissue types

---

## 9. Cost Estimation

### Compute Costs

**Worker instances (r7a.2xlarge Spot):**
- From the large-scale experiment: 1,102.5 node-hours to process 7,216 files on 50 instances
- Spot price ~$0.27/hr (55% discount from $0.6086 on-demand)
- Compute cost: 1,102.5 × $0.27 = **~$298**
- With early stopping savings (23% reduction in STAR time, which is 71% of workload): effectively ~$265

**NFS server (c6in.xlarge On-Demand):**
- Runtime: ~24 hours (full experiment duration)
- Cost: 24 × $0.2856 = **~$7**

**Index generation (r7a.2xlarge On-Demand, one-time):**
- Runtime: ~1 hour
- Cost: **~$1**

**Normalization instance (r7a.large On-Demand):**
- Runtime: ~2 hours (20 tissue types)
- Cost: **~$0.30**

### Storage Costs

**EBS volumes (GP3, 550 GiB per worker):**
- 50 workers × 550 GiB × $0.08/GiB-month
- Duration: ~24 hours ≈ 1/30 month
- Cost: 50 × 550 × $0.08 / 30 = **~$73**
- With dual-queue optimization (200 GiB for 97% of workers): ~$30

**S3 storage (results):**
- ~15 GB of gene counts + logs: negligible (<$1/month)

### Data Transfer Costs

**Cross-AZ transfer (NFS index distribution):**
- 29.5 GiB × 50 workers × $0.01/GB = **~$15**

**SRA download from NCBI S3:**
- Data is in the same region (us-east-1): **$0** (no cross-region transfer)

**S3 uploads:**
- ~15 GB of results: negligible

### Total Cost Summary

| Category | Cost |
|---|---|
| EC2 Spot compute (workers) | ~$265–$298 |
| EC2 On-Demand (NFS + index build + normalization) | ~$8 |
| EBS storage | ~$30–$73 |
| Data transfer (cross-AZ) | ~$15 |
| S3 storage | <$1 |
| DynamoDB | <$1 |
| **Total** | **~$320–$395** |

**Per-sample cost:** ~$0.044–$0.055

**Comparison with published results:** Kica et al. (ICCS 2025) reported ~$477 for the same dataset, with compute at 70%, storage at 18.5%, and data transfer at 11.5%. The lower estimate here reflects the dual-queue EBS optimization and same-AZ NFS placement. The authors estimate an additional 20% reduction is achievable with further optimizations.

---

## 10. Testing Approach

### Phase 1: Single-Sample Validation (1 hour)

**Goal:** Verify the entire pipeline works end-to-end for one sample.

1. Launch one r7a.2xlarge instance with the custom AMI
2. Manually run the pipeline for a known-good SRA ID (e.g., `SRR13696760` from the original SLURM scripts)
3. Verify:
   - `prefetch` successfully downloads the SRA file
   - `fasterq-dump` produces valid paired-end FASTQ files
   - STAR aligns with expected mapping rate (compare with known benchmarks)
   - `ReadsPerGene.out.tab` contains reasonable gene counts
   - Upload to S3 succeeds
   - DynamoDB record is created correctly

### Phase 2: Small-Scale Integration Test (2–4 hours)

**Goal:** Validate the queue-driven architecture with multiple workers.

1. Load 20 SRA IDs into SQS (1 per tissue type, known-good samples)
2. Launch NFS server with STAR index
3. Launch 5 worker instances via AutoScaling Group
4. Verify:
   - All workers mount NFS and load STAR index successfully
   - Each worker processes samples independently without conflicts
   - SQS message handling works correctly (no duplicate processing)
   - Early stopping triggers correctly for at least one deliberately included low-quality sample
   - All results appear in S3 with expected structure
   - DynamoDB contains correct status records for all 20 samples
   - Workers self-terminate when queue is empty

### Phase 3: Medium-Scale Stress Test (6–12 hours)

**Goal:** Validate at ~10% scale to surface scaling issues.

1. Load ~700 SRA IDs (10% of full dataset) into SQS
2. Launch full 50-worker configuration
3. Monitor:
   - Spot instance availability and interruption handling
   - NFS server performance under load (50 simultaneous index loads)
   - EBS throughput and IOPS under concurrent I/O
   - SQS throughput and message handling
   - DynamoDB write throughput
   - CloudWatch metrics for resource utilization
4. Verify:
   - Pipeline throughput matches expectations (~144 files per hour with 50 workers)
   - Early stopping triggers at expected rate (~4% of samples)
   - Error handling works for various failure modes
   - Total cost is within 10% of projected per-sample cost

### Phase 4: End-to-End Normalization Test

**Goal:** Validate DESeq2 normalization on real STAR output.

1. Using gene counts from Phase 3, run DESeq2 normalization for tissue types with ≥ 10 completed samples
2. Verify:
   - Count matrix assembly from STAR `ReadsPerGene.out.tab` files works correctly
   - Size factor estimation completes without errors
   - Normalized count matrix has expected dimensions and value ranges
   - Output TSV format matches expected atlas specification

### Phase 5: Full-Scale Execution (~24 hours)

After all validation phases pass:
1. Load all ~7,250+ SRA IDs into SQS (grouped by tissue type in message metadata)
2. Launch full infrastructure via Terraform
3. Monitor via CloudWatch dashboards and DynamoDB progress queries
4. Expected runtime: ~22 hours (based on 1,102.5 node-hours / 50 workers)
5. After alignment completes: run DESeq2 normalization for all 20 tissue types
6. Final validation: check that each tissue type has 100–200 samples with mapping rate ≥ 30%

---

## 11. Infrastructure as Code

### Terraform Resources

The entire infrastructure should be defined in Terraform for reproducibility:

```
terraform/
├── main.tf              # Provider, backend configuration
├── variables.tf         # Configurable parameters (instance count, instance type, etc.)
├── vpc.tf               # VPC, subnet (single AZ to minimize cross-AZ costs)
├── security_groups.tf   # SG for NFS server and workers
├── sqs.tf               # Job queue + dead letter queue
├── dynamodb.tf          # Processing status table
├── s3.tf                # Results bucket
├── nfs_server.tf        # NFS EC2 instance + EBS volume
├── ami.tf               # Custom AMI data source
├── asg.tf               # AutoScaling Group for worker instances
├── launch_template.tf   # Launch template with user-data (worker bootstrap)
├── cloudwatch.tf        # Dashboards, alarms
├── iam.tf               # IAM roles for EC2, S3, SQS, DynamoDB access
└── outputs.tf           # Queue URL, S3 bucket name, NFS IP
```

### Key Configuration Parameters

| Parameter | Default | Description |
|---|---|---|
| `worker_count` | 50 | Number of worker instances in ASG |
| `worker_instance_type` | r7a.2xlarge | EC2 instance type for workers |
| `worker_ebs_size_gb` | 550 | EBS volume size per worker |
| `nfs_instance_type` | c6in.xlarge | NFS server instance type |
| `spot_max_price` | $0.40 | Maximum Spot bid price |
| `mapping_rate_threshold` | 0.30 | Minimum mapping rate for quality filter |
| `early_stop_read_pct` | 0.10 | Fraction of reads after which to check mapping rate |
| `sqs_visibility_timeout` | 7200 | SQS visibility timeout in seconds |
| `aws_region` | us-east-1 | Must be us-east-1 (SRA data location) |

---

## 12. Monitoring and Observability

### DynamoDB Status Table Schema

| Field | Type | Description |
|---|---|---|
| `sra_id` (PK) | String | SRA accession ID |
| `tissue_type` | String | Target tissue |
| `status` | String | `QUEUED`, `DOWNLOADING`, `ALIGNING`, `COMPLETED`, `FILTERED_LOW_MAPPING`, `FAILED` |
| `worker_instance_id` | String | EC2 instance ID processing this sample |
| `start_time` | Number | Unix timestamp |
| `end_time` | Number | Unix timestamp |
| `mapping_rate` | Number | Final uniquely-mapped read percentage |
| `total_reads` | Number | Total input reads |
| `assigned_reads` | Number | Reads assigned to genes |
| `star_duration_sec` | Number | STAR alignment wall-clock time |
| `early_stopped` | Boolean | Whether early stopping was triggered |
| `error_message` | String | Error details if failed |

### CloudWatch Dashboards

- **Pipeline progress**: Samples completed over time, by tissue type
- **Worker utilization**: CPU, memory, disk, network per instance
- **Queue depth**: SQS messages visible vs. in-flight
- **Error rates**: Failed samples, early-stopped samples, spot interruptions

---

## 13. Target Tissue Types

The atlas covers the following 20 human tissue types (from `tissues_list.txt`):

1. Adipose tissue
2. Breast cells
3. Endometrium
4. Endothelium
5. Epithelium
6. Fibrocytes
7. Heart muscle
8. Intestine
9. Kidney cells
10. Liver tissues
11. Lymphocytes
12. Lymphoid tissue
13. Nervous cells
14. Neutrophiles
15. Ovarian cells
16. Prostate tissue
17. Retina
18. Smooth muscle
19. Thyroid cells
20. Urinary bladder

Each tissue type targets 100–200 successfully processed samples (with up to 400 sampled from SRA to account for quality filtering losses).

---

## 14. Summary of Key Design Decisions

| Decision | Rationale |
|---|---|
| EC2 Spot over On-Demand | 50–60% cost reduction; low interruption rate for r7a instances; pipeline is interruption-tolerant by design |
| r7a.2xlarge instance type | Fastest and cheapest for STAR alignment (benchmarked); 8 physical cores without SMT; 64 GiB RAM fits index + working memory |
| NFS for index distribution | Simple, proven (14 min to load 50 workers), cost-effective; index loaded directly to memory without local copy |
| Ensembl Release 111 genome | 3× smaller index (29.5 vs 85 GiB), 12× faster alignment, <1% mapping rate difference |
| SQS for job scheduling | Fully managed, scales automatically, built-in retry semantics, no orchestrator to maintain |
| Early stopping at 30% mapping rate | Saves ~23% of STAR compute time; filters single-cell data and non-human false positives |
| 8 STAR threads | Best cost-efficiency based on scalability analysis; diminishing returns beyond 8 threads |
| `--quantMode GeneCounts` | Produces gene counts directly during alignment; no separate counting step needed |
| Single availability zone | Minimizes cross-AZ data transfer costs for NFS index distribution |
| GP3 EBS with 550 GiB | Handles worst-case FASTQ expansion (17×); GP3 provides adequate throughput at lower cost than GP2 |
