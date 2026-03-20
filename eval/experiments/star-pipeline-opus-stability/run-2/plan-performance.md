# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Performance-Oriented Implementation Plan

---

## 1. Architecture Overview

The pipeline processes ~7,250 RNA-seq samples from the NCBI SRA through three sequential stages per sample (download → alignment → normalization), ultimately producing 20 normalized gene expression matrices (one per tissue type). The architecture uses **AWS Batch** for compute orchestration, **S3** for durable storage, and **Amazon EFS** for shared reference data (STAR genome index). All resources are deployed in **us-east-1** to co-locate with the SRA public data.

```
                          ┌──────────────────┐
                          │   AWS Step        │
                          │   Functions       │
                          │  (Orchestrator)   │
                          └────────┬──────────┘
                                   │
              ┌────────────────────┼────────────────────┐
              ▼                    ▼                     ▼
     ┌────────────────┐  ┌────────────────┐   ┌────────────────┐
     │  AWS Batch      │  │  AWS Batch      │   │  AWS Batch      │
     │  Stage 1:       │  │  Stage 2:       │   │  Stage 3:       │
     │  Download/FASTQ │  │  STAR Alignment │   │  DESeq2 Norm.   │
     │  (per sample)   │  │  (per sample)   │   │  (per tissue)   │
     └───────┬─────────┘  └───────┬─────────┘   └───────┬─────────┘
             │                    │                      │
             ▼                    ▼                      ▼
     ┌──────────────────────────────────────────────────────────┐
     │                      Amazon S3                           │
     │  s3://atlas-pipeline/{fastq,star_output,results}/        │
     └──────────────────────────────────────────────────────────┘
             ▲
             │  (STAR index on EFS, mounted to Stage 2 workers)
     ┌───────┴─────────┐
     │   Amazon EFS     │
     │  /star_index/    │
     │  (~32 GB)        │
     └──────────────────┘
```

---

## 2. Pipeline Orchestration

### 2.1 Orchestrator: AWS Step Functions

AWS Step Functions coordinates the three-stage pipeline with a state machine that:

1. **Fan-out Stage 1**: Submit all ~7,250 download jobs to AWS Batch in parallel (via a `Map` state with concurrency limit).
2. **Per-sample gating**: Upon each Stage 1 completion, submit the corresponding Stage 2 alignment job (dependency chaining within AWS Batch or Step Functions callback).
3. **Tissue-level aggregation for Stage 3**: Once all samples for a given tissue have completed Stage 2, trigger the DESeq2 normalization job for that tissue.

### 2.2 Job Dependency Graph

```
For each sample S_i:
  Stage1(S_i) → Stage2(S_i)

For each tissue T_j (containing samples S_j1 ... S_jN):
  Stage2(S_j1), Stage2(S_j2), ..., Stage2(S_jN) → Stage3(T_j)
```

- **Stage 1 → Stage 2**: One-to-one dependency. AWS Batch `dependsOn` with `SEQUENTIAL` type, or Step Functions callback pattern.
- **Stage 2 → Stage 3**: Many-to-one aggregation. Step Functions tracks completed samples per tissue via a DynamoDB counter or an inline `Map` state that waits for all tissue members.

### 2.3 Per-Sample Parallelism and Concurrency Limits

| Stage | Max Concurrency | Rationale |
|-------|----------------|-----------|
| Stage 1 (Download) | 200 | Avoid NCBI SRA throttling; each download is network-bound |
| Stage 2 (Alignment) | 100 | Memory-heavy (32+ GB RAM each); limited by EC2 capacity and cost |
| Stage 3 (Normalization) | 20 | One per tissue, lightweight |

Step Functions `Map` state `MaxConcurrency` parameter enforces these limits. AWS Batch Compute Environment `maxvCpus` provides a secondary ceiling.

### 2.4 Sample Manifest

A JSON manifest stored in S3 drives the pipeline. It lists all ~7,250 samples with metadata:

```json
{
  "samples": [
    {
      "srr_id": "SRR13696760",
      "tissue": "liver tissues",
      "compressed_size_gb": 2.3
    }
  ]
}
```

This manifest is the single source of truth for the orchestrator and enables idempotent restarts.

---

## 3. Resource Management

### 3.1 Compute: AWS Batch with EC2 Spot Instances

All three stages run as **Docker containers** on AWS Batch, backed by EC2 Spot Instances for cost savings (with on-demand fallback for critical retries).

| Stage | Instance Family | vCPUs | Memory | Local Storage | Est. Runtime/Job |
|-------|----------------|-------|--------|---------------|-----------------|
| Stage 1: Download | `c5.xlarge` or `m5.xlarge` | 4 | 8 GB | 500 GB gp3 EBS | 10–60 min |
| Stage 2: Alignment | `r5.4xlarge` (or `r6i.4xlarge`) | 16 | 128 GB | 500 GB gp3 EBS | 15–45 min |
| Stage 3: Normalization | `r5.2xlarge` | 8 | 64 GB | 100 GB gp3 EBS | 10–30 min |

**Key sizing rationale:**

- **Stage 2 (STAR)**: The STAR genome index for GRCh38 with all scaffolds requires ~32 GB to load into shared memory. With 16 threads and overhead for BAM sorting, 128 GB total RAM provides sufficient headroom. The original SLURM scripts request 180 GB, but that included safety margin on shared hardware; 128 GB is sufficient for a dedicated instance. Using `--genomeLoad LoadAndKeep` is not beneficial when each container processes only one sample, so the default `NoSharedMemory` mode is used — the index is read from EFS into RAM at the start of each job (~2–3 min overhead).
- **Stage 1 (Download)**: `fasterq-dump` uses multi-threaded decompression and temp files. 500 GB local EBS handles the largest SRA files (30 GB compressed → ~120 GB uncompressed paired FASTQ). 4 vCPUs is sufficient as the bottleneck is network I/O.

### 3.2 Storage

| Store | Type | Size | Purpose | Lifecycle |
|-------|------|------|---------|-----------|
| S3 `atlas-pipeline` bucket | S3 Standard | ~50 TB peak | FASTQ files, STAR outputs, final matrices | FASTQ deleted after alignment; gene count files kept |
| EFS `/star_index` | EFS (General Purpose, Bursting) | ~32 GB | STAR genome index shared across all Stage 2 workers | Persistent during pipeline run; deleted after |
| EBS per worker | gp3, 500 GB | 500 GB | Local scratch for `fasterq-dump` temp files, STAR temp | Released with instance |

**S3 storage breakdown:**

- FASTQ files (intermediate): ~7,250 samples × avg. 8 GB = ~58 TB peak. Stored in S3 Standard, deleted immediately after each sample's Stage 2 completes → at any time, only ~200 samples' FASTQ files exist in S3 (matching download concurrency), so effective S3 use is ~1.6 TB.
- STAR gene count files: ~7,250 × 2 MB = ~14.5 GB (negligible).
- Final matrices: 20 TSV files, < 1 GB total.

**Revised peak S3 footprint**: ~2 TB (with disciplined intermediate cleanup).

### 3.3 STAR Genome Index Distribution (EFS)

The STAR genome index (~32 GB) is built once and stored on Amazon EFS:

1. **Index build job**: A single AWS Batch job on an `r5.4xlarge` instance runs `STAR --runMode genomeGenerate` with the GRCh38 FASTA and Ensembl GTF, writing the index to EFS. This takes ~60–90 minutes and ~128 GB RAM.
2. **EFS mount on Stage 2 workers**: All Stage 2 Batch compute environments mount the EFS filesystem at `/star_index`. STAR reads the index from this mount point.
3. **EFS performance**: With General Purpose mode, initial reads from EFS incur ~100–200 MB/s throughput. For 32 GB, this means ~3 minutes to load the index per job. With 100 concurrent jobs, burst credits are consumed quickly. **Mitigation**: Use **EFS Provisioned Throughput** at 1 GiB/s (cost: ~$6/hr), reducing index load time to ~30 seconds per job and supporting many concurrent readers.

**Alternative considered — AMI with baked-in index**: Building a custom AMI with the STAR index pre-loaded on a local NVMe volume. This eliminates EFS cost and load time but adds AMI management complexity and reduces flexibility. Recommended as an optimization if EFS becomes a bottleneck.

**Alternative considered — S3 copy to local**: Each worker copies the 32 GB index from S3 to local EBS. At ~500 MB/s (S3 to EC2 in same region), this takes ~65 seconds. This is simpler than EFS but wastes bandwidth (32 GB × 7,250 jobs = 232 TB of S3 transfer, though free within-region). Viable as fallback.

---

## 4. Detailed Stage Design

### 4.1 Stage 1: Download and Convert to FASTQ

**Docker image**: `ncbi/sra-tools:3.0.7` (or custom image with SRA Toolkit)

**Per-sample steps:**

```bash
# 1. Prefetch SRA file to local scratch
prefetch --max-size 35G -o /scratch/${SRR_ID}.sra ${SRR_ID}

# 2. Convert to paired-end FASTQ
fasterq-dump --split-files --threads 4 --temp /scratch/tmp \
  --outdir /scratch/fastq ${SRR_ID}

# 3. Compress FASTQs
pigz -p 4 /scratch/fastq/${SRR_ID}_1.fastq
pigz -p 4 /scratch/fastq/${SRR_ID}_2.fastq

# 4. Upload to S3
aws s3 cp /scratch/fastq/${SRR_ID}_1.fastq.gz s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}_1.fastq.gz
aws s3 cp /scratch/fastq/${SRR_ID}_2.fastq.gz s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}_2.fastq.gz

# 5. Record success
echo '{"srr_id":"'${SRR_ID}'","status":"downloaded","size_gb":'$(du -sb /scratch/fastq/ | cut -f1)'}' \
  | aws s3 cp - s3://atlas-pipeline/logs/stage1/${SRR_ID}.json
```

**Error handling:**
- `prefetch` failures (network, throttling): Retry up to 3 times with exponential backoff (30s, 120s, 300s). AWS Batch `retryStrategy` with `attempts: 3`.
- `fasterq-dump` failures (corrupt SRA file): Log error, mark sample as `failed_download`, skip to next. Do not block other samples.
- Disk space exhaustion: The 500 GB EBS is sized for the largest expected file (30 GB compressed → ~120 GB uncompressed × 2 reads + temp). If exceeded, the job fails and the sample is flagged for manual review.

**Performance characteristics:**
- Network throughput from SRA: Variable, typically 100–500 Mbps per connection. With 200 concurrent downloads, aggregate throughput is 20–100 Gbps, sufficient to download 17 TB in 4–20 hours.
- `fasterq-dump` is CPU-bound during decompression. With 4 threads on a `c5.xlarge`, conversion takes 5–30 minutes depending on file size.

### 4.2 Stage 2: STAR Alignment

**Docker image**: Custom image with STAR 2.7.11b, samtools

**Per-sample steps:**

```bash
# 1. Download FASTQs from S3 to local scratch
aws s3 cp s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}_1.fastq.gz /scratch/
aws s3 cp s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}_2.fastq.gz /scratch/

# 2. Run STAR alignment with gene counting
STAR \
  --runThreadN 14 \
  --genomeDir /star_index \
  --readFilesIn /scratch/${SRR_ID}_1.fastq.gz /scratch/${SRR_ID}_2.fastq.gz \
  --readFilesCommand zcat \
  --quantMode GeneCounts \
  --outSAMtype BAM SortedByCoordinate \
  --outFileNamePrefix /scratch/star_out/${SRR_ID}_ \
  --outTmpDir /scratch/star_tmp/${SRR_ID}

# 3. Extract mapping rate from STAR Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" /scratch/star_out/${SRR_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')

# 4. Quality gate: reject if mapping rate < 60%
if (( $(echo "$MAPPING_RATE < 60" | bc -l) )); then
  echo '{"srr_id":"'${SRR_ID}'","status":"low_mapping","mapping_rate":'${MAPPING_RATE}'}' \
    | aws s3 cp - s3://atlas-pipeline/logs/stage2/${SRR_ID}.json
  exit 0  # Graceful exit, not a failure
fi

# 5. Upload gene counts to S3
aws s3 cp /scratch/star_out/${SRR_ID}_ReadsPerGene.out.tab \
  s3://atlas-pipeline/star_output/${TISSUE}/${SRR_ID}_ReadsPerGene.out.tab

# 6. Upload alignment metrics
aws s3 cp /scratch/star_out/${SRR_ID}_Log.final.out \
  s3://atlas-pipeline/logs/stage2/${SRR_ID}_Log.final.out

echo '{"srr_id":"'${SRR_ID}'","status":"aligned","mapping_rate":'${MAPPING_RATE}'}' \
  | aws s3 cp - s3://atlas-pipeline/logs/stage2/${SRR_ID}.json

# 7. Delete intermediate FASTQ from S3
aws s3 rm s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}_1.fastq.gz
aws s3 rm s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}_2.fastq.gz
```

**Key parameters (derived from existing SLURM scripts):**
- `--runThreadN 14`: Uses 14 of 16 available vCPUs (leaving headroom for OS and S3 transfer).
- `--quantMode GeneCounts`: Produces per-gene read counts (column 2 = unstranded, columns 3/4 = stranded). This replaces the need for a separate counting tool.
- `--outSAMtype BAM SortedByCoordinate`: Produces a coordinate-sorted BAM. BAMs are not uploaded to S3 (only gene counts are needed), saving ~95% of storage. If BAMs are desired for downstream QC, they can optionally be uploaded.
- The original scripts used `--soloCBwhitelist None --soloType CB_UMI_Simple`, which are single-cell parameters. These are **removed** for bulk RNA-seq processing.

**Error handling:**
- STAR segfaults or OOM: Retry once on a larger instance (`r5.8xlarge`, 256 GB). If it fails again, mark sample as `failed_alignment`.
- STAR returns exit code 0 but produces empty output: Check file sizes before upload; flag as failed if `ReadsPerGene.out.tab` is missing or empty.
- Spot Instance interruption: AWS Batch automatically requeues the job. The job is idempotent — it overwrites any partial output.

**Performance characteristics:**
- STAR alignment for a typical bulk RNA-seq sample (50–100M read pairs) takes 15–30 minutes with 14 threads.
- Index loading from EFS: 30 seconds (with provisioned throughput) to 3 minutes (burst mode).
- S3 download of compressed FASTQ pair (~4 GB average): ~10 seconds at 3 Gbps in-region.
- Total per-sample wall time: ~20–40 minutes.

### 4.3 Stage 3: DESeq2 Normalization

**Docker image**: `bioconductor/bioconductor_docker:3.18` (with DESeq2 pre-installed)

**Per-tissue steps (R script):**

```r
library(DESeq2)

# 1. Download all gene count files for this tissue from S3
# (done via wrapper shell script before R invocation)

# 2. Read all ReadsPerGene.out.tab files
count_files <- list.files("/scratch/counts", pattern = "_ReadsPerGene.out.tab", full.names = TRUE)
sample_names <- gsub("_ReadsPerGene.out.tab", "", basename(count_files))

# Read the unstranded count column (column 2) from each file
count_list <- lapply(count_files, function(f) {
  df <- read.table(f, header = FALSE, sep = "\t", skip = 4)  # Skip STAR summary rows
  setNames(df$V2, df$V1)
})
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- sample_names

# 3. Create DESeq2 dataset (no design — normalization only)
col_data <- data.frame(row.names = sample_names, tissue = rep(TISSUE, length(sample_names)))
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = col_data, design = ~ 1)

# 4. Estimate size factors and normalize
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# 5. Export
write.table(normalized_counts,
  file = paste0("/scratch/output/", TISSUE, "_normalized_counts.tsv"),
  sep = "\t", quote = FALSE, col.names = NA)
```

**Adaptation from existing DESeq2 script:** The original script uses `tximport` with Salmon quantification files. Since we use STAR `--quantMode GeneCounts`, we read the `ReadsPerGene.out.tab` files directly via `DESeqDataSetFromMatrix`, eliminating the Salmon/tximport dependency. The normalization logic (size factor estimation) is identical.

**Performance characteristics:**
- With 100–200 samples per tissue and ~60,000 genes, the count matrix fits easily in memory (<1 GB).
- `estimateSizeFactors` runs in seconds for this matrix size.
- Total runtime per tissue: 2–5 minutes (dominated by file I/O).

---

## 5. Data Flow and Storage Lifecycle

### 5.1 Per-Sample Data Flow

```
SRA Archive (us-east-1)
  │
  ▼ prefetch + fasterq-dump (Stage 1 worker local EBS)
  │
  ├─ ${SRR}_1.fastq.gz ──upload──▶ S3 fastq/${TISSUE}/
  ├─ ${SRR}_2.fastq.gz ──upload──▶ S3 fastq/${TISSUE}/
  │
  ▼ STAR alignment (Stage 2 worker local EBS, index from EFS)
  │
  ├─ ${SRR}_ReadsPerGene.out.tab ──upload──▶ S3 star_output/${TISSUE}/
  ├─ ${SRR}_Log.final.out ──upload──▶ S3 logs/stage2/
  │
  ▼ DELETE S3 fastq/${TISSUE}/${SRR}_*.fastq.gz  (cleanup by Stage 2)
```

### 5.2 Per-Tissue Data Flow

```
S3 star_output/${TISSUE}/*.out.tab
  │
  ▼ DESeq2 normalization (Stage 3 worker)
  │
  ├─ ${TISSUE}_normalized_counts.tsv ──upload──▶ S3 results/
```

### 5.3 Intermediate Cleanup Policy

| Data | Created by | Deleted by | Max S3 residence time |
|------|-----------|------------|----------------------|
| FASTQ pairs | Stage 1 | Stage 2 (after alignment) | ~1 hour |
| Gene count files | Stage 2 | Retained permanently | N/A |
| BAM files | Stage 2 | Never uploaded (local only) | 0 (discarded on worker) |
| Normalized matrices | Stage 3 | Retained permanently | N/A |

This aggressive cleanup keeps peak S3 usage under ~2 TB rather than the theoretical ~58 TB if all FASTQs coexisted.

---

## 6. Quality Filtering

### 6.1 Pre-Alignment Filters (Stage 1)

- **File size check**: If the downloaded SRA file decompresses to <100 MB total FASTQ, skip (likely an empty or truncated run).
- **Paired-end verification**: Confirm both `_1.fastq.gz` and `_2.fastq.gz` exist and have similar sizes (within 20%). Mismatches indicate truncated data.

### 6.2 Post-Alignment Filters (Stage 2)

Extracted from STAR's `Log.final.out`:

| Metric | Threshold | Action |
|--------|-----------|--------|
| Uniquely mapped reads % | < 60% | Reject sample |
| % reads mapped to multiple loci | > 30% | Flag for review |
| % reads unmapped: too short | > 40% | Reject (adapter contamination or degraded RNA) |
| Number of input reads | < 5,000,000 | Reject (insufficient depth) |

### 6.3 Post-Normalization Filters (Stage 3)

- **Outlier detection**: Before DESeq2 normalization, compute pairwise Spearman correlations. Samples with median correlation < 0.7 to others in the same tissue are removed (likely mislabeled tissue or non-human contamination).
- **Minimum sample count**: If fewer than 50 samples pass QC for a tissue, flag the tissue for additional data sourcing.

### 6.4 Expected Attrition

Starting with ~400 samples per tissue (8,000 total across 20 tissues, though the manifest targets ~7,250):
- ~10% fail download (corrupt, withdrawn, or non-public): ~725
- ~15% fail alignment QC (low mapping, non-human contamination): ~1,090
- ~5% removed as outliers in normalization: ~360
- **Expected yield: ~100–200 high-quality samples per tissue** (matching the design target)

---

## 7. Error Handling and Resilience

### 7.1 Retry Strategy

| Failure Type | Retry Count | Backoff | Escalation |
|-------------|-------------|---------|------------|
| Download timeout/throttle | 3 | Exponential (30s, 120s, 300s) | Mark as `failed_download` |
| Spot interruption | Automatic (AWS Batch) | Immediate requeue | Switch to On-Demand after 3 Spot failures |
| STAR OOM | 1 | Retry on `r5.8xlarge` (256 GB) | Mark as `failed_alignment` |
| STAR crash (non-OOM) | 2 | Immediate | Mark as `failed_alignment` |
| S3 upload failure | 3 | 10s fixed | Mark as `failed_upload` |
| DESeq2 failure | 1 | Immediate | Manual investigation |

### 7.2 Idempotency

All stages are idempotent. Re-running a job for a sample overwrites its outputs in S3. The orchestrator can safely retry any job or re-run the entire pipeline from the manifest.

### 7.3 Dead Letter Queue

Failed samples (after all retries) are recorded to:
- S3: `s3://atlas-pipeline/logs/failed/{stage}/{SRR_ID}.json` (with error details)
- DynamoDB: `pipeline-status` table, enabling dashboard queries

A summary report is generated after all jobs complete, listing per-tissue pass/fail counts.

### 7.4 Pipeline Restart

The Step Functions workflow is designed for restart:
- Each sample's status is tracked in DynamoDB (or S3 status files).
- On restart, the orchestrator skips samples that already have a `completed` status for their current stage.
- This enables incremental processing: add new SRR IDs to the manifest and re-run.

---

## 8. Bottleneck Analysis and Scalability Assessment

### 8.1 Identified Bottlenecks

| Bottleneck | Impact | Severity | Mitigation |
|-----------|--------|----------|------------|
| **NCBI SRA download throughput** | At 200 concurrent downloads, NCBI may throttle. Peak aggregate rate may be capped at ~10 Gbps. | High | Use NCBI cloud-hosted SRA on S3 (`s3://sra-pub-run-odp/`) where available, bypassing the NCBI API. Respect rate limits; back off dynamically. |
| **EFS throughput for STAR index** | 100 concurrent STAR jobs each reading 32 GB from EFS simultaneously = 3.2 TB burst. Default EFS burst credits may deplete within minutes. | High | Use **EFS Provisioned Throughput** (1 GiB/s) or switch to S3-to-local copy strategy. |
| **EC2 Spot capacity for `r5.4xlarge`** | 100 concurrent `r5.4xlarge` instances in us-east-1 may face capacity constraints during peak hours. | Medium | Use **mixed instance types** in Batch CE: `r5.4xlarge`, `r5a.4xlarge`, `r6i.4xlarge`, `r5b.4xlarge`. Enable allocation strategy `SPOT_CAPACITY_OPTIMIZED`. |
| **S3 request rate for FASTQ upload/download** | With aggressive parallelism, S3 may throttle on a single prefix. | Low | S3 automatically partitions by prefix. Use tissue-based prefix structure for natural sharding. |
| **Step Functions state transitions** | 7,250 samples × 3 stages × status updates = ~21,750 transitions. Well within Step Functions limits (25,000 events/second). | Low | No action needed. Use Express Workflows if cost is a concern ($1/million transitions for Standard). |

### 8.2 Scalability Ceilings

| Resource | Limit | Current Usage | Headroom |
|----------|-------|---------------|----------|
| AWS Batch max vCPUs per CE | 262,144 | 100 × 16 = 1,600 (Stage 2) | 99.4% |
| EC2 Spot vCPU quota (us-east-1) | Default 640, request increase | 1,600 + 800 + 160 = 2,560 | **Must request quota increase to 5,000+** |
| S3 PUT rate per prefix | 3,500/s | ~200/s peak | 94% |
| EFS connections per mount target | 25,000 | 100 | 99.6% |
| Step Functions executions | 1,000,000/s (Express) | ~3/s | 99.99% |

### 8.3 Missing Benchmarks

The following measurements should be obtained during the testing phase (Section 10) to validate assumptions:

1. **Actual STAR wall time** for representative SRA files of different sizes (1 GB, 5 GB, 15 GB, 30 GB compressed) on `r5.4xlarge`. The current estimate (15–45 min) is based on published benchmarks but should be confirmed.
2. **EFS index load time** under concurrent access (10, 50, 100 simultaneous jobs). This determines whether provisioned throughput is sufficient or if the S3-copy/AMI strategy is needed.
3. **SRA download bandwidth** from `s3://sra-pub-run-odp/` vs. NCBI API (`prefetch`). The S3 path may be 5–10× faster.
4. **`fasterq-dump` temp space usage** as a function of SRA file size. The 500 GB EBS assumption may be insufficient for the largest files (30 GB compressed can expand to 200+ GB with temp files).
5. **Memory high-water mark** for STAR on the largest samples. If some samples have >500M reads, 128 GB may be insufficient.

### 8.4 Time Estimates Under Expected and Peak Load

**Expected load (steady-state concurrency):**

| Stage | Concurrency | Per-Job Time | Total Jobs | Wall Time |
|-------|-------------|-------------|------------|-----------|
| Stage 1 | 200 | 30 min avg | 7,250 | ~18 hours |
| Stage 2 | 100 | 30 min avg | 7,250 | ~36 hours |
| Stage 3 | 20 (parallel) | 10 min avg | 20 | ~10 min |

**Total pipeline wall time: ~54 hours** (Stages 1 and 2 overlap as Stage 2 starts as soon as individual Stage 1 jobs complete).

With overlapping stages, the **effective wall time is ~40 hours** (Stage 2 trails Stage 1 by ~30 min, then runs for ~36 hours; Stage 3 is negligible).

**Pessimistic scenario (50% Spot interruption rate, SRA throttling to 100 concurrent):**
- Stage 1: ~36 hours
- Stage 2: ~72 hours (due to re-queuing and reduced concurrency)
- **Total: ~80 hours** (~3.3 days)

---

## 9. Cost Estimation

### 9.1 Compute Costs

| Stage | Instance | Spot Price/hr | Hours/Job | Jobs | Cost |
|-------|----------|--------------|-----------|------|------|
| Stage 1 | `c5.xlarge` | $0.06 | 0.5 | 7,250 | $218 |
| Stage 2 | `r5.4xlarge` | $0.28 | 0.5 | 7,250 | $1,015 |
| Stage 3 | `r5.2xlarge` | $0.14 | 0.2 | 20 | $0.56 |
| Index build | `r5.4xlarge` | $0.28 | 1.5 | 1 | $0.42 |
| **Subtotal** | | | | | **~$1,234** |

*Spot prices are approximate for us-east-1 as of early 2026. Actual prices fluctuate.*

### 9.2 Storage Costs

| Resource | Size | Duration | Cost |
|----------|------|----------|------|
| S3 (peak ~2 TB, avg ~1 TB over 3 days) | 1 TB × 3 days | 0.1 months | ~$2.30 |
| S3 (final results, gene counts) | ~15 GB | Permanent | ~$0.35/mo |
| EFS (STAR index, provisioned 1 GiB/s) | 32 GB, 40 hrs | 40 hrs | ~$240 (throughput) + $0.25 (storage) |
| EBS (500 GB gp3 per worker, transient) | Included in instance cost via AWS Batch | — | ~$0 (EBS charged per GB-month, but ~2 days total) |
| **Subtotal** | | | **~$243** |

**Note**: EFS provisioned throughput at 1 GiB/s costs $6/hr. Over 40 hours this is $240 — a significant cost. Alternative: use S3-to-local copy for the index (eliminates EFS cost entirely, at the expense of ~65 seconds of S3 transfer per job and 32 GB × 7,250 = 232 TB of S3→EC2 transfer, which is free in-region). **Recommended: use S3 copy instead of EFS**, reducing storage costs to ~$3.

### 9.3 Other Costs

| Service | Estimate |
|---------|----------|
| Step Functions (Standard, ~25,000 transitions) | $0.63 |
| DynamoDB (status tracking) | ~$1 |
| CloudWatch Logs | ~$10 |
| Data transfer (all in-region, free) | $0 |
| **Subtotal** | **~$12** |

### 9.4 Total Estimated Cost

| Scenario | Cost |
|----------|------|
| **Optimized (S3 index copy, Spot)** | **~$1,250** |
| With EFS provisioned throughput | ~$1,490 |
| On-Demand instances (no Spot) | ~$4,500 |
| Pessimistic (50% Spot + retries) | ~$1,875 |

---

## 10. Testing Approach

### 10.1 Phase 1: Single-Sample Smoke Test

**Goal**: Validate end-to-end pipeline on 1 sample.

- Select 1 known-good SRR ID per stage (e.g., `SRR13696760` from the original scripts).
- Run all 3 stages manually (or via a minimal Step Functions workflow).
- Verify:
  - FASTQ files are correctly paired and non-empty.
  - STAR produces `ReadsPerGene.out.tab` with expected gene count format.
  - DESeq2 normalization completes (even with 1 sample, size factor should be 1.0).
  - All S3 paths and IAM permissions are correct.
  - Intermediate cleanup works.

**Duration**: ~1 hour. **Cost**: <$1.

### 10.2 Phase 2: Mini-Batch Test (1 Tissue, 10 Samples)

**Goal**: Validate parallelism, error handling, and quality filtering.

- Select 10 samples for 1 tissue (e.g., "liver tissues"), including:
  - 8 expected good-quality samples.
  - 1 known-bad SRR ID (to test download failure handling).
  - 1 sample with expected low mapping rate (to test quality gate).
- Run via Step Functions with full orchestration.
- Verify:
  - AWS Batch correctly schedules and runs parallel jobs.
  - Failed samples are logged and don't block the pipeline.
  - DESeq2 normalization produces a valid matrix from the passing samples.
  - Spot interruption recovery works (manually terminate 1 instance mid-job).

**Duration**: ~2 hours. **Cost**: ~$5.

### 10.3 Phase 3: Scale Test (3 Tissues, 100 Samples Each)

**Goal**: Validate resource scaling and identify bottlenecks.

- Process 300 samples across 3 diverse tissues.
- Run at target concurrency (200 download, 100 alignment).
- Measure:
  - Actual per-sample timings (download, alignment, normalization).
  - EFS/S3 index loading performance under concurrency.
  - Spot interruption rate and recovery time.
  - S3 intermediate storage peak.
  - Actual costs vs. estimates.
- Validate quality filtering yields (expect ~60–70% pass rate).
- Compare STAR mapping rates against published expectations for human RNA-seq (typically 70–90%).

**Duration**: ~6 hours. **Cost**: ~$50.

### 10.4 Phase 4: Full-Scale Execution

- Process all ~7,250 samples.
- Monitor via CloudWatch dashboards: job completion rate, failure rate, cost accumulation.
- Progressive rollout: start with 5 tissues, verify, then expand to all 20.

**Duration**: ~40 hours. **Cost**: ~$1,250.

### 10.5 Validation Criteria

| Criterion | Expected |
|-----------|----------|
| ≥100 high-quality samples per tissue | 20/20 tissues |
| Mean uniquely mapped reads % | >75% |
| Correlation of replicates (same tissue) | Spearman >0.85 |
| Gene count matrix dimensions | ~60,000 genes × 100–200 samples per tissue |
| Normalized count matrix non-zero entries | >50% of genes have non-zero counts in >50% of samples |

---

## 11. Infrastructure-as-Code Summary

### 11.1 Key AWS Resources to Provision

| Resource | Configuration |
|----------|--------------|
| S3 bucket | `atlas-pipeline`, versioning off, lifecycle rule to delete `fastq/` prefix after 7 days (safety net) |
| AWS Batch Compute Env (Stage 1) | Spot, `c5.xlarge`/`m5.xlarge`, maxvCpus=800, allocation=SPOT_CAPACITY_OPTIMIZED |
| AWS Batch Compute Env (Stage 2) | Spot, `r5.4xlarge`/`r5a.4xlarge`/`r6i.4xlarge`, maxvCpus=1600, allocation=SPOT_CAPACITY_OPTIMIZED |
| AWS Batch Compute Env (Stage 3) | On-Demand, `r5.2xlarge`, maxvCpus=160 |
| AWS Batch Job Definitions | 3 (one per stage), with container images, resource requirements, retry strategies |
| Step Functions State Machine | Orchestrates fan-out, per-sample chaining, tissue-level aggregation |
| ECR Repositories | 3 (one per stage Docker image) |
| IAM Roles | Batch execution role (S3, EFS, CloudWatch access), Step Functions role |
| VPC | Default VPC in us-east-1, or dedicated VPC with private subnets + NAT Gateway for S3 access |
| CloudWatch Dashboard | Job completion rates, failure rates, cost tracker |
| EC2 Spot vCPU quota | Request increase to 5,000 |

### 11.2 Docker Images

| Image | Base | Tools |
|-------|------|-------|
| `atlas-stage1` | `amazonlinux:2023` | SRA Toolkit 3.0.7, pigz, awscli |
| `atlas-stage2` | `amazonlinux:2023` | STAR 2.7.11b, samtools 1.19, awscli |
| `atlas-stage3` | `bioconductor/bioconductor_docker:3.18` | R 4.3, DESeq2, awscli |

---

## 12. Revised Recommendation: S3-Based Index Distribution

Based on the cost analysis in Section 9, the recommended STAR index distribution strategy is **S3 copy to local EBS** rather than EFS:

1. Build the STAR index once and upload to `s3://atlas-pipeline/reference/star_index/`.
2. Each Stage 2 job copies the ~32 GB index from S3 to local EBS at job start (~65 seconds at 500 MB/s).
3. This eliminates EFS entirely, saving ~$240 and removing the EFS throughput bottleneck.
4. The 65-second overhead per job is acceptable relative to the 20–40 minute alignment time (~3% overhead).
5. S3 within-region transfer is free and scales to arbitrary concurrency.

**Updated architecture**: Replace EFS with S3 in the architecture diagram. Stage 2 workers download the index from S3 to `/scratch/star_index/` before running STAR.

---

## 13. Summary

| Dimension | Value |
|-----------|-------|
| **Total samples** | ~7,250 |
| **Tissues** | 20 |
| **Expected yield** | 100–200 high-quality samples per tissue |
| **Pipeline wall time** | ~40 hours (optimistic) to ~80 hours (pessimistic) |
| **Total cost** | ~$1,250 (Spot) to ~$4,500 (On-Demand) |
| **Peak S3 storage** | ~2 TB |
| **Key risk** | SRA download throttling, Spot capacity for memory-intensive instances |
| **Key optimization** | S3-based index distribution (over EFS), aggressive FASTQ cleanup |
| **Orchestration** | AWS Step Functions + AWS Batch |
| **Testing phases** | 4 phases, from single-sample to full-scale, total test cost ~$56 |
