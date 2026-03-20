# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### 1. Architecture Overview

The pipeline uses **AWS Batch** as the orchestration layer, **Amazon S3** for persistent storage, and **Amazon ECR** for container images. All resources are deployed in **us-east-1** to co-locate with the NCBI SRA data hosted there, minimizing data transfer latency and egress costs.

```
┌─────────────────────────────────────────────────────────────────────┐
│                        AWS Batch (us-east-1)                        │
│                                                                     │
│  ┌──────────────┐    ┌──────────────┐    ┌───────────────────────┐  │
│  │  Job Queue 1 │    │  Job Queue 2 │    │    Job Queue 3        │  │
│  │  Download +   │    │    STAR      │    │    DESeq2             │  │
│  │  FASTQ Conv.  │───▶│  Alignment   │───▶│    Normalization      │  │
│  │              │    │              │    │    (per tissue)        │  │
│  └──────┬───────┘    └──────┬───────┘    └───────────┬───────────┘  │
│         │                   │                        │              │
│  ┌──────▼───────┐    ┌──────▼───────┐    ┌───────────▼───────────┐  │
│  │ CE: c5.xlarge │    │CE: r5.4xlarge│    │  CE: r5.2xlarge       │  │
│  │ Spot Fleet    │    │ Spot Fleet   │    │  On-Demand            │  │
│  └──────┬───────┘    └──────┬───────┘    └───────────┬───────────┘  │
└─────────┼───────────────────┼────────────────────────┼──────────────┘
          │                   │                        │
          ▼                   ▼                        ▼
┌─────────────────────────────────────────────────────────────────────┐
│                         Amazon S3 Bucket                            │
│  s3://transcriptomics-atlas-pipeline/                               │
│  ├── fastq/{tissue}/{SRR_ID}/           (intermediate)              │
│  ├── star-counts/{tissue}/{SRR_ID}/     (intermediate)              │
│  ├── logs/{tissue}/{SRR_ID}/            (permanent)                 │
│  ├── star-index/                        (permanent)                 │
│  ├── reference/                         (permanent)                 │
│  └── results/{tissue}/                  (permanent — final output)  │
└─────────────────────────────────────────────────────────────────────┘
```

**Three compute environments** map to the three pipeline stages, each with distinct resource profiles. A **Step Functions state machine** (or a lightweight Python orchestrator on a t3.small instance) manages the end-to-end workflow, submitting AWS Batch jobs with dependency chains.

---

### 2. Pipeline Stages — Detailed Design

#### 2.1 Stage 0: Preparation (One-Time Setup)

**STAR genome index build:**
- Instance: single `r5.4xlarge` (16 vCPU, 128 GB RAM)
- Command (derived from existing `star_index.slurm`):
  ```bash
  STAR --runThreadN 14 \
       --runMode genomeGenerate \
       --genomeDir /data/star-index \
       --genomeFastaFiles /data/reference/Homo_sapiens.GRCh38.dna.toplevel.fa \
       --sjdbGTFfile /data/reference/Homo_sapiens.GRCh38.109.gtf \
       --limitGenomeGenerateRAM 120000000000
  ```
- Duration: ~1–2 hours
- Output: ~32 GB genome index uploaded to `s3://transcriptomics-atlas-pipeline/star-index/`

**Container images (ECR):**
- `sra-tools`: Based on `ncbi/sra-tools:3.0.0`, includes `prefetch` and `fasterq-dump`
- `star-aligner`: Based on official STAR 2.7.11b image, includes samtools
- `deseq2-norm`: R 4.3 image with DESeq2, tximport, dplyr, readr

**Sample manifest generation:**
- Query NCBI SRA using Entrez API or BigQuery (SRA metadata on GCP) to identify candidate SRR accessions for each of the 20 tissues
- Filter: organism=human, platform=ILLUMINA, library_layout=PAIRED, file_size between 200 MB and 30 GB
- Target: ~400 candidates per tissue (8,000 total), expecting ~50% to pass quality filtering, yielding 100–200 per tissue
- Output: `manifest.tsv` with columns: `SRR_ID, tissue, estimated_size_gb`

#### 2.2 Stage 1: Download and FASTQ Conversion

**Per-sample job:**
```bash
# 1. Download SRA file
prefetch --max-size 35G --output-directory /scratch ${SRR_ID}

# 2. Convert to paired-end FASTQ
fasterq-dump --split-files --threads 4 --temp /scratch/tmp \
    /scratch/${SRR_ID}/${SRR_ID}.sra \
    --outdir /scratch/fastq

# 3. Compress FASTQ files
pigz -p 4 /scratch/fastq/${SRR_ID}_1.fastq
pigz -p 4 /scratch/fastq/${SRR_ID}_2.fastq

# 4. Upload to S3
aws s3 cp /scratch/fastq/${SRR_ID}_1.fastq.gz \
    s3://transcriptomics-atlas-pipeline/fastq/${TISSUE}/${SRR_ID}/
aws s3 cp /scratch/fastq/${SRR_ID}_2.fastq.gz \
    s3://transcriptomics-atlas-pipeline/fastq/${TISSUE}/${SRR_ID}/

# 5. Validate (non-zero file size, expected paired files exist)
```

**Compute environment:**
- Instance type: `c5.xlarge` (4 vCPU, 8 GB RAM) — download is network-bound, conversion is I/O-bound
- Storage: 100 GB gp3 EBS per worker (accommodates uncompressed FASTQ for largest files ~30 GB compressed expands to ~90 GB)
- Spot instances with 80% discount target
- Concurrency: up to 200 parallel download jobs (rate-limited to avoid NCBI throttling)

**Duration estimate per sample:**
- Download: 3–15 min (average ~8 min, depends on file size; SRA is local to us-east-1)
- fasterq-dump: 5–20 min (average ~10 min)
- Compression + upload: 3–10 min
- **Total: ~20–45 min per sample, average ~30 min**

**Error handling:**
- `prefetch` failures: retry up to 3 times with exponential backoff (30s, 120s, 480s); NCBI may throttle
- `fasterq-dump` failures: retry once; if persistent, mark sample as FAILED in DynamoDB tracker
- Spot interruption: AWS Batch automatically re-queues the job on a new instance

#### 2.3 Stage 2: STAR Alignment

**Per-sample job:**
```bash
# 1. Download STAR index from S3 to local NVMe (one-time per instance, cached)
aws s3 sync s3://transcriptomics-atlas-pipeline/star-index/ /data/star-index/

# 2. Download FASTQ files from S3
aws s3 cp s3://transcriptomics-atlas-pipeline/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz /scratch/
aws s3 cp s3://transcriptomics-atlas-pipeline/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_2.fastq.gz /scratch/

# 3. Run STAR alignment with gene counting
STAR --genomeDir /data/star-index \
     --readFilesIn /scratch/${SRR_ID}_1.fastq.gz /scratch/${SRR_ID}_2.fastq.gz \
     --readFilesCommand zcat \
     --runThreadN 12 \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /scratch/STAR_${SRR_ID}_ \
     --outTmpDir /scratch/tmp_${SRR_ID}

# 4. Extract mapping rate and validate
MAPPING_RATE=$(grep "Uniquely mapped reads %" \
    /scratch/STAR_${SRR_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')

# 5. Upload gene counts + logs to S3
aws s3 cp /scratch/STAR_${SRR_ID}_ReadsPerGene.out.tab \
    s3://transcriptomics-atlas-pipeline/star-counts/${TISSUE}/${SRR_ID}/
aws s3 cp /scratch/STAR_${SRR_ID}_Log.final.out \
    s3://transcriptomics-atlas-pipeline/logs/${TISSUE}/${SRR_ID}/

# 6. Quality gate: flag low-quality samples
if (( $(echo "$MAPPING_RATE < 50" | bc -l) )); then
    echo "LOW_QUALITY" > /scratch/qc_flag.txt
    aws s3 cp /scratch/qc_flag.txt \
        s3://transcriptomics-atlas-pipeline/logs/${TISSUE}/${SRR_ID}/
fi
```

**Compute environment:**
- Instance type: `r5.4xlarge` (16 vCPU, 128 GB RAM) — STAR requires ~32 GB for the genome index in RAM; remaining memory for sorting
- Storage: 200 GB gp3 EBS (BAM intermediate can be large)
- Spot instances (r5 family has good spot availability)
- Concurrency: up to 50 parallel alignment jobs (limited by Spot vCPU quota; request quota increase to 800 vCPUs = 50 × 16)

**Duration estimate per sample:**
- Index download from S3: ~5 min first time, cached for subsequent jobs on same instance
- FASTQ download: 1–5 min
- STAR alignment: 10–40 min (average ~20 min for typical RNA-seq, 20–80M read pairs)
- Upload results: <1 min (gene counts file is small, ~2 MB)
- **Total: ~20–50 min per sample, average ~30 min**

**Error handling:**
- STAR out-of-memory: extremely unlikely with 128 GB, but if triggered, retry on `r5.8xlarge`
- STAR segfault or non-zero exit: retry once; if persistent, mark FAILED
- Mapping rate < 50%: flag as `LOW_QUALITY` — do not delete, but exclude from normalization
- Mapping rate < 10%: likely non-human data; flag as `NON_HUMAN_SUSPECT`

#### 2.4 Stage 3: DESeq2 Normalization

**Per-tissue job (20 jobs total):**
```r
library(DESeq2)

# Read all gene count files for this tissue
tissue <- commandArgs(trailingOnly=TRUE)[1]
count_dir <- paste0("/data/star-counts/", tissue, "/")

# List all samples that passed QC
samples <- read.csv(paste0("/data/qc-passed/", tissue, "_samples.csv"))

# Build count matrix from STAR ReadsPerGene.out.tab files
# Column 2 = unstranded counts (or column 3/4 depending on library prep)
count_matrix <- do.call(cbind, lapply(samples$SRR_ID, function(srr) {
  f <- file.path(count_dir, srr, paste0("STAR_", srr, "_ReadsPerGene.out.tab"))
  d <- read.delim(f, header=FALSE, skip=4)
  setNames(d$V2, d$V1)
}))
colnames(count_matrix) <- samples$SRR_ID

# DESeq2 size factor normalization
col_data <- data.frame(row.names=samples$SRR_ID, tissue=rep(tissue, nrow(samples)))
dds <- DESeqDataSetFromMatrix(countData=count_matrix, colData=col_data, design=~1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized=TRUE)

# Export
write.table(normalized_counts,
            file=paste0("/data/results/", tissue, "_normalized_counts.tsv"),
            sep="\t", quote=FALSE, col.names=NA)
```

**Compute environment:**
- Instance type: `r5.2xlarge` (8 vCPU, 64 GB RAM) — DESeq2 with 200 samples × ~60K genes needs ~8–16 GB
- On-Demand instances (only 20 jobs, short-lived, cost is negligible)
- Duration: 5–15 min per tissue

**Error handling:**
- If fewer than 50 samples pass QC for a tissue: emit warning but still produce matrix
- If fewer than 20 samples pass QC: flag tissue as `INSUFFICIENT_DATA`, do not normalize

---

### 3. Pipeline Orchestration

#### 3.1 AWS Step Functions State Machine

```
StartExecution
  │
  ├── Parallel: For each tissue (20 branches)
  │     │
  │     ├── Map: For each sample in tissue (up to 400)
  │     │     │
  │     │     ├── Submit Download Job (AWS Batch)
  │     │     │     └── Wait for completion
  │     │     │
  │     │     ├── Submit STAR Job (AWS Batch, depends on Download)
  │     │     │     └── Wait for completion
  │     │     │
  │     │     └── Record result in DynamoDB
  │     │
  │     ├── QC Aggregation Lambda
  │     │     └── Filter samples with mapping rate >= 50%
  │     │         Check tissue has >= 50 passing samples
  │     │
  │     └── Submit DESeq2 Job (AWS Batch, depends on all STAR jobs)
  │           └── Wait for completion
  │
  └── Final Aggregation Lambda
        └── Generate summary report
```

**Key design decisions:**
- Step Functions' **Distributed Map** handles up to 10,000 parallel iterations — sufficient for 7,250+ samples
- Each sample flows through Download → STAR as a dependency chain via `dependsOn` in AWS Batch
- DESeq2 jobs trigger only after all STAR jobs for a tissue complete
- **DynamoDB tracking table**: records per-sample status (`PENDING`, `DOWNLOADING`, `DOWNLOADED`, `ALIGNING`, `ALIGNED`, `QC_PASSED`, `QC_FAILED`, `FAILED`)

#### 3.2 Concurrency and Rate Limiting

| Stage | Max Concurrent Jobs | Limiting Factor |
|-------|-------------------|-----------------|
| Download | 200 | NCBI throttling (~200 concurrent connections tolerated) |
| STAR | 50 | Spot vCPU quota (800 vCPU = 50 × 16 vCPU) |
| DESeq2 | 20 | Only 20 tissue types |

AWS Batch job queues have configurable `maxvCpus` ceilings on their compute environments, enforcing these limits.

---

### 4. STAR Genome Index Distribution Strategy

The STAR genome index (~32 GB) must be available in RAM on every alignment worker. Three strategies, ranked by effectiveness:

**Selected approach: S3 download with instance-level caching**
1. Index stored in S3 Standard (`s3://transcriptomics-atlas-pipeline/star-index/`)
2. Each STAR worker downloads index to local NVMe/EBS on first job (~5 min at ~1 Gbps)
3. AWS Batch multi-node: if the same EC2 instance runs multiple sequential STAR jobs, the index persists on local disk
4. Worker entrypoint script checks `/data/star-index/SA` existence before downloading

**Alternative considered but rejected:**
- **Amazon FSx for Lustre** backed by S3: provides POSIX mount with lazy loading. More elegant but adds ~$0.14/GB-month cost (~$4.50/GB-month for scratch) and operational complexity. Worth considering if index needs to be shared across a persistent cluster rather than ephemeral Batch workers.
- **Custom AMI with baked-in index**: eliminates download time but makes updates harder and increases AMI size to ~40 GB (slow AMI launch).

**Performance note:** With the S3 download approach, the first job on each EC2 instance pays a 5-minute tax. If AWS Batch re-uses instances (likely with managed compute environments), subsequent jobs are instant. For 50 concurrent workers, worst case is 50 × 5 min = 250 instance-minutes overhead total — negligible (~$4 at r5.4xlarge rates).

---

### 5. Data Flow and Storage Lifecycle

#### 5.1 Storage Tiers

| Data | Location | Lifecycle | Size |
|------|----------|-----------|------|
| SRA files (downloaded) | Worker local EBS | Deleted after FASTQ conversion | Transient |
| FASTQ files | S3 Standard | Deleted after STAR completion confirmed | ~50 TB uncompressed → ~17 TB gzipped |
| STAR BAM output | Worker local EBS | Not uploaded (only counts needed) | Transient |
| Gene count files | S3 Standard | Retained until normalization complete | ~15 GB total |
| STAR logs | S3 Standard-IA | Retained permanently | ~500 MB total |
| Normalized matrices | S3 Standard | Retained permanently | ~2 GB total |
| STAR genome index | S3 Standard | Retained permanently | ~32 GB |

#### 5.2 Intermediate Cleanup

- **FASTQ cleanup**: A Lambda function triggered by successful STAR job completion deletes the FASTQ files for that sample from S3
- **S3 Lifecycle policy**: As a safety net, set a 7-day expiration on the `fastq/` prefix
- **Peak S3 usage**: With 200 concurrent downloads and 50 concurrent alignments, at most ~250 samples have FASTQ in S3 simultaneously: 250 × 4 GB avg = ~1 TB peak intermediate storage

#### 5.3 Data Flow Diagram

```
NCBI SRA (us-east-1)
    │ prefetch
    ▼
Worker EBS (/scratch)  ──fasterq-dump──▶  Worker EBS (/scratch/fastq/)
    │                                           │ pigz + aws s3 cp
    │ (SRA file deleted)                        ▼
    │                                    S3: fastq/{tissue}/{SRR}/
    │                                           │ aws s3 cp to STAR worker
    │                                           ▼
    │                                    STAR Worker EBS (/scratch/)
    │                                           │ STAR --quantMode GeneCounts
    │                                           ▼
    │                                    Worker EBS: ReadsPerGene.out.tab
    │                                           │ aws s3 cp
    │                                           ▼
    │                                    S3: star-counts/{tissue}/{SRR}/
    │                                           │
    │                        (FASTQ deleted from S3 after confirmation)
    │                                           │
    │                                    DESeq2 Worker downloads all counts
    │                                           │
    │                                           ▼
    │                                    S3: results/{tissue}/_normalized_counts.tsv
```

---

### 6. Resource Management

#### 6.1 Instance Sizing Rationale

| Stage | Instance | vCPU | RAM | Storage | Justification |
|-------|----------|------|-----|---------|---------------|
| Download | c5.xlarge | 4 | 8 GB | 100 GB gp3 | Network-bound; 4 cores for pigz compression |
| STAR | r5.4xlarge | 16 | 128 GB | 200 GB gp3 | STAR index ~32 GB RAM + BAM sorting needs ~50 GB; 12 threads for alignment, 16 vCPU provides headroom |
| DESeq2 | r5.2xlarge | 8 | 64 GB | 50 GB gp3 | DESeq2 count matrix for 200 samples × 60K genes in memory |
| Index build | r5.4xlarge | 16 | 128 GB | 100 GB gp3 | One-time; same as STAR |

**Why 128 GB for STAR (vs. 180 GB in original SLURM script):**
The original HPC script requested 180 GB, but this included headroom for shared-node scheduling. STAR's human genome index requires ~32 GB resident RAM. With `--outSAMtype BAM SortedByCoordinate`, STAR uses additional memory for BAM sorting (configurable via `--limitBAMsortRAM`). Setting `--limitBAMsortRAM 50000000000` (50 GB) keeps total usage under 100 GB. The 128 GB instance provides a safe margin. If BAM output is not needed (only gene counts), `--outSAMtype None` reduces memory to ~40 GB total, allowing `r5.2xlarge` (64 GB) — **a significant cost saving** worth benchmarking.

#### 6.2 Spot Instance Strategy

- **Download workers**: `c5.xlarge` Spot with fallback to `c5a.xlarge`, `m5.xlarge`. Interruption rate typically <5% for c5 family.
- **STAR workers**: `r5.4xlarge` Spot with fallback to `r5a.4xlarge`, `r5b.4xlarge`, `r6i.4xlarge`. Memory-optimized instances have moderate Spot availability.
- **Spot interruption handling**: AWS Batch automatically retries interrupted jobs. STAR alignment is idempotent — restarting from scratch is acceptable given the 20–40 min runtime.
- **Spot savings**: Target 60–70% discount vs. On-Demand.

#### 6.3 EBS Provisioning

- Download workers: 100 GB gp3 (3,000 IOPS baseline sufficient for sequential I/O)
- STAR workers: 200 GB gp3 with 6,000 provisioned IOPS (STAR performs heavy random I/O during alignment)
- Both use the AWS Batch launch template to attach EBS volumes

---

### 7. Quality Filtering

#### 7.1 Multi-Level Quality Gates

| Check | Stage | Threshold | Action |
|-------|-------|-----------|--------|
| File size validation | Download | FASTQ pair < 100 MB total | Flag `SUSPECT_LOW_INPUT`, proceed |
| Download integrity | Download | Non-zero exit from fasterq-dump | Retry 3×, then FAIL |
| STAR exit code | Alignment | Non-zero | Retry 1×, then FAIL |
| Uniquely mapped reads % | Alignment | < 50% | Exclude from normalization |
| Uniquely mapped reads % | Alignment | < 10% | Flag `NON_HUMAN_SUSPECT` |
| Total reads mapped | Alignment | < 1 million | Exclude from normalization |
| Gene detection count | Post-alignment | < 10,000 genes detected (count > 0) | Exclude from normalization |
| Per-tissue sample count | Pre-normalization | < 20 passing samples | Flag `INSUFFICIENT_DATA` |

#### 7.2 QC Aggregation

After all STAR jobs for a tissue complete, a Lambda function:
1. Reads `Log.final.out` files from S3 for all samples in the tissue
2. Applies the thresholds above
3. Writes a `{tissue}_qc_passed_samples.csv` to S3
4. Records counts in DynamoDB: total, passed, failed, non-human suspect
5. If `passed < 50`: triggers an alert via SNS; optionally re-queries SRA for additional candidate samples

---

### 8. Error Handling and Resilience

| Failure Mode | Detection | Recovery |
|--------------|-----------|----------|
| NCBI download throttling | HTTP 429 / timeout from prefetch | Exponential backoff: 30s, 2min, 8min; max 3 retries |
| Corrupt SRA file | fasterq-dump non-zero exit | Re-download with `--force` flag; retry up to 3× |
| Spot instance termination | AWS Batch automatic detection | Auto-requeue on new instance |
| STAR OOM kill | Exit code 137 / dmesg | Retry on r5.8xlarge (256 GB) via job definition override |
| STAR alignment failure | Non-zero exit code | Retry once; if persistent, mark FAILED, log reason |
| S3 upload failure | aws CLI non-zero exit | Retry with `aws s3 cp --retry-mode adaptive` |
| Step Functions timeout | State machine timeout | 48-hour overall timeout; individual job timeouts: Download 2h, STAR 3h |
| DynamoDB throttling | SDK exceptions | Use on-demand capacity mode (auto-scales) |

**Dead letter queue**: Failed jobs after all retries are sent to an SQS dead letter queue for manual inspection.

**Alerting**: CloudWatch alarms on:
- Batch job failure rate > 10% in 1-hour window
- DynamoDB `FAILED` count > 100 for any tissue
- S3 `fastq/` prefix size > 5 TB (indicates cleanup not running)

---

### 9. Cost Estimation

#### 9.1 Compute Costs

| Stage | Instance | Count | Avg Duration | Spot Price/hr | Total Hours | Cost |
|-------|----------|-------|-------------|---------------|-------------|------|
| Index Build | r5.4xlarge | 1 | 2 hr | $1.008 (OD) | 2 | $2 |
| Download | c5.xlarge Spot | 7,250 jobs | 0.5 hr | $0.051 | 3,625 | $185 |
| STAR | r5.4xlarge Spot | 7,250 jobs | 0.5 hr | $0.302 | 3,625 | $1,095 |
| DESeq2 | r5.2xlarge OD | 20 jobs | 0.25 hr | $0.504 | 5 | $3 |
| Orchestrator | t3.small | 1 | 120 hr | $0.021 | 120 | $3 |
| **Compute Total** | | | | | | **$1,288** |

*Spot prices assume ~70% discount on On-Demand. Actual Spot prices fluctuate.*

#### 9.2 Storage Costs

| Resource | Size | Duration | Unit Cost | Cost |
|----------|------|----------|-----------|------|
| S3: FASTQ intermediates (peak ~1 TB) | 1 TB | ~5 days | $0.023/GB-month | $4 |
| S3: Gene counts | 15 GB | 1 month | $0.023/GB-month | $0.35 |
| S3: STAR index | 32 GB | 1 month | $0.023/GB-month | $0.74 |
| S3: Final results | 2 GB | Ongoing | $0.023/GB-month | $0.05 |
| EBS: Download workers (100 GB × 200 peak) | 20 TB | ~5 days | $0.08/GB-month | $267 |
| EBS: STAR workers (200 GB × 50 peak) | 10 TB | ~5 days | $0.08/GB-month | $133 |
| **Storage Total** | | | | **~$405** |

#### 9.3 Other Costs

| Resource | Estimated Cost |
|----------|---------------|
| Step Functions (state transitions) | ~$5 |
| DynamoDB (on-demand, ~100K writes) | ~$1 |
| Lambda invocations | ~$1 |
| CloudWatch Logs | ~$10 |
| Data transfer (all within us-east-1) | $0 |
| **Other Total** | **~$17** |

#### 9.4 Total Estimated Cost

| Category | Cost |
|----------|------|
| Compute | $1,288 |
| Storage | $405 |
| Other | $17 |
| **Grand Total** | **~$1,710** |
| **With 30% contingency** | **~$2,225** |

**Cost optimization levers:**
- If BAM output is skipped (`--outSAMtype None`), STAR can run on `r5.2xlarge` (64 GB, $0.151/hr Spot) — reduces STAR compute to ~$548, saving ~$547
- Using Graviton instances (r6g/c6g) provides ~20% better price-performance
- S3 Intelligent-Tiering for logs saves on long-term storage

---

### 10. Performance Analysis and Bottleneck Identification

#### 10.1 Throughput Model

**End-to-end wall-clock time** (at stated concurrency):

| Stage | Total Samples | Concurrency | Avg Time/Sample | Wall-Clock Time |
|-------|--------------|-------------|-----------------|-----------------|
| Download | 7,250 | 200 | 30 min | 7,250/200 × 0.5h = **18 hours** |
| STAR | 7,250 | 50 | 30 min | 7,250/50 × 0.5h = **72.5 hours** |
| DESeq2 | 20 | 20 | 15 min | **0.25 hours** |

**STAR alignment is the critical path** at ~72.5 hours (~3 days). Total pipeline wall-clock time with pipeline overlap (downloads feed into STAR as they complete): approximately **75–80 hours (3.1–3.3 days)**.

#### 10.2 Bottleneck Analysis

| Bottleneck | Severity | Impact | Mitigation |
|------------|----------|--------|------------|
| **STAR concurrency limited by Spot vCPU quota** | **HIGH** | 50 concurrent workers → 72.5h wall-clock for alignment stage | Request vCPU quota increase to 1,600 (100 workers) → 36h. Or use `--outSAMtype None` to enable r5.2xlarge → 100 workers within same quota → 36h |
| **STAR index download per instance** | MEDIUM | 5 min overhead per new EC2 instance | Minimal if instances are reused. Pre-warm compute environment before submitting jobs |
| **NCBI download throttling** | MEDIUM | Could reduce effective concurrency below 200 | Start with 100 concurrent, ramp up; use `prefetch` with `--max-size` to avoid wasting bandwidth on unexpectedly large files |
| **EBS provisioning delays** | LOW | New EBS volumes take seconds, but at 200+ concurrent instances, API rate limits may apply | Use launch templates with pre-specified EBS; consider instance store (NVMe) on c5d/r5d instances |
| **S3 PUT throughput for FASTQ** | LOW | 200 concurrent uploads of multi-GB files | S3 scales automatically; use multipart uploads for files > 1 GB |

#### 10.3 Scalability Ceilings

1. **AWS Batch vCPU quota (default: 256)**: Must request increase to 800+ for STAR workers. Lead time: minutes to hours for first increase, may take longer for large increases.
2. **EC2 Spot capacity**: r5.4xlarge availability in us-east-1 can fluctuate. Mitigate with multi-AZ compute environment and fallback to r5a/r6i family.
3. **NCBI SRA bandwidth**: Anecdotally throttled above ~200 concurrent connections. No published SLA. If running from within AWS us-east-1, access is fast (same-region to S3-hosted SRA data).
4. **Step Functions Map state**: Supports up to 10,000 concurrent iterations — sufficient.
5. **S3 request rate**: 5,500 GET/PUT per second per prefix — no issue at this scale.

#### 10.4 Missing Benchmarks

The following values are assumed and should be validated during the testing phase:

| Parameter | Assumed Value | Impact if Wrong | How to Validate |
|-----------|--------------|-----------------|-----------------|
| STAR alignment time per sample | 20 min avg | ±50% affects wall-clock and cost | Run 50-sample benchmark across size range |
| STAR RAM usage with `--outSAMtype None` | <40 GB | Determines if r5.2xlarge is viable | Run 10 samples on r5.2xlarge, monitor RSS |
| fasterq-dump throughput | 10 min avg | Minor cost impact (cheap instances) | Observe in pilot run |
| NCBI max concurrent downloads | 200 | Directly affects download stage duration | Ramp test: 50→100→200 |
| Spot interruption rate for r5.4xlarge | <5% | High rate wastes partial compute | Monitor during pilot |
| Mapping rate distribution | ~70% pass rate at 50% threshold | Determines if 400 candidates/tissue suffices | Analyze pilot run QC metrics |

#### 10.5 Peak Load Behavior

At peak (all downloads completed, STAR queue fully saturated):
- **50 × r5.4xlarge** = 800 vCPU, 6.4 TB RAM, 10 TB EBS
- **Network**: 50 instances × 10 Gbps = 500 Gbps aggregate (S3 transfers)
- **S3 operations**: ~100 PUT + 100 GET per minute (well within limits)
- **Cost burn rate**: 50 × $0.302/hr = **$15.10/hr**

If Spot capacity is insufficient, On-Demand fallback raises burn rate to 50 × $1.008/hr = $50.40/hr — pipeline still completes but at ~3× cost for affected hours.

---

### 11. Testing Approach

#### 11.1 Phase 1: Single-Sample Smoke Test (1–2 hours)

**Objective**: Validate container images, IAM permissions, and tool invocations.

1. Select 1 small SRA sample (~500 MB) from the manifest
2. Run each stage manually via `aws batch submit-job`:
   - Download → verify FASTQ files appear in S3
   - STAR → verify gene counts and logs appear in S3
   - DESeq2 → verify normalized matrix (trivial with 1 sample, but validates R environment)
3. Verify all CloudWatch log streams are capturing output
4. Check DynamoDB status tracking updates correctly

#### 11.2 Phase 2: Small-Scale Integration Test (4–8 hours)

**Objective**: Validate pipeline orchestration, error handling, and quality filtering.

1. Select 50 samples across 3 tissue types (some known-good, some edge cases)
2. Include intentionally problematic samples:
   - 1 sample with known non-human contamination
   - 1 sample at the 30 GB size limit
   - 1 sample with very low read count
3. Run full Step Functions workflow
4. Validate:
   - All dependency chains respected (no STAR job starts before download completes)
   - QC filtering correctly excludes low-quality samples
   - DESeq2 runs on the correct subset
   - Intermediate FASTQ cleanup occurs
   - Failed jobs appear in dead letter queue
   - DynamoDB status reflects final state for all samples

**Key benchmarks to collect:**
- Actual download times per file size
- STAR memory high-water mark (`/proc/PID/status` VmHWM)
- STAR alignment time vs. input file size
- Spot interruption count
- End-to-end time

#### 11.3 Phase 3: Medium-Scale Load Test (12–24 hours)

**Objective**: Validate concurrency limits and cost model.

1. Process 500 samples across 5 tissue types
2. Run at target concurrency: 200 downloads, 50 STAR workers
3. Monitor:
   - NCBI throttling behavior at 200 concurrent downloads
   - Spot instance acquisition time and availability
   - EBS volume provisioning latency
   - AWS Batch scheduling delays under load
   - S3 intermediate storage peak
4. Compare actual costs against estimates
5. Run DESeq2 normalization for 5 tissues with ~50 samples each

**Acceptance criteria:**
- < 5% job failure rate (excluding QC-filtered samples)
- Actual per-sample time within 50% of estimate
- Actual cost within 50% of per-sample estimate
- All 5 tissue matrices produced with correct dimensions

#### 11.4 Phase 4: Full Production Run (3–4 days)

After phases 1–3 pass, launch the full 7,250-sample run. Monitor via CloudWatch dashboard showing:
- Jobs completed / in progress / failed per tissue
- Cost accumulator (estimated from instance-hours)
- S3 intermediate storage size
- Mapping rate distribution histogram (updated hourly)

---

### 12. Monitoring and Observability

#### 12.1 CloudWatch Dashboard

- **AWS Batch metrics**: Jobs SUBMITTED, RUNNABLE, RUNNING, SUCCEEDED, FAILED per queue
- **EC2 metrics**: CPU utilization, memory utilization (requires CloudWatch agent in container)
- **S3 metrics**: Bucket size for `fastq/` prefix, request counts
- **Custom metrics** (pushed from containers):
  - `SamplesProcessed` (counter per tissue)
  - `MappingRate` (per sample, for histogram)
  - `StageLatency` (download, alignment, normalization durations)

#### 12.2 Cost Tracking

- AWS Cost Explorer tags: `Project=TranscriptomicsAtlas`, `Stage=Download|STAR|DESeq2`
- Budget alert at $2,000 (90% of contingency budget)
- Per-hour cost anomaly detection

---

### 13. Security and Compliance

- **IAM**: Batch execution role with least-privilege S3, DynamoDB, CloudWatch access
- **VPC**: Compute environments in private subnets with NAT gateway for NCBI access and S3 VPC endpoint for free S3 access
- **Encryption**: S3 bucket with SSE-S3 default encryption; EBS volumes encrypted with AWS-managed keys
- **Data classification**: All input data is publicly available from NCBI; no PHI/PII concerns
- **Container scanning**: ECR image scanning enabled for vulnerability detection

---

### 14. Reproducibility

- All container images tagged with content-addressable digests (not `latest`)
- STAR version, reference genome build, GTF annotation version, and DESeq2 version recorded in pipeline metadata
- Step Functions execution history provides full audit trail
- DynamoDB table retains per-sample provenance (SRR ID → STAR log → normalized matrix)
- Infrastructure defined as CloudFormation or Terraform (IaC) for reproducible deployment

---

### 15. Summary of Key Decisions

| Decision | Choice | Rationale |
|----------|--------|-----------|
| Orchestration | AWS Batch + Step Functions | Native AWS, handles retries, Spot, and dependency chains |
| STAR instance | r5.4xlarge (128 GB) | Safe margin for index + BAM sorting; benchmark r5.2xlarge with `--outSAMtype None` |
| Index distribution | S3 download with local caching | Simple, no extra infrastructure; 5-min overhead acceptable |
| Spot vs. On-Demand | Spot for Download + STAR | 60–70% savings; idempotent workloads tolerate interruption |
| Intermediate storage | S3 with lifecycle cleanup | Decouples stages; peak ~1 TB manageable |
| Quality threshold | 50% uniquely mapped reads | Standard RNA-seq QC threshold; below indicates contamination or degradation |
| Region | us-east-1 | Co-located with NCBI SRA data |
| BAM output | Benchmark `--outSAMtype None` | Could halve STAR compute cost if BAM files are not needed |
