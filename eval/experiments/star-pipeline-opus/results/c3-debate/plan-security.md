# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### Implementation Plan with Security Analysis

---

## 1. Architecture Overview

The pipeline processes ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three sequential stages: download/convert, STAR alignment, and DESeq2 normalization. The architecture is based on the validated cloud-native design from Kica et al. (ICCS 2025, IEEE Cluster 2024), adapted with security hardening.

### High-Level Architecture

```
                                    ┌──────────────┐
                                    │  NFS Instance │
                                    │ (STAR Index)  │
                                    │  c6in.xlarge  │
                                    └──────┬───────┘
                                           │ NFS mount
┌────────────┐    ┌─────────┐    ┌─────────┴──────────┐    ┌─────────┐    ┌──────────┐
│ NCBI SRA   │───>│   SQS   │───>│  EC2 Auto Scaling  │───>│   S3    │───>│ DESeq2   │
│ (us-east-1)│    │  Queue  │    │  Group (workers)   │    │ Bucket  │    │ (R step) │
└────────────┘    └─────────┘    │  r7a.2xlarge spot  │    └─────────┘    └──────────┘
                                 └────────┬───────────┘
                                          │
                              ┌───────────┴───────────┐
                              │  DynamoDB  │ CloudWatch│
                              │  (metadata)│ (metrics) │
                              └───────────────────────┘
```

### AWS Services Used

| Service | Role |
|---|---|
| EC2 Auto Scaling Group (Spot) | Worker instances running the per-sample pipeline |
| EC2 (On-Demand) | NFS server for STAR index distribution |
| Amazon SQS | Job queue distributing SRA IDs to workers |
| Amazon S3 | Storage for results (gene counts, logs, normalized matrices) |
| Amazon DynamoDB | Tracking per-sample processing status and metadata |
| Amazon CloudWatch | Metrics collection and alerting |
| Amazon ECR | Private container registry for pipeline Docker image |
| AWS Systems Manager Parameter Store | Configuration and secrets management |
| Terraform | Infrastructure as Code for reproducible deployment |

---

## 2. Pipeline Orchestration

### 2.1 Job Distribution via SQS

The pipeline uses an SQS queue as the central work distributor. A coordinator script (run once, on a small instance or locally) populates the queue with SRA IDs organized by tissue type.

**Queue setup:**
- One SQS standard queue containing JSON messages: `{"sra_id": "SRR...", "tissue": "liver tissues"}`
- Visibility timeout: 4 hours (sufficient for largest files; based on empirical data, most samples complete within 2 hours)
- Message retention: 14 days
- Dead-letter queue (DLQ) after 3 receive attempts for persistent failures
- Long polling enabled (20 seconds) to reduce empty receives

**Worker loop (on each EC2 instance):**
1. On boot: mount NFS share, load STAR index into shared memory (`--genomeLoad LoadAndKeep`)
2. Poll SQS for next message
3. Process the sample (download → convert → align → upload results)
4. On success: delete message from queue, write status to DynamoDB
5. On failure: let visibility timeout expire (message returns to queue for retry), log error
6. Repeat until queue is empty, then self-terminate

### 2.2 Per-Sample Processing Stages

Each sample passes through three sequential stages on a single worker:

```
prefetch (SRA download) → fasterq-dump (SRA→FASTQ) → STAR (alignment + gene counts)
```

**Stage 1 — Download and Convert:**
```bash
# Download SRA file from NCBI (data is in us-east-1, co-located with workers)
prefetch --max-size 35G "$SRA_ID" -O /scratch/sra/

# Convert to paired-end FASTQ (fasterq-dump is multi-threaded)
fasterq-dump --split-files --threads 8 --temp /scratch/tmp \
  /scratch/sra/"$SRA_ID"/"$SRA_ID".sra -O /scratch/fastq/

# Compress FASTQ to save disk space (pigz for parallel gzip)
pigz -p 8 /scratch/fastq/"${SRA_ID}"_1.fastq /scratch/fastq/"${SRA_ID}"_2.fastq

# Clean up SRA file immediately
rm -rf /scratch/sra/"$SRA_ID"
```

**Stage 2 — STAR Alignment with Gene Counting:**
```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --genomeLoad LoadAndKeep \
     --readFilesIn /scratch/fastq/"${SRA_ID}"_1.fastq.gz \
                   /scratch/fastq/"${SRA_ID}"_2.fastq.gz \
     --readFilesCommand zcat \
     --quantMode GeneCounts \
     --outSAMtype BAM SortedByCoordinate \
     --outFileNamePrefix /scratch/star_out/"${SRA_ID}"_
```

**Stage 3 — Upload Results:**
```bash
# Upload gene counts and alignment log to S3
aws s3 cp /scratch/star_out/"${SRA_ID}"_ReadsPerGene.out.tab \
  s3://${RESULTS_BUCKET}/counts/${TISSUE}/${SRA_ID}_ReadsPerGene.out.tab
aws s3 cp /scratch/star_out/"${SRA_ID}"_Log.final.out \
  s3://${RESULTS_BUCKET}/logs/${TISSUE}/${SRA_ID}_Log.final.out

# Clean up all intermediates
rm -rf /scratch/fastq/"${SRA_ID}"* /scratch/star_out/"${SRA_ID}"* /scratch/tmp/*
```

### 2.3 DESeq2 Normalization (Post-Processing)

After all samples for a tissue are aligned and quality-filtered, run DESeq2 normalization as a batch step:

```r
library(DESeq2)

# Read all ReadsPerGene.out.tab files for one tissue
count_files <- list.files("counts/liver_tissues/", pattern = "ReadsPerGene.out.tab", full.names = TRUE)
# Parse STAR gene count column 2 (unstranded) into a count matrix
count_matrix <- build_count_matrix(count_files)  # custom helper

# Create DESeq2 dataset (no design formula needed for normalization only)
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = sample_metadata,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts,
            file = "liver_tissues_normalized_counts.tsv",
            sep = "\t", quote = FALSE, col.names = NA)
```

This step runs on a single r7a.2xlarge instance (or locally) after all alignment jobs complete. It requires minimal compute but sufficient RAM for the full count matrix (~200 samples x ~60,000 genes per tissue).

### 2.4 Dependency Graph

```
[Queue population]
        │
        ▼
[Per-sample: download → convert → align → upload]  ← x7,250 in parallel (auto-scaled)
        │
        ▼
[Quality filtering: check mapping rates in DynamoDB, discard <30%]
        │
        ▼
[DESeq2 normalization per tissue]  ← x20 tissues, sequential or parallel
        │
        ▼
[Final atlas assembly and upload to S3]
```

---

## 3. Resource Management

### 3.1 Instance Sizing

**Worker Instances (alignment):**
- **Type:** r7a.2xlarge (8 vCPU, 64 GiB RAM) — validated as best cost/performance ratio by Kica et al. (ICCS 2025)
- **Mode:** Spot instances (up to 70% discount); with fallback capacity request for On-Demand if spot unavailable
- **Why this size:** STAR requires ~30 GiB for the genome index in RAM (Release 111), plus ~20 GiB for BAM sorting overhead, plus OS/tool overhead. 64 GiB provides adequate headroom. 8 vCPU is the optimal thread count for STAR cost-efficiency.

**NFS Server (index distribution):**
- **Type:** c6in.xlarge (4 vCPU, 8 GiB RAM, up to 30 Gbps network)
- **Mode:** On-Demand (must be persistent throughout the run)
- **Storage:** 50 GiB gp3 EBS volume holding the 29.5 GiB STAR index
- **Purpose:** Serves the STAR index to all workers via NFS. A single c6in.xlarge can distribute the index to 50 workers in ~14 minutes.

**DESeq2 Instance:**
- **Type:** r7a.2xlarge (reuse worker AMI) or smaller r7a.xlarge
- **Mode:** On-Demand (short-lived, runs for a few hours total)

### 3.2 Storage Provisioning

**Per-worker EBS volume:**
- **Size:** 550 GiB gp3 (accounts for worst-case: 30 GB SRA file → up to 510 GB FASTQ after fasterq-dump expansion of up to 17x, though 97% of files are <10 GB)
- **Performance:** 500 MiB/s throughput, 3,000 IOPS (gp3 baseline is sufficient)
- **Mount:** `/scratch` — all intermediate data lives here
- **Lifecycle:** Created with instance, destroyed on termination (set `DeleteOnTermination: true`)

**S3 Results Bucket:**
- Gene count files: ~50 KB each x 7,250 = ~350 MB
- Alignment logs: ~5 KB each x 7,250 = ~35 MB
- Normalized matrices: ~20 MB each x 20 tissues = ~400 MB
- Total S3 storage: < 1 GB (negligible cost)

### 3.3 Auto Scaling Configuration

```hcl
resource "aws_autoscaling_group" "star_workers" {
  desired_capacity    = 50
  max_size           = 100
  min_size           = 0

  mixed_instances_policy {
    instances_distribution {
      on_demand_base_capacity                  = 0
      on_demand_percentage_above_base_capacity = 0  # 100% spot
      spot_allocation_strategy                 = "capacity-optimized"
    }
    launch_template {
      launch_template_specification {
        launch_template_id = aws_launch_template.star_worker.id
      }
      override {
        instance_type = "r7a.2xlarge"
      }
      override {
        instance_type = "r6a.2xlarge"  # fallback spot pool
      }
      override {
        instance_type = "r7i.2xlarge"  # fallback spot pool
      }
    }
  }
}
```

- Start with 50 workers, scale up to 100 based on SQS queue depth
- Use `capacity-optimized` spot allocation to minimize interruptions
- Multiple instance type overrides for broader spot capacity pool
- Scale-in: workers self-terminate when queue is empty (graceful shutdown after current sample completes)

### 3.4 Custom AMI

Build a custom AMI containing:
- STAR 2.7.10b (or latest stable)
- SRA Toolkit 3.0+ (prefetch, fasterq-dump)
- pigz (parallel gzip)
- AWS CLI v2
- CloudWatch agent
- NFS client utilities (nfs-common)
- Worker loop script (`/opt/pipeline/worker.sh`)

Build with Packer, store in the same region (us-east-1).

---

## 4. STAR Genome Index Distribution

### 4.1 Strategy: NFS Server

The validated approach (Kica et al.) uses a dedicated NFS server:

1. **One-time index build:** Run `STAR --runMode genomeGenerate` on a high-memory instance using Ensembl Release 111 "toplevel" genome. This produces a ~29.5 GiB index. Store the index on S3 for durability.
2. **NFS server setup:** Launch a c6in.xlarge instance, download the index from S3 to an EBS volume, export via NFS.
3. **Worker mount:** Each worker mounts the NFS share at `/mnt/nfs/star_index` on boot.
4. **STAR shared memory:** The first STAR invocation on each worker loads the index into shared memory (`--genomeLoad LoadAndKeep`). Subsequent alignments on the same worker reuse the loaded index without re-reading from NFS.

**Loading time:** ~5–10 minutes per worker (network read from NFS into RAM). This is a one-time cost per worker, amortized across all samples that worker processes.

### 4.2 Alternative: Amazon EFS

For larger deployments (>100 workers simultaneously), consider Amazon EFS:
- Scales throughput automatically with more connections
- Higher cost but no single-server bottleneck
- Bursting throughput mode for the initial index loading spike

### 4.3 Index Build Specification

```bash
STAR --runMode genomeGenerate \
     --runThreadN 8 \
     --genomeDir /data/star_index_grch38_r111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --sjdbOverhang 100

# Upload to S3 for durability
aws s3 sync /data/star_index_grch38_r111 s3://${BUCKET}/reference/star_index_grch38_r111/
```

---

## 5. Error Handling

### 5.1 Download Failures

| Failure Mode | Detection | Response |
|---|---|---|
| Network timeout during `prefetch` | Non-zero exit code | Retry up to 3 times with exponential backoff (built into prefetch `--max-retries`) |
| SRA file not found / access denied | prefetch error message | Log to DynamoDB as `DOWNLOAD_FAILED`, skip sample, do not retry |
| Disk full during `fasterq-dump` | Non-zero exit code, ENOSPC | Log error, clean up partial files, let SQS retry (sample may succeed on a worker with more free space if sequential processing freed space) |
| Corrupted download | `vdb-validate` check fails | Delete and retry once |

### 5.2 Alignment Failures

| Failure Mode | Detection | Response |
|---|---|---|
| STAR out-of-memory | Exit code / OOM killer in dmesg | Log as `OOM_FAILED` in DynamoDB; these are outlier files requiring >64 GiB — skip or flag for manual review on a larger instance |
| Low mapping rate (<30%) | Parse `Log.final.out` after alignment | Mark as `LOW_QUALITY` in DynamoDB, do not include in DESeq2 normalization |
| Early stopping trigger | Monitor `Log.progress.out` during alignment; if mapping rate <30% after 10% of reads processed | Kill STAR process, mark as `EARLY_STOPPED`, save compute time (~23% total reduction) |
| Non-human data (false positive from SRA metadata) | Very low mapping rate (< 5%) | Mark as `NON_HUMAN`, exclude from atlas |
| STAR crash / segfault | Non-zero exit code | Retry once (SQS redelivery), then send to DLQ |

### 5.3 Spot Instance Interruption

- AWS sends a 2-minute warning before spot termination
- Worker traps the SIGTERM signal and:
  1. Stops the current STAR process gracefully
  2. Does NOT delete the SQS message (it will reappear after visibility timeout)
  3. Logs partial progress to DynamoDB
- The sample will be reprocessed from scratch by another worker (stages are not checkpointed — reprocessing a single sample is cheaper than implementing checkpointing)

### 5.4 Early Stopping Implementation

```bash
# Start STAR in background
STAR [alignment params] &
STAR_PID=$!

# Monitor Log.progress.out in a loop
while kill -0 $STAR_PID 2>/dev/null; do
    if [ -f /scratch/star_out/${SRA_ID}_Log.progress.out ]; then
        MAPPED_PCT=$(tail -1 /scratch/star_out/${SRA_ID}_Log.progress.out | awk '{print $8}')
        PROGRESS=$(tail -1 /scratch/star_out/${SRA_ID}_Log.progress.out | awk '{print $2}')
        if (( $(echo "$PROGRESS > 10" | bc -l) )) && (( $(echo "$MAPPED_PCT < 30" | bc -l) )); then
            kill $STAR_PID
            echo "EARLY_STOPPED: mapping rate ${MAPPED_PCT}% at ${PROGRESS}% progress"
            break
        fi
    fi
    sleep 30
done
```

### 5.5 DynamoDB Status Tracking

```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "status": "COMPLETED",
  "worker_instance_id": "i-0abc123",
  "start_time": "2026-03-18T22:10:00Z",
  "end_time": "2026-03-18T22:45:00Z",
  "mapping_rate": 87.3,
  "uniquely_mapped_pct": 82.1,
  "total_reads": 45000000,
  "sra_size_gb": 2.4,
  "fastq_size_gb": 18.1,
  "star_duration_sec": 1234,
  "error_message": null
}
```

---

## 6. Data Flow and Storage Lifecycle

### 6.1 Per-Sample Data Flow

```
NCBI SRA (us-east-1)
  │ prefetch (download ~2.4 GB avg)
  ▼
/scratch/sra/{SRA_ID}.sra          [TEMPORARY — deleted after fasterq-dump]
  │ fasterq-dump (expand ~7.5x avg)
  ▼
/scratch/fastq/{SRA_ID}_1.fastq.gz [TEMPORARY — deleted after STAR]
/scratch/fastq/{SRA_ID}_2.fastq.gz
  │ STAR alignment + gene counting
  ▼
/scratch/star_out/{SRA_ID}_ReadsPerGene.out.tab  → S3 (permanent)
/scratch/star_out/{SRA_ID}_Log.final.out         → S3 (permanent)
/scratch/star_out/{SRA_ID}_Aligned.sortedByCoord.out.bam  [DISCARDED — not needed for atlas]
```

### 6.2 Cleanup Policy

- **SRA files:** Deleted immediately after successful FASTQ conversion
- **FASTQ files:** Deleted immediately after successful STAR alignment
- **BAM files:** Discarded (not uploaded) — only gene counts are needed for the atlas. If BAMs are needed later, re-run alignment.
- **STAR temporary files:** Deleted with each sample cleanup
- **Per-worker /scratch:** Entire EBS volume destroyed on instance termination

### 6.3 Peak Disk Usage Per Worker

Processing one sample at a time on a worker:
- SRA file: up to 30 GB
- FASTQ files (during conversion, uncompressed temporary): up to 510 GB (worst case 17x expansion)
- STAR output BAM + intermediates: up to 20 GB
- **Peak:** ~540 GB → 550 GiB EBS is sufficient

Most samples (97%) are <10 GB SRA, producing <170 GB FASTQ, so typical peak usage is ~180 GB.

### 6.4 S3 Bucket Structure

```
s3://transcriptomics-atlas-results/
├── reference/
│   └── star_index_grch38_r111/          # Durable copy of STAR index
├── counts/
│   ├── adipose_tissue/
│   │   ├── SRR.../ReadsPerGene.out.tab
│   │   └── ...
│   ├── liver_tissues/
│   └── ... (20 tissue directories)
├── logs/
│   ├── adipose_tissue/
│   │   ├── SRR.../Log.final.out
│   │   └── ...
│   └── ...
├── normalized/
│   ├── adipose_tissue_normalized_counts.tsv
│   └── ... (20 tissue files)
└── metadata/
    ├── sample_manifest.json
    └── pipeline_run_summary.json
```

---

## 7. Quality Filtering

### 7.1 Pre-Alignment Filtering (Metadata-Based)

Before populating the SQS queue, filter SRA metadata:
- **Organism:** Homo sapiens only
- **Platform:** Illumina
- **Library layout:** Paired-end
- **Compressed size:** 200 MB – 30 GB
- **Library strategy:** RNA-Seq
- Sample up to 400 SRA IDs per tissue type (expecting ~50% pass rate to reach 100–200 good samples)

### 7.2 Post-Alignment Filtering

After STAR completes, parse `Log.final.out`:

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | < 30% | Discard sample |
| % of reads mapped to multiple loci | > 50% | Flag for review |
| Number of input reads | < 1,000,000 | Discard (too shallow) |
| % of reads unmapped: too short | > 60% | Discard (likely adapter contamination or degraded RNA) |

### 7.3 Early Stopping (During Alignment)

- Monitor `Log.progress.out` during STAR execution
- If mapping rate < 30% after processing at least 10% of total reads → terminate STAR early
- Saves ~23% of total alignment compute time across the full dataset (Kica et al. 2025)
- Samples terminated early are marked as `EARLY_STOPPED` and excluded from normalization

### 7.4 Per-Tissue Sample Adequacy

After all samples for a tissue are processed:
- If fewer than 100 samples pass quality filters, query SRA for additional candidate IDs and process more
- If between 100–200 pass, proceed to DESeq2 normalization
- If more than 200 pass, select the top 200 by mapping rate for a uniform-quality atlas

---

## 8. Cost Estimation

### 8.1 Compute Costs

**Worker instances (STAR alignment):**

Based on empirical data from Kica et al. (ICCS 2025):
- r7a.2xlarge on-demand: $0.6086/h
- r7a.2xlarge spot (~70% discount): ~$0.18/h
- Average processing time per sample (download + convert + align): ~45 minutes (varies with file size; alignment is 70–75% of total time)
- Total compute hours: 7,250 samples x 0.75 h = ~5,440 instance-hours

| Pricing Model | Cost per Hour | Total Compute Cost |
|---|---|---|
| On-Demand | $0.6086 | ~$3,310 |
| Spot (~70% off) | ~$0.18 | ~$980 |

**NFS server (c6in.xlarge):**
- On-demand: ~$0.2520/h
- Runtime: ~110 hours (total wall-clock time with 50 concurrent workers)
- Cost: ~$28

**DESeq2 normalization (r7a.xlarge or similar):**
- ~2 hours total for all 20 tissues
- Cost: ~$1

### 8.2 Storage Costs

| Item | Size | Duration | Cost |
|---|---|---|---|
| EBS gp3 volumes (50 workers x 550 GiB) | 27.5 TiB | ~110 hours (~5 days) | ~$22 (provisioned capacity) |
| EBS gp3 NFS volume (50 GiB) | 50 GiB | ~110 hours | ~$0.50 |
| S3 results storage | < 1 GiB | Permanent | ~$0.02/month |
| S3 STAR index backup | 30 GiB | Permanent | ~$0.69/month |

### 8.3 Networking Costs

- Data transfer from NCBI SRA: Free (SRA data is hosted on AWS in us-east-1, same region)
- Cross-AZ NFS traffic (STAR index distribution): 29.5 GiB x 50 workers x $0.01/GB = ~$15 (if cross-AZ) — minimize by co-locating NFS and workers in same AZ
- S3 uploads: Free (within region)

### 8.4 Other Services

| Service | Estimated Cost |
|---|---|
| SQS (7,250 messages x 3 receives avg) | < $0.01 |
| DynamoDB (7,250 writes + reads) | < $1 (on-demand mode) |
| CloudWatch (logs + metrics) | ~$5 |
| ECR (AMI storage) | < $1 |

### 8.5 Total Cost Summary

| Component | On-Demand | Spot Instances |
|---|---|---|
| Worker compute | $3,310 | $980 |
| NFS server | $28 | $28 |
| DESeq2 | $1 | $1 |
| EBS storage | $23 | $23 |
| Networking | $15 | $15 |
| Other services | $7 | $7 |
| **Total** | **~$3,384** | **~$1,054** |

**Recommended budget with contingency (spot): ~$1,300** (includes retries, re-runs, and testing).

---

## 9. Testing Approach

### 9.1 Phase 1: Single-Sample Validation (1–2 hours)

- Launch one r7a.2xlarge instance manually
- Process a single known-good SRA ID end-to-end
- Verify: FASTQ file pair generated, STAR produces `ReadsPerGene.out.tab`, mapping rate is reasonable, results upload to S3 correctly
- Compare gene counts against published results for the same sample (if available)

### 9.2 Phase 2: Small Batch Test (1 day)

- Deploy full infrastructure via Terraform (SQS, DynamoDB, NFS, ASG with 2 workers)
- Queue 20 SRA IDs (1 per tissue type, known good samples)
- Validate:
  - SQS message flow (consumed, deleted on success, retried on failure)
  - DynamoDB tracking records populated correctly
  - Early stopping triggers on at least one deliberately included low-quality sample
  - Spot interruption handling (manually terminate a worker mid-alignment)
  - S3 output structure matches expected layout
  - CloudWatch metrics and logs flowing

### 9.3 Phase 3: Medium-Scale Validation (2–3 days)

- Queue 200 SRA IDs (10 per tissue) with 10 workers
- Validate:
  - Auto scaling works (scale up and scale down)
  - NFS handles 10 concurrent index loads
  - Quality filtering produces expected acceptance/rejection rates
  - Run DESeq2 normalization on one tissue's results
  - Inspect normalized count matrix for sanity (no NaN, gene counts within expected range)
- Estimate total pipeline runtime and cost extrapolation

### 9.4 Phase 4: Full-Scale Execution

- Queue all ~7,250 SRA IDs
- Deploy 50 workers, scale to 100 based on queue depth
- Monitor via CloudWatch dashboard:
  - Queue depth (should decrease steadily)
  - Worker count and CPU utilization
  - DynamoDB completion rate
  - Error rate and DLQ depth
- Run DESeq2 normalization per tissue as each tissue's samples complete
- Final validation: compare atlas expression patterns against known tissue-specific markers (e.g., albumin high in liver, troponin high in heart muscle)

---

## 10. Infrastructure as Code (Terraform)

### 10.1 Key Resources

```
terraform/
├── main.tf              # Provider, backend config
├── variables.tf         # Configurable parameters
├── vpc.tf              # VPC, subnets, security groups
├── sqs.tf              # Job queue + dead letter queue
├── dynamodb.tf         # Sample tracking table
├── s3.tf               # Results bucket with lifecycle rules
├── iam.tf              # IAM roles and policies
├── ecr.tf              # Container registry for pipeline image
├── launch_template.tf  # Worker instance configuration
├── asg.tf              # Auto Scaling Group
├── nfs.tf              # NFS server instance
├── cloudwatch.tf       # Dashboards, alarms
└── outputs.tf          # Queue URL, bucket name, etc.
```

### 10.2 Deployment Sequence

1. `terraform apply` — creates all infrastructure
2. Build and push Docker image / AMI (Packer)
3. Build STAR index (one-time, on dedicated instance)
4. Upload STAR index to NFS server
5. Populate SQS queue with SRA IDs
6. Start ASG — workers begin processing
7. Monitor until queue is drained
8. Run DESeq2 normalization
9. `terraform destroy` — tear down all ephemeral infrastructure

---

## 11. Security Analysis

### 11.1 Confidentiality

| Concern | Risk Level | Assessment & Mitigation |
|---|---|---|
| **SRA data is public** | Low | All input data is publicly available from NCBI. No patient-level confidentiality concerns for input data. However, the normalized atlas itself may be considered a valuable research asset. |
| **S3 bucket exposure** | Medium | Results bucket must have `BlockPublicAccess` enabled. Bucket policy should restrict access to the pipeline IAM role and authorized researchers only. Enable S3 server-side encryption (SSE-S3 or SSE-KMS). |
| **EBS volumes at rest** | Medium | Worker EBS volumes contain temporary copies of public data, but should still be encrypted (EBS encryption enabled by default in the account or via launch template: `encrypted = true`). This prevents data recovery from decommissioned hardware. |
| **DynamoDB data** | Low | Contains only SRA IDs and processing metadata (no sensitive data). Enable encryption at rest (default). |
| **NFS traffic (STAR index)** | Low | The STAR index is derived from a public genome. NFS traffic is within the VPC. For defense in depth, restrict NFS security group to worker subnet only. |
| **CloudWatch logs** | Medium | Logs may contain SRA IDs and file paths. Ensure log groups have appropriate retention (30 days) and access restricted to pipeline operators. |
| **Secrets in AMI/container image** | High | **CRITICAL:** Never bake AWS credentials into AMIs or Docker images. Use IAM instance profiles exclusively. Verify no credentials are embedded in user-data scripts. |

**Recommendations:**
- Enable S3 bucket versioning to protect against accidental deletion
- Enable S3 access logging to audit who accessed results
- Use KMS-managed keys for S3 encryption if organizational policy requires it
- Enable VPC Flow Logs for network-level auditing

### 11.2 Integrity

| Concern | Risk Level | Assessment & Mitigation |
|---|---|---|
| **SRA data corruption during download** | Medium | `prefetch` performs checksum validation by default. Add `vdb-validate` after download as an explicit integrity check. |
| **FASTQ corruption during conversion** | Low | `fasterq-dump` is deterministic. Verify output file sizes are non-zero and paired files have equal read counts (quick `wc -l` check: both files should have same line count). |
| **STAR index tampering** | Medium | Compute and store SHA-256 checksum of the STAR index after generation. Workers should verify the checksum after NFS mount before loading. A tampered index would silently produce wrong gene counts. |
| **Result tampering in S3** | Medium | Enable S3 Object Lock (governance mode) on the results bucket to prevent modification after upload. Use S3 versioning. |
| **DynamoDB record tampering** | Low | Restrict DynamoDB write access to the pipeline IAM role only. Enable DynamoDB Streams for change auditing if needed. |
| **Pipeline code integrity** | Medium | Pin all tool versions in the AMI/container (STAR 2.7.10b, SRA Toolkit 3.x.x). Use container image digests (not tags) in ECR. Sign commits in the IaC repository. |
| **Reference genome version mismatch** | High | **CRITICAL:** All workers must use the exact same STAR index (same Ensembl release, same genome build). Document the index generation command and parameters. Store the index build log alongside the index on S3. |

**Recommendations:**
- Implement checksums at every stage transition (SRA→FASTQ→counts)
- Store the complete set of software versions used in the pipeline run as metadata
- Use S3 Object Lock to make results immutable after the pipeline run

### 11.3 Authentication and Authorization

| Concern | Risk Level | Assessment & Mitigation |
|---|---|---|
| **IAM over-permissioning** | High | **CRITICAL:** Apply least privilege. The worker IAM role needs only: SQS (ReceiveMessage, DeleteMessage on the specific queue), S3 (PutObject on the results prefix only), DynamoDB (PutItem, UpdateItem on the tracking table), CloudWatch (PutMetricData, PutLogEvents). It should NOT have EC2, IAM, or administrative permissions. |
| **SQS queue access** | Medium | Queue policy should restrict `SendMessage` to the coordinator role only, and `ReceiveMessage`/`DeleteMessage` to the worker role only. Prevent unauthorized actors from injecting malicious SRA IDs. |
| **S3 bucket policy** | Medium | Restrict `PutObject` to the worker role (counts prefix) and the DESeq2 role (normalized prefix). Restrict `GetObject` to authorized consumers. |
| **NFS server SSH access** | Medium | SSH key should be managed via AWS Systems Manager Session Manager (no SSH key needed). If SSH is required, restrict security group to a bastion host only. |
| **EC2 instance metadata (IMDSv2)** | High | **CRITICAL:** Enforce IMDSv2 (Instance Metadata Service v2) in the launch template (`HttpTokens = required`). IMDSv1 is vulnerable to SSRF attacks that could steal the instance's IAM credentials. |
| **SRA Toolkit configuration** | Medium | `prefetch` can be configured to use cloud-native access (S3 paths) to NCBI data. Ensure the SRA Toolkit user configuration (`~/.ncbi/user-settings.mkfg`) does not contain any credentials and is set to use the NCBI public data bucket. |

**IAM Policy for Worker Role (least privilege):**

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
      "Resource": "arn:aws:s3:::transcriptomics-atlas-results/counts/*"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": "arn:aws:s3:::transcriptomics-atlas-results/logs/*"
    },
    {
      "Effect": "Allow",
      "Action": ["dynamodb:PutItem", "dynamodb:UpdateItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:ACCOUNT:table/star-pipeline-tracking"
    },
    {
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:us-east-1:ACCOUNT:log-group:/star-pipeline/*"
    }
  ]
}
```

### 11.4 Accountability and Auditing

| Concern | Risk Level | Assessment & Mitigation |
|---|---|---|
| **No audit trail of who ran the pipeline** | Medium | Enable AWS CloudTrail for the account. All API calls (EC2 launches, S3 uploads, SQS operations) are logged. |
| **No traceability of which worker processed which sample** | Medium | Already addressed: DynamoDB records include `worker_instance_id` for each sample. Combined with CloudWatch logs per instance, full traceability is available. |
| **Cost accountability** | Low | Use AWS Cost Allocation Tags. Tag all resources with `Project: TranscriptomicsAtlas`, `Environment: production`, `Owner: <team>`. |
| **Pipeline run reproducibility** | High | Record the full pipeline configuration (AMI ID, STAR version, index checksum, Ensembl release, quality thresholds) as a metadata document in S3 for each run. Without this, results cannot be reproduced. |

**Recommendations:**
- Enable CloudTrail with S3 logging
- Tag all resources consistently
- Store a pipeline manifest with each run (software versions, parameters, index checksums)

### 11.5 Network Security

| Concern | Risk Level | Assessment & Mitigation |
|---|---|---|
| **Workers in public subnet** | High | **CRITICAL:** Place workers in a private subnet. Use a NAT Gateway for outbound internet access (needed for NCBI SRA downloads). Workers should not have public IPs. |
| **NFS exposed to internet** | High | **CRITICAL:** NFS server must be in a private subnet. Security group must restrict port 2049 (NFS) to the worker security group only. NFS has no built-in encryption or authentication — network isolation is the primary control. |
| **SQS, S3, DynamoDB access** | Medium | Use VPC Endpoints (Gateway for S3 and DynamoDB, Interface for SQS) to keep traffic within the AWS network and avoid NAT Gateway costs for AWS service calls. |
| **NCBI SRA data download path** | Low | Downloads from NCBI's S3 bucket (`sra-pub-run-odp`) stay within AWS us-east-1 — no internet egress needed if using the S3 path. Configure SRA Toolkit to prefer the cloud data source. |
| **Unrestricted outbound** | Medium | Restrict worker security group outbound to: (1) NFS server on port 2049, (2) VPC endpoints for S3/SQS/DynamoDB, (3) NCBI endpoints if not using S3 path. Avoid allowing all outbound traffic. |

**VPC Architecture:**

```
VPC (10.0.0.0/16) — us-east-1
├── Private Subnet A (10.0.1.0/24) — us-east-1a
│   ├── EC2 Workers (ASG)
│   └── NFS Server (same AZ to avoid cross-AZ charges)
├── Private Subnet B (10.0.2.0/24) — us-east-1b  [for HA if needed]
├── Public Subnet (10.0.100.0/24)
│   └── NAT Gateway
├── S3 Gateway Endpoint
├── DynamoDB Gateway Endpoint
└── SQS Interface Endpoint
```

### 11.6 Supply Chain and Software Integrity

| Concern | Risk Level | Assessment & Mitigation |
|---|---|---|
| **Third-party tool supply chain** | Medium | Download STAR and SRA Toolkit from official sources only (GitHub releases for STAR, NCBI for SRA Toolkit). Verify PGP signatures or checksums where available. Pin exact versions. |
| **Base AMI provenance** | Medium | Use official Amazon Linux 2023 or Ubuntu AMI as the base. Verify AMI owner account ID. |
| **Container image in ECR** | Low | ECR is private by default. Enable image scanning for CVEs. Use image tags with digests for immutability. |
| **Terraform state file** | High | **CRITICAL:** Store Terraform state in S3 with encryption, versioning, and DynamoDB state locking. The state file contains resource IDs and potentially sensitive outputs. Restrict access to the state bucket. |
| **Git repository for IaC** | Medium | Protect the main branch. Require PR reviews for changes. Never commit secrets to the repository. Use `.gitignore` for `*.tfvars` files containing account-specific values. |

### 11.7 Data Protection and Compliance

| Concern | Assessment |
|---|---|
| **HIPAA / PHI** | SRA data used in this pipeline is publicly available and de-identified. No HIPAA-covered PHI is expected. However, if the pipeline is later extended to process controlled-access dbGaP data, a HIPAA BAA with AWS and dbGaP data use agreement would be required. |
| **GDPR** | Public SRA data from human subjects has been consented for public release. No additional GDPR obligations for re-processing. If combining with European cohort data in the future, reassess. |
| **Data residency** | All processing in us-east-1. If organizational policy requires EU residency, the architecture can be replicated in eu-west-1 (but SRA data would need cross-region transfer). |
| **Data retention** | Define a retention policy for intermediate logs (30–90 days). Normalized matrices and gene counts should be retained indefinitely as research outputs. |
| **Encryption in transit** | S3, SQS, DynamoDB all use TLS by default. NFS traffic is unencrypted but confined to a private VPC. For stronger guarantees, consider NFS over TLS (stunnel) or switching to EFS with encryption in transit. |

### 11.8 Availability and Denial of Service

| Concern | Risk Level | Assessment & Mitigation |
|---|---|---|
| **SQS queue poisoning** | Medium | A malicious actor with queue access could inject thousands of invalid SRA IDs, wasting compute. Mitigate: restrict `SendMessage` to coordinator IAM role only. |
| **Spot capacity unavailability** | Medium | Mitigate with multiple instance type overrides in the ASG (r7a.2xlarge, r6a.2xlarge, r7i.2xlarge) and `capacity-optimized` allocation. Add a small On-Demand base capacity if deadline-critical. |
| **NFS server failure** | High | Single point of failure. Mitigate: if the NFS server crashes, workers cannot load the index. Use CloudWatch alarm on the NFS instance. Recovery: launch a new NFS server from the S3-backed index (automated via Lambda or manual). Workers retry index mount with backoff. |
| **NCBI SRA service disruption** | Low | External dependency. Mitigate: retries with exponential backoff. SRA data is mirrored on multiple AWS-hosted buckets. |

---

## 12. Operational Runbook Summary

### Pre-Flight Checklist

- [ ] Terraform state backend configured (S3 + DynamoDB lock)
- [ ] AMI built and tested with all tools at pinned versions
- [ ] STAR index built, checksummed, and uploaded to S3
- [ ] SRA ID manifest generated and validated (20 tissues x ~400 IDs)
- [ ] IAM roles created with least privilege
- [ ] VPC, subnets, security groups deployed
- [ ] VPC endpoints for S3, DynamoDB, SQS created
- [ ] IMDSv2 enforced in launch template
- [ ] S3 bucket encryption and BlockPublicAccess enabled
- [ ] CloudTrail enabled
- [ ] CloudWatch dashboard configured
- [ ] Small-batch test (Phase 2) passed successfully

### Monitoring Dashboard

Key CloudWatch metrics to display:
- SQS: `ApproximateNumberOfMessagesVisible` (remaining work), `NumberOfMessagesReceived` (throughput)
- ASG: `GroupInServiceInstances` (active workers)
- DynamoDB: custom metric for completion count by status (COMPLETED, EARLY_STOPPED, FAILED)
- Per-instance: CPU utilization, memory usage, disk usage

### Post-Run Validation

- [ ] All 7,250 SRA IDs have a DynamoDB record
- [ ] Each tissue has 100–200 COMPLETED samples
- [ ] DLQ is empty or contains only known-bad samples
- [ ] DESeq2 normalization completed for all 20 tissues
- [ ] Normalized matrices uploaded to S3
- [ ] Spot expression of tissue-specific marker genes validated
- [ ] Pipeline manifest (versions, parameters, checksums) archived to S3
- [ ] Ephemeral infrastructure destroyed via `terraform destroy`
- [ ] Final cost report generated from AWS Cost Explorer
