# Plan

## AWS-Based RNA-seq Pipeline for Human Transcriptomics Atlas

### 1. Architecture Overview

The pipeline processes ~7,250 paired-end RNA-seq samples across 20 human tissue types through three stages: SRA download/conversion → STAR alignment → DESeq2 normalization. The architecture uses **AWS Batch** for orchestration, **Amazon S3** for durable storage, and high-memory EC2 instances for STAR alignment.

```
┌──────────────┐     ┌──────────────────┐     ┌─────────────────┐     ┌──────────────┐
│ SRA (NCBI    │────▶│ Stage 1: Download │────▶│ Stage 2: STAR   │────▶│ Stage 3:     │
│ on AWS       │     │ & Convert to FASTQ│     │ Alignment       │     │ DESeq2 Norm. │
│ us-east-1)   │     │ (AWS Batch)       │     │ (AWS Batch)     │     │ (AWS Batch)  │
└──────────────┘     └──────────────────┘     └─────────────────┘     └──────────────┘
                            │                        │                       │
                            ▼                        ▼                       ▼
                     ┌──────────────────────────────────────────────────────────┐
                     │                    Amazon S3 Bucket                      │
                     │  /fastq/  │  /star-index/  │  /counts/  │  /results/    │
                     └──────────────────────────────────────────────────────────┘
```

**Region**: `us-east-1` — co-located with NCBI SRA to eliminate cross-region data transfer costs.

---

### 2. Pipeline Orchestration

#### 2.1 Orchestration Engine: AWS Step Functions + AWS Batch

**AWS Step Functions** coordinates the three-stage DAG. **AWS Batch** executes containerized jobs with automatic instance provisioning and retry logic.

**Step Functions state machine** (per tissue type):

1. **Fan-out Stage 1**: Submit one AWS Batch job per SRA accession (up to 400 per tissue). Jobs run in a "download" Batch job queue.
2. **Wait for Stage 1 completion**: Step Functions waits on all download jobs via Batch array job status.
3. **Fan-out Stage 2**: For each successfully downloaded sample, submit a STAR alignment job to the "alignment" Batch job queue.
4. **Wait for Stage 2 completion**: Collect alignment results, filter by mapping rate.
5. **Stage 3**: Submit a single DESeq2 normalization job per tissue type that reads all passing count files.
6. **Report**: Aggregate logs, publish summary to S3.

**Why Step Functions + Batch over alternatives**:
- **vs. Nextflow/Snakemake on EC2**: Step Functions is serverless—no head node to manage, no single point of failure, built-in state persistence and visual debugging. Nextflow would require a persistent coordinator instance and adds operational overhead for a batch-oriented (non-iterative) workload.
- **vs. AWS Batch alone**: Batch handles compute scheduling but lacks native DAG orchestration; Step Functions adds dependency management, branching on quality filters, and retry policies at the workflow level.

#### 2.2 Per-Sample Parallelism

- Stage 1 and Stage 2 use **AWS Batch array jobs**: one array job per tissue type, with array size equal to the number of accessions (up to 400). Batch manages the concurrency limit and scheduling.
- Maximum concurrent jobs per stage are controlled via Batch **compute environment** `maxvCpus` (see §3).
- All 20 tissue types can be processed in parallel or sequentially depending on budget/urgency. A single Step Functions execution per tissue keeps blast radius small.

#### 2.3 Job Dependencies

```
download_job[i] ──▶ alignment_job[i] ──▶ normalization_job[tissue]
                                              (runs once per tissue,
                                               after all alignment
                                               jobs for that tissue
                                               complete)
```

Each alignment job declares a dependency on its corresponding download job via AWS Batch job dependencies (`dependsOn` with `type: SEQUENTIAL` in array jobs) or Step Functions sequencing.

---

### 3. Resource Management

#### 3.1 Instance and Container Sizing

| Stage | Instance Family | vCPUs | RAM | Local Storage | Rationale |
|---|---|---|---|---|---|
| **Stage 1: Download/Convert** | `c6i.2xlarge` | 8 | 16 GB | 200 GB EBS gp3 | `fasterq-dump` is I/O-bound; 8 threads for parallel extraction. 16 GB RAM is sufficient. Needs ~10× compressed size for temporary FASTQ output. |
| **Stage 2: STAR Alignment** | `r6i.4xlarge` | 16 | 128 GB | 500 GB EBS gp3 | STAR genome index for GRCh38 (all contigs + GTF) requires ~32 GB RAM to load. With 16 threads and working memory, 128 GB provides adequate headroom. The original SLURM scripts requested 180 GB but used only 12 threads; 128 GB on r6i is sufficient with `--limitBAMsortRAM`. |
| **Stage 3: DESeq2** | `r6i.xlarge` | 4 | 32 GB | 50 GB EBS gp3 | DESeq2 normalization of 100–200 samples is memory-moderate. 32 GB is ample for the count matrix. |
| **Index Build (one-time)** | `r6i.8xlarge` | 32 | 256 GB | 500 GB EBS gp3 | STAR `genomeGenerate` needs ~170 GB RAM for GRCh38 with all scaffolds (matching original `--limitGenomeGenerateRAM 168632691637`). |

#### 3.2 Compute Environment Configuration

Two AWS Batch **managed compute environments**:

1. **CE-download**: Spot instances (`c6i.2xlarge`), `maxvCpus` = 800 (allows ~100 concurrent download jobs).
2. **CE-alignment**: Spot instances (`r6i.4xlarge`) with On-Demand fallback, `maxvCpus` = 1600 (allows ~100 concurrent alignment jobs, each using 16 vCPUs). STAR is deterministic and restartable, so Spot interruptions are handled via Batch retry (see §5).

**Why Spot instances**: Stage 1 and Stage 2 are embarrassingly parallel, stateless per-sample, and restartable. Spot pricing for `r6i.4xlarge` in us-east-1 is ~$0.30/hr vs ~$1.01/hr On-Demand — a ~70% savings. The Batch retry mechanism handles interruptions transparently.

#### 3.3 Storage Provisioning

| Storage Layer | Type | Size | Purpose |
|---|---|---|---|
| **S3 input/output bucket** | S3 Standard | ~50 TB capacity | FASTQ files (~35 TB uncompressed from 17 TB SRA), STAR count files (~50 MB each), normalized matrices, logs |
| **S3 STAR index** | S3 Standard | ~32 GB | Pre-built STAR genome index, downloaded to each alignment worker at job start |
| **EBS per-worker (Stage 1)** | gp3, 200 GB | per-job | Temporary: SRA download + FASTQ conversion. One sample at a time per container. |
| **EBS per-worker (Stage 2)** | gp3, 500 GB | per-job | STAR index (~32 GB) + input FASTQs (up to 60 GB for large samples) + BAM output + gene counts |

**EBS gp3 IOPS/throughput**: Default 3,000 IOPS / 125 MB/s is sufficient for sequential STAR I/O. For Stage 1 with heavy decompression, provision 250 MB/s throughput on gp3 (at $0.04/GB/month, negligible additional cost).

---

### 4. Data Flow and Storage Lifecycle

#### 4.1 Stage 1: Download and Convert

```bash
# Per-sample job container entrypoint
SAMPLE_ID=$1
WORKDIR=/scratch

# 1. Download SRA file from NCBI (in us-east-1, minimal latency)
prefetch --max-size 35G -O $WORKDIR $SAMPLE_ID

# 2. Convert to paired-end FASTQ
fasterq-dump --split-files --threads 8 --temp $WORKDIR/tmp \
  -O $WORKDIR/fastq $WORKDIR/$SAMPLE_ID/$SAMPLE_ID.sra

# 3. Compress FASTQs for transfer
pigz -p 8 $WORKDIR/fastq/${SAMPLE_ID}_1.fastq
pigz -p 8 $WORKDIR/fastq/${SAMPLE_ID}_2.fastq

# 4. Upload to S3
aws s3 cp $WORKDIR/fastq/${SAMPLE_ID}_1.fastq.gz s3://atlas-bucket/fastq/$SAMPLE_ID/
aws s3 cp $WORKDIR/fastq/${SAMPLE_ID}_2.fastq.gz s3://atlas-bucket/fastq/$SAMPLE_ID/

# 5. Log success
echo "{\"sample\": \"$SAMPLE_ID\", \"status\": \"downloaded\", \"size\": $(du -sb $WORKDIR/fastq/ | cut -f1)}" \
  | aws s3 cp - s3://atlas-bucket/logs/stage1/${SAMPLE_ID}.json

# 6. Cleanup local (container terminates, EBS destroyed by Batch)
```

**Temporary storage lifecycle**: EBS volumes are created by AWS Batch via launch template and destroyed when the job completes. No manual cleanup is required.

#### 4.2 Stage 2: STAR Alignment

```bash
SAMPLE_ID=$1
WORKDIR=/scratch
INDEX_DIR=$WORKDIR/star-index
FASTQ_DIR=$WORKDIR/fastq
OUT_DIR=$WORKDIR/star_out

# 1. Download STAR index from S3 (one-time per worker, ~32 GB, ~2-3 min at S3 speeds)
aws s3 sync s3://atlas-bucket/star-index/ $INDEX_DIR/

# 2. Download sample FASTQs from S3
aws s3 cp s3://atlas-bucket/fastq/$SAMPLE_ID/${SAMPLE_ID}_1.fastq.gz $FASTQ_DIR/
aws s3 cp s3://atlas-bucket/fastq/$SAMPLE_ID/${SAMPLE_ID}_2.fastq.gz $FASTQ_DIR/

# 3. Run STAR alignment with gene counting
STAR \
  --runThreadN 16 \
  --genomeDir $INDEX_DIR \
  --readFilesIn $FASTQ_DIR/${SAMPLE_ID}_1.fastq.gz $FASTQ_DIR/${SAMPLE_ID}_2.fastq.gz \
  --readFilesCommand zcat \
  --outSAMtype BAM SortedByCoordinate \
  --quantMode GeneCounts \
  --outFileNamePrefix $OUT_DIR/${SAMPLE_ID}_ \
  --limitBAMsortRAM 40000000000 \
  --outBAMsortingBinsN 100

# 4. Extract mapping rate and quality metrics
MAPPING_RATE=$(grep "Uniquely mapped reads %" $OUT_DIR/${SAMPLE_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')

# 5. Upload gene counts and logs to S3
aws s3 cp $OUT_DIR/${SAMPLE_ID}_ReadsPerGene.out.tab s3://atlas-bucket/counts/$TISSUE/$SAMPLE_ID/
aws s3 cp $OUT_DIR/${SAMPLE_ID}_Log.final.out s3://atlas-bucket/logs/stage2/$SAMPLE_ID/

# 6. Write QC record
echo "{\"sample\": \"$SAMPLE_ID\", \"tissue\": \"$TISSUE\", \"mapping_rate\": $MAPPING_RATE, \"status\": \"aligned\"}" \
  | aws s3 cp - s3://atlas-bucket/logs/stage2/${SAMPLE_ID}_qc.json
```

**Note on BAM files**: The BAM output from STAR is not needed for downstream DESeq2 normalization (only `ReadsPerGene.out.tab` is required). BAMs are **not uploaded to S3** to save ~30 TB of storage. If BAMs are desired for future use, add a conditional upload.

#### 4.3 Stage 3: DESeq2 Normalization

```r
library(DESeq2)

tissue <- commandArgs(trailingOnly = TRUE)[1]
counts_dir <- paste0("/scratch/counts/", tissue)

# List all count files for this tissue
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab",
                          recursive = TRUE, full.names = TRUE)

# Read STAR gene counts (column 2 = unstranded counts)
read_star_counts <- function(f) {
  d <- read.table(f, header = FALSE, skip = 4, sep = "\t")
  setNames(d$V2, d$V1)
}

count_list <- lapply(count_files, read_star_counts)
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- gsub("_ReadsPerGene.out.tab", "", basename(count_files))

# Filter low-count genes
keep <- rowSums(count_matrix >= 10) >= ncol(count_matrix) * 0.5
count_matrix <- count_matrix[keep, ]

# DESeq2 size-factor normalization
coldata <- data.frame(row.names = colnames(count_matrix),
                      tissue = rep(tissue, ncol(count_matrix)))
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                              colData = coldata,
                              design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized <- counts(dds, normalized = TRUE)

# Export
write.table(normalized, file = paste0("/scratch/results/", tissue, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

#### 4.4 Intermediate Cleanup Policy

| Data | When Created | When Deleted | Location |
|---|---|---|---|
| SRA files (.sra) | Stage 1 start | Stage 1 end (within container) | EBS local |
| FASTQ files (compressed) | Stage 1 end | After Stage 2 completes for that sample | S3 (lifecycle rule: delete after 7 days of Stage 2 completion tag) |
| BAM files | Stage 2 | Never uploaded; destroyed with container | EBS local |
| Gene count files | Stage 2 end | Retained permanently | S3 |
| Normalized matrices | Stage 3 end | Retained permanently | S3 |

**S3 lifecycle rule**: Objects under `s3://atlas-bucket/fastq/` are tagged with a completion timestamp after Stage 2. An S3 lifecycle rule transitions them to S3 Glacier after 14 days and deletes after 90 days. This saves ~$700/month vs keeping 35 TB in S3 Standard.

---

### 5. Error Handling

#### 5.1 Download Failures (Stage 1)

| Failure Mode | Detection | Response |
|---|---|---|
| Network timeout / NCBI throttling | `prefetch` non-zero exit code | AWS Batch retry: 3 attempts with exponential backoff (1 min, 5 min, 15 min). Batch `retryStrategy.attempts = 3`. |
| Corrupted SRA file | `fasterq-dump` fails or produces truncated FASTQ | Check FASTQ line counts are divisible by 4; if not, retry download from scratch. |
| SRA accession not found | `prefetch` returns "not found" | Log and skip. Mark sample as `status: not_found` in S3 log. |
| Disk space exhaustion | FASTQ conversion fills 200 GB EBS | Increase EBS to 400 GB for samples >10 GB compressed. Use a two-tier launch template: standard (200 GB) and large (500 GB). Re-submit failed jobs to large queue. |

#### 5.2 Alignment Failures (Stage 2)

| Failure Mode | Detection | Response |
|---|---|---|
| STAR out-of-memory | Exit code 137 (OOM kill) or STAR error log | Should not occur with 128 GB for standard GRCh38 index. If it does, re-submit to a `r6i.8xlarge` fallback queue (256 GB). |
| Spot interruption | Batch detects instance reclamation | Automatic re-queue by Batch. Up to 3 retries. STAR is deterministic — full restart is safe. |
| Low mapping rate (<30% uniquely mapped) | Parse `Log.final.out` in post-alignment script | Flag sample as `status: low_quality`. Do not pass to Stage 3. Log the mapping rate for review. |
| Non-human contamination | Very low mapping rate (<5%) or STAR reports mostly unmapped | Flag as `status: contaminated`. These are SRA metadata false positives. |
| STAR crash / segfault | Non-zero exit, no `Log.final.out` | Retry once. If persistent, flag as `status: alignment_failed` and skip. |

#### 5.3 Normalization Failures (Stage 3)

| Failure Mode | Detection | Response |
|---|---|---|
| Too few samples after QC filtering | Fewer than 20 samples per tissue | Alert via SNS. Review QC thresholds. Consider relaxing mapping rate cutoff or sourcing more accessions. |
| DESeq2 convergence issues | R error in `estimateSizeFactors` | Typically caused by extreme outlier samples. Remove samples with size factors > 5× median, re-run. |

#### 5.4 Global Monitoring

- **CloudWatch Metrics**: Track job success/failure rates, queue depth, instance utilization per compute environment.
- **CloudWatch Alarms**: Alert if failure rate exceeds 10% in any 1-hour window, or if queue depth stalls (jobs submitted but none completing for >30 min).
- **SNS Notifications**: Per-tissue completion notifications, daily summary emails with pass/fail counts.
- **Step Functions dashboard**: Visual execution history per tissue, easy identification of stuck or failed states.

---

### 6. STAR Genome Index Distribution

#### 6.1 Index Build (One-Time)

Run on a single `r6i.8xlarge` (256 GB RAM, 32 vCPUs):

```bash
STAR --runThreadN 32 \
  --runMode genomeGenerate \
  --genomeDir /scratch/star-index \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
  --sjdbOverhang 100 \
  --limitGenomeGenerateRAM 200000000000

# Upload to S3
aws s3 sync /scratch/star-index/ s3://atlas-bucket/star-index/
```

**Build time**: ~45–60 minutes. Cost: ~$2.50 (one `r6i.8xlarge` On-Demand hour).

#### 6.2 Index Distribution Strategy

The STAR genome index is ~32 GB. Each alignment worker must have it locally before STAR can run.

**Primary approach: S3 download at job start**
- Each alignment container downloads the index from S3 at startup: `aws s3 sync s3://atlas-bucket/star-index/ /scratch/star-index/`
- At S3 throughput of ~10 Gbps to EC2 in the same region, the 32 GB download takes **~25–30 seconds**.
- This is acceptable overhead per job since alignment itself takes 15–60 minutes.

**Alternative considered: Amazon FSx for Lustre**
- Mount a shared FSx filesystem backed by S3. All workers read the index from the shared filesystem.
- **Pros**: Zero per-job download time after first cache fill; useful if running thousands of sequential jobs on the same instance.
- **Cons**: FSx minimum provisioning is 1.2 TB ($144/month), adds operational complexity, and the 30-second S3 download is negligible vs. alignment time.
- **Decision**: Use S3 direct download. The simplicity and cost advantage outweigh the marginal time savings.

**Optimization: EBS snapshot-based AMI**
- Bake the STAR index into a custom AMI with a pre-populated EBS volume. Batch uses this AMI for the alignment compute environment.
- **Pros**: Eliminates download time entirely. EBS snapshots are lazily loaded, so only accessed blocks are fetched.
- **Cons**: AMI maintenance burden; must rebuild when index changes. STAR accesses the entire index at load, so lazy loading provides limited benefit.
- **Decision**: Use as an optional optimization if S3 download creates a bottleneck at high concurrency (>200 simultaneous alignment starts).

---

### 7. Quality Filtering

#### 7.1 Pre-Alignment Filters (Metadata-Based)

Applied during SRA accession list curation (before pipeline execution):

- **Organism**: `Homo sapiens` (NCBI Taxonomy ID 9606)
- **Platform**: Illumina
- **Layout**: Paired-end
- **Size filter**: 200 MB – 30 GB compressed (filters out extremely small or abnormally large files)
- **Library strategy**: RNA-Seq
- **Source**: TRANSCRIPTOMIC

Query via NCBI Entrez or SRA Run Selector. Export accession lists per tissue type.

#### 7.2 Post-Alignment Filters (Quality-Based)

Applied after Stage 2, parsing STAR `Log.final.out`:

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | < 30% | Discard (likely contamination or degraded sample) |
| % of reads mapped to multiple loci | > 50% | Discard (ambiguous mapping, possible rRNA contamination) |
| Number of input reads | < 1,000,000 | Discard (insufficient depth for reliable quantification) |
| % of reads unmapped: too short | > 40% | Flag for review (adapter contamination or trimming needed) |

#### 7.3 Expected Attrition

Starting with ~400 accessions per tissue × 20 tissues = 8,000 total:
- ~5% download failures → 7,600 samples
- ~10% low mapping rate / contamination → 6,840 samples
- ~5% other QC failures → **~6,500 passing samples** (~325 per tissue)
- Target: 100–200 best samples per tissue for final atlas → select top samples by mapping rate and read depth.

#### 7.4 Tissue-Level QC in Normalization

Before DESeq2 normalization, perform PCA on raw counts per tissue. Remove outlier samples that cluster separately (>3 standard deviations from centroid), as these may represent mislabeled tissue types.

---

### 8. Cost Estimation

#### 8.1 Compute Costs

**Stage 1: Download and Convert**

- Instance: `c6i.2xlarge` Spot @ ~$0.10/hr
- Time per sample: ~20 min (download) + ~15 min (convert) = ~35 min average
- Total: 7,250 samples × 0.58 hr × $0.10/hr = **$420**

**Stage 2: STAR Alignment**

- Instance: `r6i.4xlarge` Spot @ ~$0.30/hr
- Time per sample: ~3 min (index download) + ~25 min (alignment, average 50M read pairs) = ~28 min average
- Total: 7,250 samples × 0.47 hr × $0.30/hr = **$1,022**
- Note: Samples with >100M reads may take up to 60 min. Budget 30% overhead: **$1,329**

**Stage 3: DESeq2 Normalization**

- Instance: `r6i.xlarge` On-Demand @ $0.25/hr
- Time per tissue: ~15 min
- Total: 20 tissues × 0.25 hr × $0.25/hr = **$1.25**

**Index Build (one-time)**

- `r6i.8xlarge` On-Demand @ $2.02/hr × 1 hr = **$2**

**Step Functions**

- ~100,000 state transitions × $0.000025/transition = **$2.50**

| Component | Cost |
|---|---|
| Stage 1 compute | $420 |
| Stage 2 compute | $1,329 |
| Stage 3 compute | $1 |
| Index build | $2 |
| Step Functions | $3 |
| **Compute subtotal** | **$1,755** |

#### 8.2 Storage Costs

| Storage | Size | Duration | Monthly Rate | Cost |
|---|---|---|---|---|
| S3: FASTQ files (temporary) | 35 TB | ~2 weeks | $0.023/GB | $400 (pro-rated) |
| S3: STAR index | 32 GB | 1 month | $0.023/GB | $0.74 |
| S3: Gene count files | ~3 GB total | Permanent | $0.023/GB | $0.07/mo |
| S3: Normalized matrices | ~500 MB | Permanent | $0.023/GB | $0.01/mo |
| EBS: Stage 1 workers | 200 GB × ~100 concurrent | ~2 weeks | $0.08/GB/mo | $80 |
| EBS: Stage 2 workers | 500 GB × ~100 concurrent | ~2 weeks | $0.08/GB/mo | $200 |
| **Storage subtotal** | | | | **~$680** |

#### 8.3 Data Transfer Costs

- SRA → EC2 (same region): **$0** (NCBI SRA on AWS in us-east-1, no cross-region transfer)
- S3 ↔ EC2 (same region): **$0**
- S3 data download (results): negligible

#### 8.4 Total Cost Summary

| Category | Cost |
|---|---|
| Compute | $1,755 |
| Storage | $680 |
| Data transfer | $0 |
| **Total** | **~$2,435** |

**Sensitivity**: If Spot capacity is unavailable and 50% of Stage 2 runs On-Demand, compute rises to ~$2,700, total ~$3,380. Budget **$3,500** as a safe upper bound.

#### 8.5 Wall-Clock Time Estimate

With 100 concurrent workers per stage:
- Stage 1: 7,250 samples / 100 workers × 35 min = ~42 hours
- Stage 2: 7,250 samples / 100 workers × 30 min = ~36 hours
- Stage 3: 20 tissues × 15 min (sequential) = ~5 hours

Stages 1 and 2 can overlap (Stage 2 starts as Stage 1 samples complete). **Total wall-clock: ~50–60 hours** (~2.5 days) with 100 workers. With 200 concurrent workers: ~30 hours.

---

### 9. Performance Analysis: Bottlenecks, Scalability, and Resource Utilization

#### 9.1 Identified Bottlenecks

**Bottleneck 1: STAR index download at scale (Cold Start Surge)**

- **Scenario**: If 200 alignment jobs launch simultaneously, each downloading 32 GB from S3, that is 6.4 TB of S3 reads in a burst.
- **S3 throughput limit**: A single S3 prefix supports 5,500 GET requests/second and effectively unlimited throughput for large objects. 200 concurrent 32 GB downloads are well within S3 limits.
- **EC2 network bandwidth**: `r6i.4xlarge` has up to 12.5 Gbps network. At 10 Gbps effective, 32 GB takes ~26 seconds. No bottleneck at the instance level.
- **Mitigation**: Not a bottleneck under expected load. If scaling beyond 500 concurrent workers, consider the EBS snapshot AMI approach or FSx for Lustre.

**Bottleneck 2: NCBI SRA download throughput**

- **Scenario**: 100 concurrent `prefetch` downloads from NCBI SRA.
- **Risk**: NCBI may rate-limit or throttle concurrent connections from the same AWS account / IP range. SRA Toolkit's `prefetch` does not have configurable connection pooling.
- **Benchmark needed**: Test throughput with 10, 50, and 100 concurrent downloads. Measure aggregate MB/s and per-job failure rates.
- **Mitigation**: If throttled, reduce concurrency to 50 workers and increase wall-clock time. Alternatively, use SRA data hosted on AWS Open Data (`s3://sra-pub-run-odp/`) which avoids NCBI API rate limits.
- **Missing benchmark**: The plan assumes ~20 min per download (average 2.3 GB at ~2 MB/s). Actual throughput from SRA in us-east-1 may vary from 1–50 MB/s per connection depending on server load. This is the single most uncertain variable in the cost/time model.

**Bottleneck 3: EBS provisioning latency**

- **Scenario**: AWS Batch launching 100+ instances simultaneously, each requiring EBS volume creation.
- **Risk**: EC2 EBS volume creation at scale can take 10–30 seconds per volume. At 200 concurrent launches, API rate limits may cause throttling.
- **Mitigation**: Batch manages this internally with launch templates. Using pre-warmed capacity via allocation strategy `BEST_FIT_PROGRESSIVE` spreads launches over multiple AZs. If provisioning delays become significant, pre-warm the compute environment by setting `minvCpus` > 0 during pipeline execution.

**Bottleneck 4: S3 upload/download of FASTQ intermediates**

- **Scenario**: Stage 1 uploads compressed FASTQs to S3; Stage 2 downloads them. For a 2 GB SRA file, FASTQs may be ~5–10 GB compressed.
- **Throughput**: At 10 Gbps per instance, 10 GB transfers take ~8 seconds. Not a bottleneck.
- **Consideration**: S3 PUT costs at 7,250 samples × 2 files × $0.005/1000 PUTs = $0.07. Negligible.

#### 9.2 Scalability Ceilings

| Resource | Limit | Impact | Mitigation |
|---|---|---|---|
| AWS Batch max array size | 10,000 per array job | Fine for 400 samples/tissue, but if processing all 7,250 as a single array, must split into chunks | Use per-tissue array jobs (max 400) |
| EC2 Spot capacity (`r6i.4xlarge` in us-east-1) | Variable, may dip during peak demand | Alignment jobs may queue for extended periods | Configure multiple instance types in compute environment: `r6i.4xlarge`, `r5.4xlarge`, `r6a.4xlarge`, `m6i.8xlarge` (16 vCPUs, some with 128+ GB). Use `SPOT_CAPACITY_OPTIMIZED` allocation strategy. |
| Step Functions execution history | 25,000 events per execution | With 400 samples × 2 stages × several state transitions, may approach limit for large tissues | Split into sub-workflows per batch of 100 samples |
| S3 request rate | 5,500 GET/s per prefix, 3,500 PUT/s per prefix | Not a concern at this scale | Use partitioned prefixes (`/fastq/{sample_id}/`) to distribute load |
| vCPU quota (Spot) in us-east-1 | Default: 1,600 for all Spot instances | Limits concurrency to ~100 `r6i.4xlarge` instances | Request quota increase via AWS Service Quotas to 3,200+ vCPUs |

#### 9.3 Resource Utilization Analysis

**CPU utilization**:
- Stage 1 (`fasterq-dump`): `fasterq-dump` uses multiple threads for decompression but is often I/O-bound. On `c6i.2xlarge` (8 vCPUs), expect ~50–60% CPU utilization. Acceptable given the I/O-bound nature.
- Stage 2 (STAR): STAR scales well to 16 threads for alignment. Expect ~85–95% CPU utilization during the alignment phase. Genome loading phase (first ~30s) is single-threaded.

**Memory utilization**:
- Stage 1: Peak ~4–8 GB for `fasterq-dump`. On 16 GB instance, ~50% utilized. Could use `c6i.xlarge` (4 vCPU, 8 GB) but `fasterq-dump` benefits from 8 threads.
- Stage 2: STAR genome index occupies ~32 GB. With sorting and counting, peak is ~60–80 GB. On 128 GB instance, ~50–60% utilized. This headroom is intentional to prevent OOM kills, which are the most expensive failure mode (wasted compute + retry).

**Storage I/O utilization**:
- Stage 2 writes BAM at ~100–200 MB/s. EBS gp3 baseline throughput (125 MB/s) may be a mild constraint during BAM sort. Provisioning 250 MB/s (additional $0.04/MB/s/month) for the alignment EBS would cost ~$5/month total across all workers and prevent I/O bottlenecks. Alternatively, use `--outSAMtype None` and `--quantMode GeneCounts` if BAMs are not needed at all (eliminates the BAM write entirely and cuts Stage 2 time by ~40%).

#### 9.4 Missing Benchmarks

The following measurements should be collected during the testing phase (§10) and used to refine cost and time estimates:

1. **SRA download throughput**: Measure average and P95 download speed from `sra-pub-run-odp` S3 bucket vs NCBI `prefetch` at 1, 10, 50 concurrent connections.
2. **STAR alignment time distribution**: Profile across a representative sample of file sizes (small: 1 GB, medium: 5 GB, large: 15 GB SRA) to build a time model.
3. **fasterq-dump decompression ratio**: Measure compressed SRA → uncompressed FASTQ expansion factor across sample types to refine EBS sizing.
4. **Spot interruption frequency**: Monitor interruption rate for `r6i.4xlarge` in us-east-1 over the pilot run. If >15%, switch to diversified instance fleet.
5. **STAR memory high-water mark**: Use `cgroupv2` memory accounting in containers to determine actual peak memory. May allow downsizing to `r6i.2xlarge` (64 GB) if peak is consistently <60 GB (but this is risky given STAR's memory unpredictability with varying read lengths).

#### 9.5 Optimization Opportunity: Eliminate BAM Output

The existing SLURM scripts produce `BAM SortedByCoordinate`, which is the most expensive I/O operation in STAR. Since the pipeline only needs `ReadsPerGene.out.tab` for DESeq2:

```bash
STAR ... --outSAMtype None --quantMode GeneCounts
```

This change:
- Eliminates BAM write I/O (often the bottleneck in STAR)
- Reduces alignment time by ~30–40%
- Reduces EBS storage needs by ~50% per job
- **Revised Stage 2 time**: ~15–20 min per sample instead of ~28 min
- **Revised Stage 2 cost**: ~$660–$880 instead of $1,329

**Recommendation**: Use `--outSAMtype None` unless BAMs are explicitly needed for downstream analysis.

---

### 10. Testing Approach

#### 10.1 Phase 1: Unit Test (1 Sample, Manual)

**Goal**: Verify each stage works in isolation on AWS.

1. Launch a single `r6i.4xlarge` EC2 instance in us-east-1.
2. Install SRA Toolkit, STAR, R + DESeq2 (or use pre-built Docker image).
3. Run the full pipeline manually for one known-good SRA accession (e.g., a well-characterized liver RNA-seq sample).
4. Verify: FASTQ pair produced, STAR alignment completes, `ReadsPerGene.out.tab` has expected gene count format, DESeq2 produces normalized output.
5. Record: download time, alignment time, peak memory, disk usage at each stage.

**Duration**: ~2 hours. **Cost**: ~$2.

#### 10.2 Phase 2: Integration Test (10 Samples, Automated)

**Goal**: Validate AWS Batch job definitions, container images, and Step Functions workflow.

1. Select 10 samples from 2 tissue types (5 each) — include 1 known-bad accession to test error handling.
2. Deploy the full infrastructure (CloudFormation / CDK): Batch compute environments, job definitions, S3 bucket, Step Functions state machine.
3. Submit the Step Functions execution for the 2 tissue types.
4. Verify: Jobs execute in correct order, failed sample is handled gracefully, successful samples produce gene counts, DESeq2 normalization runs on the passing samples.
5. Verify S3 lifecycle tags are applied, logs are written, CloudWatch metrics are captured.

**Duration**: ~3 hours. **Cost**: ~$10.

#### 10.3 Phase 3: Pilot Run (1 Tissue, Full Scale)

**Goal**: Validate at-scale behavior for one tissue type.

1. Select one tissue type with ~400 accessions (e.g., "liver tissues").
2. Execute the full pipeline end-to-end.
3. Measure:
   - Download success rate and throughput distribution
   - Alignment time distribution (histogram by file size)
   - Mapping rate distribution → validate QC thresholds
   - Spot interruption rate and retry success
   - Actual cost vs. estimate
4. Tune parameters: adjust Batch `maxvCpus`, EBS sizes, memory allocations based on observed behavior.
5. Validate DESeq2 output: spot-check normalized counts against public references (e.g., GTEx median expression for liver).

**Duration**: ~6–8 hours. **Cost**: ~$100–$150.

#### 10.4 Phase 4: Full Execution (All 20 Tissues)

1. Submit all 20 tissue workflows in parallel (or in batches of 5 to stay within Spot quota).
2. Monitor via CloudWatch dashboard and Step Functions console.
3. Expected total wall-clock: ~50–60 hours with 100 concurrent workers.
4. Post-processing: aggregate per-tissue normalized matrices, generate cross-tissue QC report (PCA, correlation heatmap, sample counts per tissue).

---

### 11. Infrastructure as Code

#### 11.1 Docker Images

Two Docker images, stored in Amazon ECR:

**Image 1: `atlas-sra-star`** (used for Stages 1 and 2)
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y \
    wget curl pigz awscli \
    && wget https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.0/sratoolkit.3.0.0-ubuntu64.tar.gz \
    && tar xzf sratoolkit.3.0.0-ubuntu64.tar.gz \
    && cp sratoolkit.3.0.0-ubuntu64/bin/* /usr/local/bin/ \
    && wget https://github.com/alexdobin/STAR/releases/download/2.7.11b/STAR_2.7.11b.zip \
    && unzip STAR_2.7.11b.zip && cp STAR-2.7.11b/Linux_x86_64_static/STAR /usr/local/bin/
COPY scripts/ /opt/scripts/
ENTRYPOINT ["/opt/scripts/entrypoint.sh"]
```

**Image 2: `atlas-deseq2`** (used for Stage 3)
```dockerfile
FROM rocker/r-ver:4.3.0
RUN R -e "BiocManager::install('DESeq2')"
COPY scripts/normalize.R /opt/scripts/
ENTRYPOINT ["Rscript", "/opt/scripts/normalize.R"]
```

#### 11.2 AWS Batch Job Definitions

```yaml
# Stage 1: Download
DownloadJobDefinition:
  type: container
  containerProperties:
    image: <ecr>/atlas-sra-star:latest
    command: ["/opt/scripts/download.sh", "Ref::sample_id"]
    vcpus: 8
    memory: 15000  # 15 GB
    volumes:
      - name: scratch
        host: { sourcePath: /scratch }
    mountPoints:
      - sourceVolume: scratch
        containerPath: /scratch
    retryStrategy:
      attempts: 3

# Stage 2: Alignment
AlignmentJobDefinition:
  type: container
  containerProperties:
    image: <ecr>/atlas-sra-star:latest
    command: ["/opt/scripts/align.sh", "Ref::sample_id", "Ref::tissue"]
    vcpus: 16
    memory: 120000  # 120 GB
    volumes:
      - name: scratch
        host: { sourcePath: /scratch }
    mountPoints:
      - sourceVolume: scratch
        containerPath: /scratch
    retryStrategy:
      attempts: 3
```

#### 11.3 Batch Compute Environments

```yaml
AlignmentComputeEnvironment:
  type: MANAGED
  computeResources:
    type: SPOT
    bidPercentage: 80
    allocationStrategy: SPOT_CAPACITY_OPTIMIZED
    instanceTypes:
      - r6i.4xlarge
      - r5.4xlarge
      - r6a.4xlarge
    minvCpus: 0
    maxvCpus: 3200
    desiredvCpus: 0
    subnets: [subnet-xxx]  # us-east-1 AZs
    securityGroupIds: [sg-xxx]
    instanceRole: ecsInstanceRole
    launchTemplate:
      launchTemplateId: lt-xxx  # Configures 500 GB EBS gp3 on /scratch
    tags:
      Project: transcriptomics-atlas
```

---

### 12. Summary of Key Design Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Orchestration | Step Functions + AWS Batch | Serverless, DAG support, visual debugging, native retry |
| Alignment instances | `r6i.4xlarge` Spot (128 GB) | Sufficient RAM for STAR GRCh38 index + sorting; Spot saves ~70% |
| Index distribution | S3 direct download per job | Simple, fast (~30s), no shared filesystem overhead |
| BAM output | `--outSAMtype None` recommended | 30–40% time savings; BAMs not needed for atlas gene counts |
| FASTQ intermediates | S3 with lifecycle policy | Enables Stage 1/2 decoupling; auto-cleanup saves storage cost |
| Quality filtering | Post-alignment (mapping rate ≥30%, depth ≥1M reads) | Quality cannot be assessed before alignment; filter after STAR |
| Spot interruption handling | Batch retry (3 attempts) + diversified instance fleet | Stateless jobs are safe to restart; fleet diversity improves availability |
| Region | us-east-1 | Co-located with NCBI SRA; zero data transfer cost |
