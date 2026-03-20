# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Performance-Focused Implementation Plan

---

## 1. Architecture Overview

The pipeline processes ~7,250 RNA-seq samples across 20 human tissue types through three sequential stages: **SRA download/conversion → STAR alignment → DESeq2 normalization**. The architecture uses AWS Batch for compute orchestration, S3 for durable storage, and Step Functions for workflow coordination.

### High-Level Data Flow

```
NCBI SRA (us-east-1)
    │
    ▼
┌─────────────────────┐
│ Stage 1: Download   │  AWS Batch (c6i.2xlarge / 8 vCPU, 16 GB)
│ prefetch + fasterq  │  ~7,250 parallel jobs
│ → paired FASTQ.gz   │  NVMe local scratch
└────────┬────────────┘
         │ FASTQ → S3 (staging bucket)
         ▼
┌─────────────────────┐
│ Stage 2: STAR       │  AWS Batch (r6i.8xlarge / 32 vCPU, 256 GB)
│ Alignment + counts  │  STAR genome index on shared EBS/AMI
│ → ReadsPerGene.out  │  ~7,250 parallel jobs (throttled)
└────────┬────────────┘
         │ Gene counts → S3 (results bucket)
         ▼
┌─────────────────────┐
│ Stage 3: DESeq2     │  AWS Batch (r6i.xlarge / 4 vCPU, 32 GB)
│ Normalization       │  20 jobs (one per tissue)
│ → TSV matrices      │
└─────────────────────┘
```

---

## 2. Pipeline Orchestration

### 2.1 Workflow Engine: AWS Step Functions

AWS Step Functions orchestrates the three-stage pipeline using a state machine with the following structure:

1. **Fan-out Stage 1**: Submit all ~7,250 download jobs to AWS Batch. Each job is independent — no inter-sample dependencies at this stage.
2. **Per-sample gate**: Upon Stage 1 completion for a given sample, Stage 2 (STAR alignment) is triggered for that sample. This avoids waiting for all downloads to finish.
3. **Tissue-level barrier**: Once all samples for a given tissue have completed Stage 2, Stage 3 (DESeq2) is triggered for that tissue.

**Implementation**: Use a Step Functions Map state in `DISTRIBUTED` mode, processing a manifest JSON from S3 that lists all sample accessions grouped by tissue. Each Map iteration runs Stages 1→2 for a single sample. A downstream aggregation step groups completed counts by tissue and launches the 20 DESeq2 jobs.

### 2.2 Job Scheduling and Parallelism

| Stage | Concurrency Model | Max Concurrent Jobs | Rationale |
|---|---|---|---|
| Download | Embarrassingly parallel | 200 | NCBI throttles connections; 200 concurrent prefetch is a practical ceiling before triggering rate limits |
| STAR alignment | Embarrassingly parallel | 100 | Each job needs ~32 GB RAM; 100 × r6i.8xlarge = significant cost; throttle to manage spend |
| DESeq2 | Per-tissue barrier | 20 | One job per tissue type, lightweight |

AWS Batch Compute Environments use **Managed** mode with Spot instances (with On-Demand fallback) and a `maxvCpus` cap to enforce concurrency limits.

### 2.3 Dependency Graph

```
For each sample S:
  download(S) → align(S)

For each tissue T:
  [align(S) for all S in T] → normalize(T)
```

There is no dependency between samples within a stage (Stages 1 and 2 are embarrassingly parallel per sample). Stage 3 requires all Stage 2 outputs for a given tissue.

---

## 3. Resource Management

### 3.1 Instance Sizing

| Stage | Instance Type | vCPU | RAM | Local Storage | Justification |
|---|---|---|---|---|---|
| Download | c6i.2xlarge | 8 | 16 GB | 200 GB NVMe (d-type) or EBS gp3 | `fasterq-dump` is I/O-bound; needs temp space ~4× compressed SRA size |
| STAR alignment | r6i.8xlarge | 32 | 256 GB | 500 GB EBS gp3 | STAR genome index (GRCh38 + all contigs) requires ~32 GB RAM to load; alignment uses 8–12 threads effectively; 256 GB allows headroom for large BAM sorting buffers |
| STAR index build | r6i.4xlarge | 16 | 128 GB | 100 GB EBS gp3 | One-time job; `--runMode genomeGenerate` peaks at ~100 GB RAM for full GRCh38 |
| DESeq2 | r6i.xlarge | 4 | 32 GB | 50 GB EBS gp3 | Count matrix for 200–400 samples × ~60k genes fits in <8 GB |

### 3.2 STAR Memory Analysis — The Critical Bottleneck

STAR's genome index for GRCh38 (all contigs, with GTF annotations) is approximately **30–32 GB** in RAM. This is the single largest resource constraint in the pipeline.

**Performance implications:**
- Each STAR worker must have ≥32 GB available RAM *before* alignment begins. The index load takes 3–8 minutes from EBS, during which the worker is essentially idle but consuming memory.
- Using `--genomeLoad LoadAndKeep` with shared memory (`/dev/shm`) allows multiple STAR processes on the same instance to share a single index copy. On a 256 GB r6i.8xlarge, this enables processing ~2–3 samples sequentially on one instance without reloading the index.
- **Scaling ceiling**: At 100 concurrent STAR workers × 256 GB each = 25.6 TB of aggregate RAM. This is feasible on AWS but represents ~$400/hour at On-Demand r6i.8xlarge pricing ($3.024/hr × 100 + EBS).

**Recommendation**: Use `--genomeLoad LoadAndKeep` and process 2–3 samples per instance sequentially to amortize the index load time. This reduces effective concurrency requirements by 2–3× for the same throughput.

### 3.3 Storage Provisioning

| Storage Tier | Size | Purpose | Lifecycle |
|---|---|---|---|
| S3 staging bucket | ~50 TB | FASTQ files between Stage 1 and 2 | Delete after Stage 2 completion per sample |
| S3 results bucket | ~500 GB | Gene count files, normalized matrices, logs | Permanent |
| EBS per download worker | 200 GB gp3 | Temp scratch for prefetch + fasterq-dump | Released with instance |
| EBS per STAR worker | 500 GB gp3 | FASTQ input + BAM output + temp | Released with instance |
| S3 index bucket | ~30 GB | Pre-built STAR genome index | Permanent |

**FASTQ expansion factor**: A 2 GB compressed SRA file expands to ~8–12 GB of paired FASTQ. The largest samples (30 GB SRA) can expand to ~120 GB FASTQ. Workers must accommodate worst-case samples.

### 3.4 Spot Instance Strategy

- **Stage 1 (Download)**: 100% Spot. Jobs are idempotent and restartable. Use a diverse instance fleet (c6i, c6a, c5) to reduce interruption rate.
- **Stage 2 (STAR)**: 80% Spot / 20% On-Demand. STAR alignment takes 15–45 min per sample; Spot interruptions require full restart. Use `r6i` family with fallback to `r5`.
- **Stage 3 (DESeq2)**: On-Demand. Only 20 jobs; cost is negligible; avoid risk of delayed completion.

**Expected Spot savings**: ~60–70% discount on compute. For this pipeline, Spot reduces the compute cost from ~$12,000 to ~$4,000–5,000.

---

## 4. STAR Genome Index Distribution

### 4.1 The Problem

The STAR genome index for GRCh38 is ~30 GB on disk. Every alignment worker needs access before it can process any sample. Loading from S3 at alignment start adds 3–5 minutes per worker. For 7,250 samples, this overhead is significant.

### 4.2 Recommended Approach: Pre-baked AMI with Index on Local Volume

1. **Build the index once** using a dedicated r6i.4xlarge instance:
   ```bash
   STAR --runMode genomeGenerate \
        --runThreadN 16 \
        --genomeDir /data/star_index \
        --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
        --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
        --limitGenomeGenerateRAM 120000000000
   ```
2. **Snapshot the EBS volume** containing the index (~30 GB gp3 snapshot).
3. **Attach the snapshot** as a secondary EBS volume to every STAR alignment worker via the AWS Batch Launch Template. The volume is mounted read-only at `/data/star_index`.

**Advantages**: Eliminates S3 download per worker; EBS snapshot restoration is parallelized across AZs; workers can begin alignment within 1–2 minutes of boot.

**Alternative — S3 + instance store**: Copy index from S3 to NVMe instance store at boot. Feasible on i3/d-type instances with fast local storage but adds 3–5 min latency.

### 4.3 Shared Memory Optimization

When processing multiple samples per instance:

```bash
# First sample: load and keep in shared memory
STAR --genomeLoad LoadAndKeep --genomeDir /data/star_index ...
# Subsequent samples: reuse loaded genome
STAR --genomeLoad LoadAndKeep --genomeDir /data/star_index ...
# After last sample: remove from shared memory
STAR --genomeLoad Remove --genomeDir /data/star_index
```

This avoids the 3–8 minute index reload for each sample on the same instance, improving throughput by ~10–20% when batching 2–3 samples per worker.

---

## 5. Data Flow and Intermediate Cleanup

### 5.1 Per-Sample Data Flow

```
prefetch → /scratch/SRRxxxxx.sra         (~2 GB, range 200 MB–30 GB)
fasterq-dump → /scratch/SRRxxxxx_1.fastq
               /scratch/SRRxxxxx_2.fastq  (~8–12 GB total, up to 120 GB)
pigz → /scratch/SRRxxxxx_1.fastq.gz
       /scratch/SRRxxxxx_2.fastq.gz       (~3–4 GB total)
Upload → s3://staging/tissue/SRRxxxxx/    (FASTQ.gz)
Delete local SRA + FASTQ

STAR worker downloads FASTQ from S3 → /scratch/
STAR → /scratch/STAR_SRRxxxxx/ReadsPerGene.out.tab  (~2 MB)
       /scratch/STAR_SRRxxxxx/Log.final.out          (alignment metrics)
Upload counts + logs → s3://results/tissue/SRRxxxxx/
Delete local FASTQ + BAM + temp
Delete s3://staging/tissue/SRRxxxxx/                  (trigger on success)
```

### 5.2 Storage Lifecycle Rules

- **S3 staging bucket**: Set lifecycle rule to expire objects after 7 days as a safety net. Primary cleanup occurs per-sample immediately after successful alignment.
- **S3 results bucket**: Counts and logs are permanent. Apply S3 Intelligent-Tiering after 90 days.
- **EBS volumes**: Terminated with instances by AWS Batch (set `DeleteOnTermination: true`).

### 5.3 Bandwidth and Throughput Analysis

- **NCBI → EC2 download**: SRA data is hosted on AWS in us-east-1. `prefetch` from the same region achieves 200–500 MB/s per instance. At 200 concurrent downloaders, aggregate throughput could reach 40–100 GB/s, but NCBI may throttle to ~50–100 MB/s per connection in practice.
- **S3 transfers**: Intra-region S3 transfers are fast (~5 Gbps per instance). Uploading/downloading FASTQ files is not a bottleneck.
- **Overall download stage**: 17 TB / (200 workers × 50 MB/s effective) ≈ ~14 minutes theoretical minimum. In practice, expect 2–4 hours including conversion and upload.

---

## 6. Error Handling and Resilience

### 6.1 Download Failures

| Failure Mode | Detection | Response |
|---|---|---|
| `prefetch` network timeout | Non-zero exit code | Retry up to 3 times with exponential backoff (AWS Batch `attempts: 3`) |
| SRA file corrupted/missing | `fasterq-dump` error | Log and skip; mark sample as FAILED in DynamoDB tracking table |
| NCBI rate limiting | HTTP 429 / slow transfer | Reduce concurrency; add jitter to retry delays |
| Spot interruption mid-download | Instance termination notice | AWS Batch re-queues automatically |

### 6.2 Alignment Failures

| Failure Mode | Detection | Response |
|---|---|---|
| STAR OOM | Exit code 137 / kernel OOM | Retry on larger instance (r6i.12xlarge, 384 GB); flag sample for manual review |
| Low mapping rate (<30%) | Parse `Log.final.out` → `Uniquely mapped reads %` | Mark sample as LOW_QUALITY; exclude from DESeq2 |
| Non-human sample | Mapping rate <5% | Mark as NON_HUMAN; exclude and log |
| STAR crash / segfault | Non-zero exit code | Retry once; if persistent, mark as FAILED |
| Spot interruption mid-alignment | Termination notice | AWS Batch re-queues; sample restarts from FASTQ (idempotent) |
| Index load failure | STAR error log | Check EBS mount; retry with fresh volume attachment |

### 6.3 Quality Gate Between Stage 2 and Stage 3

After each STAR alignment completes, a lightweight Lambda (or Batch job) parses `Log.final.out` and writes a record to a DynamoDB table:

```json
{
  "sample_id": "SRR13696760",
  "tissue": "liver tissues",
  "status": "PASSED",
  "uniquely_mapped_pct": 85.2,
  "total_reads": 45000000,
  "counts_s3_path": "s3://results/liver_tissues/SRR13696760/ReadsPerGene.out.tab"
}
```

**Quality thresholds**:
- Uniquely mapped reads ≥ 30% → PASSED
- Uniquely mapped reads 10–30% → REVIEW (include if tissue is underrepresented)
- Uniquely mapped reads < 10% → EXCLUDED
- Total reads < 1,000,000 → EXCLUDED (insufficient depth)

Stage 3 queries this table to assemble the sample list per tissue.

### 6.4 Tracking and Observability

- **DynamoDB table**: Per-sample status tracking (QUEUED → DOWNLOADING → DOWNLOADED → ALIGNING → ALIGNED → NORMALIZED / FAILED)
- **CloudWatch Metrics**: Custom metrics for jobs completed, failed, and in-progress per stage
- **CloudWatch Alarms**: Alert if failure rate > 10% in a 1-hour window; alert if no jobs complete in 30 minutes
- **S3 manifest**: Final manifest listing all passed samples per tissue with S3 paths to counts

---

## 7. Quality Filtering

### 7.1 Pre-alignment Filtering (Metadata-Based)

Before submitting samples, query SRA metadata via NCBI E-utilities or BigQuery (SRA metadata on GCP) to filter:
- Organism: Homo sapiens (taxon_id: 9606)
- Platform: ILLUMINA
- Library layout: PAIRED
- Library strategy: RNA-Seq
- File size: 200 MB – 30 GB

Sample ~400 accessions per tissue to account for ~50% loss from quality filtering, targeting 100–200 passing samples per tissue.

### 7.2 Post-alignment Filtering

Applied after STAR alignment:

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | < 30% | Exclude |
| Total input reads | < 1,000,000 | Exclude |
| % reads mapped to multiple loci | > 30% | Flag for review |
| % reads unmapped: too short | > 40% | Flag — may indicate adapter contamination |

### 7.3 Expected Yield

- Input: ~7,250 samples (400 × 20 tissues, minus overlap)
- Post-quality filter: ~3,500–5,000 samples (50–70% pass rate based on typical SRA quality)
- Target: 100–200 per tissue → 2,000–4,000 samples minimum

If a tissue type has fewer than 100 passing samples, expand the initial query to include more accessions and re-run the pipeline for additional samples only.

---

## 8. Detailed Command Specifications

### 8.1 Stage 1: Download and Convert

```bash
# Download SRA file
prefetch --max-size 35G --output-directory /scratch/sra/ $SRA_ACCESSION

# Convert to FASTQ (fasterq-dump is multithreaded, replaces fastq-dump)
fasterq-dump --split-files --threads 8 --temp /scratch/tmp \
    --outdir /scratch/fastq/ /scratch/sra/$SRA_ACCESSION/$SRA_ACCESSION.sra

# Compress FASTQ (pigz for parallel gzip)
pigz -p 8 /scratch/fastq/${SRA_ACCESSION}_1.fastq
pigz -p 8 /scratch/fastq/${SRA_ACCESSION}_2.fastq

# Upload to S3
aws s3 cp /scratch/fastq/${SRA_ACCESSION}_1.fastq.gz s3://staging/$TISSUE/$SRA_ACCESSION/
aws s3 cp /scratch/fastq/${SRA_ACCESSION}_2.fastq.gz s3://staging/$TISSUE/$SRA_ACCESSION/

# Cleanup local
rm -rf /scratch/sra/$SRA_ACCESSION /scratch/fastq/${SRA_ACCESSION}*
```

### 8.2 Stage 2: STAR Alignment

```bash
# Download FASTQ from S3
aws s3 cp s3://staging/$TISSUE/$SRA_ACCESSION/ /scratch/fastq/ --recursive

# Run STAR alignment with gene counting
STAR --runThreadN 12 \
     --genomeDir /data/star_index \
     --readFilesIn /scratch/fastq/${SRA_ACCESSION}_1.fastq.gz \
                   /scratch/fastq/${SRA_ACCESSION}_2.fastq.gz \
     --readFilesCommand zcat \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /scratch/star_out/${SRA_ACCESSION}_ \
     --outTmpDir /scratch/star_tmp/${SRA_ACCESSION} \
     --genomeLoad LoadAndKeep

# Upload results
aws s3 cp /scratch/star_out/${SRA_ACCESSION}_ReadsPerGene.out.tab \
          s3://results/$TISSUE/$SRA_ACCESSION/
aws s3 cp /scratch/star_out/${SRA_ACCESSION}_Log.final.out \
          s3://results/$TISSUE/$SRA_ACCESSION/

# Cleanup: local scratch and S3 staging
rm -rf /scratch/fastq/${SRA_ACCESSION}* /scratch/star_out/${SRA_ACCESSION}*
aws s3 rm s3://staging/$TISSUE/$SRA_ACCESSION/ --recursive
```

Note: The original SLURM script requests 180 GB RAM and 12 threads. The AWS migration preserves thread count and provides 256 GB RAM for headroom.

### 8.3 Stage 3: DESeq2 Normalization

```r
library(DESeq2)

# Read sample manifest for this tissue
samples <- read.csv("tissue_samples.csv")  # sample_id, counts_path, condition
samples <- samples[samples$status == "PASSED", ]

# Build count matrix from STAR ReadsPerGene.out.tab files
count_files <- list.files(pattern = "ReadsPerGene.out.tab", recursive = TRUE)
# Parse column 2 (unstranded) or column 3/4 (stranded) depending on library prep

count_matrix <- do.call(cbind, lapply(count_files, function(f) {
  d <- read.table(f, skip = 4)  # skip STAR header lines
  setNames(d$V2, d$V1)
}))

# DESeq2 normalization (size factor estimation only — no differential expression)
coldata <- data.frame(row.names = samples$sample_id, condition = rep("baseline", nrow(samples)))
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = coldata, design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized <- counts(dds, normalized = TRUE)

write.table(normalized, file = paste0(tissue, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

---

## 9. Performance Analysis and Bottleneck Identification

### 9.1 Time Behavior per Stage

| Stage | Per-Sample Time | Bottleneck | Total Wall Clock (at max concurrency) |
|---|---|---|---|
| Download + convert | 10–40 min (varies with file size) | NCBI network throughput; `fasterq-dump` decompression is CPU-bound | ~3–4 hours at 200 concurrent |
| STAR alignment | 15–45 min (varies with read count) | Index load (3–8 min); alignment CPU-bound on 12 threads | ~6–8 hours at 100 concurrent |
| DESeq2 normalization | 5–15 min per tissue | RAM for count matrix construction | ~15–20 min (20 parallel jobs) |
| **End-to-end** | | | **~10–14 hours** (stages overlap via streaming) |

### 9.2 Identified Bottlenecks

1. **STAR index load time**: Each worker spends 3–8 minutes loading the genome index into RAM before any useful work begins. At 100 workers, this represents 5–13 hours of aggregate wasted compute time (~$15–40 in cost). **Mitigation**: Batch 2–3 samples per worker using `--genomeLoad LoadAndKeep` to amortize load time.

2. **NCBI rate limiting**: NCBI may throttle `prefetch` at high concurrency. At 200 concurrent connections, individual download speeds may drop from ~500 MB/s to 50 MB/s. **Mitigation**: Implement adaptive concurrency — start at 200 workers, reduce if error rate increases. Use SRA data on AWS Open Data where available (s3://sra-pub-run-odp/).

3. **Spot interruptions during STAR**: STAR alignment is the most expensive per-job stage (256 GB RAM × 15–45 min). A Spot interruption wastes the entire job. **Mitigation**: Use capacity-optimized Spot allocation strategy; set the Spot bid at 60% of On-Demand to reduce interruption risk; keep 20% On-Demand capacity as baseline.

4. **Large sample tail**: The size range of 200 MB–30 GB means some samples take 10× longer than others. The pipeline completes when the last sample finishes, so stragglers determine wall-clock time. **Mitigation**: Prioritize large samples early in the queue; monitor for stuck jobs and re-queue after timeout.

5. **S3 staging storage peak**: If all downloads complete before alignments, the staging bucket could hold ~50 TB of uncompressed FASTQ. **Mitigation**: Stream — start alignment as soon as each download completes, limiting peak storage to (concurrent downloads × average FASTQ size) ≈ 200 × 12 GB = 2.4 TB.

6. **EBS volume provisioning latency**: Attaching the STAR index EBS snapshot to each new worker takes 10–30 seconds, but first-read performance on newly restored snapshots is degraded (cold EBS). **Mitigation**: Use EBS Fast Snapshot Restore (FSR) in the target AZ; alternatively, use `dd` to warm the volume before STAR loads the index.

### 9.3 Scalability Ceilings

| Resource | Ceiling | Impact | Mitigation |
|---|---|---|---|
| AWS Batch vCPU limit | Default 10,000 vCPU per account | At 100 r6i.8xlarge (3,200 vCPU), well within limit | Request increase if scaling up |
| EC2 Spot capacity (r6i.8xlarge) | Region-dependent; may lack capacity in single AZ | Alignment jobs delayed | Use multi-AZ fleet; diversify to r6a, r5, r5a |
| S3 request rate | 5,500 PUT/s, 3,500 GET/s per prefix | Not a bottleneck at expected scale | Use hashed prefixes if scaling 10× |
| NCBI SRA throughput | Undefined; practical limit ~10 Gbps aggregate | Download stage elongated | Use AWS Open Data SRA mirror (s3://sra-pub-run-odp/) |
| DynamoDB write throughput | On-demand scales to 40K WCU | Tracking writes at ~100/min — no issue | N/A |

### 9.4 Missing Benchmarks to Collect

Before committing to full-scale execution, these benchmarks must be measured during pilot testing:

1. **STAR index load time from EBS snapshot** (cold vs. warm) — determines whether FSR is needed
2. **`fasterq-dump` throughput** on c6i.2xlarge vs. c6i.4xlarge — determines if download workers are CPU- or I/O-bound
3. **NCBI rate limit threshold** — empirically determine how many concurrent `prefetch` connections are sustainable
4. **Spot interruption rate** for r6i.8xlarge in us-east-1 — determines On-Demand reserve ratio
5. **STAR wall-clock time** for samples at 10th, 50th, and 90th percentile of file size — calibrates timeout settings
6. **FASTQ expansion ratio** for representative samples — validates storage sizing

---

## 10. Cost Estimation

### 10.1 Compute Costs

| Stage | Instance | Count × Hours | On-Demand $/hr | Spot $/hr (est.) | Total |
|---|---|---|---|---|---|
| Index build | r6i.4xlarge | 1 × 1 hr | $1.008 | — | $1 |
| Download | c6i.2xlarge | 200 × 4 hrs | $0.34 | $0.10 | $80 |
| STAR alignment | r6i.8xlarge | 100 × 8 hrs (with batching) | $2.016 | $0.60 | $480 |
| DESeq2 | r6i.xlarge | 20 × 0.25 hrs | $0.252 | — | $2 |
| **Compute subtotal** | | | | | **~$563** |

### 10.2 Storage Costs

| Storage | Size | Duration | Monthly Rate | Cost |
|---|---|---|---|---|
| S3 staging (FASTQ) | ~2.4 TB peak | 1 day | $0.023/GB | $2 |
| S3 results (counts + logs) | ~500 GB | Permanent | $0.023/GB | $12/mo |
| EBS gp3 (workers) | Included in compute | — | — | Included |
| EBS snapshots (STAR index) | 30 GB | 1 month | $0.05/GB | $2 |
| **Storage subtotal** | | | | **~$16** |

### 10.3 Other Costs

| Service | Estimated Cost |
|---|---|
| Step Functions (state transitions) | ~$5 (7,250 × ~10 transitions × $0.000025) |
| DynamoDB (tracking table) | ~$5 (on-demand, ~100K writes) |
| Data transfer (all in us-east-1) | $0 (same-region) |
| CloudWatch Logs | ~$10 |
| **Other subtotal** | **~$20** |

### 10.4 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (Spot pricing) | ~$563 |
| Storage | ~$16 |
| Other services | ~$20 |
| **Grand total** | **~$600** |

**Contingency (30% buffer for retries, Spot interruptions, oversized samples)**: **~$780**

**Cost per sample**: ~$0.08–0.11

---

## 11. Testing Approach

### 11.1 Phase 1: Unit Testing (1–2 days)

**Scope**: 5 samples from a single tissue (e.g., "liver tissues")

**Goals**:
- Validate Docker container images for each stage (SRA Toolkit, STAR, DESeq2)
- Confirm STAR genome index builds correctly and loads from EBS snapshot
- Verify end-to-end data flow: SRA → FASTQ → counts → normalized matrix
- Measure per-sample timing for each stage
- Validate quality gate logic (parse `Log.final.out`, write to DynamoDB)

**Success criteria**: All 5 samples complete; normalized count matrix produced; logs captured in S3.

### 11.2 Phase 2: Integration Testing (2–3 days)

**Scope**: 50 samples across 3 tissues (~15–17 per tissue)

**Goals**:
- Test AWS Batch job queue behavior with concurrent submissions
- Validate Step Functions state machine (fan-out, per-sample gate, tissue barrier)
- Test error handling: deliberately include 2–3 known-bad accessions to verify failure handling
- Measure NCBI download performance at moderate concurrency (~20 workers)
- Test Spot interruption recovery (manually terminate a worker during alignment)
- Benchmark STAR `--genomeLoad LoadAndKeep` with multi-sample batching
- Collect the missing benchmarks listed in §9.4

**Success criteria**: ≥90% of valid samples complete successfully; failed samples correctly marked; 3 normalized matrices produced.

### 11.3 Phase 3: Scale Testing (1–2 days)

**Scope**: 400 samples across 5 tissues (~80 per tissue)

**Goals**:
- Test at target concurrency levels (200 download, 100 alignment workers)
- Identify NCBI rate-limiting behavior
- Verify S3 staging cleanup is working (no storage leak)
- Measure end-to-end wall-clock time and extrapolate to full dataset
- Validate CloudWatch alarms trigger on simulated failures
- Confirm cost tracking aligns with estimates

**Success criteria**: End-to-end completes in <4 hours; costs within 20% of per-sample estimate; no storage leaks.

### 11.4 Phase 4: Full Production Run

**Scope**: All ~7,250 samples across 20 tissues

**Prerequisites**: All Phase 1–3 criteria met; cost estimate validated; monitoring dashboard operational.

**Execution plan**:
- Submit all tissues in parallel
- Monitor dashboard for failure rate, completion rate, and cost
- Manual checkpoint at 25%, 50%, 75% completion — review failure rate and cost trajectory
- Expected duration: 10–14 hours wall clock

---

## 12. Infrastructure Setup — Pre-Flight Checklist

### 12.1 One-Time Setup

1. **Docker images**: Build and push to ECR:
   - `sra-toolkit:3.0.0` — contains `prefetch`, `fasterq-dump`, `pigz`, AWS CLI
   - `star-aligner:2.7.11b` — contains STAR, AWS CLI
   - `deseq2:latest` — contains R 4.3+, DESeq2, dependencies

2. **STAR genome index**: Build on r6i.4xlarge, snapshot EBS volume, enable FSR in target AZ(s).

3. **AWS Batch resources**:
   - Compute environment: `download-env` (c6i fleet, Spot, maxvCpus=1600)
   - Compute environment: `star-env` (r6i fleet, Spot+OD, maxvCpus=3200)
   - Compute environment: `deseq2-env` (r6i.xlarge, On-Demand, maxvCpus=80)
   - Job queues: one per stage
   - Job definitions: one per stage, referencing ECR images
   - Launch template: attaches STAR index EBS snapshot to `star-env` instances

4. **S3 buckets**: `atlas-staging` (lifecycle: 7-day expiry), `atlas-results`

5. **DynamoDB table**: `atlas-sample-tracking` (partition key: `sample_id`, sort key: `stage`)

6. **Step Functions state machine**: Deploy workflow definition

7. **IAM roles**: Batch execution role, Step Functions role, Lambda role (if used for quality gate)

### 12.2 Sample Manifest Preparation

Generate a JSON manifest of all target samples:

```json
{
  "tissues": [
    {
      "name": "liver tissues",
      "samples": ["SRR13696760", "SRR13696761", ...]
    },
    ...
  ]
}
```

Upload to S3 for Step Functions to consume as the Map state input.

---

## 13. Capacity Planning Summary

| Metric | Value |
|---|---|
| Total samples | ~7,250 |
| Samples after quality filter | ~3,500–5,000 |
| Total compressed input | ~17 TB |
| Peak staging storage | ~2.4 TB (with streaming) |
| Total compute hours | ~1,200 hours (across all stages) |
| End-to-end wall clock | ~10–14 hours |
| Peak concurrent instances | ~300 (200 download + 100 STAR) |
| Peak aggregate RAM | ~25.6 TB (100 × 256 GB) |
| Estimated cost | ~$600–780 |
| Output size | ~500 GB (counts + matrices + logs) |

---

## 14. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| NCBI throttles downloads aggressively | Medium | Medium — extends wall clock by hours | Use AWS Open Data SRA mirror; reduce concurrency |
| Spot capacity insufficient for r6i.8xlarge | Low-Medium | Medium — delays alignment | Multi-instance-type fleet; On-Demand fallback |
| >50% samples fail quality filter | Low | High — insufficient coverage per tissue | Expand initial sample queries; relax thresholds |
| STAR index EBS snapshot cold-read penalty | Medium | Low — adds 5 min per worker | Enable FSR; warm volumes at boot |
| AWS account service limits hit | Low | High — jobs fail to launch | Request limit increases before production run |
| Cost overrun due to large-sample tail | Medium | Low — bounded by 30% contingency | Monitor cost in real-time; set Batch job timeouts |
