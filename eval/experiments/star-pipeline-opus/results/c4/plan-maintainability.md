# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas: Implementation Plan

### 1. Architecture Overview

The pipeline processes ~7,250 RNA-seq samples from the NCBI SRA (hosted in AWS us-east-1) through three stages: **download/convert**, **STAR alignment**, and **DESeq2 normalization**. The architecture uses EC2 spot instances as workers pulling jobs from an SQS queue, with an NFS server distributing the STAR genome index, DynamoDB tracking sample state, and S3 storing results.

```
NCBI SRA (S3, us-east-1)
       |
       | prefetch
       v
  SRA files (local EBS)
       |
       | fasterq-dump
       v
  FASTQ files (local EBS)          NFS instance (c6in.xlarge)
       |                                  |
       | STAR --quantMode GeneCounts       | STAR index (29.5 GiB)
       v                                  | mounted by workers
  GeneCounts TSV (local EBS) -----> S3 results bucket
       |
       | (aggregated per tissue)
       v
  DESeq2 normalization (single R job per tissue)
       |
       v
  Normalized expression matrices (S3)
```

**Target tissues (20):** adipose tissue, breast cells, endometrium, endothelium, epithelium, fibrocytes, heart muscle, intestine, kidney cells, liver tissues, lymphocytes, lymphoid tissue, nervous cells, neutrophiles, ovarian cells, prostate tissue, retina, smooth muscle, thyroid cells, urinary bladder.

---

### 2. Pipeline Stages in Detail

#### 2.1 Stage 1: Download and Convert (SRA to FASTQ)

**Tools:** `prefetch` (download SRA), `fasterq-dump` (convert to paired-end FASTQ)

**Invocation (derived from existing SLURM scripts):**
```bash
prefetch "$SRA_ID"
fasterq-dump --split-files "$SRA_ID"
```

**Resource profile:**
- CPU: low (1-2 cores active)
- Memory: ~2-4 GiB
- Disk I/O: high (FASTQ output is ~7.5x the SRA file size on average, up to 17x for outliers)
- Network: moderate (downloading from SRA's S3 bucket within us-east-1)
- Duration: minutes to tens of minutes depending on file size

**Key constraint:** `fasterq-dump` requires temporary disk space roughly equal to the final FASTQ size during conversion, so peak disk usage is approximately `SRA_size + 2 * FASTQ_size`.

#### 2.2 Stage 2: Alignment (STAR)

**Tool:** STAR v2.7.10b with `--quantMode GeneCounts`

**Invocation (adapted from existing SLURM scripts):**
```bash
STAR \
  --runThreadN 8 \
  --genomeDir "$INDEX_DIR" \
  --readFilesIn "${SRA_ID}_1.fastq" "${SRA_ID}_2.fastq" \
  --quantMode GeneCounts \
  --outSAMtype BAM SortedByCoordinate \
  --outFileNamePrefix "STAR_${SRA_ID}_"
```

**Resource profile:**
- CPU: 8 threads (optimal cost-efficiency per research findings; efficiency drops above 8 threads on SMT instances)
- Memory: ~35-40 GiB (29.5 GiB for index + working memory + BAM sorting buffer of 1-2 GiB, outliers up to 20 GiB)
- Disk I/O: high (reading FASTQ, writing sorted BAM)
- Duration: 70-75% of total per-sample pipeline time; minutes for small files, up to 2+ hours for 30 GB SRA inputs

**Key constraint:** The STAR genome index (29.5 GiB for Ensembl release 111, GRCh38 toplevel) must be fully loaded into RAM before alignment begins. Index loading takes 5-10 minutes. Once loaded, the worker processes multiple samples sequentially, amortizing the load cost.

#### 2.3 Stage 3: Normalization (DESeq2)

**Tool:** DESeq2 in R, with size factor estimation

**Invocation (adapted from existing R script):**
```r
library(DESeq2)
# Read STAR GeneCounts for all samples of a tissue
count_matrix <- # ... assemble from ReadsPerGene.out.tab files
coldata <- data.frame(condition = rep("baseline", ncol(count_matrix)))
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = coldata,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)
write.table(normalized_counts,
            file = paste0(tissue, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

**Resource profile:**
- CPU: single-threaded for size factor estimation
- Memory: proportional to sample count x gene count (~60,000 genes x 200 samples = modest)
- Duration: minutes per tissue

**Key constraint:** This is a per-tissue batch operation. It runs only after all samples for a tissue pass quality filtering. It does not require the STAR index or large disk. A single modest instance (or Lambda function) suffices.

---

### 3. Pipeline Orchestration

#### 3.1 Job Distribution Model

Each of the ~7,250 samples is an independent unit of work through stages 1 and 2. The orchestration uses a **pull-based queue model**:

1. **SQS Queue:** A metadata query system populates an SQS queue with SRA IDs grouped by tissue type. Each message contains the SRA ID, tissue label, and expected file size.
2. **EC2 Worker Loop:** Each worker instance runs a polling loop:
   - Pull an SRA ID from SQS
   - Execute Stage 1 (download + convert)
   - Execute Stage 2 (alignment with early stopping)
   - Upload GeneCounts result to S3, write metadata to DynamoDB
   - Delete intermediate files (SRA, FASTQ, BAM)
   - Delete SQS message
   - Loop
3. **DynamoDB Tracking Table:** Records per-sample status (queued, downloading, aligning, completed, failed), mapping rate, file sizes, timestamps, and error details. Prevents reprocessing on retry.
4. **Stage 3 Trigger:** When DynamoDB shows all samples for a tissue are completed (or sufficient good-quality samples are available), a separate job runs DESeq2 normalization. This can be triggered manually or via a DynamoDB Streams + Lambda watcher.

#### 3.2 Dependency Graph

```
[Per-sample, embarrassingly parallel]
  prefetch -> fasterq-dump -> STAR alignment -> upload GeneCounts to S3

[Per-tissue, barrier synchronization]
  All samples for tissue X completed -> DESeq2 normalization -> final matrix
```

Stages 1 and 2 are tightly coupled per-sample (sequential on the same worker, sharing local disk). Stage 3 is decoupled and runs independently after a tissue's samples are collected.

#### 3.3 Autoscaling

An **EC2 Auto Scaling Group** manages the worker fleet:
- **Scaling metric:** SQS `ApproximateNumberOfMessagesVisible`. Scale up when queue depth > 0, scale down when queue is empty.
- **Target:** 20-50 concurrent workers (adjustable). Higher concurrency processes the dataset faster but may hit SRA download throttling.
- **Spot instance configuration:** Use a diversified allocation strategy across multiple instance types (r7a.2xlarge, r6a.2xlarge, r7i.2xlarge) to reduce spot interruption risk.
- **Cooldown:** Set a scale-in cooldown of 15-20 minutes to avoid terminating instances mid-alignment.

---

### 4. Resource Management

#### 4.1 Compute: EC2 Instance Selection

| Component | Instance Type | vCPU | RAM | Rationale |
|---|---|---|---|---|
| STAR worker | r7a.2xlarge | 8 | 64 GiB | Best cost-efficiency for STAR per benchmarks ($0.61/h on-demand, ~$0.18/h spot). 8 physical cores avoid SMT efficiency loss. 64 GiB accommodates 29.5 GiB index + working memory. |
| NFS index server | c6in.xlarge | 4 | 8 GiB | High network bandwidth (up to 30 Gbps). Serves 29.5 GiB index to 50 workers in ~14 min. Runs for the entire experiment duration. |
| DESeq2 job | r6a.large or equivalent | 2 | 16 GiB | Modest requirements; runs 20 times total. |

#### 4.2 Storage

| Storage | Type | Size | Purpose |
|---|---|---|---|
| Worker local disk | EBS gp3 | 550 GiB per worker | Holds SRA, FASTQ, BAM for one sample at a time. 500 MiB/s throughput, 3000 IOPS baseline. Sized for worst-case 30 GB SRA x 17x expansion. |
| NFS volume | EBS gp3 | 50 GiB | Holds the 29.5 GiB STAR index. Attached to NFS server. |
| Results bucket | S3 | ~50 GiB total | GeneCounts TSV files (~few MB each), normalized matrices, logs. |
| Intermediate cleanup | Worker local | Deleted after each sample | SRA files, FASTQ files, BAM files are deleted immediately after GeneCounts are uploaded. |

#### 4.3 Worker AMI

A custom AMI (built with Packer or manually) pre-installs:
- SRA Toolkit (prefetch, fasterq-dump)
- STAR v2.7.10b
- AWS CLI
- NFS client utilities
- Python monitoring/orchestration script
- CloudWatch agent

The AMI does NOT embed the STAR index (it changes less frequently but is large; NFS distribution is more flexible).

---

### 5. STAR Genome Index Distribution

**Strategy: NFS mount from a dedicated EC2 instance**

1. **One-time index build:** Run STAR `--runMode genomeGenerate` on an r6a.4xlarge (16 vCPU, 128 GiB RAM) using Ensembl release 111 toplevel FASTA + GTF. This produces a ~29.5 GiB index. Store a copy in S3 for durability.

   ```bash
   STAR --runThreadN 16 \
        --runMode genomeGenerate \
        --genomeDir /data/star_index \
        --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
        --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
        --limitGenomeGenerateRAM 120000000000
   ```

2. **NFS server setup:** Launch a c6in.xlarge instance. Download the index from S3 to a local EBS volume. Export via NFS.

3. **Worker initialization:** On boot, each worker mounts the NFS share read-only and loads the index into memory via STAR's `--genomeLoad LoadAndKeep` (or simply runs the first alignment which loads it). Subsequent alignments on the same worker reuse the loaded index.

4. **Cost:** The NFS server costs ~$0.18/h. For a 7-day experiment, that is ~$30. Cross-AZ data transfer for the 29.5 GiB index to each of 50 workers costs ~$0.30/worker = $15 total.

**Why NFS over alternatives:**
- **vs. EBS snapshots per worker:** Slower provisioning, each worker needs its own 30 GiB EBS volume.
- **vs. S3 download per worker:** Each worker downloads 29.5 GiB; at 50 workers that is 1.5 TB of S3 transfer. Slower startup, higher cost.
- **vs. Baking into AMI:** 29.5 GiB AMI is slow to launch. Any index update requires AMI rebuild.
- **vs. EFS:** Works but more expensive for sustained throughput.

---

### 6. Data Flow and Temporary Storage Lifecycle

```
Per-sample data flow on a single worker:

1. Pull SRA_ID from SQS
2. prefetch SRA_ID         -> /data/sra/{SRA_ID}.sra       (200MB-30GB)
3. fasterq-dump             -> /data/fastq/{SRA_ID}_1.fastq  (1.5-220GB)
                               /data/fastq/{SRA_ID}_2.fastq
4. DELETE /data/sra/{SRA_ID}.sra
5. STAR alignment           -> /data/star/STAR_{SRA_ID}_ReadsPerGene.out.tab
                               /data/star/STAR_{SRA_ID}_Log.final.out
                               /data/star/STAR_{SRA_ID}_Aligned.sortedByCoord.out.bam
6. UPLOAD GeneCounts + Log.final.out to S3:
     s3://results/{tissue}/{SRA_ID}/ReadsPerGene.out.tab
     s3://results/{tissue}/{SRA_ID}/Log.final.out
7. WRITE metadata to DynamoDB (SRA_ID, tissue, mapping_rate, status, timestamps)
8. DELETE all local files (/data/fastq/*, /data/star/*)
9. DELETE SQS message
```

**Peak local disk per sample:** `SRA_size + 2*FASTQ_size + BAM_size`. For a 10 GiB SRA file (97th percentile), peak is roughly `10 + 150 + 80 = 240 GiB`. The 550 GiB EBS volume provides margin for the worst-case 30 GiB inputs.

**BAM files are NOT retained** unless explicitly needed. The pipeline's goal is GeneCounts matrices, and BAM files dominate storage costs. If BAM retention is desired, upload to S3 Glacier.

---

### 7. Early Stopping and Quality Filtering

#### 7.1 Early Stopping During Alignment

STAR writes intermediate mapping statistics to `Log.progress.out` during alignment. A monitoring process on each worker reads this file and terminates STAR if the mapping rate falls below 30% after 10% of reads are processed.

**Implementation:**
```bash
# Background monitor (simplified)
while STAR is running; do
  mapping_rate=$(parse Log.progress.out)
  reads_processed=$(parse Log.progress.out)
  if reads_processed > 10% of total AND mapping_rate < 30%; then
    kill STAR
    mark sample as "failed_low_mapping" in DynamoDB
    break
  fi
  sleep 10
done
```

**Impact:** Research on this exact pipeline shows early stopping reduces total STAR execution time by ~23% (30.4h saved out of 155.8h across 1000 files). At full scale (7,250 files), this translates to significant cost savings.

#### 7.2 Post-Alignment Quality Gate

After STAR completes successfully, parse `Log.final.out` for:
- **Uniquely mapped reads %**: reject if < 30%
- **Total mapped reads**: reject if unreasonably low (< 1 million)
- **Multi-mapping rate**: flag if > 50% (may indicate contamination)

Samples failing quality checks are marked in DynamoDB but their GeneCounts are still uploaded to S3 (in a `rejected/` prefix) for potential manual review.

#### 7.3 Tissue-Level Filtering

Before DESeq2 normalization, for each tissue:
- Require at least 100 passing samples (target is 100-200)
- If fewer than 100 pass, flag the tissue for manual review and potential expansion of the input sample list
- Up to 400 samples are queried per tissue to account for ~50% expected attrition

---

### 8. Error Handling

| Failure Mode | Detection | Response |
|---|---|---|
| **Download failure** (network error, SRA unavailable) | Non-zero exit code from `prefetch` | Retry up to 3 times with exponential backoff. After 3 failures, mark as `download_failed` in DynamoDB, return message to SQS dead-letter queue. |
| **FASTQ conversion failure** | Non-zero exit code from `fasterq-dump` | Retry once (may be transient disk issue). On second failure, mark as `conversion_failed`. |
| **STAR crash** (OOM, segfault) | Non-zero exit code, missing output files | Log error details. If OOM, the file may be an outlier requiring more memory; mark as `alignment_oom` for potential processing on a larger instance. |
| **Low mapping rate** (early stopping) | Monitoring of `Log.progress.out` | Kill STAR, mark as `failed_low_mapping`. Do not retry (this is a data quality issue, not a transient error). |
| **Spot interruption** | 2-minute warning from EC2 metadata service | Save current sample ID back to SQS (or rely on SQS visibility timeout to re-deliver). Worker terminates gracefully. DynamoDB status remains `in_progress`; a cleanup Lambda resets stale `in_progress` records after a timeout. |
| **Disk full** | Monitoring script checks `df` before starting each sample | Skip samples estimated to exceed available disk. Alert via CloudWatch. |
| **SQS message processing timeout** | SQS visibility timeout (set to 4 hours) | Message becomes visible again and is picked up by another worker. DynamoDB prevents duplicate processing of completed samples. |

**Dead-Letter Queue (DLQ):** Messages that fail 3 times are moved to a DLQ for manual inspection. A CloudWatch alarm triggers an SNS notification when DLQ depth exceeds a threshold.

---

### 9. Cost Estimation

#### 9.1 Compute Costs

**STAR alignment (dominant cost):**
- From benchmarks: 1,000 SRA files (2.35 TB) on 20 x r7a.2xlarge EC2 instances took 138.6 instance-hours, costing $96 (on-demand).
- Scaling to 7,250 files (~17 TB, ~7.25x the benchmark): ~1,005 instance-hours.
- With early stopping (23% reduction): ~774 instance-hours.
- On-demand cost at $0.61/h: **~$472**
- Spot cost at ~$0.18/h (70% discount): **~$139**

**NFS server:**
- c6in.xlarge, ~7 days continuous: ~$30

**DESeq2 normalization:**
- 20 tissue runs on r6a.large (~$0.10/h), <1 hour each: ~$2

**Index generation (one-time):**
- r6a.4xlarge for ~2 hours: ~$2

#### 9.2 Storage Costs

**EBS (workers):**
- 50 workers x 550 GiB gp3 x ~7 days: ~$50-70 (gp3 at $0.08/GiB-month)
- Note: EBS volumes are only charged while provisioned. If workers scale up/down, cost is proportional to active time.

**S3 (results):**
- ~50 GiB of GeneCounts + normalized matrices: < $2/month
- PUT requests (~15,000 files): < $1

**S3 (data transfer):**
- SRA data is in the same region (us-east-1), no cross-region transfer cost.
- Worker-to-S3 uploads (results): free within the same region.

#### 9.3 Other AWS Services

| Service | Estimated Cost |
|---|---|
| SQS | < $1 (millions of requests are pennies) |
| DynamoDB | < $5 (on-demand mode, ~15K writes + reads) |
| CloudWatch | < $10 (metrics, logs, alarms) |

#### 9.4 Total Estimated Cost

| Component | On-Demand | Spot |
|---|---|---|
| EC2 compute (workers) | $472 | $139 |
| EC2 (NFS + utility instances) | $35 | $35 |
| EBS storage | $60 | $60 |
| S3 + SQS + DynamoDB + CW | $20 | $20 |
| **Total** | **~$587** | **~$254** |

Using spot instances is strongly recommended. The research papers confirm spot interruption rates are low for r7a.2xlarge, and the queue-based architecture handles interruptions gracefully.

---

### 10. Testing Approach

#### 10.1 Unit Testing (1-2 samples, manual)

**Goal:** Validate that each tool runs correctly on a single EC2 instance.

1. Launch one r7a.2xlarge instance with the custom AMI.
2. Mount the NFS index.
3. Run the full pipeline for 2 known-good SRA IDs (one small ~500 MB, one medium ~5 GB).
4. Verify:
   - FASTQ files have expected paired-end structure
   - STAR produces `ReadsPerGene.out.tab` with non-zero counts
   - Mapping rate is reasonable (>60% for known-good samples)
   - Files upload correctly to S3
   - DynamoDB record is created with correct metadata

#### 10.2 Integration Testing (20 samples, automated)

**Goal:** Validate the full orchestration (SQS, auto-scaling, error handling).

1. Populate SQS with 20 SRA IDs: 15 expected-good, 3 expected-low-quality, 2 known-bad (non-existent IDs).
2. Launch the auto-scaling group with min=2, max=5 workers.
3. Verify:
   - Workers pull from SQS and process independently
   - Early stopping triggers for low-quality samples
   - Download failures are retried and eventually sent to DLQ
   - DynamoDB reflects correct final states for all 20 samples
   - No data left on worker local disk after processing
   - SQS queue drains to zero

#### 10.3 Tissue-Scale Test (1 tissue, ~400 samples)

**Goal:** Validate end-to-end including DESeq2 normalization.

1. Select one tissue (e.g., liver tissues) with 400 candidate SRA IDs.
2. Run the full pipeline with 10-20 workers.
3. Verify:
   - At least 100 samples pass quality filtering
   - DESeq2 normalization runs successfully
   - Output TSV matrix has expected dimensions (genes x samples)
   - Spot interruption handling works (if interruptions occur)
4. Measure actual per-sample costs and durations; compare to estimates.
5. Identify any SRA download throttling at this concurrency level.

#### 10.4 Full-Scale Execution (all 20 tissues)

Run with 30-50 workers. Monitor via CloudWatch dashboards showing:
- Queue depth over time
- Active worker count
- Samples completed per hour
- Error rates by type
- Per-tissue completion progress

---

### 11. Infrastructure as Code

All infrastructure is defined in Terraform:

```
terraform/
  main.tf              # Provider, backend config
  vpc.tf               # VPC, subnets (single AZ to avoid cross-AZ NFS cost)
  sqs.tf               # Main queue + dead-letter queue
  dynamodb.tf          # Sample tracking table
  s3.tf                # Results bucket
  nfs.tf               # NFS server instance + EBS + security group
  asg.tf               # Launch template + Auto Scaling Group for workers
  iam.tf               # IAM roles (worker: SQS, S3, DynamoDB, CloudWatch)
  cloudwatch.tf        # Dashboards, alarms, SNS topic
  variables.tf         # Instance types, counts, queue names
  outputs.tf           # Queue URL, S3 bucket, NFS IP
```

**Worker launch template user data** (simplified):
```bash
#!/bin/bash
mount -t nfs4 ${NFS_IP}:/star_index /mnt/star_index
cd /opt/pipeline
python3 worker.py \
  --queue-url ${SQS_QUEUE_URL} \
  --dynamo-table ${DYNAMO_TABLE} \
  --s3-bucket ${S3_BUCKET} \
  --index-dir /mnt/star_index \
  --threads 8 \
  --mapping-threshold 0.30
```

---

### 12. Maintainability Assessment

#### 12.1 Module Boundaries and Coupling

The architecture has five distinct modules with well-defined interfaces:

| Module | Responsibility | Interface |
|---|---|---|
| **Metadata & Queuing** | SRA ID selection, SQS population | SQS messages (SRA ID + tissue label) |
| **Worker Process** | Download, convert, align, upload | Reads SQS; writes S3 + DynamoDB |
| **Index Server** | STAR index distribution | NFS mount point |
| **Normalization** | DESeq2 per tissue | Reads S3 GeneCounts; writes S3 matrices |
| **Infrastructure** | Terraform-managed AWS resources | Configuration variables |

**Low coupling:** The worker process communicates with other modules only through SQS (input), S3 (output), and DynamoDB (state). Replacing any component (e.g., switching from SQS to a different queue, or from DynamoDB to PostgreSQL) requires changes in only one module.

**Tight coupling to monitor:** The early-stopping monitor is tightly coupled to the STAR process (it reads `Log.progress.out` and sends SIGTERM). This coupling is inherent to the optimization and acceptable, but it means the monitor must be updated if STAR's log format changes between versions.

#### 12.2 Decisions That Are Cheap to Change

- **Instance type:** Changing from r7a.2xlarge to a different type requires only a Terraform variable update.
- **STAR version:** Update the AMI. The index may need rebuilding (budget 2 hours).
- **Quality thresholds:** The 30% mapping rate cutoff and other filters are parameters in the worker script.
- **Tissue list:** Adding or removing tissues means adding SRA IDs to the queue.
- **Concurrency:** Adjust the ASG max size.

#### 12.3 Decisions That Are Expensive to Change

- **Switching from STAR to a different aligner** (e.g., HISAT2, Salmon): Requires new index build, different memory/compute profile, different output parsing, and potentially different normalization logic. The worker script, AMI, instance type, and EBS sizing all change. Mitigated by encapsulating the alignment step behind a clean interface (input: FASTQ paths; output: gene counts TSV).
- **Switching from EC2 to ECS Fargate:** Research shows Fargate is ~32% more expensive for this workload (slower CPUs, $127 vs $96 for 1000 files). It simplifies operations but requires rewriting the worker from a Python loop to an ECS task definition. The NFS server must be replaced with EFS. Worth considering only for smaller-scale runs.
- **Moving off AWS entirely:** SQS, DynamoDB, and ASG are AWS-specific. The bioinformatics tools are portable, but the orchestration layer is not. To mitigate: the worker script should separate AWS SDK calls (queue polling, S3 upload, DynamoDB writes) from pipeline logic (running prefetch, fasterq-dump, STAR) into distinct layers.

#### 12.4 Specific Maintainability Risks

1. **Worker script monolith risk:** The worker.py script risks becoming a monolith that combines queue polling, download logic, alignment execution, early-stopping monitoring, quality checking, upload logic, and error handling. **Recommendation:** Structure as separate functions/classes: `SRADownloader`, `STARAligner` (with `EarlyStopMonitor`), `ResultUploader`, `QueueConsumer`. Each can be tested independently.

2. **AMI drift:** If workers are configured via a custom AMI, it becomes hard to track what software versions are installed. **Recommendation:** Use a Dockerfile to define the worker environment, build the AMI from it (or switch to ECS), and version-control the Dockerfile.

3. **DynamoDB schema evolution:** As new metadata fields are needed (e.g., read length, library prep method), the DynamoDB table schema must evolve. DynamoDB's schemaless nature helps here, but the worker code and any downstream query code must stay in sync. **Recommendation:** Define a typed schema in the worker code (e.g., a Python dataclass or Pydantic model) that serves as the single source of truth.

4. **DESeq2 script isolation:** The R normalization script is a separate language/runtime from the Python worker. This is fine since it runs independently, but it must be tested separately and its dependencies (R, Bioconductor packages) must be managed. **Recommendation:** Package the R script in its own Docker image with pinned package versions.

5. **Observability gaps:** Without structured logging and centralized metrics, debugging failures at scale (7,250 samples) becomes painful. **Recommendation:** Every worker log line should include the SRA ID. Use structured JSON logging. Push key metrics (samples/hour, error rate, mapping rate distribution) to CloudWatch custom metrics.

#### 12.5 Reusability

The architecture is reusable for:
- **Different organisms:** Change the reference genome and STAR index. All other infrastructure stays the same.
- **Different SRA subsets:** Change the SQS input. No code changes.
- **Updated genome releases:** Rebuild the index, update the NFS volume. Workers need no changes.
- **Adding a QC step (e.g., FastQC):** Insert between fasterq-dump and STAR in the worker loop. Upload QC results to S3 alongside GeneCounts.

#### 12.6 Testability

- **Stages 1 and 2** can be tested locally on a single instance with a few SRA IDs. No AWS infrastructure needed beyond the instance itself (mock SQS with a local file of SRA IDs).
- **The worker orchestration** (queue polling, DynamoDB updates) can be integration-tested with LocalStack or against real AWS resources in a dev account.
- **DESeq2 normalization** can be tested with synthetic count matrices of known properties.
- **Infrastructure** can be validated with `terraform plan` and tested in an isolated AWS account.

---

### 13. Monitoring and Operational Runbook

#### 13.1 CloudWatch Dashboard

Key widgets:
- SQS queue depth (messages visible + in-flight)
- ASG instance count (desired vs. running)
- Samples completed per hour (custom metric from worker)
- Error rate by type (custom metric)
- Per-worker CPU and memory utilization
- NFS server network throughput

#### 13.2 Alarms

| Alarm | Condition | Action |
|---|---|---|
| Queue stalled | No messages processed in 30 min while queue is non-empty | SNS notification |
| High error rate | > 20% of samples failing in any 1-hour window | SNS notification |
| DLQ depth | > 10 messages in dead-letter queue | SNS notification |
| NFS server down | StatusCheckFailed for 5 min | Auto-recover instance |
| Worker OOM | Memory utilization > 95% for 10 min | Log investigation trigger |

#### 13.3 Runbook Procedures

- **Stalled queue:** Check if workers are running. Check NFS server health. Check SRA service status.
- **Mass download failures:** SRA may be throttling. Reduce worker count or add backoff delay.
- **Spot capacity unavailable:** Temporarily switch to on-demand instances for a subset of workers, or try a different AZ/instance type.
- **Reprocessing failed samples:** Query DynamoDB for failed samples, push their SRA IDs back to SQS. Reset their status to `queued`.

---

### 14. Summary Timeline

| Phase | Duration | Activities |
|---|---|---|
| **Setup** | 1-2 days | Build AMI, generate STAR index, write Terraform, populate SRA ID lists |
| **Unit test** | 1 day | Test pipeline on 2 samples manually |
| **Integration test** | 1 day | Test with 20 samples, verify orchestration |
| **Tissue-scale test** | 2-3 days | Process 1 tissue (400 samples), validate DESeq2 output |
| **Full-scale execution** | 5-7 days | Process all 7,250 samples across 20 tissues with 30-50 workers |
| **Finalization** | 1-2 days | Run DESeq2 for all tissues, verify outputs, archive data |

**Total estimated wall-clock time:** 2-3 weeks including testing and iteration.
