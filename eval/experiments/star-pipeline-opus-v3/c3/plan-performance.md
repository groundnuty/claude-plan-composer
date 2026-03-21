# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Performance-Focused Implementation Plan

---

## 1. Architecture Overview

The pipeline processes ~7,250 RNA-seq samples across 20 tissue types through three sequential stages: **Download/Convert**, **STAR Alignment**, and **DESeq2 Normalization**. The architecture uses **AWS Batch** for compute orchestration, **Amazon S3** for durable storage, and **Amazon ECR** for container images, all deployed in **us-east-1** (co-located with NCBI SRA data).

```
┌─────────────┐    ┌──────────────┐    ┌─────────────────┐    ┌──────────────┐
│  SRA (S3)   │───>│  Stage 1:    │───>│  Stage 2:       │───>│  Stage 3:    │
│  us-east-1  │    │  Download +  │    │  STAR Alignment │    │  DESeq2      │
│             │    │  FASTQ conv. │    │  + GeneCounts   │    │  Normalize   │
└─────────────┘    └──────┬───────┘    └────────┬────────┘    └──────┬───────┘
                          │                     │                     │
                     S3: fastq/            S3: counts/           S3: atlas/
                     {tissue}/{SRR}/       {tissue}/{SRR}/       {tissue}/
```

**Orchestration**: AWS Step Functions coordinates the three stages per tissue type. Within each stage, AWS Batch handles per-sample parallelism with job arrays. Step Functions manages stage dependencies (Stage 2 waits for Stage 1, Stage 3 waits for all Stage 2 jobs per tissue).

---

## 2. Pipeline Orchestration and Job Scheduling

### 2.1 Step Functions State Machine (per tissue)

Each tissue type has its own Step Functions execution:

1. **Stage 1 — Download & Convert**: Submit an AWS Batch array job (up to 400 samples per tissue). Each array child downloads one SRA accession with `prefetch` and converts with `fasterq-dump --split-files`.
2. **Wait/Poll**: Step Functions polls the Batch job until all array children complete.
3. **Quality Gate 1**: A Lambda function inspects download logs, marks failed samples, and builds the list of successful accessions.
4. **Stage 2 — STAR Alignment**: Submit an AWS Batch array job for all successfully downloaded samples. Each child runs STAR with `--quantMode GeneCounts`.
5. **Wait/Poll**: Poll until all alignment jobs complete.
6. **Quality Gate 2**: Lambda inspects STAR `Log.final.out` files. Discard samples with uniquely mapped reads < 60% or total mapped < 70%. Record metrics in DynamoDB.
7. **Stage 3 — DESeq2 Normalization**: A single Batch job per tissue collects all passing `ReadsPerGene.out.tab` files, assembles a count matrix, runs DESeq2 size-factor normalization, and writes the TSV.

### 2.2 Parallelism Model

- **Cross-tissue parallelism**: All 20 tissue pipelines run concurrently as independent Step Functions executions.
- **Within-tissue parallelism**: Stages 1 and 2 use Batch array jobs; each sample is an independent array child. Maximum concurrency per tissue is governed by Batch compute environment capacity.
- **Total peak concurrency**: With 20 tissues × up to 400 samples, 8,000 jobs could theoretically be submitted. AWS Batch queues and managed compute environments handle scheduling. Set **maxvCpus** on the compute environment to cap total concurrency (see §3).

### 2.3 Job Dependencies

| Dependency | Mechanism |
|---|---|
| Stage 2 depends on Stage 1 (per sample) | Step Functions sequential states; also possible to use Batch job dependencies for per-sample chaining |
| Stage 3 depends on all Stage 2 jobs (per tissue) | Step Functions waits for Batch array job completion |
| Cross-tissue independence | Separate Step Functions executions |

**Per-sample chaining alternative**: Instead of waiting for all Stage 1 to finish before starting Stage 2, submit Stage 2 jobs individually as each Stage 1 job succeeds, using Batch job dependencies (`dependsOn`). This improves pipeline throughput by overlapping stages. Implementation: Stage 1 jobs send completion events to an SQS queue; a Lambda consumer submits the corresponding Stage 2 job with a dependency on the Stage 1 job ID.

---

## 3. Resource Management and Instance Sizing

### 3.1 Compute Environment Specifications

| Stage | Instance Family | vCPUs | RAM | Local Storage | Justification |
|---|---|---|---|---|---|
| Stage 1 (Download + FASTQ) | c5/c6i.xlarge | 4 | 8 GB | 100 GB EBS gp3 | CPU-bound for fasterq-dump decompression; network I/O from S3 |
| Stage 2 (STAR Alignment) | r5/r6i.4xlarge | 16 | 128 GB | 300 GB EBS gp3 | STAR needs ~32 GB for genome index in RAM; 16 threads for alignment; local scratch for BAM + temp files |
| Stage 3 (DESeq2) | r5.xlarge | 4 | 32 GB | 50 GB EBS gp3 | R/DESeq2 loads count matrix in memory; ~200 samples × ~60K genes is modest |

### 3.2 STAR Memory Analysis

The existing SLURM scripts allocate 180 GB RAM for STAR. This is conservative. For bulk RNA-seq alignment with `--quantMode GeneCounts` (no BAM sorting needed if we skip BAM output):

- **STAR genome index (GRCh38 toplevel + Ensembl GTF)**: ~27–32 GB RAM at runtime
- **Per-read buffers and sorting**: ~5–15 GB depending on read depth
- **Recommended allocation**: 64 GB minimum, 128 GB comfortable for largest samples (30 GB compressed input → ~200M read pairs)

Using `r6i.4xlarge` (128 GB RAM, 16 vCPUs) at ~$1.008/hr on-demand or ~$0.30–$0.40/hr Spot provides ample headroom.

**Optimization**: Use `--outSAMtype None` to skip BAM output entirely (we only need gene counts from `ReadsPerGene.out.tab`). This dramatically reduces disk I/O, temporary storage needs, and runtime.

### 3.3 Spot Instance Strategy

- **Stage 1**: Use Spot instances (c5/c6i family). Downloads are idempotent and can be retried. Set Batch retry strategy to 3 attempts.
- **Stage 2**: Use Spot instances (r5/r6i family) with Batch retry = 2. STAR alignment is deterministic; interrupted jobs can be re-run from FASTQ. Use a **mixed instance policy** across r5.4xlarge, r6i.4xlarge, r5a.4xlarge, and m5.8xlarge to maximize Spot availability.
- **Stage 3**: Use On-Demand (single job per tissue, runs for minutes, not worth Spot complexity).

### 3.4 Concurrency Limits and Capacity Planning

**Bottleneck analysis**:

| Resource | Limit | Mitigation |
|---|---|---|
| AWS Batch maxvCpus | Set to 2,000 vCPUs initially | Monitor queue depth; increase if jobs wait >10 min |
| EC2 Spot capacity (r5/r6i) | Regional pool dependent | Use mixed instance policy across 4+ instance types |
| NCBI SRA download bandwidth | Throttled per IP/connection | Limit concurrent Stage 1 jobs to ~200 at a time; use prefetch with retry |
| S3 request rate | 5,500 PUT/s per prefix | Use per-tissue prefixes to distribute load |
| EBS volume provisioning | Regional limits | Use gp3 with provisioned IOPS (3,000 baseline) |
| Step Functions execution history | 25,000 events per execution | Each tissue has ~400 samples × ~10 events = 4,000; safe |

**Recommended maxvCpus**: 2,000 vCPUs for the STAR compute environment. This allows ~125 concurrent r6i.4xlarge instances (125 × 16 = 2,000 vCPUs), each processing one sample. At ~20 minutes per alignment, throughput is ~375 samples/hour, completing all 7,250 samples in ~20 hours.

### 3.5 Scaling Ceilings and Bottleneck Identification

1. **Genome index loading time**: Each new STAR instance must load the ~30 GB genome index from EBS into RAM. This takes 2–5 minutes. For thousands of jobs, this is overhead multiplied by every instance. **Mitigation**: Use STAR's shared-memory mode (`--genomeLoad LoadAndKeep`) if running multiple samples per instance, or pre-populate the page cache by reading the index at container startup.

2. **EBS provisioning latency**: Launching hundreds of instances simultaneously may hit EBS volume creation rate limits. **Mitigation**: Use launch templates with pre-warmed AMIs that include the STAR index on a snapshot-backed EBS volume (see §5).

3. **Download stage as pipeline bottleneck**: With `prefetch` + `fasterq-dump`, each sample takes 5–30 minutes depending on file size. If Stage 1 throughput < Stage 2 throughput, alignment instances sit idle. **Mitigation**: Start Stage 1 well ahead, or use per-sample chaining (§2.3) so Stage 2 jobs begin as soon as FASTQs are ready.

4. **Spot interruption cascading**: A large-scale Spot interruption could stall many jobs simultaneously. **Mitigation**: Spread across 4+ instance types and 3+ AZs. AWS Batch handles this automatically with allocation strategy `SPOT_CAPACITY_OPTIMIZED`.

---

## 4. Data Flow and Storage Architecture

### 4.1 S3 Bucket Structure

```
s3://transcriptomics-atlas-pipeline/
├── reference/
│   ├── Homo_sapiens.GRCh38.dna.toplevel.fa
│   ├── Homo_sapiens.GRCh38.110.gtf
│   └── star-index/                    # Pre-built STAR genome index (~30 GB)
├── fastq/{tissue}/{SRR_ID}/
│   ├── {SRR}_1.fastq.gz
│   └── {SRR}_2.fastq.gz
├── counts/{tissue}/{SRR_ID}/
│   └── ReadsPerGene.out.tab
├── logs/{tissue}/{SRR_ID}/
│   ├── download.log
│   ├── Log.final.out
│   └── Log.out
├── atlas/{tissue}/
│   ├── normalized_counts.tsv
│   └── sample_metadata.tsv
└── manifests/{tissue}/
    ├── accession_list.txt
    ├── download_status.json
    └── alignment_qc.json
```

### 4.2 Temporary Storage Lifecycle

| Stage | Local Scratch | Contents | Cleanup |
|---|---|---|---|
| Stage 1 | 100 GB EBS gp3 | SRA file (prefetch cache) + FASTQ output | Upload FASTQs to S3, delete local on container exit |
| Stage 2 | 300 GB EBS gp3 | STAR genome index (from snapshot) + FASTQ (downloaded from S3) + alignment outputs | Upload ReadsPerGene.out.tab + Log.final.out to S3; delete everything else |
| Stage 3 | 50 GB EBS gp3 | Downloaded count files + R workspace | Upload normalized TSV to S3 |

**FASTQ compression**: Run `pigz` on FASTQ files before uploading to S3. Typical paired-end FASTQ for a 2–5 GB SRA file expands to 10–50 GB uncompressed; gzipping reduces this by ~70%. This saves S3 storage cost and Stage 2 download time.

**S3 Lifecycle rules**: Set lifecycle policies to transition `fastq/` objects to S3 Glacier Deep Archive after 30 days (or delete entirely if re-derivable from SRA). The `counts/` prefix can be retained in S3 Standard for reproducibility.

### 4.3 Data Transfer Performance

- **SRA → EC2 (Stage 1)**: In-region S3 access. `prefetch` downloads at 200–500 MB/s within us-east-1. A 2 GB SRA file downloads in ~5–10 seconds; a 30 GB file in ~60–120 seconds.
- **fasterq-dump conversion**: CPU-bound. With 4 threads, converts at ~50–100 MB/s. A 2 GB SRA file takes ~2–5 minutes; 30 GB takes ~15–30 minutes.
- **FASTQ S3 ↔ EC2 (Stage 2)**: Compressed FASTQs at 200–500 MB/s in-region. Even a 20 GB compressed FASTQ pair transfers in ~60 seconds.
- **Count files (Stage 3)**: Tiny (~1 MB per sample). Negligible transfer time.

---

## 5. STAR Genome Index Distribution

### 5.1 Strategy: EBS Snapshot-Backed AMI

The STAR genome index for GRCh38 is ~27–30 GB on disk. Loading it at the start of every job from S3 would add ~60–90 seconds overhead per sample. Instead:

1. **Build the index once** on a dedicated r5.4xlarge instance:
   ```bash
   STAR --runMode genomeGenerate \
        --runThreadN 16 \
        --genomeDir /data/star-index \
        --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
        --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
        --sjdbOverhang 100
   ```
   This takes ~1–2 hours and requires ~40 GB RAM.

2. **Create an EBS snapshot** of the volume containing the index.

3. **Create a custom AMI** (or Launch Template) that mounts this snapshot as a secondary EBS volume at `/data/star-index`. AWS Batch uses this AMI for the Stage 2 compute environment.

4. **At job start**, the index is already on local EBS. STAR loads it into RAM in ~2–3 minutes (sequential read from EBS gp3 at ~250 MB/s for 30 GB = ~120 seconds).

### 5.2 Alternative: Amazon FSx for Lustre

For even faster shared access, create an FSx for Lustre filesystem backed by the S3 `reference/star-index/` prefix. All STAR instances mount the same filesystem. The index is loaded from high-throughput Lustre (1+ GB/s aggregate). This is beneficial if running >100 concurrent STAR jobs, as it avoids creating 100+ separate EBS snapshots.

**Trade-off**: FSx for Lustre costs ~$0.14/GB/month (persistent) and has a minimum 1.2 TB size. For a 30 GB index, this is wasteful unless also used for FASTQ staging.

### 5.3 Recommended Approach

Use the **EBS snapshot-backed AMI** approach. It is simpler, cheaper, and avoids the complexity of a shared filesystem. Each instance gets its own local copy of the index with zero network transfer at startup. The only cost is EBS snapshot storage (~$0.05/GB/month × 30 GB = $1.50/month).

---

## 6. Error Handling and Quality Filtering

### 6.1 Stage 1: Download Failures

| Error Type | Detection | Action |
|---|---|---|
| `prefetch` timeout/network error | Non-zero exit code | Retry up to 3 times (Batch `retryStrategy`) with exponential backoff |
| `fasterq-dump` crash | Non-zero exit code; missing FASTQ files | Retry up to 2 times; if persistent, mark sample as FAILED in DynamoDB |
| Truncated SRA file | `fasterq-dump` produces truncated/empty FASTQ | Check FASTQ line count > 0; re-download if empty |
| NCBI rate limiting | HTTP 429 or slow throughput | Implement staggered job start times; limit concurrent downloads to 200 |

### 6.2 Stage 2: Alignment Failures

| Error Type | Detection | Action |
|---|---|---|
| STAR out-of-memory | Exit code 137 (OOM kill) or STAR error log | Retry on a larger instance (r5.8xlarge, 256 GB); if still fails, skip sample |
| Very low mapping rate | Parse `Log.final.out`: uniquely mapped % < 60% | Mark as LOW_QUALITY; exclude from Stage 3 |
| Non-human contamination | Uniquely mapped < 30% combined with high unmapped % | Flag as CONTAMINATED; exclude |
| Zero-count output | `ReadsPerGene.out.tab` has all zeros | Likely corrupt FASTQ or wrong library type; mark FAILED |
| Spot interruption | Job terminates unexpectedly | Batch automatic retry (retryStrategy: 2 attempts) |

### 6.3 Stage 3: Normalization Failures

| Error Type | Detection | Action |
|---|---|---|
| Too few passing samples | < 20 samples pass QC for a tissue | Alert; consider relaxing QC thresholds or acquiring more accessions |
| DESeq2 convergence failure | R error in estimateSizeFactors | Log error; attempt with `type="iterate"` parameter |
| Extreme outlier sample | Cook's distance flagging by DESeq2 | Remove outlier and re-run normalization |

### 6.4 Quality Filtering Criteria

Applied after Stage 2, before Stage 3:

| Metric | Threshold | Source |
|---|---|---|
| Uniquely mapped reads % | ≥ 60% | `Log.final.out` |
| Total mapped reads % | ≥ 70% | `Log.final.out` |
| Number of input reads | ≥ 5,000,000 | `Log.final.out` |
| Assigned gene counts | ≥ 1,000,000 | `ReadsPerGene.out.tab` (sum of column 2) |

Samples failing any threshold are excluded. With ~400 samples queried per tissue and ~50% expected pass rate, this yields the target 100–200 high-quality samples per tissue.

### 6.5 Monitoring and Alerting

- **CloudWatch Metrics**: Track Batch job success/failure rates, queue depth, instance utilization.
- **CloudWatch Alarms**: Alert if failure rate > 20% for any tissue (likely indicates systematic issue, e.g., bad metadata query).
- **DynamoDB tracking table**: One row per sample with fields: `SRR_ID`, `tissue`, `stage1_status`, `stage2_status`, `mapping_rate`, `total_reads`, `assigned_counts`, `qc_pass`.
- **Step Functions visual**: Real-time view of each tissue pipeline's progress.

---

## 7. Detailed Processing Steps and Tool Invocations

### 7.1 Stage 1: Download and Convert (Container Script)

```bash
#!/bin/bash
set -euo pipefail

SRR_ID="$1"
TISSUE="$2"
SCRATCH="/scratch"
S3_BUCKET="s3://transcriptomics-atlas-pipeline"

# Configure SRA toolkit for AWS
mkdir -p ~/.ncbi
echo '/repository/user/main/public/root = "/scratch/sra-cache"' > ~/.ncbi/user-settings.mkfg

# Download SRA file using prefetch (leverages S3 in-region)
prefetch --max-size 35G --output-directory "${SCRATCH}/sra" "${SRR_ID}" 2>&1 | tee "${SCRATCH}/download.log"

# Convert to FASTQ (paired-end, split files)
fasterq-dump --split-files --threads 4 --temp "${SCRATCH}/tmp" \
    --outdir "${SCRATCH}/fastq" "${SCRATCH}/sra/${SRR_ID}/${SRR_ID}.sra" 2>&1 | tee -a "${SCRATCH}/download.log"

# Compress FASTQs
pigz -p 4 "${SCRATCH}/fastq/${SRR_ID}_1.fastq"
pigz -p 4 "${SCRATCH}/fastq/${SRR_ID}_2.fastq"

# Upload to S3
aws s3 cp "${SCRATCH}/fastq/${SRR_ID}_1.fastq.gz" "${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz"
aws s3 cp "${SCRATCH}/fastq/${SRR_ID}_2.fastq.gz" "${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_2.fastq.gz"
aws s3 cp "${SCRATCH}/download.log" "${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/download.log"

echo "SUCCESS" > "${SCRATCH}/status.txt"
aws s3 cp "${SCRATCH}/status.txt" "${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/stage1_status.txt"
```

### 7.2 Stage 2: STAR Alignment (Container Script)

```bash
#!/bin/bash
set -euo pipefail

SRR_ID="$1"
TISSUE="$2"
SCRATCH="/scratch"
INDEX="/data/star-index"    # Mounted from EBS snapshot
S3_BUCKET="s3://transcriptomics-atlas-pipeline"

# Download compressed FASTQs from S3
aws s3 cp "${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz" "${SCRATCH}/"
aws s3 cp "${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_2.fastq.gz" "${SCRATCH}/"

# Run STAR alignment with gene counting
STAR --runThreadN 16 \
     --genomeDir "${INDEX}" \
     --readFilesIn "${SCRATCH}/${SRR_ID}_1.fastq.gz" "${SCRATCH}/${SRR_ID}_2.fastq.gz" \
     --readFilesCommand zcat \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix "${SCRATCH}/STAR_${SRR_ID}_" \
     --outTmpDir "${SCRATCH}/star_tmp"

# Upload results
aws s3 cp "${SCRATCH}/STAR_${SRR_ID}_ReadsPerGene.out.tab" \
    "${S3_BUCKET}/counts/${TISSUE}/${SRR_ID}/ReadsPerGene.out.tab"
aws s3 cp "${SCRATCH}/STAR_${SRR_ID}_Log.final.out" \
    "${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/Log.final.out"
aws s3 cp "${SCRATCH}/STAR_${SRR_ID}_Log.out" \
    "${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/Log.out"

# Extract and report QC metrics
UNIQUE_PCT=$(grep "Uniquely mapped reads %" "${SCRATCH}/STAR_${SRR_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')
echo "{\"srr\": \"${SRR_ID}\", \"tissue\": \"${TISSUE}\", \"unique_mapped_pct\": ${UNIQUE_PCT}}" > "${SCRATCH}/qc.json"
aws s3 cp "${SCRATCH}/qc.json" "${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/qc.json"
```

### 7.3 Stage 3: DESeq2 Normalization (R Script)

```r
library(DESeq2)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
input_dir <- args[2]   # Local directory with downloaded ReadsPerGene.out.tab files
output_file <- args[3]

# List all count files for this tissue
count_files <- list.files(input_dir, pattern = "ReadsPerGene.out.tab", recursive = TRUE, full.names = TRUE)
sample_ids <- basename(dirname(count_files))

# Read and assemble count matrix
# Column 2 = unstranded counts (use column 3 or 4 for stranded data)
count_list <- lapply(count_files, function(f) {
  tab <- read.table(f, header = FALSE, sep = "\t", skip = 4)
  setNames(tab$V2, tab$V1)
})
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- sample_ids

# Create minimal colData (all same tissue, no contrast)
col_data <- data.frame(
  sample = sample_ids,
  tissue = rep(tissue, length(sample_ids)),
  row.names = sample_ids
)

# DESeq2 normalization (size factors only, no differential expression)
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = col_data, design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(normalized_counts, file = output_file, sep = "\t", quote = FALSE, col.names = NA)
cat("Normalization complete for", tissue, ":", ncol(normalized_counts), "samples,", nrow(normalized_counts), "genes\n")
```

---

## 8. Cost Estimation

### 8.1 Compute Costs

#### Stage 1: Download and Convert

- **Samples**: 7,250 (including samples that will later fail QC)
- **Avg time per sample**: ~15 minutes (mix of small and large files)
- **Instance**: c6i.xlarge (4 vCPUs, 8 GB), Spot price ~$0.06/hr
- **Concurrency**: ~200 concurrent jobs
- **Total instance-hours**: 7,250 × 0.25 hr = 1,813 hrs
- **Cost**: 1,813 × $0.06 = **~$109**

#### Stage 2: STAR Alignment

- **Samples**: ~7,250 (some will fail; all are attempted)
- **Avg time per sample**: ~25 minutes (including index loading, alignment, upload)
  - Index loading: ~3 min
  - STAR alignment: ~15 min for typical 50M read pairs with 16 threads
  - Data transfer: ~5 min
  - Overhead: ~2 min
- **Instance**: r6i.4xlarge (16 vCPUs, 128 GB), Spot price ~$0.35/hr
- **Total instance-hours**: 7,250 × 0.42 hr = 3,045 hrs
- **Cost**: 3,045 × $0.35 = **~$1,066**

#### Stage 3: DESeq2 Normalization

- **Runs**: 20 (one per tissue)
- **Time per tissue**: ~10 minutes
- **Instance**: r5.xlarge, On-Demand ~$0.252/hr
- **Total instance-hours**: 20 × 0.17 hr = 3.4 hrs
- **Cost**: 3.4 × $0.252 = **~$1**

#### Orchestration (Step Functions + Lambda)

- Step Functions: 20 executions × ~1,200 state transitions each = 24,000 transitions → **~$1** (first 4,000 free)
- Lambda: ~15,000 invocations × 256 MB × 1 sec avg = **~$1**

### 8.2 Storage Costs

| Storage Item | Size | Duration | Monthly Cost |
|---|---|---|---|
| FASTQ files in S3 (compressed) | ~35 TB | 1 month | $805 |
| Count files in S3 | ~7 GB | Permanent | $0.17 |
| Normalized matrices | ~200 MB | Permanent | $0.005 |
| STAR index EBS snapshot | 30 GB | Permanent | $1.50 |
| Pipeline logs | ~2 GB | 3 months | $0.15 |
| EBS volumes (transient, during compute) | Included in instance hours estimate | — | ~$150 |

**FASTQ cleanup**: Delete FASTQs after all Stage 2 jobs complete → saves ~$805/month. They are re-derivable from SRA.

### 8.3 Data Transfer Costs

- SRA to EC2 (same region, S3 to EC2): **$0** (free in-region)
- EC2 to S3 (same region): **$0**
- S3 to internet (downloading results): Negligible for count matrices

### 8.4 Total Cost Summary

| Category | Cost |
|---|---|
| Stage 1 compute (Spot) | ~$109 |
| Stage 2 compute (Spot) | ~$1,066 |
| Stage 3 compute (On-Demand) | ~$1 |
| Orchestration | ~$2 |
| S3 storage (1 month, before FASTQ cleanup) | ~$810 |
| EBS transient volumes | ~$150 |
| **Total** | **~$2,138** |

**Contingency (20% for retries, Spot price variance, debugging)**: ~$430

**Estimated total budget: ~$2,600**

### 8.5 Cost Optimization Opportunities

1. **Skip FASTQ S3 staging**: Pipe `prefetch | fasterq-dump` output directly into STAR on the same instance (merge Stages 1+2). Eliminates ~$805 S3 FASTQ storage and reduces data transfer. Trade-off: requires larger instances (128 GB RAM + download bandwidth) and complicates retry logic (must re-download on STAR failure).
2. **Use Graviton instances** (r7g family): ~20% cheaper than x86 equivalents. STAR supports ARM64 on Linux.
3. **Reserved/Savings Plans**: Not cost-effective for a one-time batch job.

---

## 9. Performance Benchmarks and Time Estimates

### 9.1 Per-Sample Timing Breakdown

| Phase | Small sample (200 MB SRA) | Medium sample (2 GB SRA) | Large sample (30 GB SRA) |
|---|---|---|---|
| prefetch download | 1 sec | 5 sec | 60 sec |
| fasterq-dump | 1 min | 5 min | 30 min |
| pigz compression | 30 sec | 3 min | 15 min |
| S3 upload (FASTQs) | 5 sec | 30 sec | 5 min |
| S3 download (for STAR) | 5 sec | 30 sec | 3 min |
| STAR index loading | 3 min | 3 min | 3 min |
| STAR alignment | 3 min | 10 min | 45 min |
| S3 upload (counts) | 1 sec | 1 sec | 1 sec |
| **Total (Stages 1+2)** | **~8 min** | **~22 min** | **~102 min** |

### 9.2 End-to-End Pipeline Duration

With the per-sample chaining approach (Stage 2 starts as soon as each Stage 1 completes):

- **Concurrency**: 125 STAR instances (2,000 vCPUs / 16 per instance)
- **Average alignment time**: ~25 min/sample
- **Samples**: 7,250
- **Batches**: 7,250 / 125 = 58 batches
- **Wall-clock for alignment**: 58 × 25 min ≈ **24 hours**
- **Stage 1 overlaps with Stage 2**: Add ~2 hours for the initial download ramp-up
- **Stage 3**: ~3 hours total (20 tissues × 10 min, partially parallel)
- **Estimated total wall-clock: ~27–30 hours**

To reduce to ~12 hours, double maxvCpus to 4,000 (250 concurrent STAR instances). Cost remains similar (same total instance-hours); the trade-off is higher peak Spot instance demand.

### 9.3 Throughput Under Expected vs. Peak Load

| Scenario | Concurrent STAR jobs | Throughput (samples/hr) | Total wall-clock |
|---|---|---|---|
| Conservative (1,000 vCPUs) | 62 | ~150 | ~48 hrs |
| Expected (2,000 vCPUs) | 125 | ~300 | ~24 hrs |
| Aggressive (4,000 vCPUs) | 250 | ~600 | ~12 hrs |
| Maximum (8,000 vCPUs) | 500 | ~1,200 | ~6 hrs |

**Scalability ceiling**: Beyond ~500 concurrent r6i.4xlarge Spot instances, availability in a single region becomes unreliable. At that scale, consider multi-region deployment or accept longer wall-clock time.

---

## 10. Testing Approach

### 10.1 Phase 1: Single-Sample Validation (Day 1)

1. Pick one known-good SRR accession (e.g., from the existing SLURM pipeline results).
2. Run the full pipeline (Stages 1–3) manually on a single EC2 instance.
3. Verify:
   - FASTQ file sizes match expected values
   - STAR `Log.final.out` shows reasonable mapping rates (>70%)
   - `ReadsPerGene.out.tab` has non-zero counts for known housekeeping genes (GAPDH, ACTB)
   - DESeq2 produces a valid normalized count output

### 10.2 Phase 2: Small-Scale Integration (Days 2–3)

1. Select 5 samples from 2 tissue types (10 samples total).
2. Deploy the full AWS infrastructure (Step Functions, Batch, Lambda, S3).
3. Run the automated pipeline end-to-end.
4. Verify:
   - All jobs complete successfully
   - Error handling works (intentionally include one bad accession)
   - QC filtering correctly excludes low-quality samples
   - DynamoDB tracking table is populated correctly
   - Logs are correctly stored in S3
5. Measure actual runtimes and compare to estimates.

### 10.3 Phase 3: Medium-Scale Stress Test (Days 4–5)

1. Select 50 samples from 5 tissue types (250 samples total).
2. Run with full concurrency settings.
3. Verify:
   - Batch compute environment scales up correctly
   - Spot instance interruptions are handled (retries work)
   - S3 data flow is correct across all stages
   - No resource contention or throttling
4. Validate DESeq2 normalized outputs against known reference values or GTEx data.
5. Profile costs and extrapolate to full scale.

### 10.4 Phase 4: Full-Scale Execution (Days 6–8)

1. Launch all 20 tissue pipelines.
2. Monitor via CloudWatch dashboards and Step Functions console.
3. Address any issues that arise at scale.
4. Final QC: Verify each tissue has 100–200 passing samples.

### 10.5 Validation Criteria

- **Biological sanity check**: Tissue-specific marker genes should show expected expression patterns (e.g., albumin high in liver, troponin high in heart muscle)
- **Correlation with GTEx**: Normalized expression profiles should correlate (Spearman r > 0.7) with matching GTEx tissue profiles
- **Reproducibility**: Re-running 10 random samples should produce identical count files (STAR is deterministic)
- **Completeness**: Each tissue type should have ≥ 100 passing samples

---

## 11. Infrastructure as Code Summary

### 11.1 Required AWS Resources

| Resource | Configuration |
|---|---|
| S3 Bucket | `transcriptomics-atlas-pipeline`, versioning enabled, lifecycle rules |
| ECR Repositories | `stage1-download`, `stage2-star`, `stage3-deseq2` |
| Batch Compute Env (Stage 1) | Managed, Spot, c6i.xlarge, maxvCpus=800 |
| Batch Compute Env (Stage 2) | Managed, Spot, r6i.4xlarge + r5.4xlarge + r5a.4xlarge, maxvCpus=2000, custom AMI with STAR index |
| Batch Compute Env (Stage 3) | Managed, On-Demand, r5.xlarge, maxvCpus=80 |
| Batch Job Queues | One per stage, priority-ordered |
| Batch Job Definitions | One per stage, with container specs, retryStrategy, timeout |
| Step Functions State Machine | Per-tissue orchestration (parameterized, same definition) |
| Lambda Functions | QC gate (Stage 1→2), QC gate (Stage 2→3), status reporter |
| DynamoDB Table | `pipeline-tracking`, partition key: SRR_ID |
| IAM Roles | Batch execution role, Step Functions role, Lambda role |
| CloudWatch Dashboard | Job metrics, failure rates, cost tracking |

### 11.2 Docker Images

**Stage 1** (`stage1-download`):
- Base: `ubuntu:22.04`
- Packages: `sra-toolkit` (3.0+), `pigz`, `awscli`

**Stage 2** (`stage2-star`):
- Base: `ubuntu:22.04`
- Packages: `STAR` (2.7.11+), `awscli`

**Stage 3** (`stage3-deseq2`):
- Base: `rocker/r-ver:4.3`
- R packages: `DESeq2`, `readr`

---

## 12. Risk Register and Mitigations

| Risk | Impact | Likelihood | Mitigation |
|---|---|---|---|
| Spot instance mass interruption | Pipeline stalls for hours | Medium | Mixed instance types + AZs; Batch handles resubmission |
| SRA metadata quality (non-human samples) | Wasted compute on bad samples | High | QC filtering at Stage 2; budget 2× samples per tissue |
| NCBI rate limiting on prefetch | Stage 1 bottleneck | Medium | Stagger downloads; limit concurrency to 200 |
| STAR index incompatibility with STAR version | All alignments fail | Low | Pin STAR version in Docker image; test in Phase 1 |
| AWS service quota limits (EC2 vCPUs) | Cannot scale to target concurrency | Medium | Request quota increase before starting; default is often 256 Spot vCPUs |
| EBS volume provisioning failures at scale | Jobs fail to launch | Low-Medium | Use instance store (i3 instances) as alternative; or reduce batch size |
| DESeq2 fails for tissues with few samples | Missing tissue in atlas | Low | Alert if < 20 samples; expand SRA query |
| Cost overrun from retries/debugging | Budget exceeded | Medium | CloudWatch billing alarm at $2,000; kill switch via Batch CE disable |

---

## 13. Performance Optimization Summary

### Key Optimizations Applied

1. **`--outSAMtype None`**: Skip BAM generation entirely — reduces STAR runtime by ~30% and eliminates ~100 GB/sample disk I/O.
2. **EBS snapshot for STAR index**: Eliminates ~30 GB S3 download per job startup.
3. **Per-sample stage chaining**: Overlap Stage 1 and Stage 2 to reduce wall-clock time by ~30%.
4. **Spot instances**: Reduce compute cost by ~65–70% vs. On-Demand.
5. **FASTQ compression before S3 upload**: Reduces storage cost ~70% and Stage 2 download time.
6. **SPOT_CAPACITY_OPTIMIZED allocation**: Maximizes Spot availability across instance types and AZs.
7. **Right-sized instances**: Stage 1 uses cheap c6i.xlarge (no RAM needed); Stage 2 uses r6i.4xlarge (128 GB for STAR).

### Missing Benchmarks to Measure During Testing

1. Actual `fasterq-dump` throughput on c6i.xlarge (CPU vs. I/O bound?)
2. STAR index load time from EBS gp3 vs. io2 vs. instance store
3. Spot interruption rate for r6i.4xlarge in us-east-1 (historical data via AWS)
4. NCBI `prefetch` throttling behavior under 200 concurrent connections
5. Memory high-water mark for STAR on largest samples (30 GB SRA, ~200M read pairs)
6. S3 multipart upload throughput for 20+ GB compressed FASTQ files
7. DESeq2 memory and time for 400 samples × 60K genes count matrix

---

## 14. Summary

This pipeline processes ~7,250 RNA-seq samples into a 20-tissue Transcriptomics Atlas in approximately **24–30 hours wall-clock time** at an estimated cost of **~$2,600**. The architecture leverages AWS Batch for elastic compute, Spot instances for cost efficiency, and Step Functions for orchestration. The STAR genome index is distributed via EBS snapshots to eliminate per-job download overhead. Quality filtering at two gates (post-download and post-alignment) ensures only high-quality samples enter the final normalized matrices. A phased testing approach validates correctness at small scale before committing to the full dataset.
