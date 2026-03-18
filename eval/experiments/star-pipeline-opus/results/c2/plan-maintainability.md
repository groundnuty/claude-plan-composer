# Plan

## AWS-Based RNA-seq Pipeline for the Human Transcriptomics Atlas

### Executive Summary

This plan describes the migration of the Transcriptomics Atlas pipeline from SLURM-based HPC to AWS, processing ~7,250 RNA-seq samples across 20 human tissue types. The architecture uses EC2 spot instances as workers, SQS for job distribution, an NFS server for STAR index distribution, S3 for results, and DynamoDB for metadata tracking. Key optimizations include early stopping of low-quality alignments, right-sized 8-vCPU instances, and the use of the smaller Ensembl release 111 genome index (29.5 GiB vs 85 GiB).

---

## 1. Architecture Overview

### 1.1 High-Level Components

| Component | AWS Service | Role |
|---|---|---|
| Job queue | SQS | Distributes SRA IDs to workers |
| Compute workers | EC2 spot instances (Auto Scaling Group) | Run download, conversion, and alignment |
| STAR index server | EC2 instance with NFS export | Serves the 29.5 GiB genome index to all workers |
| Results storage | S3 bucket | Stores gene count files, normalized matrices, logs |
| Metadata store | DynamoDB | Tracks per-sample processing status, metrics, mapping rates |
| Monitoring | CloudWatch | Resource utilization metrics and alarms |
| Infrastructure-as-Code | Terraform | Reproducible deployment of all resources |
| Normalization | Single EC2 instance (or local) | Runs DESeq2 R script per tissue after all alignments complete |

### 1.2 Data Flow

```
NCBI SRA (S3, us-east-1)
    |
    | prefetch (download .sra)
    v
Local EBS (/data/sra/)
    |
    | fasterq-dump (convert to FASTQ)
    v
Local EBS (/data/fastq/)
    |
    | STAR --quantMode GeneCounts (align + count)
    v
Local EBS (/data/star_out/) --> GeneCounts file uploaded to S3
    |
    | Cleanup: delete .sra, .fastq, BAM from local disk
    v
S3 bucket (per-tissue gene count files)
    |
    | DESeq2 (normalize per tissue, run once after all samples)
    v
S3 bucket (normalized expression matrices as TSV)
```

### 1.3 Why This Architecture

The papers from Kica et al. (2024, 2025) benchmarked this exact pipeline on AWS and found:

- **EC2 spot instances** are the most cost-effective compute option for STAR alignment. The r7a.2xlarge instance (8 vCPU, 64 GiB RAM, AMD EPYC 9R14) was identified as the fastest and cheapest ($3.33 for 50 files on-demand; ~70% cheaper on spot).
- **NFS-based index distribution** from a single c6in.xlarge instance can serve the 29.5 GiB index to 50 workers in 14 minutes — a simple, vendor-neutral solution.
- **SQS-based job distribution** provides natural work-stealing: workers poll for the next SRA ID after finishing each sample, achieving automatic load balancing.
- **ECS Fargate** is a valid serverless alternative but was measured at ~32% higher cost ($127 vs $96 for 1,000 files) due to older CPUs and less control over resource allocation. EC2 is recommended for large-scale runs.

---

## 2. Pipeline Stages — Detailed Design

### 2.1 Stage 0: Infrastructure Setup (One-Time)

**STAR Genome Index Generation**

Build the genome index once from Ensembl release 111 reference data:

```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir /index/hg38_r111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 168632691637
```

- Use Ensembl release 111 (index = 29.5 GiB) rather than release 108 (85 GiB). The newer index is 12x faster for alignment with <1% difference in mapping rates.
- Run on an r7a.2xlarge or larger instance. Takes ~1 hour.
- Store the finished index on the NFS server's EBS volume and also archive to S3.

**AMI Preparation**

Build a custom AMI containing:
- SRA Toolkit 3.x (`prefetch`, `fasterq-dump`)
- STAR 2.7.10b or later
- NFS client utilities
- Python worker script (poll SQS, run pipeline, upload results, report metrics)
- CloudWatch agent

**Infrastructure Deployment (Terraform)**

- VPC in us-east-1 (same region as SRA data — eliminates cross-region transfer costs)
- NFS server instance (c6in.xlarge, 200 GiB EBS gp3 volume for the index)
- Auto Scaling Group for worker instances
- SQS queue + dead-letter queue
- DynamoDB table for sample metadata
- S3 bucket for results
- IAM roles with least-privilege policies

### 2.2 Stage 1: Download and Convert (Per Sample)

Each worker, after receiving an SRA ID from SQS:

```bash
# Download SRA file from NCBI (data is on S3 in us-east-1)
prefetch --max-size 35G $SRA_ID -O /data/sra/

# Convert to paired-end FASTQ
fasterq-dump --split-files --threads 4 /data/sra/$SRA_ID/$SRA_ID.sra -O /data/fastq/

# Remove the .sra file to free disk space
rm -rf /data/sra/$SRA_ID/
```

**Resource requirements:**
- Network: ~2.3 GB average SRA file; NCBI throttles downloads, expect 5-15 min per file
- Disk: FASTQ files are ~7.5x the SRA size on average (outliers up to 17x). For a 30 GB SRA file, worst case ~550 GiB of temp space needed (SRA + FASTQ simultaneously). Most files (97%) are <10 GB compressed, requiring <150 GiB temp space.
- CPU: `fasterq-dump` is moderately parallelizable; 4 threads is sufficient

**Error handling:**
- `prefetch` failures (network timeout, NCBI throttling): retry up to 3 times with exponential backoff
- If a file exceeds the 35 GB size limit or takes >30 minutes to download: log and skip, return message to DLQ
- Validate that two FASTQ files (`_1.fastq`, `_2.fastq`) exist after conversion; if not, log error and move to next sample

### 2.3 Stage 2: Alignment with STAR (Per Sample)

```bash
STAR --genomeDir /mnt/nfs/index/hg38_r111 \
     --readFilesIn /data/fastq/${SRA_ID}_1.fastq /data/fastq/${SRA_ID}_2.fastq \
     --runThreadN 8 \
     --quantMode GeneCounts \
     --outSAMtype BAM SortedByCoordinate \
     --outFileNamePrefix /data/star_out/${SRA_ID}_
```

**Key parameters (from existing SLURM scripts and papers):**
- `--quantMode GeneCounts`: produces `ReadsPerGene.out.tab` with per-gene read counts (the primary output needed for DESeq2)
- `--runThreadN 8`: 8 threads on 8-vCPU instance provides the best cost-efficiency (per paper benchmarks; SMT instances lose efficiency above 8 threads)
- `--outSAMtype BAM SortedByCoordinate`: needed for downstream QC; requires 1-2 GiB additional RAM (outliers up to 20.5 GiB)

**STAR index loading:**
- On worker startup, mount NFS share from the index server
- STAR loads the index from NFS directly into RAM (~5-10 minutes for the 29.5 GiB index)
- Index stays resident in memory across all samples processed by this worker — amortizing the load cost over many samples
- Each worker processes samples sequentially (one at a time), reusing the loaded index

**Early stopping optimization:**
- Monitor `Log.progress.out` during alignment
- After 10% of reads have been processed, check the intermediate mapping rate
- If mapping rate < 30%, terminate STAR early — this saves ~23% of total alignment compute time across the full dataset
- Log the early-terminated sample as "low_mapping_rate" in DynamoDB

**Resource requirements:**
- RAM: ~32 GiB for the genome index in memory + up to 20.5 GiB for BAM sorting = 64 GiB total (justifies the 64 GiB instance)
- CPU: 8 threads for alignment
- Disk: BAM output can be large; up to ~100 GiB for the largest files
- Time: varies widely by file size; median ~15 min, large files up to 2 hours

**Error handling:**
- STAR segfault or OOM: log error, mark sample as failed in DynamoDB, continue to next sample
- Mapping rate below 30% (detected post-hoc from `Log.final.out` if early stopping didn't catch it): mark as filtered, upload log but not counts
- Missing or corrupt FASTQ: STAR will fail fast; catch exit code and log

**Cleanup after alignment:**
- Upload `ReadsPerGene.out.tab` to S3: `s3://<bucket>/<tissue>/<SRA_ID>/ReadsPerGene.out.tab`
- Upload `Log.final.out` to S3 (alignment metrics)
- Record mapping rate, total reads, run time in DynamoDB
- Delete all local FASTQ and BAM files to free disk for next sample

### 2.4 Stage 3: Normalization with DESeq2 (Per Tissue)

This stage runs once per tissue type after all samples for that tissue have been aligned and quality-filtered. It is a separate, lightweight job.

```r
library(DESeq2)

# For each tissue:
# 1. Download all ReadsPerGene.out.tab files from S3
# 2. Filter to samples with mapping rate >= 30%
# 3. Build count matrix from STAR GeneCounts (column 2 = unstranded counts)
# 4. Run DESeq2 normalization

count_matrix <- build_matrix_from_star_genecounts(gene_count_files)
col_data <- data.frame(condition = rep("baseline", ncol(count_matrix)))
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = col_data,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)
write.table(normalized_counts,
            file = paste0(tissue, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

**Note:** The existing DESeq2 script uses Salmon/tximport for count import. For the STAR-based pipeline, we import directly from STAR `ReadsPerGene.out.tab` files using `DESeqDataSetFromMatrix` instead of `DESeqDataSetFromTximport`. This simplifies the pipeline by removing the Salmon dependency.

**Resource requirements:**
- A single r7a.xlarge (4 vCPU, 32 GiB RAM) is sufficient — count matrices for 100-400 samples x ~60,000 genes fit easily in memory
- Runtime: minutes per tissue type
- Can be run locally or on a single EC2 instance after alignment is complete

**Output:**
- 20 TSV files (one per tissue): `<tissue>_normalized_counts.tsv`
- Uploaded to `s3://<bucket>/atlas/<tissue>_normalized_counts.tsv`

---

## 3. Pipeline Orchestration

### 3.1 Job Distribution via SQS

1. A setup script queries the NCBI SRA metadata API for each of the 20 tissue types, retrieves matching SRA IDs, and pushes them into an SQS queue (one message per SRA ID, with tissue type as a message attribute).
2. Optionally, an external CSV of pre-curated SRA IDs can be loaded directly.
3. SQS visibility timeout set to 4 hours (maximum expected processing time per sample).
4. Dead-letter queue receives messages that fail 3 times.

### 3.2 Worker Lifecycle

Each EC2 worker instance executes the following on boot (via user-data script):

1. Mount NFS share containing the STAR index
2. Load STAR index into shared memory (run STAR with `--genomeLoad LoadAndKeep` for the first sample)
3. Enter processing loop:
   a. Poll SQS for next SRA ID
   b. If no messages for 5 minutes: self-terminate (scale-in)
   c. Download SRA, convert to FASTQ, run STAR, upload results
   d. Delete SQS message on success
   e. On failure: let visibility timeout expire (message returns to queue) or send to DLQ after 3 attempts
4. Repeat until queue is empty

### 3.3 Auto Scaling

- **Auto Scaling Group** with desired capacity based on queue depth
- Scale-out: CloudWatch alarm on `ApproximateNumberOfMessagesVisible` > 0 triggers scaling up to N workers
- Scale-in: Workers self-terminate when queue is empty; ASG min capacity = 0
- **Recommended concurrency**: 20-50 spot instances at a time (balances cost, NCBI download throttling, and NFS index server bandwidth)
- Use mixed instance types for spot availability: r7a.2xlarge (preferred), r6a.2xlarge, r7i.2xlarge — all with 8 vCPU, 64 GiB RAM

### 3.4 Dependency Management

```
[Stage 0: Index build]  ──>  [Stage 1+2: Per-sample download+align (7,250 parallel jobs)]  ──>  [Stage 3: Per-tissue normalization (20 jobs)]
```

- Stages 1 and 2 are combined into a single worker script per sample (download, convert, align, upload — all sequential on one worker, one sample at a time)
- Stage 3 (DESeq2) is triggered manually or via a Lambda function that monitors DynamoDB for tissue completion (all samples for a tissue marked as done or filtered)
- No inter-sample dependencies in stages 1-2; fully embarrassingly parallel

---

## 4. Resource Management

### 4.1 Instance Sizing

| Role | Instance Type | vCPU | RAM | Storage | Count |
|---|---|---|---|---|---|
| Worker | r7a.2xlarge (spot) | 8 | 64 GiB | 550 GiB gp3 EBS | 20-50 |
| NFS index server | c6in.xlarge | 4 | 8 GiB | 200 GiB gp3 EBS | 1 |
| DESeq2 normalization | r7a.xlarge | 4 | 32 GiB | 100 GiB gp3 | 1 |

### 4.2 EBS Configuration for Workers

- **Volume size**: 550 GiB gp3 (accommodates worst-case: 30 GB SRA + 510 GB FASTQ for 17x expansion outlier, plus STAR output)
- **Throughput**: 500-1000 MiB/s (gp3 allows up to 1000 MiB/s provisioned)
- **IOPS**: 3000-4000 (gp3 baseline is 3000, can provision up to 16000)
- Workers process one sample at a time and clean up intermediates, so disk usage is bounded

### 4.3 STAR Genome Index via `--genomeLoad`

STAR supports loading the genome index into shared memory (`--genomeLoad LoadAndExit` / `LoadAndKeep`). This is beneficial when a single worker processes multiple samples sequentially:

1. First sample: `STAR --genomeLoad LoadAndKeep ...` (loads index into shared memory)
2. Subsequent samples: `STAR --genomeLoad LoadAndKeep ...` (reuses shared memory)
3. On worker shutdown: `STAR --genomeLoad Remove` (cleans up shared memory)

This avoids the 5-10 minute index load time for every sample after the first.

---

## 5. Error Handling Strategy

### 5.1 Error Categories and Responses

| Error | Detection | Response |
|---|---|---|
| Download failure (network) | `prefetch` non-zero exit code | Retry up to 3x with exponential backoff; then DLQ |
| Download timeout (>30 min) | Watchdog timer | Kill and retry; then DLQ |
| FASTQ conversion failure | `fasterq-dump` non-zero exit | Log, send to DLQ |
| Missing paired-end files | Check for `_1.fastq` and `_2.fastq` | Log as "unpaired", skip |
| STAR OOM / crash | Non-zero exit code | Log, mark failed in DynamoDB, continue to next sample |
| Low mapping rate (<30%) | Early stopping monitor or `Log.final.out` | Mark as filtered, upload log only, do not include in normalization |
| Spot interruption | EC2 termination notice (2-min warning) | SQS message visibility timeout expires; message reappears for another worker |
| NFS server unreachable | Mount failure on startup | Worker retries mount 3x; if still fails, self-terminates |
| Disk full | Monitor disk usage before each sample | Skip oversized files (>25 GB SRA) if remaining disk < 500 GiB |

### 5.2 Dead-Letter Queue Processing

- Messages in the DLQ represent samples that failed 3 times
- Periodically review DLQ: some failures are transient (NCBI throttling), others permanent (corrupt SRA files)
- Can re-drive DLQ messages back to the main queue after investigating

### 5.3 Idempotency

- Before processing an SRA ID, check DynamoDB: if already marked as completed, delete the SQS message and skip
- This prevents duplicate processing after spot interruptions or retries

---

## 6. Quality Filtering

### 6.1 Pre-Alignment Filtering

- **Metadata-level**: SRA queries filter for human, Illumina, paired-end, 200MB-30GB. However, false positives (non-human data, single-cell data) can slip through.
- **No reliable pre-alignment quality signal** — input quality cannot be determined before running STAR.

### 6.2 During Alignment (Early Stopping)

- After STAR has processed 10% of reads, read the intermediate mapping rate from `Log.progress.out`
- If mapping rate < 30%, kill the STAR process immediately
- This was shown to safely terminate 38 out of 1000 alignments, saving 19.5% of total STAR execution time
- The terminated inputs were found to be primarily single-cell sequencing data that passed metadata filters

### 6.3 Post-Alignment Filtering

- Parse `Log.final.out` for final mapping rate
- Discard samples with:
  - Uniquely mapped reads < 30%
  - Total reads < 1 million (insufficient coverage)
  - Anomalous gene count distributions (optional, during DESeq2 QC)
- Target: retain 100-200 good-quality samples per tissue out of 400 candidates

### 6.4 Tissue-Level QC Before Normalization

- Before running DESeq2, verify that at least 100 samples passed QC for each tissue
- If a tissue has fewer, query SRA for additional candidates and process more samples
- Check for batch effects or outlier samples using PCA on raw counts before normalization

---

## 7. Cost Estimation

### 7.1 Compute Costs

**STAR Alignment (dominant cost):**
- From the paper: processing 1,000 SRA files (2.35 TB) on EC2 r7a.2xlarge takes 138.6 hours total compute time, costing $96 (on-demand) or ~$29 (spot at ~70% discount)
- Scaling to 7,250 files (~17 TB, approximately 7.25x): ~1,005 hours compute time
- On-demand cost: 1,005 h x $0.6086/h = **$612**
- Spot cost (70% discount): ~**$184**
- With early stopping (23% reduction): ~**$142 on spot**

**SRA Download/Conversion:**
- Download and conversion is 24-31% of total pipeline time per the paper
- Estimated additional: ~$40-60 on spot

**NFS Index Server:**
- c6in.xlarge on-demand: $0.2856/h
- Run for ~48-72 hours (duration of the full pipeline with 50 workers): ~$15-20

**DESeq2 Normalization:**
- r7a.xlarge for ~2 hours: ~$1

### 7.2 Storage Costs

| Storage | Size | Duration | Cost |
|---|---|---|---|
| EBS volumes (50 workers x 550 GiB gp3) | 27.5 TiB | ~3 days | ~$20 |
| EBS IOPS/throughput provisioning | — | ~3 days | ~$10 |
| S3 results (gene counts + logs) | ~50 GiB | Permanent | ~$1.15/month |
| S3 normalized matrices | <1 GiB | Permanent | Negligible |
| NFS server EBS (200 GiB) | 200 GiB | ~3 days | ~$2 |

### 7.3 Data Transfer

- SRA data is hosted in us-east-1; running workers in us-east-1 avoids cross-region transfer fees
- NFS index distribution: cross-AZ transfer at $0.01/GB x 29.5 GiB x 50 workers = ~$15
- S3 uploads (within region): free

### 7.4 Other Services

- SQS: ~$0.40 per million requests; negligible for 7,250 messages
- DynamoDB: on-demand pricing, ~$1 for this workload
- CloudWatch: ~$3-5 for custom metrics

### 7.5 Total Estimated Cost

| Category | Estimate (Spot) |
|---|---|
| EC2 compute (alignment + download) | $180-200 |
| NFS index server | $15-20 |
| EBS storage | $30-35 |
| Cross-AZ data transfer | $15 |
| S3 + DynamoDB + SQS + CloudWatch | $10 |
| **Total** | **$250-280** |

On-demand pricing would be approximately $700-750.

---

## 8. Testing Approach

### 8.1 Phase 1: Single-Sample Smoke Test

- Launch one worker instance manually (not via ASG)
- Process a single known-good SRA ID end-to-end
- Verify: FASTQ conversion, STAR alignment, GeneCounts output, S3 upload, DynamoDB record
- Check all file paths, permissions, NFS mount, and tool versions

### 8.2 Phase 2: Small-Scale Validation (10-20 Samples)

- Queue 10-20 SRA IDs across 2-3 tissue types (include known good and known bad samples)
- Launch 2-3 worker instances
- Validate:
  - Early stopping triggers correctly on low-mapping-rate samples
  - Error handling works (include a known-bad SRA ID)
  - DLQ receives failed messages
  - Idempotency: re-queue a completed sample and verify it's skipped
  - Worker self-termination when queue empties
  - Mapping rate and gene counts are biologically plausible

### 8.3 Phase 3: Medium-Scale Test (100-200 Samples per 2 Tissues)

- Queue 400 samples for 2 tissue types
- Launch 10 workers on spot instances
- Validate:
  - Spot interruption recovery (manually terminate a worker mid-processing)
  - ASG scaling behavior
  - NFS server handles concurrent index loads from 10 workers
  - End-to-end: run DESeq2 normalization on the resulting counts
  - Compare normalized counts against known reference values or prior HPC results
  - Cost matches estimates

### 8.4 Phase 4: Full-Scale Run

- Queue all 7,250 SRA IDs
- Launch 20-50 workers
- Monitor via CloudWatch dashboards:
  - Queue depth over time
  - Worker count and utilization
  - Spot interruption rate
  - Completed vs failed samples per tissue
- Run DESeq2 normalization as each tissue reaches completion

### 8.5 Validation Criteria

- Each tissue has 100-200 samples with mapping rate >= 30%
- Normalized count matrices are complete (all expected genes, no NaN values)
- Gene expression profiles are consistent with known tissue-specific markers (e.g., albumin high in liver, insulin in pancreatic-related tissues)
- Results are reproducible: reprocess 10 random samples and compare counts (should be identical)

---

## 9. Maintainability Assessment

### 9.1 Modularity Evaluation

**Well-separated concerns:**

| Module | Boundary | Interface |
|---|---|---|
| Infrastructure (Terraform) | Declarative IaC, versioned | Outputs: VPC ID, SQS URL, S3 bucket name, NFS IP |
| Worker AMI | Packer/shell provisioning script | Contains tools; reads config from instance tags or SSM parameters |
| Worker script (Python) | Single script orchestrating per-sample processing | Inputs: SQS message (SRA ID + tissue); Outputs: S3 files + DynamoDB record |
| STAR invocation | Shell command within worker script | Inputs: FASTQ paths, index path; Outputs: GeneCounts, logs |
| Early stopping monitor | Separate thread/process watching `Log.progress.out` | Sends SIGTERM to STAR if mapping rate < threshold |
| DESeq2 normalization | Standalone R script | Inputs: S3 paths to GeneCounts; Outputs: normalized TSV |
| Metadata/tracking | DynamoDB schema | Partition key: SRA_ID; attributes: tissue, status, mapping_rate, timestamps |

**This decomposition is good because:**
- Each stage can be tested independently
- Tools can be swapped (e.g., replace STAR with HISAT2) by changing only the alignment module
- The DESeq2 step is fully decoupled — it reads from S3 and can be rerun at any time
- Infrastructure is separate from application logic

### 9.2 Identified Coupling Risks

1. **Worker script monolith**: The worker script combines download, conversion, alignment, QC, upload, and cleanup into a single sequential script. While this is operationally simple (one process per sample), it makes it difficult to:
   - Retry only the failed stage (e.g., re-align without re-downloading)
   - Collect per-stage timing metrics independently
   - Swap out individual stages

   **Mitigation**: Structure the worker script as a sequence of clearly separated functions with well-defined inputs/outputs. Log stage-level timings and exit codes. Store intermediate status in DynamoDB (e.g., `download_complete`, `alignment_complete`) to enable stage-level retries.

2. **NFS server as single point of failure**: If the NFS instance goes down, all workers stall. Workers cannot recover without the index.

   **Mitigation**: Use an EBS snapshot of the index volume for quick recovery. Consider Amazon EFS as an alternative (higher cost but managed, multi-AZ). For small-scale runs, workers could copy the index from S3 to local disk instead of NFS, at the cost of higher startup time and more EBS space.

3. **Hardcoded thresholds**: The 30% mapping rate threshold, 10% reads-before-checking, 550 GiB disk size, and 30 GB SRA size limit are embedded in the worker logic.

   **Mitigation**: Externalize all thresholds to a configuration file or SSM Parameter Store. This allows tuning without rebuilding the AMI.

4. **AMI-based deployment rigidity**: Updating tools (STAR version, SRA Toolkit) requires rebuilding and re-deploying the AMI. During a long-running experiment, you cannot update workers mid-flight.

   **Mitigation**: Use a minimal base AMI and pull tool versions from a versioned Docker image or S3-hosted tarball at boot time. Alternatively, use ECS with Docker images for easier tool version management (at some cost premium per the serverless paper).

5. **Tight coupling between tissue grouping and SQS**: If the tissue classification of a sample changes (e.g., metadata correction), there's no easy way to reassign a completed sample to a different tissue group without reprocessing.

   **Mitigation**: Store tissue assignment as metadata in DynamoDB, not as part of the S3 path. At DESeq2 time, query DynamoDB for the current tissue assignment and pull the corresponding GeneCounts files. This decouples processing from classification.

### 9.3 Analyzability

**Strengths:**
- DynamoDB provides a complete audit trail: every sample's status, timing, mapping rate, and error messages are queryable
- CloudWatch metrics enable real-time monitoring of queue depth, instance count, and resource utilization
- Per-sample `Log.final.out` files in S3 provide detailed STAR alignment statistics
- Cost can be tracked via AWS Cost Explorer with resource tags

**Weaknesses:**
- No centralized log aggregation by default — worker logs are on individual instances that may be terminated
  - **Mitigation**: Stream worker logs to CloudWatch Logs or ship to S3 before instance termination
- No built-in pipeline-level dashboard showing "tissue X: 150/200 samples complete"
  - **Mitigation**: Build a simple dashboard querying DynamoDB (e.g., a Lambda + API Gateway, or Grafana)

### 9.4 Testability

**Strengths:**
- Each pipeline stage is independently testable with known inputs
- SQS decouples job submission from processing — tests can inject specific SRA IDs
- DynamoDB can be pointed to a test table
- S3 can use a test bucket
- The phased testing approach (Section 8) catches integration issues early

**Weaknesses:**
- No unit tests for the worker script itself (it's a shell/Python script calling CLI tools)
  - **Mitigation**: Structure worker logic as a Python module with testable functions. Mock external calls (prefetch, STAR, S3 upload) in unit tests.
- Early stopping logic depends on STAR's `Log.progress.out` output format — format changes across STAR versions could silently break it
  - **Mitigation**: Pin STAR version. Add an integration test that verifies early stopping against a known-bad sample.

### 9.5 Reusability

**The architecture is reusable for:**
- Different organisms (change genome index and GTF)
- Different aligners (replace STAR module with HISAT2 or Salmon; adjust instance sizing)
- Different normalization methods (replace DESeq2 script)
- Different input sources (replace SRA download with custom FASTQ upload)

**Changes that would be disproportionately expensive:**
- Switching from per-sample processing to split-file parallelism (e.g., chunking a single large FASTQ across multiple workers) — this would require a fundamentally different orchestration model
- Moving from SQS to a DAG-based workflow engine (e.g., Step Functions, Airflow) — would require rewriting the worker loop but would enable richer dependency management and per-stage retries
- Multi-region deployment — the tight coupling to us-east-1 (SRA data location) makes this impractical for the download stage

### 9.6 Key Recommendations for Long-Term Maintainability

1. **Externalize configuration**: Move all thresholds, tool versions, instance types, and paths to a central config (SSM Parameter Store or a versioned config file in S3).

2. **Structured logging**: Use JSON-formatted logs with consistent fields (sra_id, stage, status, duration, error_message) shipped to CloudWatch Logs. This enables querying across all workers.

3. **Stage-level status tracking**: Record each stage's completion in DynamoDB, not just the final status. This enables partial retries and detailed pipeline analytics.

4. **Container-based tooling**: Even if running on EC2, package the bioinformatics tools in a Docker image. The worker script pulls the image at startup. This decouples tool versions from the AMI and simplifies testing.

5. **Idempotent, resumable workers**: Every side effect (S3 upload, DynamoDB write) should be idempotent. Workers should be able to restart mid-sample without corrupting state.

6. **Cost alerting**: Set up AWS Budgets alerts at 50%, 80%, and 100% of the estimated $280 to catch runaway costs (e.g., accidentally leaving instances running).

---

## 10. Summary of Key Design Decisions

| Decision | Rationale |
|---|---|
| EC2 spot r7a.2xlarge over Fargate | 32% cheaper, faster CPUs, proven at scale in the papers |
| 8 vCPU, 64 GiB RAM instances | Best cost-efficiency for STAR; more cores show diminishing returns |
| NFS for index distribution | Simple, fast (14 min for 50 workers), vendor-neutral |
| Ensembl release 111 index | 29.5 GiB vs 85 GiB; 12x faster alignment; <1% mapping rate difference |
| SQS for job distribution | Natural work-stealing, automatic retries, DLQ support |
| Combined download+align on one worker | Avoids transferring large FASTQ files between stages; simpler orchestration |
| Early stopping at 30% mapping rate | 23% reduction in total alignment time; filters non-human and single-cell data |
| DynamoDB for metadata | Serverless, no provisioning overhead, fast point queries by SRA ID |
| us-east-1 deployment | Co-located with NCBI SRA data; zero cross-region transfer costs |
| DESeq2 as separate post-processing step | Runs once per tissue after all samples complete; lightweight, no real-time dependency |
