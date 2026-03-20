# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas

### 1. Architecture Overview

The pipeline processes ~7,250 RNA-seq samples from 20 tissue types through three stages: **Download/Convert**, **STAR Alignment**, and **DESeq2 Normalization**. The architecture uses **AWS Batch** for orchestration, **Amazon S3** for durable storage, **Amazon ECR** for container images, and **AWS Step Functions** for tissue-level workflow coordination.

All compute runs in **us-east-1** to colocate with NCBI SRA data hosted there, minimizing data transfer latency and egress costs.

```
                       ┌────────────────────┐
                       │  AWS Step Functions │
                       │  (per-tissue FSM)   │
                       └────────┬───────────┘
                                │
              ┌─────────────────┼─────────────────┐
              ▼                 ▼                  ▼
     ┌────────────────┐ ┌──────────────┐  ┌───────────────┐
     │ Stage 1: SRA   │ │ Stage 2: STAR│  │ Stage 3:      │
     │ Download/FASTQ │ │ Alignment    │  │ DESeq2 Norm.  │
     │ (AWS Batch)    │ │ (AWS Batch)  │  │ (AWS Batch)   │
     └───────┬────────┘ └──────┬───────┘  └───────┬───────┘
             │                 │                   │
             ▼                 ▼                   ▼
     ┌───────────────────────────────────────────────────┐
     │                  Amazon S3                         │
     │  s3://atlas-pipeline/{fastq,bam,counts,results}/  │
     └───────────────────────────────────────────────────┘
```

---

### 2. Pipeline Orchestration

#### 2.1 Workflow Engine: AWS Step Functions + AWS Batch

A **Step Functions state machine** per tissue type coordinates the three-stage pipeline:

1. **Fan-out Stage 1**: Submit an AWS Batch array job (one child job per SRA accession, up to 400 per tissue) for download and FASTQ conversion.
2. **Fan-in / Filter**: After Stage 1 completes, a Lambda function collects successful downloads and builds the Stage 2 manifest.
3. **Fan-out Stage 2**: Submit an AWS Batch array job for STAR alignment (one child job per sample).
4. **Fan-in / Quality Filter**: Lambda collects alignment logs, filters samples with <60% uniquely mapped reads, and builds the Stage 3 manifest containing 100–200 passing samples.
5. **Stage 3**: Submit a single AWS Batch job that runs DESeq2 normalization on all passing count files for the tissue.

The 20 tissue-level state machines can run **concurrently**, subject to AWS Batch compute environment capacity.

#### 2.2 Job Dependencies

| Dependency | Mechanism |
|---|---|
| Stage 2 depends on Stage 1 (per sample) | Step Functions waits for Batch array job completion before submitting Stage 2 |
| Stage 3 depends on all Stage 2 jobs (per tissue) | Step Functions waits for entire Stage 2 array to complete; Lambda filters results |
| STAR index must exist before any Stage 2 job | One-time index build job submitted as a prerequisite; all Stage 2 jobs declare a dependency on it |

#### 2.3 Per-Sample Parallelism

- AWS Batch array jobs provide per-sample parallelism within each stage.
- **Stage 1**: Up to 400 concurrent download jobs per tissue. Total across all tissues: up to 8,000 concurrent jobs. Throttled by Batch compute environment `maxvCpus` to ~500 concurrent download containers (to avoid NCBI rate limits and excessive instance churn).
- **Stage 2**: Up to 400 concurrent alignment jobs per tissue. Throttled to ~100–150 concurrent alignment containers due to the high memory footprint of STAR (32 GB per container).
- **Stage 3**: One job per tissue (20 total), sequential within each tissue.

---

### 3. Resource Management

#### 3.1 Compute Environment Sizing

| Stage | Instance Family | vCPUs | RAM | Disk | Justification |
|---|---|---|---|---|---|
| **Stage 1: Download** | c6i.xlarge (4 vCPU, 8 GB) | 4 | 8 GB | 500 GB gp3 EBS | Download is I/O-bound; fasterq-dump needs ~17x SRA file size as temp space. Median SRA file ~2.3 GB, so ~40 GB temp needed; 500 GB handles largest files (30 GB × 17 = 510 GB). |
| **Stage 2: STAR Alignment** | r6i.4xlarge (16 vCPU, 128 GB) | 12 (of 16) | 128 GB | 200 GB gp3 EBS | STAR needs ~32 GB for the genome index in RAM; with BAM output and overhead, 128 GB provides safe headroom. 12 threads matches SLURM config. |
| **Stage 2 (alternative)**: Shared-memory | r6i.8xlarge (32 vCPU, 256 GB) running 2 STAR containers | 12 each | 128 GB each | 400 GB gp3 EBS | Load the genome index once in shared memory (`--genomeLoad LoadAndKeep`), run two STAR jobs sequentially or in parallel on the same instance. Amortizes index load time. |
| **Stage 3: DESeq2** | r6i.xlarge (4 vCPU, 32 GB) | 4 | 32 GB | 50 GB gp3 EBS | DESeq2 normalization for ~200 samples × ~60,000 genes fits in ~8–16 GB RAM. |
| **Index Build** | r6i.4xlarge (16 vCPU, 128 GB) | 8 | 128 GB | 200 GB gp3 EBS | STAR genomeGenerate with `--limitGenomeGenerateRAM 120000000000` needs ~100 GB RAM for full toplevel assembly. |

#### 3.2 Spot Instances

All stages use **EC2 Spot Instances** via AWS Batch managed compute environments:

- **Allocation strategy**: `SPOT_CAPACITY_OPTIMIZED` to minimize interruptions.
- **Instance type diversification**: Specify multiple instance types per compute environment (e.g., r6i.4xlarge, r6i.2xlarge, r5.4xlarge, r5a.4xlarge for Stage 2) to increase Spot availability.
- **Automatic retry**: AWS Batch job retries set to 3 for Stages 1 and 2. If a Spot interruption kills a job, Batch retries on a new instance.
- **On-Demand fallback**: Configure a secondary On-Demand compute environment with lower priority. Batch routes jobs to Spot first; only if Spot capacity is exhausted do jobs land on On-Demand.

**Expected Spot discount**: 60–70% off On-Demand for r6i memory-optimized instances in us-east-1.

#### 3.3 Storage Provisioning

| Storage Layer | Type | Capacity | Lifecycle |
|---|---|---|---|
| STAR genome index | S3 + EBS (or EFS for shared access) | ~30 GB | Persistent; built once, copied to each Stage 2 worker via S3 → local EBS at job start |
| SRA downloads (compressed) | EBS (ephemeral) | ~500 GB per worker | Deleted after FASTQ conversion completes |
| FASTQ files | S3 (`s3://atlas-pipeline/fastq/`) | ~120 TB total (17 TB × 7x expansion) | Deleted after alignment completes (S3 Lifecycle rule: 7 days) |
| BAM files | Not retained | — | STAR invoked with `--outSAMtype None` since only gene counts are needed, eliminating BAM output entirely |
| Gene count files | S3 (`s3://atlas-pipeline/counts/`) | ~1 GB total | Retained until DESeq2 completes; archived to Glacier after |
| Normalized matrices | S3 (`s3://atlas-pipeline/results/`) | ~500 MB total | Permanent |
| Logs | S3 + CloudWatch | ~5 GB | Permanent |

**Key optimization**: By using `--outSAMtype None` with `--quantMode GeneCounts`, STAR produces gene count tables directly without writing BAM files, reducing storage by orders of magnitude.

**Revised FASTQ storage strategy**: Instead of staging all FASTQs to S3, Stage 1 and Stage 2 can be **combined into a single container** that downloads, converts, aligns, extracts counts, and uploads only the count file to S3. This eliminates the ~120 TB intermediate FASTQ storage entirely.

---

### 4. Data Flow

#### 4.1 Combined Stage 1+2: Download → Align → Count (Per Sample)

The most storage-efficient approach merges download and alignment into a single job:

```
Container Start
  │
  ├─ 1. prefetch $SRR_ID → /scratch/$SRR_ID.sra        (download from SRA on AWS)
  ├─ 2. fasterq-dump /scratch/$SRR_ID.sra → /scratch/   (convert to FASTQ)
  ├─ 3. rm /scratch/$SRR_ID.sra                          (free SRA space)
  ├─ 4. Copy STAR index from S3 → /scratch/star_index/   (or mount from EFS)
  ├─ 5. STAR --genomeDir /scratch/star_index/ \
  │       --readFilesIn /scratch/${SRR_ID}_1.fastq /scratch/${SRR_ID}_2.fastq \
  │       --runThreadN 12 \
  │       --quantMode GeneCounts \
  │       --outSAMtype None \
  │       --outFileNamePrefix /scratch/STAR_${SRR_ID}
  ├─ 6. Upload /scratch/STAR_${SRR_ID}ReadsPerGene.out.tab → s3://atlas-pipeline/counts/${TISSUE}/${SRR_ID}/
  ├─ 7. Upload /scratch/STAR_${SRR_ID}Log.final.out → s3://atlas-pipeline/logs/${TISSUE}/${SRR_ID}/
  └─ 8. Cleanup: rm /scratch/*
```

**Alternative two-stage approach** (if debugging or reprocessing is needed): Stage 1 uploads FASTQs to S3; Stage 2 downloads them from S3. This adds ~$2,600 in S3 storage costs (120 TB × $0.023/GB/mo × 1 week / 4 weeks) but enables rerunning alignment without re-downloading from SRA.

#### 4.2 Stage 3: DESeq2 Normalization (Per Tissue)

```
Container Start
  │
  ├─ 1. aws s3 sync s3://atlas-pipeline/counts/${TISSUE}/ /data/counts/
  ├─ 2. Filter: read Log.final.out for each sample; exclude if uniquely_mapped < 60%
  ├─ 3. Build sample manifest (samples.txt) from passing samples
  ├─ 4. Run R script:
  │      - library(DESeq2)
  │      - Read ReadsPerGene.out.tab files into count matrix
  │      - DESeqDataSetFromMatrix(countData, colData, design = ~1)
  │      - estimateSizeFactors(dds)
  │      - normalized_counts <- counts(dds, normalized=TRUE)
  │      - write.table(normalized_counts, "${TISSUE}_normalized_counts.tsv")
  ├─ 5. Upload results → s3://atlas-pipeline/results/${TISSUE}/
  └─ 6. Upload QC report → s3://atlas-pipeline/results/${TISSUE}/qc_report.json
```

**Note on DESeq2 adaptation**: The existing R script uses Salmon/tximport. For STAR gene counts, replace `DESeqDataSetFromTximport` with `DESeqDataSetFromMatrix`, reading column 2 (unstranded) or column 3/4 (stranded) from `ReadsPerGene.out.tab`.

#### 4.3 Temporary Storage Lifecycle

| Data | Created | Deleted | Max Lifetime |
|---|---|---|---|
| SRA file on local disk | Start of job | After fasterq-dump completes | ~10 min |
| FASTQ on local disk | After fasterq-dump | After STAR completes | ~30 min |
| STAR index on local disk | Copied from S3/EFS at job start | Job termination | ~40 min |
| Count files on S3 | After STAR | After DESeq2 + archive | ~7 days |

---

### 5. STAR Genome Index Distribution

The STAR genome index for GRCh38 is ~27–30 GB on disk and must be loaded into RAM (~32 GB) by every alignment job.

#### 5.1 Strategy Options

| Strategy | Latency | Cost | Complexity |
|---|---|---|---|
| **A: S3 → EBS copy per job** | ~3–5 min per job (S3 throughput ~500 MB/s on r6i.4xlarge) | Minimal (S3 GET requests) | Low |
| **B: Amazon EFS shared filesystem** | ~1 min (cached after first read) | $0.30/GB/mo × 30 GB = $9/mo; but throughput costs at scale | Medium |
| **C: Pre-baked AMI** | 0 min (already on disk) | AMI storage cost ~$1.50/mo | Medium (AMI maintenance) |
| **D: FSx for Lustre linked to S3** | Sub-second (cached) | ~$140/TB/mo × 0.03 TB × duration | High |

#### 5.2 Recommended Approach: S3 Copy (Strategy A)

- **Build once**: A one-time AWS Batch job runs `STAR --runMode genomeGenerate` with the GRCh38 toplevel FASTA and Ensembl GTF, uploads the index to `s3://atlas-pipeline/reference/star_index/`.
- **Copy per job**: Each Stage 2 container runs `aws s3 sync s3://atlas-pipeline/reference/star_index/ /scratch/star_index/` at startup (~3 min for 30 GB on a well-connected instance).
- **Rationale**: Simple, no additional service dependencies, S3 transfer within us-east-1 is free. The 3-minute copy overhead is acceptable relative to the 5–20 minute alignment time per sample.

#### 5.3 Shared-Memory Optimization

For higher throughput, use `--genomeLoad LoadAndKeep` on multi-job instances:

- Run on r6i.8xlarge (256 GB RAM), start one STAR process with `--genomeLoad LoadAndKeep` to load the index into shared memory.
- Subsequent STAR processes on the same instance use `--genomeLoad LoadAndKeep` and find the index already in shared memory (load time drops from ~3 min to ~5 sec).
- This requires running multiple samples sequentially or in parallel on the same instance, which is achievable by running a wrapper script inside the container instead of one-sample-per-container.

**Trade-off**: Increases complexity and reduces fault isolation (if the instance is interrupted, multiple samples are lost). Recommended only if index load time becomes a bottleneck.

---

### 6. Error Handling

#### 6.1 Download Failures (Stage 1)

| Failure Mode | Detection | Response |
|---|---|---|
| Network timeout / SRA server error | Non-zero exit code from `prefetch` | Automatic retry (up to 3 attempts via AWS Batch `attempts` parameter) with exponential backoff |
| Corrupted SRA file | `vdb-validate` check after prefetch | Re-download; if fails 3 times, log and skip sample |
| NCBI rate limiting | HTTP 429 or throttling errors | Implement jittered backoff in wrapper script; limit concurrent downloads to ~200 |
| Disk space exhaustion | `fasterq-dump` fails with ENOSPC | Logged as permanent failure; indicates SRA file exceeds disk allocation — skip sample |

#### 6.2 Alignment Failures (Stage 2)

| Failure Mode | Detection | Response |
|---|---|---|
| STAR out-of-memory | Exit code 137 (OOM kill) or STAR error log | Retry on larger instance (r6i.8xlarge); if persistent, skip sample |
| Low mapping rate (<60% uniquely mapped) | Parse `Log.final.out`: `Uniquely mapped reads % < 60` | Mark sample as low-quality; exclude from DESeq2 but retain logs |
| Non-human sample (contamination) | Very low mapping rate (<10%) or high % unmapped | Flag and exclude; log for manual review |
| Spot interruption | AWS Batch detects instance termination | Automatic retry on new instance (up to 3 attempts) |
| Corrupted FASTQ input | STAR error log shows input read errors | Skip sample; log error |

#### 6.3 Normalization Failures (Stage 3)

| Failure Mode | Detection | Response |
|---|---|---|
| Too few passing samples (<30 per tissue) | Pre-check in R script | Abort with warning; report tissue as under-sampled |
| DESeq2 convergence failure | R error / warning messages | Log; attempt with `DESeq2::estimateSizeFactors(type="iterate")` |
| Extreme outlier samples | Cook's distance in DESeq2 | Remove outliers identified by DESeq2 and re-run normalization |

#### 6.4 Global Error Monitoring

- **CloudWatch Alarms**: Alert on job failure rate >20% per tissue, total failures >500 across pipeline.
- **Dead Letter Queue (DLQ)**: Failed jobs (after all retries exhausted) send a message to an SQS DLQ for manual inspection.
- **Dashboard**: CloudWatch dashboard showing per-tissue progress, success/failure counts, and cost accumulation.

---

### 7. Quality Filtering

#### 7.1 Pre-Alignment Filters (Applied During SRA Metadata Query)

Applied before downloading, using NCBI Entrez/SRA metadata queries:

- **Organism**: Homo sapiens (taxon ID 9606)
- **Platform**: Illumina
- **Layout**: Paired-end
- **File size**: 200 MB – 30 GB (compressed)
- **Library strategy**: RNA-Seq
- **Library source**: TRANSCRIPTOMIC

~400 samples queried per tissue to account for ~50% attrition from quality filters below.

#### 7.2 Post-Alignment Filters (Applied After STAR)

Parsed from STAR's `Log.final.out`:

| Metric | Threshold | Rationale |
|---|---|---|
| Uniquely mapped reads % | >= 60% | Below 60% suggests contamination, poor library quality, or non-human origin |
| % of reads mapped to multiple loci | <= 30% | High multi-mapping indicates repetitive/degraded libraries |
| % of reads unmapped: too short | <= 30% | Indicates adapter contamination or severe trimming |
| Number of input reads | >= 5,000,000 | Too few reads for reliable gene quantification |

#### 7.3 Sample Selection for Normalization

After applying post-alignment filters:

- Rank passing samples by uniquely mapped read percentage (descending).
- Select top 100–200 samples per tissue for DESeq2 normalization.
- If fewer than 50 samples pass, flag tissue type for manual review and expanded SRA querying.

---

### 8. Cost Estimation

#### 8.1 Compute Costs

**Stage 1+2 Combined (Download + Alignment)**:

| Parameter | Value |
|---|---|
| Samples | 7,250 |
| Instance type | r6i.4xlarge (16 vCPU, 128 GB) |
| On-Demand price | $1.008/hr |
| Spot price (est. 65% discount) | ~$0.35/hr |
| Time per sample | ~40 min (5 min download + 5 min fasterq-dump + 5 min index copy + 20 min alignment + 5 min overhead) |
| Total instance-hours | 7,250 × 0.67 hr = 4,858 hrs |
| **Spot cost** | **4,858 × $0.35 = ~$1,700** |

**STAR Index Build (one-time)**:

| Parameter | Value |
|---|---|
| Instance | r6i.4xlarge |
| Time | ~2 hours |
| **Cost** | **~$2** |

**Stage 3 (DESeq2 Normalization)**:

| Parameter | Value |
|---|---|
| Tissues | 20 |
| Instance type | r6i.xlarge (4 vCPU, 32 GB) |
| Spot price | ~$0.09/hr |
| Time per tissue | ~30 min |
| **Cost** | **20 × 0.5 hr × $0.09 = ~$1** |

#### 8.2 Storage Costs

| Item | Size | Duration | Cost |
|---|---|---|---|
| FASTQ intermediate (if separate stages) | 120 TB | 1 week | ~$650 |
| FASTQ intermediate (if combined stage) | 0 (local only) | — | $0 |
| Gene count files on S3 | ~1 GB | 1 month | < $0.03 |
| STAR index on S3 | 30 GB | 1 month | ~$0.70 |
| Final results on S3 | ~500 MB | permanent | ~$0.01/mo |
| EBS volumes (ephemeral, included in instance cost estimate) | — | — | — |
| CloudWatch Logs | ~5 GB | 1 month | ~$2.50 |

#### 8.3 Data Transfer Costs

- SRA data is hosted in us-east-1; all compute runs in us-east-1. **Intra-region S3 transfer: $0**.
- No egress to internet (results stay in S3). **Egress: $0**.

#### 8.4 Total Estimated Cost

| Component | Cost (Spot) | Cost (On-Demand) |
|---|---|---|
| Compute (combined Stage 1+2) | $1,700 | $4,900 |
| Compute (Stage 3) | $1 | $3 |
| Compute (Index build) | $2 | $2 |
| Storage (combined approach) | $3 | $3 |
| Storage (separate stages) | $653 | $653 |
| Monitoring / misc | $10 | $10 |
| **Total (combined stages, Spot)** | **~$1,716** | — |
| **Total (separate stages, Spot)** | **~$2,366** | — |
| **Total (combined stages, On-Demand)** | — | **~$4,915** |

#### 8.5 Cost Sensitivities

- **Spot price volatility**: r6i Spot prices can spike 2–3x during high demand; diversifying across r6i, r5, r5a, r7i mitigates this.
- **SRA file size distribution**: The 40-min estimate assumes median file size. The largest files (30 GB) may take 2+ hours, creating long-tail costs.
- **Retry overhead**: At 10% failure/retry rate, add ~$170 to compute costs.

---

### 9. Performance Analysis and Bottlenecks

#### 9.1 Time Behavior

**End-to-end wall-clock time** depends on parallelism:

| Concurrency | Est. Wall-Clock Time | Limiting Factor |
|---|---|---|
| 50 concurrent alignment jobs | ~97 hrs (~4 days) | Compute environment maxvCpus |
| 100 concurrent alignment jobs | ~48 hrs (~2 days) | Compute environment maxvCpus |
| 200 concurrent alignment jobs | ~24 hrs (~1 day) | Spot capacity, NCBI rate limits |
| 500 concurrent alignment jobs | ~10 hrs | Spot capacity ceiling in region |

**Critical path**: The combined download+alignment stage dominates. DESeq2 normalization (~10 hours total across all tissues if sequential, ~30 min if parallel) is negligible.

**Stage-level breakdown (per sample)**:

| Step | Duration | Bottleneck |
|---|---|---|
| `prefetch` (SRA download) | 2–10 min | Network I/O; NCBI throttling at high concurrency |
| `fasterq-dump` (SRA → FASTQ) | 2–8 min | Disk I/O (writes ~17x SRA size) |
| S3 → local index copy | 3–5 min | Network I/O (30 GB at 500 MB/s) |
| STAR alignment | 5–25 min | CPU-bound; scales with read count |
| S3 upload (counts + logs) | <10 sec | Negligible |

#### 9.2 Resource Utilization Concerns

1. **Memory underutilization on r6i.4xlarge**: STAR uses ~32 GB of the 128 GB available. The remaining 96 GB is wasted. Mitigation: use `--genomeLoad LoadAndKeep` to run 2–3 samples per instance, or use `--genomeSAsparseD 2` to reduce index RAM to ~20 GB and switch to r6i.2xlarge (64 GB). Trade-off: ~25% slower alignment with sparse suffix arrays.

2. **CPU underutilization during download/index-copy phases**: During the ~10 min of download and index copy, 12 vCPUs sit largely idle. The combined-stage approach already mitigates this versus a separate download stage, but further optimization could pipeline the index copy in parallel with the download.

3. **EBS provisioning overhead**: Each Batch job provisions a new EBS volume. For 7,250 jobs, this means 7,250 EBS create/attach/detach/delete cycles. AWS may throttle EBS operations. Mitigation: use instance store (NVMe) on instances like r6id.4xlarge, which include 1×600 GB NVMe SSD — eliminates EBS provisioning entirely and provides faster I/O.

#### 9.3 Scalability Ceilings

| Resource | Default Limit | Needed | Risk |
|---|---|---|---|
| AWS Batch max vCPUs per compute env | 256 | ~1,600 (100 × 16 vCPU) | Must request limit increase |
| EC2 Spot vCPU limit (us-east-1) | Varies by account, often 1,000–5,000 | ~2,400 peak | May need limit increase |
| S3 request rate | 5,500 GET/s, 3,500 PUT/s per prefix | ~200 PUT/s peak | No issue |
| NCBI SRA download concurrency | Undocumented; anecdotally ~200–500 | 200–500 | Rate limiting likely; needs backoff |
| EBS volume create rate | ~1,000/hr per account | ~500/hr at peak | Borderline; use NVMe instances to avoid |

#### 9.4 Identified Bottlenecks

1. **STAR index load time (3–5 min per job)**: For 7,250 jobs, cumulative wasted time = 7,250 × 4 min = 483 hours of instance time (~$169 Spot). Mitigation: shared-memory approach on larger instances, or EFS/FSx for cached access. **Benchmark needed**: Measure actual S3→EBS copy time for the index; if index can stream at 1 GB/s (r6i.4xlarge has 12.5 Gbps baseline), copy time drops to ~30 sec.

2. **NCBI download throttling**: At >200 concurrent `prefetch` calls, NCBI may impose rate limits or return errors. **Missing benchmark**: Actual throughput curve (concurrent downloads vs. per-download speed) from us-east-1 to NCBI SRA on S3. Recommend testing with 10, 50, 100, 200 concurrent downloads.

3. **Long-tail samples**: SRA files up to 30 GB may produce FASTQ files up to 200+ GB and take 60+ minutes for alignment. These long-running jobs reduce effective parallelism and delay tissue-level completion. Mitigation: set a per-job timeout of 3 hours; samples exceeding this are skipped.

4. **EBS attachment latency**: Batch job startup includes EC2 launch (~1–2 min) + container pull (~1 min) + EBS attach (~30 sec). Total cold-start overhead: ~3 min per job. At 7,250 jobs, this is significant. Mitigation: keep instances warm with Batch min vCPUs > 0 (but incurs idle costs), or use instance store volumes.

5. **Spot interruption rate**: If Spot interruption rate exceeds 10%, the retry overhead becomes significant. For memory-optimized instances, historical interruption rate is 5–15%. Mitigation: diversify across 6+ instance types; use Spot capacity-optimized allocation.

#### 9.5 Missing Benchmarks

The following measurements should be obtained during the testing phase to refine the plan:

| Benchmark | Why It Matters | How to Measure |
|---|---|---|
| S3 → local index copy time on r6i.4xlarge | Determines if index distribution is a bottleneck | Time `aws s3 cp` of 30 GB to local NVMe/EBS |
| `prefetch` throughput at varying concurrency | Determines max download parallelism | Run 10/50/100/200 concurrent prefetch jobs, measure per-job speed |
| STAR alignment time distribution | Needed for accurate scheduling and timeout config | Align 50 representative samples, plot histogram |
| `fasterq-dump` disk space vs. SRA size | Validates 500 GB EBS is sufficient | Run fasterq-dump on 10 largest SRA files, measure peak disk usage |
| STAR RAM usage with `--outSAMtype None --quantMode GeneCounts` | May be lower than default; could allow smaller instances | Monitor RSS during alignment of 5 samples |
| Container pull time for STAR image (~2 GB) | Adds to cold-start overhead | Time pull from ECR on cold r6i.4xlarge |
| Spot interruption rate for r6i.4xlarge in us-east-1 | Determines retry budget | Monitor over 48 hours during test run |

---

### 10. Testing Approach

#### 10.1 Phase 1: Single-Sample Validation (1–2 hours)

**Goal**: Verify each pipeline stage works end-to-end.

1. Pick one well-characterized SRA accession (e.g., from the `master_skrypt_sra.sh` examples: SRR13696760).
2. Run combined Stage 1+2 container locally (or on a single EC2 instance) manually.
3. Verify:
   - `prefetch` downloads successfully
   - `fasterq-dump` produces valid paired-end FASTQ files
   - STAR aligns with reasonable mapping rate (>70%)
   - `ReadsPerGene.out.tab` contains expected gene count columns
4. Run DESeq2 normalization on a pre-prepared set of 5–10 count files.
5. Verify normalized count matrix output format.

#### 10.2 Phase 2: Small-Scale Batch Test (4–8 hours)

**Goal**: Validate AWS Batch orchestration, error handling, and data flow.

1. Select **1 tissue type** with 20 known-good SRA accessions.
2. Deploy the full pipeline (Step Functions + Batch + S3).
3. Run end-to-end: download → align → normalize.
4. Validate:
   - All 20 samples complete (or fail gracefully)
   - Quality filtering correctly excludes low-quality samples
   - DESeq2 produces normalized matrix
   - Logs are captured in CloudWatch and S3
   - Cost matches estimates (20 samples × $0.35/hr × 0.67 hr = ~$4.70)

5. **Benchmark collection**: Record all timing measurements from section 9.5.

#### 10.3 Phase 3: Medium-Scale Stress Test (1–2 days)

**Goal**: Validate scaling behavior and identify bottlenecks.

1. Select **3 tissue types** with 100 accessions each (300 total samples).
2. Run all 3 tissue pipelines concurrently.
3. Monitor:
   - AWS Batch scaling behavior (instance launch time, queue depth)
   - Spot interruption frequency
   - NCBI download throttling
   - S3 request rates
   - Job success/failure rates
   - End-to-end wall-clock time
4. Tune:
   - `maxvCpus` for compute environments
   - Retry counts
   - Download concurrency limits
   - Job timeouts

#### 10.4 Phase 4: Full Production Run

**Goal**: Process all 7,250 samples across 20 tissues.

1. Submit all 20 tissue state machines.
2. Monitor dashboard for anomalies.
3. Expected duration: 1–2 days at 100–200 concurrent alignment jobs.
4. Post-run validation:
   - Each tissue has 100–200 samples in normalized matrix
   - Cross-tissue gene expression patterns match known biology (e.g., liver-specific genes high in liver, low in others)
   - Total cost within 20% of estimate (~$1,700–$2,100)

---

### 11. Container Images

#### 11.1 Stage 1+2 Container (Download + Alignment)

```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y \
    wget curl unzip \
    libncurses5-dev zlib1g-dev libbz2-dev liblzma-dev \
    python3 awscli
# SRA Toolkit
RUN wget -q https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/current/sratoolkit.current-ubuntu64.tar.gz && \
    tar xzf sratoolkit.current-ubuntu64.tar.gz && \
    cp -r sratoolkit.*/bin/* /usr/local/bin/
# STAR
RUN wget -q https://github.com/alexdobin/STAR/archive/2.7.11b.tar.gz && \
    tar xzf 2.7.11b.tar.gz && \
    cp STAR-2.7.11b/bin/Linux_x86_64_static/STAR /usr/local/bin/
COPY run_sample.sh /usr/local/bin/
ENTRYPOINT ["run_sample.sh"]
```

#### 11.2 Stage 3 Container (DESeq2)

```dockerfile
FROM rocker/r-ver:4.3
RUN R -e 'install.packages("BiocManager"); BiocManager::install(c("DESeq2"))'
RUN apt-get update && apt-get install -y python3-pip && pip3 install awscli
COPY normalize_tissue.R /usr/local/bin/
ENTRYPOINT ["Rscript", "/usr/local/bin/normalize_tissue.R"]
```

---

### 12. STAR Invocation (Adapted from SLURM Scripts)

The original SLURM script uses STAR with single-cell options (`--soloCBwhitelist`, `--soloType`). For bulk RNA-seq in this atlas, the command should be:

```bash
STAR \
  --genomeDir /scratch/star_index \
  --readFilesIn /scratch/${SRR_ID}_1.fastq /scratch/${SRR_ID}_2.fastq \
  --runThreadN 12 \
  --quantMode GeneCounts \
  --outSAMtype None \
  --outFileNamePrefix /scratch/STAR_${SRR_ID}
```

Key differences from the original SLURM scripts:
- Removed `--soloCBwhitelist`, `--soloType`, `--outSAMattributes CR UR CY UY CB UB` (single-cell specific)
- Added `--quantMode GeneCounts` (generates `ReadsPerGene.out.tab`)
- Changed `--outSAMtype BAM SortedByCoordinate` → `--outSAMtype None` (no BAM output needed)
- Kept `--runThreadN 12` (matches SLURM config)

---

### 13. Summary of Recommendations

| Decision | Recommendation | Rationale |
|---|---|---|
| Workflow engine | AWS Step Functions + AWS Batch | Native AWS, managed, handles fan-out/fan-in, Spot retries |
| Stage architecture | Combined Stage 1+2 (download+align in one container) | Eliminates ~120 TB intermediate FASTQ storage and associated costs |
| Instance type for alignment | r6i.4xlarge (Spot) with r5.4xlarge, r5a.4xlarge as alternatives | 128 GB RAM for STAR; diversified Spot pool |
| Index distribution | S3 → local EBS copy per job | Simple, no additional services, ~3 min overhead acceptable |
| BAM output | Disabled (`--outSAMtype None`) | Only gene counts needed; saves massive storage |
| Quality filter threshold | >= 60% uniquely mapped reads | Balances stringency with yield |
| Concurrency target | 100–200 concurrent alignment jobs | Balance between wall-clock time and Spot availability |
| Estimated cost | ~$1,700 (Spot) to ~$4,900 (On-Demand) | Dominated by Stage 2 compute |
| Estimated time | 1–2 days at 100–200 concurrent jobs | Limited by Spot capacity and NCBI download rates |
