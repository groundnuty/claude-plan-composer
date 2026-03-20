# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Implementation Plan with Critical Review

---

## 1. Architecture Overview

### Proposed Architecture

The pipeline uses **AWS Batch** as the orchestration layer, **S3** for durable storage, and **Step Functions** to coordinate the three sequential stages (download/convert, alignment, normalization). All compute runs in **us-east-1** to co-locate with the NCBI SRA data hosted on AWS.

```
                        ┌─────────────────────┐
                        │   Step Functions     │
                        │   (Orchestrator)     │
                        └──────────┬──────────┘
                                   │
              ┌────────────────────┼────────────────────┐
              ▼                    ▼                     ▼
     ┌─────────────┐     ┌──────────────┐      ┌──────────────┐
     │  Stage 1:   │     │  Stage 2:    │      │  Stage 3:    │
     │  Download   │     │  STAR Align  │      │  DESeq2      │
     │  (AWS Batch)│     │  (AWS Batch) │      │  (AWS Batch) │
     └──────┬──────┘     └──────┬───────┘      └──────┬───────┘
            │                   │                      │
            ▼                   ▼                      ▼
     ┌──────────────────────────────────────────────────────┐
     │                    Amazon S3                          │
     │  s3://atlas-pipeline/{fastq,counts,normalized,logs}  │
     └──────────────────────────────────────────────────────┘
```

### Devil's Advocate: Why This Might Fail

**Risk: Over-engineering with Step Functions.** Step Functions add a state management layer that must handle 7,250 individual sample workflows. At $0.025 per 1,000 state transitions, with ~10 transitions per sample, this costs ~$1.80 total — negligible. But the real risk is debugging: when a Step Function execution fails at sample 4,312, diagnosing whether the issue is in Batch, the container, or the state machine itself is painful. **Mitigation:** Keep state machine logic minimal; push all retry/error logic into the container scripts themselves. Consider Nextflow or Snakemake on AWS Batch as alternatives that have mature RNA-seq pipeline ecosystems (nf-core/rnaseq).

**Risk: AWS Batch cold-start latency.** AWS Batch can take 2-5 minutes to provision EC2 instances. With 7,250 jobs, if the compute environment scales poorly, jobs sit in RUNNABLE state for hours. **Mitigation:** Pre-warm compute environments; use launch templates with pre-pulled Docker images via ECR; set appropriate `minvCpus` to keep a warm pool.

---

## 2. Pipeline Orchestration

### Job Scheduling and Dependencies

Each of the 7,250 samples flows through three stages with strict dependencies:

1. **Stage 1 (Download/Convert)**: Independent per sample — all 7,250 can run in parallel (throttled by Batch compute environment limits).
2. **Stage 2 (STAR Alignment)**: Depends on Stage 1 completion for the same sample. Independent across samples.
3. **Stage 3 (DESeq2 Normalization)**: Depends on ALL Stage 2 completions within a tissue type. Runs once per tissue type (20 jobs total).

### Implementation Options

**Option A: AWS Step Functions + Batch (Recommended for AWS-native)**
- A parent Step Function launches a Map state over all samples.
- Each iteration submits Stage 1 to Batch, waits for completion, then submits Stage 2.
- A final aggregation step per tissue triggers Stage 3.
- Step Functions Map state supports up to 10,000 concurrent iterations — sufficient for 7,250 samples.

**Option B: Nextflow on AWS Batch**
- Use nf-core/rnaseq or a custom Nextflow DSL2 pipeline.
- Nextflow natively handles job dependencies, retries, and AWS Batch integration.
- Provides resume capability — if the pipeline crashes at sample 5,000, it restarts from where it left off.
- **This is arguably the stronger choice** given the bioinformatics community's extensive validation of Nextflow pipelines.

**Option C: Simple SQS + Lambda fan-out**
- Stage 1 completions post messages to an SQS queue; Lambda triggers Stage 2 Batch jobs.
- Lightweight but harder to monitor holistically.

### Devil's Advocate: Orchestration Risks

**Risk: Map state concurrency limits.** Step Functions Map state defaults to 40 concurrent iterations. You must explicitly set `MaxConcurrency` to a higher value, but setting it to 7,250 will overwhelm Batch. **Mitigation:** Set `MaxConcurrency` to 200-500 and let the Map state throttle itself. This also prevents SRA rate limiting.

**Risk: SRA download throttling.** NCBI may rate-limit concurrent `prefetch` calls from a single IP or AWS account. There is no documented rate limit, but anecdotal evidence suggests >50 concurrent downloads can trigger throttling. **Mitigation:** Limit Stage 1 concurrency to 50-100 simultaneous downloads; implement exponential backoff in the download script.

**Risk: Nextflow head node stability.** If using Nextflow, the head node (an EC2 instance running the Nextflow process) must stay alive for the entire pipeline duration (potentially days). If it dies, the pipeline state may be lost. **Mitigation:** Run the Nextflow head node on an On-Demand instance with EBS-backed state; use Nextflow Tower (Seqera Platform) for managed execution.

---

## 3. Resource Management

### Stage 1: Download and Convert

**Task profile:**
- `prefetch` downloads the .sra file; `fasterq-dump` converts to paired-end FASTQ
- CPU-light, I/O-heavy
- Temporary storage: up to 30 GB compressed SRA + ~90 GB uncompressed FASTQ per sample (worst case)
- Typical sample: ~2.3 GB compressed, ~10-15 GB FASTQ

**AWS resources:**
- Instance type: `c6i.xlarge` (4 vCPU, 8 GiB RAM) — more than sufficient
- Storage: 150 GB gp3 EBS per job (to handle worst-case 30 GB SRA files)
- Alternative: Write FASTQ directly to S3 using named pipes — but `fasterq-dump` does not support streaming output, so local disk is required
- Estimated time per sample: 5-15 minutes (same-region S3 access to SRA bucket at ~500 MB/s, plus conversion)

**Container:** Docker image with SRA Toolkit 3.x, aws-cli for S3 upload

**Critical note from existing scripts:** The original HPC script uses `fastq-dump --split-files`, NOT `fasterq-dump`. The `fasterq-dump` tool is 5-10x faster but requires more temporary disk space (it uses a temp directory for sorting). The plan should use `fasterq-dump` with adequate temp space. However, `fasterq-dump` does not support gzip output natively — FASTQ files will be uncompressed, dramatically increasing storage. **Mitigation:** Pipe `fasterq-dump` output through `pigz` for parallel gzip compression before S3 upload, or accept the larger uncompressed files and rely on S3 Intelligent-Tiering.

### Stage 2: STAR Alignment

**Task profile:**
- STAR requires the entire genome index loaded in RAM before alignment begins
- GRCh38 STAR index: ~27-31 GB in RAM (varies with index parameters)
- The original SLURM scripts request 180 GB RAM and 12 cores
- STAR alignment speed: ~45 million paired reads per thread per hour; a typical 40M-read sample takes ~30-60 minutes on 8-12 threads
- Output: `ReadsPerGene.out.tab` file (~2 MB per sample) plus BAM (~2-10 GB, but we may skip BAM output to save storage)

**AWS resources:**
- Instance type: `r6i.4xlarge` (16 vCPU, 128 GiB RAM) — provides 128 GiB RAM, sufficient for STAR index (~31 GB) + alignment buffers (~1.5 GB per thread × 12 threads = ~18 GB) + OS overhead
- Alternative: `r6i.2xlarge` (8 vCPU, 64 GiB RAM) — technically sufficient for STAR index + 8 threads, but leaves little headroom. The 180 GB in the SLURM script is likely over-provisioned; STAR's actual peak for GRCh38 is ~32-38 GB.
- Storage: 200 GB gp3 EBS per job (input FASTQ + index + output)
- Estimated time per sample: 20-60 minutes alignment + 5 minutes for index loading (if not using shared memory)

**STAR command (adapted from existing scripts for bulk RNA-seq):**
```bash
STAR \
  --runThreadN 12 \
  --genomeDir /ref/star_index \
  --readFilesIn sample_1.fastq.gz sample_2.fastq.gz \
  --readFilesCommand zcat \
  --outSAMtype BAM Unsorted \
  --quantMode GeneCounts \
  --outFileNamePrefix STAR_${SRR_ID}_ \
  --outSAMattributes NH HI AS NM MD
```

**Critical observation from existing scripts:** The original `star.slurm` uses single-cell parameters (`--soloCBwhitelist None --soloType CB_UMI_Simple`) which are inappropriate for bulk RNA-seq. The plan must use `--quantMode GeneCounts` instead for bulk gene counting. This is a significant discrepancy — if the original pipeline was actually processing single-cell data, the entire DESeq2 normalization approach would be wrong. **Assumption:** The task description specifies bulk RNA-seq and `--quantMode GeneCounts`, so we follow that.

**Container:** Docker image with STAR 2.7.11b (or latest), samtools

### Stage 3: DESeq2 Normalization

**Task profile:**
- R script importing gene count matrices from all samples within a tissue type (100-200 samples)
- Memory scales with number of samples × number of genes (~60,000 genes × 200 samples = ~12M entries, negligible)
- Single-threaded R process; runs in seconds to minutes

**AWS resources:**
- Instance type: `m6i.large` (2 vCPU, 8 GiB RAM) — more than sufficient
- Only 20 jobs total (one per tissue type)
- Estimated time: 5-15 minutes per tissue type

**Critical observation from existing scripts:** The DESeq2 script uses `tximport` with Salmon quantification files (`quant.sf`), not STAR `ReadsPerGene.out.tab`. For STAR GeneCounts input, the R script must be rewritten to use `DESeqDataSetFromMatrix()` instead of `DESeqDataSetFromTximport()`. The existing script also has a syntax error on line 37-38 (`estimate\nSizeFactors` split across lines). **This script cannot be used as-is and requires significant adaptation.**

**Adapted DESeq2 approach for STAR GeneCounts:**
```r
library(DESeq2)

# Read STAR GeneCounts files (column 2 = unstranded, 3 = sense, 4 = antisense)
count_files <- list.files(pattern = "ReadsPerGene.out.tab$", recursive = TRUE)
# Parse and merge into a count matrix
# Select appropriate strand column based on library prep (typically column 2 for unstranded)

dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = sample_info,
                               design = ~ 1)  # No contrast — just normalization
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)
write.table(normalized_counts, file = "tissue_normalized_counts.tsv",
            sep = "\t", quote = FALSE)
```

**Container:** Docker image with R 4.3+, Bioconductor DESeq2, tidyverse

### Compute Environment Configuration

```
AWS Batch Compute Environments:
  - download-ce:  c6i.xlarge,  max 100 vCPUs, Spot (70% savings)
  - star-ce:      r6i.4xlarge, max 800 vCPUs (50 instances), Spot with On-Demand fallback
  - deseq2-ce:    m6i.large,   max 20 vCPUs, On-Demand (trivial cost)
```

### Devil's Advocate: Resource Risks

**Risk: 128 GiB is not enough for STAR.** The SLURM scripts request 180 GB. While STAR's documented requirement is ~32 GB for index loading, actual peak memory during alignment can be higher with many multi-mapping reads or deeply sequenced samples. Some SRA samples may have 200M+ reads. **Mitigation:** Monitor peak RSS in early test runs. If any jobs OOM-kill, upgrade to `r6i.8xlarge` (256 GiB). The cost difference is 2x ($1.008 → $2.016/hr), but alignment time doesn't change, so total cost impact depends on how many samples need the larger instance.

**Risk: EBS provisioning throughput.** gp3 volumes default to 3,000 IOPS and 125 MB/s throughput. `fasterq-dump` and STAR both write significant temporary data. For large samples, this could bottleneck. **Mitigation:** Use instance store (NVMe) on `r6i.4xlarge` — wait, r6i does NOT have instance store. Use `r6id.4xlarge` instead ($1.134/hr vs $1.008/hr for r6i.4xlarge) which includes 1x 950 GB NVMe SSD. Alternatively, provision gp3 with higher IOPS (up to 16,000) and throughput (up to 1,000 MB/s) for the STAR jobs at additional cost.

**Risk: Spot interruptions on r6i.** Memory-optimized instances have higher Spot interruption rates (~15-21% for r6i) compared to general-purpose instances (~5-10%). A Spot interruption mid-alignment wastes the entire alignment run (20-60 minutes). **Mitigation:** Use the `SPOT_CAPACITY_OPTIMIZED` allocation strategy and diversify across r6i, r6a, r5, r5a, r7i instance families. Set AWS Batch to fall back to On-Demand after Spot failures. For Stage 2, consider On-Demand for jobs that have already failed once on Spot.

---

## 4. STAR Genome Index Distribution

### The Core Problem

The STAR genome index for GRCh38 is ~27-31 GB on disk. Every Stage 2 worker needs this index before alignment can begin. With 50+ concurrent workers, distributing this index efficiently is critical.

### Options

| Strategy | Pros | Cons |
|---|---|---|
| **A. S3 download per job** | Simple; no shared state | 27 GB download per job; 5+ min overhead × 7,250 jobs = 600+ instance-hours wasted |
| **B. Pre-baked AMI** | Zero download time; index on root EBS | AMI management overhead; 30 GB larger root volume for every instance |
| **C. EBS snapshot** | Fast attach (~1 min); shared across jobs | Snapshot must be in same AZ; limits AZ flexibility |
| **D. Amazon FSx for Lustre backed by S3** | Shared filesystem; lazy-load from S3; cached after first read | Additional service complexity and cost ($0.14/GB/month); overkill for read-only data |
| **E. EFS** | Shared across AZs; simple mount | Throughput may bottleneck with 50 concurrent readers; higher latency than local disk |

### Recommended Approach: Pre-baked AMI (Option B) with S3 fallback

1. Build the STAR index once on a `r6i.4xlarge` instance (takes ~1-2 hours with 8 threads, 128 GB RAM, using `--runMode genomeGenerate`).
2. Store the index on S3 (`s3://atlas-pipeline/reference/star_index/`).
3. Create a custom AMI with the index pre-loaded at `/ref/star_index/` on the root EBS volume.
4. Configure the AWS Batch compute environment to use this AMI.
5. As fallback, the container entrypoint script checks if `/ref/star_index/` exists; if not, downloads from S3.

**Index build command (adapted from existing `star_index.slurm`):**
```bash
STAR --runThreadN 12 \
     --runMode genomeGenerate \
     --genomeDir /ref/star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --sjdbOverhang 100
```

Note: The original `star_index.slurm` does NOT include `--sjdbGTFfile` or `--sjdbOverhang`, which means splice junctions are not incorporated at index time. For `--quantMode GeneCounts` to work, the GTF annotation MUST be provided either at index time or at alignment time via `--sjdbGTFfile`. Providing it at index time is more efficient. **This is a critical gap in the original scripts.**

### Devil's Advocate: Index Distribution Risks

**Risk: AMI drift.** If the STAR version or reference genome is updated, the AMI must be rebuilt. If someone forgets to update the AMI, jobs will use stale index. **Mitigation:** Tag AMIs with STAR version and reference genome version; validate at container startup by checking STAR `genomeParameters.txt`.

**Risk: Pre-baked AMI increases root volume cost.** A 30 GB index on a 50 GB root volume means every Batch instance pays for 50+ GB of EBS even for Stage 1 (download) jobs. **Mitigation:** Use separate compute environments with different AMIs/launch templates for each stage.

**Risk: STAR `--genomeLoad LoadAndKeep` for shared memory.** If multiple STAR jobs run on the same instance (e.g., using Batch multi-node), shared memory could avoid redundant index loading. However, AWS Batch assigns one job per container, and containers don't share memory namespaces by default. This optimization is not straightforward on AWS Batch. **Mitigation:** Accept the per-job index load cost (negligible — loading from local NVMe/EBS takes ~30 seconds).

---

## 5. Data Flow and Storage

### Storage Layout

```
s3://atlas-pipeline/
├── reference/
│   ├── star_index/              # ~27 GB (pre-built STAR index)
│   ├── GRCh38.fa                # ~3 GB
│   └── GRCh38.110.gtf           # ~1.5 GB
├── fastq/
│   └── {SRR_ID}/
│       ├── {SRR_ID}_1.fastq.gz  # Paired-end read 1
│       └── {SRR_ID}_2.fastq.gz  # Paired-end read 2
├── counts/
│   └── {SRR_ID}/
│       └── ReadsPerGene.out.tab  # STAR gene counts (~2 MB)
├── normalized/
│   └── {tissue_type}/
│       └── normalized_counts.tsv # DESeq2 output
├── logs/
│   └── {SRR_ID}/
│       ├── download.log
│       ├── star_Log.final.out    # STAR alignment summary
│       └── star_Log.out
└── metadata/
    ├── sample_manifest.tsv       # SRR ID → tissue type mapping
    └── quality_report.tsv        # Per-sample QC metrics
```

### Data Flow Per Sample

```
SRA Archive (S3)
  │
  ▼  prefetch + fasterq-dump (~5-15 min)
Local EBS: {SRR_ID}.sra → {SRR_ID}_1.fastq.gz + {SRR_ID}_2.fastq.gz
  │
  ▼  aws s3 cp (upload FASTQ to S3, ~2-5 min)
s3://atlas-pipeline/fastq/{SRR_ID}/
  │
  ▼  [Stage 2 job starts]
  │  aws s3 cp (download FASTQ from S3 to local EBS, ~2-5 min)
Local EBS: {SRR_ID}_1.fastq.gz + {SRR_ID}_2.fastq.gz
  │
  ▼  STAR alignment (~20-60 min)
Local EBS: STAR_{SRR_ID}_ReadsPerGene.out.tab + logs
  │
  ▼  aws s3 cp (upload counts + logs to S3)
s3://atlas-pipeline/counts/{SRR_ID}/
s3://atlas-pipeline/logs/{SRR_ID}/
```

### Intermediate File Cleanup

- **FASTQ files on S3**: Kept until Stage 2 succeeds for that sample, then deleted. Total FASTQ storage at peak: if 200 samples are in-flight simultaneously, ~200 × 15 GB = ~3 TB.
- **Local EBS**: Cleaned up automatically when Batch jobs terminate (EBS volumes are destroyed).
- **SRA files**: Deleted from local disk immediately after FASTQ conversion.
- **BAM files**: NOT generated (use `--outSAMtype None` if counts are the only output needed, or `--outSAMtype BAM Unsorted` if BAMs are desired for QC). Storing BAMs for 7,250 samples at ~5 GB each = ~36 TB — prohibitively expensive. **Recommendation: Skip BAM output entirely** and only produce gene counts.

### Devil's Advocate: Data Flow Risks

**Risk: Double data transfer.** The current design downloads FASTQ to local disk in Stage 1, uploads to S3, then downloads again from S3 in Stage 2. This wastes ~4-10 minutes per sample on redundant transfers and adds S3 costs. **Alternative:** Combine Stage 1 and Stage 2 into a single job that downloads SRA, converts to FASTQ, and immediately runs STAR — eliminating the intermediate S3 hop. **Counter-argument:** Separating stages allows independent retries (a failed alignment doesn't require re-downloading). Also, if FASTQ files are useful for other analyses, keeping them in S3 has value. **Recommendation:** Offer both modes — a "fast" combined mode and a "safe" separated mode. Default to combined for cost/speed optimization.

**Risk: S3 request costs at scale.** With 7,250 samples, each involving multiple PUT/GET operations: ~7,250 × 4 PUTs (FASTQ + counts + logs) + 7,250 × 3 GETs = ~50,750 requests. At $0.005 per 1,000 PUTs and $0.0004 per 1,000 GETs, this is <$1. Negligible.

**Risk: FASTQ storage costs during processing window.** If FASTQ files are stored on S3 temporarily: 17 TB × $0.023/GB/month = ~$391/month. If processing completes in 1 week, cost is ~$98. If combined mode is used, this drops to zero.

---

## 6. Error Handling

### Stage 1: Download Failures

| Failure Mode | Detection | Response |
|---|---|---|
| SRA file not found | `prefetch` exit code ≠ 0 | Mark sample as UNAVAILABLE; skip to next |
| Network timeout | `prefetch` hangs >30 min | Kill and retry up to 3 times with exponential backoff |
| Corrupt SRA file | `fasterq-dump` exit code ≠ 0 | Delete partial files; retry download from scratch (up to 2 retries) |
| Disk full | `fasterq-dump` fails with ENOSPC | Log error; increase EBS volume size in next attempt (rare if provisioned correctly) |
| Rate limiting by NCBI | HTTP 429 or connection refused | Back off 5 minutes; retry; if persistent, reduce concurrency |

### Stage 2: Alignment Failures

| Failure Mode | Detection | Response |
|---|---|---|
| OOM kill | Exit code 137; dmesg shows OOM | Retry on `r6i.8xlarge` (256 GiB) — once only |
| STAR segfault | Exit code 139 | Log and skip sample; investigate if recurring |
| Low mapping rate (<30%) | Parse `Log.final.out`: "Uniquely mapped reads %" | Flag sample as LOW_QUALITY; exclude from normalization |
| Very low mapping rate (<10%) | Same metric | Flag as LIKELY_NON_HUMAN; exclude and log for investigation |
| Spot interruption | AWS Batch job status FAILED with reason "Host EC2 instance terminated" | Automatic retry by Batch (configure `attempts: 3`) |
| Corrupt FASTQ input | STAR error in log | Re-download and re-convert from SRA; retry alignment |

### Stage 3: Normalization Failures

| Failure Mode | Detection | Response |
|---|---|---|
| Too few samples after QC | < 20 samples pass QC for a tissue | Log warning; still produce matrix but flag as LOW_CONFIDENCE |
| DESeq2 convergence failure | R error | Check for outlier samples with extreme library sizes; remove and retry |
| Malformed count files | R parsing error | Identify and exclude corrupt count files; retry |

### Global Error Handling

- **Dead letter queue:** Failed jobs (after all retries) post to an SQS dead-letter queue for manual review.
- **Progress tracking:** A DynamoDB table tracks each sample's status: `{SRR_ID, tissue, stage, status, timestamp, error_message}`. This enables dashboard monitoring and prevents re-processing of completed samples on pipeline restart.
- **Idempotency:** Each stage checks if its output already exists on S3 before starting. This makes the pipeline safely re-runnable.

### Devil's Advocate: Error Handling Risks

**Risk: Silent data corruption.** STAR may produce gene counts from a misaligned sample (e.g., mouse contamination that maps at 20% to human genome). A 30% mapping rate threshold may be too generous — some contaminated samples will pass. **Mitigation:** Also check the "% of reads mapped to multiple loci" and "% of reads unmapped: too many mismatches" metrics. Consider a multi-metric QC score rather than a single threshold.

**Risk: Retry storms.** If NCBI has an outage, all 7,250 download jobs fail and retry simultaneously, creating a thundering herd that prolongs the outage. **Mitigation:** Implement jittered exponential backoff; add a circuit breaker that pauses all downloads if >50% of recent attempts fail.

**Risk: DynamoDB cost for tracking.** 7,250 items with ~10 updates each = 72,500 writes. At $1.25 per million write request units (on-demand), this is $0.09. Negligible.

---

## 7. Quality Filtering

### Pre-alignment Filtering (Limited)

Before alignment, we can only filter on metadata:
- **File size check:** Reject SRA files <200 MB or >30 GB (as specified in selection criteria)
- **Read count estimate:** `sra-stat` can provide read counts without full conversion; reject samples with <1M reads

### Post-alignment Filtering (Primary QC Gate)

Parse STAR's `Log.final.out` for each sample:

```
Quality Thresholds:
  - Uniquely mapped reads %   ≥ 60%    (PASS)
  - Uniquely mapped reads %   30-60%   (WARN — include with flag)
  - Uniquely mapped reads %   < 30%    (FAIL — exclude)
  - % reads unmapped: too many mismatches  < 10%  (else FAIL — likely non-human)
  - Number of input reads     ≥ 5M     (else FAIL — insufficient depth)
  - % reads mapped to multiple loci  < 30%  (else WARN)
```

### Per-Tissue QC Aggregation

After all samples for a tissue type are aligned:
1. Collect QC metrics for all PASS/WARN samples
2. Compute median and MAD of mapping rates within the tissue
3. Flag samples > 3 MAD below the tissue median as outliers
4. Require ≥ 50 PASS samples per tissue to proceed to normalization
5. If < 50 PASS samples: log alert, expand SRA query to find additional candidates

### Devil's Advocate: QC Risks

**Risk: Mapping rate is a poor proxy for data quality.** A sample can have 90% mapping rate but be a cell line mislabeled as primary tissue in SRA metadata. Mapping rate alone cannot detect biological misannotation. **Mitigation:** Cross-check expression of tissue-specific marker genes after normalization. For example, liver samples should express ALB, kidney should express SLC12A1. This is a post-hoc check and adds complexity, but catches metadata errors.

**Risk: Batch effects across studies.** Samples from different BioProjects may have systematic biases (different library prep, sequencing depth, read length). DESeq2 size factor normalization corrects for library size but not for batch effects. **Mitigation:** Consider adding batch correction (ComBat-seq or limma::removeBatchEffect) as a post-normalization step, or at minimum report BioProject as a covariate in the metadata.

**Risk: The 60% mapping rate threshold is arbitrary.** Some legitimate human samples from degraded FFPE tissue may have 40-55% mapping rates. Excluding them reduces tissue coverage unnecessarily. **Mitigation:** Use a tiered approach — produce both a "stringent" atlas (≥60% mapping) and a "permissive" atlas (≥30% mapping) and let downstream users choose.

---

## 8. Cost Estimation

### Compute Costs

#### Stage 1: Download and Convert
- Instance: `c6i.xlarge` On-Demand = $0.17/hr; Spot ≈ $0.051/hr (70% savings)
- Time per sample: ~10 min average
- Total: 7,250 × (10/60) hr × $0.051 = **$62**

#### Stage 2: STAR Alignment
- Instance: `r6i.4xlarge` On-Demand = $1.008/hr; Spot ≈ $0.40/hr (60% savings)
- Time per sample: ~45 min average (including index load, data transfer, alignment)
- Total: 7,250 × (45/60) hr × $0.40 = **$2,175** (Spot) or **$5,481** (On-Demand)

#### Stage 3: DESeq2 Normalization
- Instance: `m6i.large` On-Demand = $0.096/hr
- Time per tissue: ~10 min
- Total: 20 × (10/60) hr × $0.096 = **$0.32**

#### Compute Subtotal: **~$2,237** (Spot-optimized) to **~$5,543** (On-Demand)

### Storage Costs

| Item | Size | Duration | Cost |
|---|---|---|---|
| FASTQ on S3 (transient) | ~3 TB peak | ~1 week | ~$17 |
| Gene counts on S3 (permanent) | ~14 GB | Indefinite | ~$0.33/month |
| STAR index on S3 | ~27 GB | Indefinite | ~$0.62/month |
| Normalized matrices on S3 | ~200 MB | Indefinite | ~$0.005/month |
| Logs on S3 | ~1 GB | Indefinite | ~$0.023/month |
| EBS volumes (transient) | 200 GB × 50 concurrent | ~1 week | ~$70 |

#### Storage Subtotal: **~$87** (processing period) + **~$1/month** (permanent)

### Other Costs

| Service | Estimate |
|---|---|
| Step Functions | ~$2 |
| DynamoDB (tracking) | ~$0.10 |
| S3 requests | ~$1 |
| Data transfer (within region) | $0 (same region) |
| ECR (container storage) | ~$1 |

### Total Estimated Cost: **$2,300 - $5,600**

### Devil's Advocate: Cost Risks

**Risk: Spot interruptions increase effective cost.** If 20% of Stage 2 Spot jobs are interrupted and must restart, effective cost increases by ~20% (wasted partial compute). With 45-min jobs and 2-min warning, ~95% of work is lost on interruption. **Impact:** Spot cost could rise from $2,175 to ~$2,610. Still much cheaper than On-Demand.

**Risk: Underestimating alignment time.** The 45-minute average assumes typical RNA-seq samples (~40M reads). Some SRA samples may have 200M+ reads, taking 3-4 hours. If 10% of samples take 3× longer, total compute increases by ~20%. **Mitigation:** Set a 4-hour timeout on Stage 2 jobs; samples exceeding this are likely abnormally large and should be flagged for review.

**Risk: FASTQ storage if not cleaned up.** If the pipeline crashes and FASTQ intermediates are not cleaned, 17 TB on S3 costs ~$391/month. **Mitigation:** S3 lifecycle policy to delete objects in `fastq/` prefix after 14 days. Also implement explicit cleanup in the orchestration layer.

**Risk: Data egress if pipeline runs outside us-east-1.** SRA data is in us-east-1. Running compute in any other region incurs data transfer charges: 17 TB × $0.02/GB = $340 just for downloads. **Mitigation:** Run everything in us-east-1. This is non-negotiable.

---

## 9. Testing Approach

### Phase 1: Single-Sample Smoke Test (1 hour, ~$2)

1. Select 1 known-good SRA accession (e.g., from a well-characterized BioProject).
2. Run the full three-stage pipeline manually (not through Batch) on a single EC2 instance.
3. Validate:
   - FASTQ file is valid (correct read count, proper paired-end format)
   - STAR produces `ReadsPerGene.out.tab` with expected gene count format
   - DESeq2 script runs without errors (even on 1 sample — use `estimateSizeFactors` with a dummy second sample or skip normalization for single-sample test)
   - Log files are complete and parseable
4. **Purpose:** Validate tool installations, reference data, and command-line parameters.

### Phase 2: Small-Scale Integration Test (4 hours, ~$30)

1. Select 20 samples: 1 per tissue type, chosen from high-confidence BioProjects.
2. Deploy the full AWS Batch pipeline (Step Functions + Batch job definitions + compute environments).
3. Submit all 20 samples.
4. Validate:
   - All 20 samples complete all three stages
   - Error handling works: deliberately include 1-2 bad SRR IDs to test failure paths
   - DynamoDB tracking reflects correct states
   - S3 outputs are in the expected locations
   - Log aggregation works
5. **Purpose:** Validate orchestration, error handling, and data flow.

### Phase 3: Medium-Scale Stress Test (12 hours, ~$150)

1. Select 200 samples: 10 per tissue type.
2. Submit all 200 concurrently.
3. Validate:
   - AWS Batch scales compute environments correctly
   - No SRA rate limiting at 50 concurrent downloads
   - Spot interruptions are handled gracefully
   - STAR completes within expected time bounds
   - DESeq2 produces valid normalized matrices for all 20 tissues
   - QC thresholds correctly flag low-quality samples
4. **Purpose:** Validate scaling behavior and Spot reliability.

### Phase 4: Full Production Run (~24-72 hours, ~$2,300-$5,600)

1. Submit all 7,250 samples.
2. Monitor via CloudWatch dashboards:
   - Job completion rate over time
   - Spot interruption rate
   - Stage 2 failure rate and OOM frequency
   - SRA download success rate
3. Post-run validation:
   - Verify ≥100 PASS samples per tissue type
   - Spot-check normalized matrices against known expression benchmarks (e.g., GTEx expression values for same tissues)
   - Check for tissue-specific marker gene expression

### Devil's Advocate: Testing Risks

**Risk: Phase 1-3 succeed but Phase 4 reveals new failures.** At 7,250 samples, rare edge cases appear: SRA files with unusual encoding, samples with billions of reads, corrupted archive files. The error handling tested on 200 samples may not cover all failure modes. **Mitigation:** Design error handling to be conservative — any unrecognized error should fail-safe (skip sample, log extensively, alert), not crash the pipeline.

**Risk: Testing costs stack up.** Phases 1-3 cost ~$182. If issues are found and phases must be repeated 3 times, testing costs ~$550 — roughly 10-25% of total production cost. This is acceptable for a pipeline of this scale.

**Risk: Test results may not predict production behavior.** SRA download speed at 50 concurrent connections (Phase 3) may differ from 200 concurrent connections (Phase 4) due to NCBI throttling. **Mitigation:** Increase concurrency gradually during Phase 4 (start at 50, ramp to 100, then 200) and monitor download latency.

---

## 10. Implementation Timeline

| Week | Activity |
|---|---|
| 1 | Build Docker containers for all three stages; build STAR index; set up S3 bucket and IAM roles |
| 2 | Create AWS Batch job definitions and compute environments; implement Step Functions state machine; build DynamoDB tracking |
| 3 | Phase 1 and Phase 2 testing; iterate on error handling and QC thresholds |
| 4 | Phase 3 testing; tune Batch concurrency and Spot configuration |
| 5 | Phase 4 production run; monitoring and incident response |
| 6 | Post-processing: QC review, outlier removal, final DESeq2 re-normalization if needed; documentation |

---

## 11. Alternatives Considered and Why They Were Rejected (or Should Be Reconsidered)

### Alternative 1: Nextflow + nf-core/rnaseq

**Why it's compelling:** nf-core/rnaseq is a battle-tested pipeline used by hundreds of research groups. It includes STAR alignment, gene counting, and comprehensive QC (FastQC, MultiQC, RSeQC). It natively supports AWS Batch execution via Nextflow's AWS executor.

**Why it was not chosen as primary:** The task asks for a custom pipeline design, and nf-core/rnaseq includes many steps not needed here (trimming, FastQC, etc.) that add compute cost.

**Devil's advocate:** Rejecting nf-core is potentially unwise. The QC steps it includes (adapter trimming with Trim Galore, FastQC) would catch quality issues that our minimal pipeline misses. The extra cost (~15% more compute) is trivial compared to the risk of processing garbage data. **Recommendation: Seriously consider nf-core/rnaseq or at least add a FastQC/trimming step before STAR.**

### Alternative 2: AWS HealthOmics

**Why it's compelling:** AWS HealthOmics (formerly Amazon Omics) is a managed service specifically for genomics workflows. It supports WDL and Nextflow, handles storage automatically, and is optimized for large-scale genomics.

**Why it was not chosen:** HealthOmics pricing is less transparent; it charges per "run" and per GB-hour of compute. For 7,250 samples, the cost may exceed AWS Batch Spot pricing. Also, HealthOmics is newer and has fewer community-tested RNA-seq workflows.

**Devil's advocate:** HealthOmics eliminates all infrastructure management (no Batch compute environments, no EBS provisioning, no AMI management). The operational simplicity may justify a higher per-sample cost. **Recommendation:** Run a 20-sample pilot on HealthOmics and compare cost/complexity to the Batch approach.

### Alternative 3: Salmon Instead of STAR

**Why it's compelling:** Salmon is a pseudo-alignment tool that is 10-100x faster than STAR, requires only ~8 GB RAM (vs 32+ GB for STAR), and produces transcript-level quantifications that can be summarized to gene level via tximport. The existing DESeq2 script already uses tximport with Salmon output.

**Why STAR was chosen:** The task specification explicitly requires STAR. STAR provides read-level alignment (BAM files) that Salmon cannot produce, enabling additional downstream analyses.

**Devil's advocate:** Salmon would reduce Stage 2 cost by ~80% (smaller instances, faster runtime). If the only output needed is normalized gene counts, Salmon is strictly superior for this use case. STAR's BAM output is not being used in this pipeline (we're not generating BAMs). **The task should seriously question whether STAR is the right tool, given that Salmon with tximport was already working in the original pipeline.** However, since the task specification mandates STAR, we proceed with it.

### Alternative 4: Combined Stage 1+2 Jobs

**Why it's compelling:** Downloading FASTQ and immediately aligning on the same instance eliminates S3 round-trips, saves ~10 minutes per sample, and reduces storage costs.

**Why separate stages were chosen:** Independent retries, debugging convenience, and the ability to reuse FASTQ for alternative analyses.

**Devil's advocate:** For a production pipeline processing 7,250 samples, operational simplicity wins. The ~10 minutes saved per sample × 7,250 samples = 1,200 instance-hours saved. At $0.40/hr Spot, that's ~$480 saved. **Recommendation:** Use combined mode by default; store FASTQ only for samples that fail alignment (for debugging).

---

## 12. Monitoring and Observability

### CloudWatch Dashboards

- **Pipeline progress:** Samples completed vs. total, by tissue type
- **Batch metrics:** Jobs in RUNNABLE/RUNNING/FAILED states, compute environment utilization
- **Spot metrics:** Interruption count, fallback to On-Demand rate
- **Cost tracker:** Running cost vs. budget (set alert at 80% of $5,600 budget)

### Alerts

- Stage 2 failure rate > 10% in any 1-hour window → SNS alert (possible SRA outage or systematic issue)
- Any tissue type with < 50 PASS samples after 80% of its samples are processed → alert for manual review
- Spot interruption rate > 30% → switch to On-Demand

### Logging

- All container stdout/stderr → CloudWatch Logs (log group per stage)
- STAR `Log.final.out` → parsed and stored in DynamoDB for per-sample QC queries
- Download metrics (speed, duration) → CloudWatch custom metrics

---

## 13. Security and Access

- **IAM roles:** Separate roles for each Batch job definition with least-privilege S3 access
- **S3 bucket policy:** Block public access; enable server-side encryption (SSE-S3)
- **VPC:** Batch compute environments in a VPC with S3 Gateway Endpoint (no NAT Gateway costs for S3 traffic) and an internet route for SRA access (SRA may require public internet, not available via VPC endpoint)
- **Container images:** Scanned for vulnerabilities via ECR image scanning

### Devil's Advocate: Security Risk

**Risk: SRA Toolkit configuration.** `prefetch` and `fasterq-dump` use the `~/.ncbi/` configuration directory and may cache data in unexpected locations. In a container environment, ensure `/tmp` and home directory have adequate space. The SRA Toolkit also phones home to NCBI by default — ensure this doesn't leak sensitive information. **Mitigation:** Configure SRA Toolkit to use `--ngc` mode only if accessing controlled-access data (not needed for public SRA).

---

## 14. Summary of Key Decisions and Open Questions

### Key Decisions

1. **Use AWS Batch + Step Functions** for orchestration (with Nextflow as a strong alternative)
2. **r6i.4xlarge (128 GiB)** for STAR alignment (monitor OOM; upgrade to r6i.8xlarge if needed)
3. **Pre-baked AMI** for STAR index distribution
4. **Spot instances** for Stages 1 and 2 with On-Demand fallback
5. **Skip BAM output** to save ~36 TB of storage
6. **Combined Stage 1+2** recommended for cost optimization
7. **60% / 30% mapping rate thresholds** for QC (tiered approach)

### Open Questions

1. **Should we use Salmon instead of STAR?** The original pipeline used Salmon with tximport. STAR is specified in the task but may be unnecessarily expensive for gene-level quantification only.
2. **Should we add adapter trimming/FastQC?** nf-core/rnaseq includes these by default. Skipping them saves compute but risks lower-quality alignments.
3. **What is the actual STAR peak memory on r6i.4xlarge?** The SLURM scripts request 180 GB, but STAR documentation suggests 32 GB is sufficient. This must be empirically validated in Phase 1.
4. **How will tissue-type metadata be curated?** The SRA metadata query for tissue types is not specified. Mapping SRA sample attributes to the 20 target tissues requires manual curation or a well-validated ontology mapping.
5. **Should DESeq2 normalization use `design = ~ 1` or account for covariates?** Using `~ 1` (intercept only) is simplest for an atlas but ignores batch effects. Consider `~ BioProject` if batch effects are evident.
6. **Strandedness detection:** STAR GeneCounts outputs counts for unstranded, sense, and antisense. The correct column must be selected based on library preparation protocol, which varies across SRA studies. An automated strandedness detection step (e.g., using RSeQC's `infer_experiment.py`) should be added.
