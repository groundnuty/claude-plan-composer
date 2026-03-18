# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Performance-Focused Implementation Plan

**Dataset**: ~7,250 SRA files, ~17 TB compressed, 20 tissue types
**Goal**: Uniform gene expression matrices (TSV) per tissue type, normalized via DESeq2
**Region**: us-east-1 (co-located with NCBI SRA on AWS)

---

## Table of Contents

1. [Architecture Overview](#1-architecture-overview)
2. [Pipeline Orchestration](#2-pipeline-orchestration)
3. [Resource Management and Instance Sizing](#3-resource-management-and-instance-sizing)
4. [STAR Genome Index Distribution](#4-star-genome-index-distribution)
5. [Data Flow and Storage Lifecycle](#5-data-flow-and-storage-lifecycle)
6. [Error Handling](#6-error-handling)
7. [Quality Filtering](#7-quality-filtering)
8. [Cost Estimation](#8-cost-estimation)
9. [Testing Approach](#9-testing-approach)
10. [Performance Analysis: Bottlenecks, Benchmarks, and Scalability](#10-performance-analysis-bottlenecks-benchmarks-and-scalability)

---

## 1. Architecture Overview

The pipeline translates the existing HPC/SLURM scripts into a cloud-native AWS workflow. The core insight driving the architecture is that **STAR's 30 GB genome index must be amortized across many samples per worker** — spinning up a fresh instance per sample is prohibitively expensive in startup overhead.

```
┌──────────────────────────────────────────────────────────────────────┐
│                        AWS Step Functions                            │
│  (per-tissue state machine: fan-out → gather → normalize)           │
└────────────────────────┬─────────────────────────────────────────────┘
                         │ triggers
              ┌──────────▼──────────┐
              │   AWS Batch         │
              │  (Spot EC2 Fleet)   │
              │                     │
              │  Job Queue A        │   Stage 1+2: Download + Align
              │  r6i.2xlarge Spot   │   (per-sample jobs, batched to
              │  64 GB RAM          │    amortize index loading)
              │                     │
              │  Job Queue B        │   Stage 3: Normalize (per-tissue)
              │  m6i.xlarge On-Dem  │   DESeq2 R script
              └──────────┬──────────┘
                         │ reads/writes
         ┌───────────────▼───────────────────────────┐
         │               Amazon S3                    │
         │  s3://atlas-pipeline/                      │
         │  ├── reference/                            │
         │  │   ├── star-index/        (27 GB tar)    │
         │  │   └── Homo_sapiens.GRCh38.gtf           │
         │  ├── sra-lists/             (per-tissue)   │
         │  ├── counts/                               │
         │  │   └── {tissue}/{srr_id}_ReadsPerGene.out│
         │  ├── logs/                                 │
         │  │   └── {tissue}/{srr_id}/                │
         │  └── output/                               │
         │      └── {tissue}_normalized.tsv           │
         └───────────────────────────────────────────┘
```

**Key architectural decisions:**

| Decision | Choice | Rationale |
|---|---|---|
| Orchestrator | AWS Step Functions | Native fan-out/gather, retry logic, per-tissue state |
| Compute | AWS Batch on Spot EC2 | ~70% cost saving over On-Demand; Spot interruption handled by checkpointing |
| Worker model | Long-lived multi-sample workers | Amortizes 5–10 min STAR index load across 10–20 samples |
| Index delivery | S3 download on worker start | EFS too expensive for 30 GB accessed once per worker |
| Temp storage | NVMe instance store + gp3 EBS | Instance store for FASTQ scratch; EBS for index cache |
| Normalization compute | On-Demand (small) | DESeq2 is short-lived and correctness-critical; Spot not appropriate |

---

## 2. Pipeline Orchestration

### 2.1 Step Functions State Machine (per tissue)

Each tissue type gets its own Step Functions execution, triggered by a central coordinator Lambda. This provides independent progress tracking, retry scoping, and parallelism across tissues.

```
[Start]
   │
   ▼
[PrepareJobList]          Lambda: reads SRA ID list for tissue from S3,
   │                      chunks into batches of 15 samples per worker
   │
   ▼
[Map: SubmitAlignBatches] Fan-out: one AWS Batch job per chunk
   │  (maxConcurrency=80) Waits for all chunks to complete
   │
   ▼
[CheckYieldCount]         Lambda: count SRRs with mapping_rate >= threshold
   │                      If < 100 good samples: mark tissue INSUFFICIENT
   │
   ▼
[RunDESeq2Normalization]  AWS Batch job (On-Demand): DESeq2 R script
   │                      reads all count files from S3 for this tissue
   │
   ▼
[PublishOutputs]          Lambda: copy TSV to output/, write manifest
   │
   ▼
[End]
```

### 2.2 Central Coordinator

A single Lambda function (triggered manually or by EventBridge schedule) initiates one Step Functions execution per tissue. All 20 executions run concurrently, allowing cross-tissue parallelism.

```python
# coordinator/lambda_handler.py (pseudocode)
TISSUES = load_tissues_from_s3('s3://atlas-pipeline/sra-lists/')
sfn = boto3.client('stepfunctions')
for tissue in TISSUES:
    sfn.start_execution(
        stateMachineArn=STATE_MACHINE_ARN,
        name=f"{tissue}-{timestamp}",
        input=json.dumps({'tissue': tissue, 'sra_list_key': f'sra-lists/{tissue}.txt'})
    )
```

### 2.3 Per-Sample Job Design: Multi-Sample Batches

**Critical performance decision**: Rather than submitting one Batch job per SRA file (7,250 jobs), workers process **batches of 15 samples sequentially**, loading the STAR index once at container startup and reusing it for all samples in the batch.

```
Worker container lifecycle for a 15-sample batch:
  [0:00] Container starts on r6i.2xlarge
  [0:01] Download STAR index tar from S3 → /scratch/star-index/ (~5 min, ~900 MB/s peak)
  [0:06] STAR --genomeLoad LoadAndKeep → load index into shared memory (~3 min)
  [0:09] For each SRR_ID in batch:
           prefetch SRR_ID → /scratch/sra/
           fasterq-dump → /scratch/fastq/
           STAR align (--genomeLoad LoadAndKeep) → /scratch/star_out/
           upload counts file to S3
           upload log to S3
           rm -rf /scratch/fastq/ /scratch/sra/  ← clean up immediately
  [~5:30] All 15 samples done
  [5:31] STAR --genomeLoad Remove
  [5:32] Container exits
```

This amortizes the ~8-minute index startup across 15 samples, reducing per-sample overhead from ~8 min to ~32 seconds.

### 2.4 Job Submission Parameters

```json
{
  "jobDefinition": "rnaseq-align-worker:5",
  "jobQueue": "rnaseq-spot-queue",
  "containerOverrides": {
    "environment": [
      {"name": "TISSUE", "value": "liver"},
      {"name": "SRR_BATCH", "value": "SRR12345678,SRR12345679,..."},
      {"name": "S3_COUNTS_PREFIX", "value": "s3://atlas-pipeline/counts/liver/"},
      {"name": "S3_INDEX", "value": "s3://atlas-pipeline/reference/star-index.tar.gz"}
    ],
    "resourceRequirements": [
      {"type": "VCPU", "value": "8"},
      {"type": "MEMORY", "value": "58000"}
    ]
  }
}
```

### 2.5 DESeq2 Normalization Job

After all alignment batches for a tissue complete:

```bash
# deseq2_normalize.R (key invocations)
library(DESeq2)

# Collect all ReadsPerGene.out.tab files from S3 for this tissue
count_files <- aws.s3::s3find(prefix=paste0("counts/", tissue, "/"))
counts <- lapply(count_files, function(f) {
    tab <- read.table(aws.s3::s3read_using(read.table, object=f, skip=4), ...)
    setNames(tab[,2], tab[,1])  # unstranded counts
})
count_matrix <- do.call(cbind, counts)

# Filter: remove samples with total counts < 1M
keep <- colSums(count_matrix) >= 1e6
count_matrix <- count_matrix[, keep]

dds <- DESeqDataSetFromMatrix(countData=count_matrix,
                               colData=data.frame(row.names=colnames(count_matrix),
                                                  condition=rep("baseline", ncol(count_matrix))),
                               design=~1)
dds <- estimateSizeFactors(dds)
normalized <- counts(dds, normalized=TRUE)
write.table(normalized, file=output_tsv, sep="\t", quote=FALSE)
```

---

## 3. Resource Management and Instance Sizing

### 3.1 Alignment Worker: r6i.2xlarge

| Spec | Value | Rationale |
|---|---|---|
| vCPUs | 8 | STAR uses `--runThreadN 8`; saturates all cores during alignment |
| RAM | 64 GB | STAR index: ~30 GB; OS + STAR working set: ~8 GB; headroom: ~26 GB |
| Instance store | None (NVMe on r6i.2xlarge: 0) | Use gp3 EBS for scratch |
| EBS scratch | 500 GB gp3, 500 MB/s provisioned | Holds index (30 GB) + 1 sample FASTQ at a time (up to 120 GB decompressed) + safety margin |
| Network | Up to 12.5 Gbps | SRA download and S3 upload |

**Why r6i.2xlarge and not r6i.xlarge (32 GB)?**
The STAR GRCh38 index (with all contigs including unlocalized scaffolds as required by `Homo_sapiens.GRCh38.dna.toplevel.fa`) occupies **~30 GB RAM**. The 32 GB r6i.xlarge leaves <2 GB for the OS and STAR working memory, causing OOM kills. The r6i.2xlarge (64 GB) is the minimum safe choice.

**Alternative: r6i.4xlarge (128 GB, 16 vCPU)**
Would allow two concurrent STAR processes sharing the same loaded index via Linux shared memory (`--genomeLoad LoadAndKeep` writes to `/dev/shm`). However, STAR shared memory on Linux requires `--genomeLoad NoSharedMemory` or careful `ipcs`/`ipcrm` management between containers. In a Docker/Batch environment, shared memory between containers is not supported. **Stick with r6i.2xlarge, one STAR process per container.**

### 3.2 EBS Volume Configuration

```
Volume type:  gp3
Size:         500 GB
IOPS:         3,000 (default; sufficient for sequential workloads)
Throughput:   500 MB/s (provisioned; gp3 default is 125 MB/s — must provision)
```

Provisioning 500 MB/s throughput on gp3 adds ~$0.04/GB/month but is essential: `fasterq-dump` writes FASTQ at disk speed, and at 125 MB/s a 30 GB FASTQ takes 4 min to write; at 500 MB/s it takes 60 seconds.

**Cost of EBS per worker**: 500 GB × $0.08/GB/month × (5.5 hrs / 730 hrs) = **$0.030 per worker run**. Negligible.

### 3.3 Normalization Worker: m6i.xlarge

| Spec | Value |
|---|---|
| vCPUs | 4 |
| RAM | 16 GB |
| Instance type | On-Demand |
| EBS | 50 GB gp3 |

DESeq2 for 200 samples × ~60,000 genes: the count matrix is ~200 × 60,000 × 8 bytes ≈ 96 MB. R overhead and DESeq2 internals stay well within 16 GB.

### 3.4 Concurrency Limits

| Limit | Value | Notes |
|---|---|---|
| Max concurrent Batch jobs (alignment) | 500 vCPUs / 8 = 62 workers | Default Batch vCPU limit is 256 in new accounts; request 500 via Service Quotas |
| Max concurrent Step Functions Map branches | 80 per tissue × 20 tissues = 1,600 | Step Functions supports 1M open branches; not a bottleneck |
| SRA download concurrency | Up to 10 concurrent prefetch per worker | NCBI rate limits per IP: ≤ 10 concurrent SRA connections |
| S3 request rate | ~3,500 PUT/s per prefix | Partition count prefix by tissue to distribute load |

### 3.5 Spot Instance Interruption Rate

r6i.2xlarge in us-east-1 has a historical Spot interruption frequency of **< 5%** (AWS Spot Advisor, 2025). Given a ~5.5-hour average job duration, the probability of interruption during a single job is approximately 27% at 5% hourly rate. This is unacceptably high without checkpointing.

**Mitigation**: Batch jobs process samples one at a time within the loop, uploading count files to S3 immediately after each alignment. On Spot interruption, the job is retried (up to 3 times), and already-uploaded samples are skipped by checking S3 existence before re-running.

```bash
# Worker script checkpoint pattern
for SRR in $SRR_BATCH; do
    DEST="s3://atlas-pipeline/counts/${TISSUE}/${SRR}_ReadsPerGene.out.tab"
    if aws s3 ls "$DEST" > /dev/null 2>&1; then
        echo "SKIP $SRR: already exists in S3"
        continue
    fi
    run_prefetch_and_align "$SRR" || { echo "FAILED $SRR"; continue; }
    aws s3 cp "/scratch/star_out/${SRR}_ReadsPerGene.out.tab" "$DEST"
    aws s3 cp "/scratch/star_out/${SRR}Log.final.out" "s3://atlas-pipeline/logs/${TISSUE}/${SRR}Log.final.out"
    cleanup_sample "$SRR"
done
```

---

## 4. STAR Genome Index Distribution

### 4.1 Index Build (One-Time, Pre-Pipeline)

```bash
STAR \
  --runMode genomeGenerate \
  --genomeDir /ref/star-index \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
  --sjdbOverhang 99 \
  --runThreadN 16 \
  --genomeSAindexNbases 14
```

- **Instance for build**: r6i.4xlarge (128 GB, 16 vCPU), ~45 minutes, ~$0.10
- **Index size on disk**: ~27–30 GB
- **Pack and upload**:
  ```bash
  tar -czf star-index-GRCh38-110.tar.gz -C /ref star-index/
  aws s3 cp star-index-GRCh38-110.tar.gz s3://atlas-pipeline/reference/ \
      --storage-class STANDARD
  ```

### 4.2 Index Delivery to Workers

**Approach: Download from S3 at container startup (not EFS)**

Rationale for rejecting EFS:
- EFS General Purpose mode: ~100–150 MB/s max throughput per client
- 30 GB index: ~3–5 minutes download from EFS
- EFS cost: $0.30/GB/month = $9/month for 30 GB, plus data transfer to EC2 = $0.01/GB
- EFS is appropriate only if workers are long-running and reuse the mount; with Spot workers living 5–6 hours, S3 is simpler and cheaper

**S3 download speed**: r6i.2xlarge achieves up to 10 Gbps = ~1.25 GB/s. The 30 GB index tar downloads in **~24 seconds** from S3. Extraction adds ~60 seconds. Total index setup: ~90 seconds. This is negligible compared to the 5-minute index load into RAM (`--genomeLoad LoadAndKeep`).

**Worker startup sequence**:
```bash
# 1. Download and extract index (~90 seconds)
aws s3 cp s3://atlas-pipeline/reference/star-index-GRCh38-110.tar.gz /tmp/
tar -xzf /tmp/star-index-GRCh38-110.tar.gz -C /scratch/

# 2. Pre-load index into RAM (~3–5 minutes for GRCh38 toplevel)
STAR --genomeDir /scratch/star-index \
     --genomeLoad LoadAndKeep \
     --runMode alignReads \
     --outSAMtype None \
     --readFilesIn /dev/null /dev/null  # dummy alignment to trigger load

# 3. Process all samples in batch (index stays in RAM between alignments)
for SRR in $SRR_BATCH; do
    align_sample "$SRR"
done

# 4. Release index from RAM
STAR --genomeDir /scratch/star-index --genomeLoad Remove
```

**Note on `genomeLoad LoadAndKeep` in Docker**: This mode uses Linux System V shared memory (`shmget`). Docker containers by default have a 64 MB `/dev/shm` limit. Workers must be launched with `--shm-size 35g` in the Batch job definition (set via `linuxParameters.sharedMemorySize` in the Batch container definition, value in MiB: `35840`).

### 4.3 Index Caching with EBS (Optional Optimization)

For a second run or re-processing, an AMI baked with the STAR index pre-extracted to a dedicated EBS snapshot would eliminate the ~90-second download and extraction entirely. Create a "warm" AMI:

1. Launch r6i.2xlarge, attach 50 GB gp3 volume
2. Download and extract STAR index to EBS
3. Create snapshot, create AMI with this volume as a secondary EBS
4. Configure Batch compute environment to use this AMI

This reduces per-worker startup overhead by 90 seconds. With 483 total worker invocations (7,250 samples / 15 per batch), savings = 483 × 1.5 min = **~12 hours of aggregate wasted time** — worth doing for any re-processing run.

---

## 5. Data Flow and Storage Lifecycle

### 5.1 Per-Sample Data Flow

```
NCBI SRA (S3, us-east-1)
        │  prefetch (SRA protocol, ~200 MB–30 GB)
        ▼
/scratch/sra/{SRR}.sra          ← instance EBS scratch, 200 MB–30 GB
        │  fasterq-dump (expand 3–4×)
        ▼
/scratch/fastq/{SRR}_1.fastq    ← 600 MB–90 GB (delete immediately after align)
/scratch/fastq/{SRR}_2.fastq
        │  STAR alignment (~8–60 min depending on file size)
        ▼
/scratch/star_out/{SRR}ReadsPerGene.out.tab  ← ~1 MB (keep)
/scratch/star_out/{SRR}Log.final.out          ← ~5 KB (keep)
/scratch/star_out/{SRR}Aligned.sortedByCoord.out.bam  ← DO NOT PRODUCE
        │  aws s3 cp (immediate)
        ▼
s3://atlas-pipeline/counts/{tissue}/{SRR}_ReadsPerGene.out.tab
s3://atlas-pipeline/logs/{tissue}/{SRR}Log.final.out
        │  cleanup: rm -rf /scratch/fastq/ /scratch/sra/
        ▼
[Ready for next sample in batch]
```

**Critical**: Do **not** produce BAM output (`--outSAMtype None` is sufficient — `--quantMode GeneCounts` writes counts independently of BAM). BAM files for GRCh38 are ~10 GB each; storing 7,250 BAMs would require ~70 TB and $1,600/month in S3. The task only requires count matrices.

### 5.2 Scratch Space Sizing

Worst-case single sample:
- SRA file: 30 GB (upper bound per spec)
- FASTQ expansion (paired-end): 30 GB × 4 = 120 GB
- STAR index: 30 GB
- STAR working memory: ~8 GB

**Peak scratch requirement**: 30 + 120 + 30 + 8 = **188 GB**
**EBS volume size**: 500 GB provides 2.7× headroom, accommodating unexpected large files and OS overhead.

However, the average sample is ~2.3 GB compressed (17 TB / 7,250). For the median case, scratch use is ~20 GB, leaving abundant room. The 500 GB volume is sized for the 99th-percentile worst case.

### 5.3 S3 Storage Lifecycle

| Stage | Data | Size | Retention |
|---|---|---|---|
| Active pipeline | Reference (index tar, GTF) | ~30 GB | Permanent |
| Active pipeline | SRA lists, manifests | < 1 MB | Permanent |
| Pipeline in progress | Count files (per sample) | ~1 MB × 7,250 = 7.25 GB | Permanent |
| Pipeline in progress | Log files | ~5 KB × 7,250 = 36 MB | Permanent |
| Final output | Normalized TSVs (per tissue) | ~500 MB × 20 = 10 GB | Permanent |
| Intermediate | FASTQ, SRA files | Never stored in S3 | N/A (EBS only) |

**S3 Intelligent-Tiering** is not needed — total S3 data is under 50 GB permanent, plus 30 GB reference. Total S3 cost is negligible (~$2/month).

### 5.4 Cleanup Policy

Workers clean up immediately after each sample (FASTQ + SRA). At job completion, all EBS scratch data is lost (Batch terminates the container). No S3 lifecycle policies needed for intermediate data because intermediates never reach S3.

Reference data (STAR index tar, GTF) on S3 uses `STANDARD` storage class — access patterns during pipeline execution are frequent and high-bandwidth.

---

## 6. Error Handling

### 6.1 Error Taxonomy and Responses

| Error Type | Detection | Response |
|---|---|---|
| SRA download failure (network/NCBI outage) | `prefetch` exit code ≠ 0 | Retry up to 3× with exponential backoff (30s, 120s, 480s) |
| `fasterq-dump` failure | Exit code ≠ 0 or output file missing | Retry up to 2× |
| STAR OOM kill | Exit code 137 | Log as FAILED, skip sample, continue batch |
| Low mapping rate (< 50%) | Parse `Log.final.out` for `% of reads mapped to multiple loci` | Mark sample REJECTED in manifest, do not include in DESeq2 |
| False positive (non-human data) | Mapping rate < 10% | Mark as CONTAMINATED, log warning |
| Spot interruption | Batch automatically retries job | Checkpoint skip logic re-uses already-uploaded count files |
| DESeq2 < 100 samples | Count files after QC filter | Trigger additional SRR sampling from reserve list (up to 400 per tissue) |
| S3 upload failure | `aws s3 cp` exit code ≠ 0 | Retry up to 5× (boto3 retry policy); S3 is highly reliable |
| Batch job timeout | Job runs > 8 hours | Terminate and fail; investigate if systemic |

### 6.2 Mapping Rate Failure Handling

STAR's `Log.final.out` contains the line:
```
                        Uniquely mapped reads % |	82.14%
```

Worker script checks this immediately after alignment:

```bash
MAPPING_RATE=$(grep "Uniquely mapped reads %" \
    /scratch/star_out/${SRR}Log.final.out | \
    awk '{print $NF}' | sed 's/%//')

if (( $(echo "$MAPPING_RATE < 50" | bc -l) )); then
    echo "WARN: $SRR mapping rate ${MAPPING_RATE}% below threshold — REJECTED"
    # Upload log but NOT count file
    aws s3 cp "/scratch/star_out/${SRR}Log.final.out" \
        "s3://atlas-pipeline/logs/${TISSUE}/${SRR}Log.final.out"
    aws s3 cp /dev/stdin \
        "s3://atlas-pipeline/rejected/${TISSUE}/${SRR}.rejected" \
        <<< "mapping_rate=${MAPPING_RATE}"
    continue  # skip to next sample in batch
fi
```

### 6.3 Batch-Level Retry Strategy

AWS Batch job retry configuration:
```json
{
  "attempts": 3,
  "evaluateOnExit": [
    {
      "onStatusReason": "Host EC2*terminated",
      "action": "RETRY"
    },
    {
      "onReason": "CannotPullContainerError*",
      "action": "RETRY"
    },
    {
      "onExitCode": "1",
      "action": "FAILED"
    }
  ]
}
```

Spot interruptions (`Host EC2*terminated`) trigger automatic retry. Application errors (exit code 1) do not retry at Batch level — the worker script handles per-sample retries internally.

### 6.4 Dead Letter and Monitoring

- Failed jobs (after all retries exhausted) publish to an SNS topic → email/PagerDuty alert
- A DynamoDB table tracks per-SRR status: `{srr_id, tissue, status, mapping_rate, timestamp}`
- A daily Lambda reads DynamoDB and emits CloudWatch custom metrics: `AcceptedSamples`, `RejectedSamples`, `FailedSamples` per tissue
- CloudWatch alarm fires if `FailedSamples` for any tissue exceeds 20% of submitted

---

## 7. Quality Filtering

### 7.1 Filtering Strategy

Quality cannot be determined before alignment (SRA metadata is unreliable), so filtering is purely post-alignment.

**Primary filter**: Uniquely mapping rate ≥ 50%
**Rationale**: GTEx (the gold standard for human tissue expression atlases) uses 70% as a threshold. Given that NCBI SRA contains legacy libraries, stranded/unstranded mismatches, and polyA/total RNA mixtures, 50% is a pragmatic floor that excludes clearly wrong data while retaining borderline samples.

**Secondary filters** (implemented in DESeq2 pre-processing step):
- Total count ≥ 1,000,000 reads (library size filter)
- Number of detected genes (count > 0) ≥ 10,000 (complexity filter)

```R
# DESeq2 preprocessing QC
total_counts <- colSums(count_matrix)
detected_genes <- colSums(count_matrix > 0)
keep <- total_counts >= 1e6 & detected_genes >= 1e4
cat(sprintf("QC filter: keeping %d/%d samples\n", sum(keep), ncol(count_matrix)))
count_matrix <- count_matrix[, keep]
```

### 7.2 Reserve Sampling Logic

The pipeline samples up to 400 SRR IDs per tissue to yield 100–200 good-quality samples after filtering. The reserve list (IDs 201–400) is activated if the primary yield (IDs 1–200) produces fewer than 100 accepted samples after alignment QC.

Step Functions handles this with a conditional branch:

```
[CheckYieldCount]
    │
    ├─(count < 100)──► [SubmitReserveBatches] ──► [CheckYieldCount again]
    │
    └─(count >= 100)─► [RunDESeq2Normalization]
```

A second reserve (IDs 401–600, if available) can be added similarly, but this is unlikely to be needed for well-represented tissues.

### 7.3 Minimum Sample Enforcement

If a tissue yields fewer than 50 accepted samples even after the reserve list is exhausted, the tissue is flagged in the output manifest with `status: INSUFFICIENT`. The pipeline does not run DESeq2 for insufficient tissues — normalization with very few samples is statistically unreliable and downstream users should be warned.

---

## 8. Cost Estimation

### 8.1 Throughput and Duration Assumptions

| Parameter | Value | Basis |
|---|---|---|
| Average SRA file size | 2.3 GB compressed | 17 TB / 7,250 files |
| Average FASTQ size per sample | ~8 GB (paired FASTQ) | ~3.5× expansion |
| STAR alignment time (median sample) | 30 min | ~150M paired reads, 8 threads, GRCh38 |
| STAR alignment time (95th pctile) | 90 min | Large files (30 GB SRA) |
| Download time per sample | 3–5 min | 2.3 GB from NCBI SRA over S3 |
| Batch size | 15 samples/worker | See §2.3 |
| Worker run time | 15 × (3+30) min + 8 min startup = ~9 hrs | Median case |
| Workers needed | 7,250 / 15 = 484 workers | |
| Max concurrent workers (500 vCPU limit) | 62 workers | 500 vCPU / 8 vCPU per worker |
| Wall-clock time (fully parallel) | 484 / 62 × 9 hrs ≈ 70 hrs | ~3 days end-to-end |

### 8.2 Compute Costs

**EC2 Spot (r6i.2xlarge, us-east-1, ~$0.13/hr Spot)**

| Item | Calculation | Cost |
|---|---|---|
| Worker compute | 484 workers × 9 hrs × $0.13/hr | $566 |
| Index build (one-time) | 1 × r6i.4xlarge × 1 hr × $0.23 Spot | $0.23 |
| DESeq2 normalization | 20 tissues × 1 hr × m6i.xlarge On-Demand $0.192/hr | $3.84 |
| Spot interruption overhead (+10%) | | $57 |
| **Total compute** | | **~$627** |

**EBS Storage**

| Item | Calculation | Cost |
|---|---|---|
| Worker EBS (500 GB gp3, ~9 hrs) | 484 workers × 500 GB × (9/730) mo × $0.08/GB/mo | $23.9 |
| EBS throughput provisioning | 484 × 500 GB × 375 MB/s provision × (9/730) mo × $0.040/MB/s/mo | $1.1 |
| **Total EBS** | | **~$25** |

**S3 Storage and Requests**

| Item | Cost |
|---|---|
| Reference storage (30 GB, permanent) | $0.69/mo |
| Count files + logs (7.5 GB) | $0.17/mo |
| Output TSVs (10 GB) | $0.23/mo |
| S3 GET requests (index downloads: 484 × $0.0004) | $0.19 |
| S3 PUT requests (count files: 7,250 × $0.005/1000) | $0.04 |
| **Total S3 (one-time run + 1 month storage)** | **~$1.32** |

**Data Transfer**

| Item | Calculation | Cost |
|---|---|---|
| SRA download (NCBI SRA on AWS → EC2, same region) | Free (NCBI SRA is in us-east-1, same as compute) | $0 |
| S3 → EC2 (index download: 484 × 30 GB) | Free (S3 → EC2 in same region) | $0 |
| EC2 → S3 (count files + logs: ~7.5 GB total) | Free (EC2 → S3) | $0 |

**Total Estimated Cost: ~$655 for the full 7,250-sample run**

This breaks down to approximately **$0.09 per sample**.

### 8.3 Cost Sensitivity

| Scenario | Cost Estimate |
|---|---|
| All On-Demand (r6i.2xlarge, $0.504/hr) | ~$2,200 |
| Spot + 20% interruption overhead | ~$700 |
| Spot (baseline) | ~$655 |
| Using r6i.4xlarge instead (2× cost) | ~$1,300 |

**Recommendation**: Spot with interruption checkpointing gives the best cost-to-reliability ratio. Request a Savings Plan or Reserved Instance only if this pipeline runs monthly.

---

## 9. Testing Approach

### 9.1 Stage 1: Local Docker Test (< 1 hour)

Before touching AWS, validate the worker container locally with 2–3 small SRA files (< 1 GB each) from diverse tissues.

```bash
docker run --rm \
  -e SRR_BATCH="SRR000001,SRR000002" \
  -e TISSUE="liver" \
  -e S3_COUNTS_PREFIX="s3://atlas-pipeline-test/counts/liver/" \
  --shm-size 35g \
  -v ~/.aws:/root/.aws \
  rnaseq-worker:latest
```

Verify:
- [ ] STAR index downloads and extracts correctly
- [ ] `genomeLoad LoadAndKeep` succeeds with `--shm-size 35g`
- [ ] `prefetch` + `fasterq-dump` produce paired FASTQ
- [ ] STAR alignment produces `ReadsPerGene.out.tab` with non-zero counts
- [ ] Count files appear in S3
- [ ] Scratch cleanup works (no FASTQ left after sample)
- [ ] Checkpoint logic skips already-uploaded SRRs on re-run

### 9.2 Stage 2: AWS Batch Smoke Test (1 day, < $20)

Submit 5 Batch jobs, each processing 3 samples from 5 different tissues (15 samples total).

```bash
# Submit test batch
python submit_batch.py \
  --tissue liver --srr-list test-data/liver-test.txt --batch-size 3 \
  --queue rnaseq-spot-queue-test \
  --job-definition rnaseq-align-worker:5
```

Verify:
- [ ] Jobs complete successfully (< 2 hrs each)
- [ ] CloudWatch logs show correct progress
- [ ] DynamoDB status table populated correctly
- [ ] S3 count files are well-formed (`wc -l` ≈ 60,714 for GRCh38 annotation)
- [ ] STAR `Log.final.out` reports mapping rate > 50% for known good samples
- [ ] Spot interruption simulation: manually terminate an instance, verify retry succeeds and skips completed samples

### 9.3 Stage 3: Per-Tissue Pilot Run (1 week, < $100)

Run 2 tissues end-to-end (e.g., liver and brain) through the full pipeline:
- Alignment of 30–40 samples per tissue
- DESeq2 normalization
- Output TSV validation

Validate DESeq2 output:
```R
# Sanity checks on normalized matrix
mat <- read.table("liver_normalized.tsv", sep="\t", header=TRUE)
stopifnot(nrow(mat) > 50000)           # gene count
stopifnot(ncol(mat) >= 30)             # sample count
stopifnot(all(mat >= 0))               # non-negative
stopifnot(var(colSums(mat)) < 1e10)    # size factors applied (columns ~equalized)
hist(log2(rowMeans(mat) + 1))          # should show bimodal: unexpressed + expressed
```

Cross-reference a known highly-expressed liver gene (ALB, ENSG00000163631) — should have high normalized counts in liver but not brain.

### 9.4 Stage 4: Scalability Test (2 days, < $200)

Run 5 tissues in parallel (max concurrency):
- Monitor Spot interruption rate
- Measure actual wall-clock time vs. estimate
- Verify Batch autoscaling responds correctly (no queue backup > 2 hrs)
- Check DynamoDB for any unexpected FAILED statuses

Calibrate estimates:
- Measure actual median alignment time (update §8.1 if different)
- Measure actual EBS I/O utilization (adjust gp3 throughput if needed)
- Check if 500 MB/s EBS throughput is ever saturated (CloudWatch `VolumeWriteBytes`)

### 9.5 Stage 5: Full Production Run

After pilot validation:
1. Submit all 20 tissues simultaneously via coordinator Lambda
2. Monitor via CloudWatch dashboard
3. Run for ~3 days (70 hrs estimated wall clock)
4. Validate all 20 output TSVs

---

## 10. Performance Analysis: Bottlenecks, Benchmarks, and Scalability

### 10.1 Critical Path and Time Budget

For the median sample (2.3 GB SRA, 150M read pairs):

| Step | Duration | Parallelizable? |
|---|---|---|
| S3 index download + extract | 2 min | Per-worker, once |
| STAR index load into RAM | 5 min | Per-worker, once |
| `prefetch` SRR file | 3 min | Sequential within batch |
| `fasterq-dump` conversion | 4 min | Sequential within batch |
| STAR alignment | 30 min | Sequential within batch |
| S3 upload (count + log) | 5 sec | Negligible |
| Cleanup | 30 sec | Negligible |
| **Per-sample amortized startup cost** | 0.5 min (7 min / 15 samples) | — |
| **Per-sample total** | ~38 min | — |

**Wall-clock estimate**: With 62 concurrent workers, each processing 15 samples (~9.5 hrs per worker), and 484 total workers needed: 484 / 62 ≈ 7.8 batches → **~74 hours** (3.1 days).

### 10.2 Bottleneck Analysis

#### Bottleneck 1: STAR Index Load Time (HIGH IMPACT)

**Problem**: Loading GRCh38 `toplevel` STAR index (which includes all scaffolds and alternate contigs) takes 5–8 minutes per worker. With a batch size of 5 (instead of 15), overhead would be 1–1.6 min per sample instead of 32 sec — a 3–5× throughput hit.

**Mitigation**: Batch size 15 reduces per-sample overhead to ~32 sec. Going to batch size 20+ risks OOM if large samples arrive; 15 is the safe maximum.

**Missing benchmark**: The exact load time for `Homo_sapiens.GRCh38.dna.toplevel.fa` STAR index is not well-documented for r6i.2xlarge. The toplevel assembly includes ~3,000 sequences (vs ~25 for primary assembly). **Measure this in Stage 2 testing.** If load time exceeds 10 minutes, consider using the primary assembly index instead (loses ~3% of reads mapping to alternate contigs — acceptable for a baseline atlas).

#### Bottleneck 2: `fasterq-dump` I/O Throughput (MEDIUM IMPACT)

**Problem**: `fasterq-dump` is CPU-bound during decompression and I/O-bound during FASTQ writing. At 125 MB/s (gp3 default), writing a 30 GB FASTQ pair takes 4 minutes. This is on the critical path per sample.

**Mitigation**: Provision 500 MB/s EBS throughput (addressed in §3.2). With 500 MB/s, writing drops to 60 seconds.

**Additional tuning**: `fasterq-dump --mem 8GB --threads 6` enables parallel decompression. This consumes 6 of 8 vCPUs during the conversion step, which is fine since STAR is not running simultaneously.

**Missing benchmark**: Confirm `fasterq-dump` throughput on gp3 with 500 MB/s vs. NVMe instance store. Consider switching to r6id.2xlarge (has 474 GB NVMe instance store, ~1.5 GB/s sequential write) if EBS throughput remains a bottleneck. r6id.2xlarge is ~$0.02/hr more on Spot but eliminates EBS throughput costs.

#### Bottleneck 3: NCBI SRA Download Rate (MEDIUM IMPACT)

**Problem**: `prefetch` uses NCBI's SRA protocol, which is throttled server-side. Observed rates from NCBI SRA on AWS are typically 100–500 MB/s per stream, but can be lower during peak hours.

**Mitigation**:
- Use `prefetch --max-size 30g` to set size limits
- Run prefetch for the next sample while STAR is aligning the current one (pipeline overlap):

```bash
# Overlapped prefetch + align
for i in "${!BATCH[@]}"; do
    SRR="${BATCH[$i]}"
    NEXT_SRR="${BATCH[$((i+1))]}"

    # Start prefetching next sample in background
    [ -n "$NEXT_SRR" ] && prefetch "$NEXT_SRR" --output-directory /scratch/sra &
    PREFETCH_PID=$!

    # Align current sample (foreground)
    run_align "$SRR"

    # Wait for prefetch to finish before next iteration
    wait $PREFETCH_PID
done
```

This hides the 3–5 minute download latency behind the 30-minute alignment, improving per-sample throughput by ~10%.

**Missing benchmark**: Measure actual `prefetch` throughput for large (10–30 GB) SRA files in us-east-1. Some large SRA files are not stored on AWS and require external download — these would be significantly slower. Check `vdb-dump --info SRR_ID | grep Location` to confirm S3 storage before submission.

#### Bottleneck 4: Batch Job Queue Depth (LOW IMPACT)

**Problem**: Submitting 484 jobs simultaneously to AWS Batch may cause scheduling latency. Batch processes job submissions asynchronously; there's no documented queue depth limit, but empirically > 1,000 jobs per queue per account can cause 5–15 minute scheduling delays for the last jobs.

**Mitigation**: Distribute jobs across 4 job queues (one per 5 tissues) with 121 jobs each. Cross-queue submission is parallelized in the Step Functions Map state.

**Scalability ceiling**: AWS Batch vCPU limit defaults to 256 in new accounts. At 8 vCPU/worker, this limits concurrency to 32 workers. **Request a Service Quota increase to 500–1,000 vCPU before the production run.** At 1,000 vCPU (125 workers), wall-clock drops to ~37 hours.

#### Bottleneck 5: DESeq2 Memory for Large Tissue Cohorts (LOW IMPACT)

**Problem**: If the reserve list is exhausted and 400 samples are submitted per tissue, the count matrix for DESeq2 is 400 × 60,714 integers = ~96 MB. This is well within 16 GB. However, DESeq2 also creates intermediate matrices during `estimateSizeFactors` and model fitting. For 400 samples, peak memory is ~3–4 GB — safely within m6i.xlarge's 16 GB.

**Scalability ceiling**: DESeq2 scales O(n_samples) in memory. For >1,000 samples, memory would approach 8–10 GB. The m6i.xlarge handles up to ~700 samples safely; above that, switch to m6i.2xlarge (32 GB).

#### Bottleneck 6: S3 Request Rate During Mass Upload (LOW IMPACT)

**Problem**: At peak, 62 workers simultaneously uploading count files could generate ~124 S3 PUT requests/second (2 files per sample × 2 concurrent uploads per worker). S3 supports 3,500 PUTs/prefix/second — no bottleneck at this scale.

**Scalability ceiling**: If concurrency exceeds 1,750 workers (highly unlikely), distribute uploads across multiple S3 prefixes (already done by tissue).

### 10.3 Scalability Summary

| Dimension | Current Ceiling | Mitigation if Needed |
|---|---|---|
| vCPU quota | 256 (default) → 500 (requested) | Service Quota increase to 1,000 |
| Concurrent workers | 62 (at 500 vCPU) | Request 1,000 vCPU → 125 workers |
| Wall-clock at 500 vCPU | ~74 hours | Acceptable for a one-time build |
| Wall-clock at 1,000 vCPU | ~37 hours | Available via quota increase |
| EBS throughput | 500 MB/s per volume | Switch to r6id.2xlarge (NVMe) if bottlenecked |
| STAR index load | 5–8 min (unverified for toplevel) | Benchmark and consider primary assembly |
| DESeq2 memory | ~4 GB for 400 samples | m6i.xlarge sufficient; upgrade to 2xlarge if needed |
| S3 PUT rate | 124/s vs. 3,500/s ceiling | No action needed |

### 10.4 Missing Benchmarks (Must Measure During Testing)

The following benchmarks are **unknown** and must be measured empirically during Stage 2 testing before committing to full-scale production:

1. **STAR index load time for `toplevel` assembly on r6i.2xlarge** — could be 5 min (primary) to 15 min (toplevel). This directly affects optimal batch size.

2. **`fasterq-dump` throughput on gp3 500 MB/s vs. NVMe** — determines whether EBS provisioning is sufficient or r6id is needed.

3. **`prefetch` download rate for large SRA files (> 10 GB)** — determines whether pipelined prefetch is necessary or sufficient headroom exists.

4. **Actual STAR alignment time distribution** — the 30-min median assumes 150M read pairs. The SRA dataset includes files from 200 MB to 30 GB; the 95th percentile is estimated at 90 min but unverified.

5. **Spot interruption rate for r6i.2xlarge in us-east-1** — historical data suggests < 5%/hr, but current market conditions may differ. If > 10%/hr, consider On-Demand or Reserved for alignment jobs and use Spot only for the download step.

6. **DESeq2 runtime for 200 samples** — expected < 10 min, but should be verified. If > 30 min, the m6i.xlarge On-Demand cost remains negligible ($0.096) but the Step Functions timeout must be set appropriately.

### 10.5 Risk Register

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| STAR OOM on large samples (memory > 64 GB) | Low (< 1%) | Medium | Monitor Batch job exit codes; add `--limitBAMsortRAM` / set `STAR_LIMIT_GENOME_GENERATE_RAM` |
| NCBI SRA access throttling at scale | Medium | Medium | Limit prefetch parallelism to 10/worker; stagger job starts |
| Spot price spike above On-Demand | Low | High | Set Spot bid cap at On-Demand price; Batch falls back automatically |
| Non-human contamination > 20% of samples | Medium (per spec) | Medium | Post-alignment QC rejects these; reserve list absorbs yield loss |
| AWS Batch service disruption | Very Low | High | Maintain idempotent checkpoint — rerun is safe |
| DESeq2 convergence failure | Very Low | Low | Falls back to `useT=TRUE` option; log warning |
| GRCh38 toplevel assembly too slow to index-load | Medium | High | **Benchmark first**; alternative: use primary assembly STAR index |

---

## Appendix A: Reference Data Sizes

| File | Size | Source |
|---|---|---|
| `Homo_sapiens.GRCh38.dna.toplevel.fa` | ~3.1 GB compressed, ~54 GB uncompressed | Ensembl release 110 |
| `Homo_sapiens.GRCh38.110.gtf` | ~1.3 GB compressed | Ensembl release 110 |
| STAR index (toplevel, sjdbOverhang=99) | ~27–30 GB | Built from above |
| STAR index (primary assembly only) | ~25–27 GB | Smaller alternative |

---

## Appendix B: Docker Image Contents

```dockerfile
FROM ubuntu:22.04

# Install system dependencies
RUN apt-get update && apt-get install -y \
    wget curl awscli parallel bc \
    libncurses5-dev libz-dev libbz2-dev liblzma-dev

# STAR 2.7.11a
RUN wget https://github.com/alexdobin/STAR/releases/download/2.7.11a/STAR_2.7.11a.tar.gz \
    && tar -xzf STAR_2.7.11a.tar.gz \
    && mv STAR_2.7.11a/bin/Linux_x86_64_static/STAR /usr/local/bin/

# SRA Toolkit 3.1.1
RUN wget https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.1.1/sratoolkit.3.1.1-ubuntu64.tar.gz \
    && tar -xzf sratoolkit.3.1.1-ubuntu64.tar.gz \
    && cp sratoolkit.3.1.1-ubuntu64/bin/{prefetch,fasterq-dump,vdb-dump} /usr/local/bin/

# R and DESeq2 (for normalization job — separate Dockerfile in practice)
RUN apt-get install -y r-base \
    && R -e "install.packages('BiocManager'); BiocManager::install('DESeq2')"

COPY scripts/worker.sh /usr/local/bin/worker.sh
ENTRYPOINT ["/usr/local/bin/worker.sh"]
```

---

## Appendix C: 20 Tissue Types

Based on representative GTEx/HPA tissue categories (as would be found in `tissues_list.txt`):

1. Brain (cortex)
2. Brain (cerebellum)
3. Heart (left ventricle)
4. Liver
5. Kidney (cortex)
6. Lung
7. Skeletal muscle
8. Adipose tissue
9. Whole blood
10. Spleen
11. Pancreas
12. Thyroid
13. Ovary
14. Testis
15. Colon (sigmoid)
16. Small intestine
17. Skin (sun-exposed)
18. Breast
19. Adrenal gland
20. Esophagus (mucosa)

---

## Appendix D: Step Functions State Machine (Abridged JSON)

```json
{
  "Comment": "RNA-seq alignment and normalization for one tissue",
  "StartAt": "PrepareJobList",
  "States": {
    "PrepareJobList": {
      "Type": "Task",
      "Resource": "arn:aws:lambda:us-east-1:ACCOUNT:function:rnaseq-prepare-jobs",
      "ResultPath": "$.batches",
      "Next": "SubmitAlignBatches"
    },
    "SubmitAlignBatches": {
      "Type": "Map",
      "ItemsPath": "$.batches",
      "MaxConcurrency": 80,
      "Iterator": {
        "StartAt": "SubmitBatchJob",
        "States": {
          "SubmitBatchJob": {
            "Type": "Task",
            "Resource": "arn:aws:states:::batch:submitJob.sync",
            "Parameters": {
              "JobName.$": "States.Format('align-{}-{}', $.tissue, $.batch_id)",
              "JobDefinition": "rnaseq-align-worker:5",
              "JobQueue": "rnaseq-spot-queue",
              "ContainerOverrides": {
                "Environment.$": "$.env_vars",
                "ResourceRequirements": [
                  {"Type": "VCPU", "Value": "8"},
                  {"Type": "MEMORY", "Value": "58000"}
                ]
              },
              "RetryStrategy": {"Attempts": 3}
            },
            "End": true
          }
        }
      },
      "Next": "CheckYieldCount"
    },
    "CheckYieldCount": {
      "Type": "Task",
      "Resource": "arn:aws:lambda:us-east-1:ACCOUNT:function:rnaseq-check-yield",
      "Next": "YieldSufficient"
    },
    "YieldSufficient": {
      "Type": "Choice",
      "Choices": [
        {
          "Variable": "$.accepted_count",
          "NumericGreaterThanEquals": 100,
          "Next": "RunDESeq2"
        },
        {
          "Variable": "$.reserve_available",
          "BooleanEquals": true,
          "Next": "SubmitReserveBatches"
        }
      ],
      "Default": "MarkInsufficient"
    },
    "RunDESeq2": {
      "Type": "Task",
      "Resource": "arn:aws:states:::batch:submitJob.sync",
      "Parameters": {
        "JobName.$": "States.Format('deseq2-{}', $.tissue)",
        "JobDefinition": "rnaseq-deseq2:3",
        "JobQueue": "rnaseq-ondemand-queue"
      },
      "Next": "PublishOutputs"
    },
    "PublishOutputs": {
      "Type": "Task",
      "Resource": "arn:aws:lambda:us-east-1:ACCOUNT:function:rnaseq-publish",
      "End": true
    },
    "MarkInsufficient": {
      "Type": "Task",
      "Resource": "arn:aws:lambda:us-east-1:ACCOUNT:function:rnaseq-mark-insufficient",
      "End": true
    }
  }
}
```
