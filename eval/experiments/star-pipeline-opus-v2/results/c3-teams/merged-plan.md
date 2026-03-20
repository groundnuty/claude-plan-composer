# Merged Plan: AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

## Executive Summary

This plan describes an AWS-native architecture for uniformly processing ~7,250 publicly available RNA-seq samples from the NCBI SRA into normalized gene expression matrices across 20 human tissue types. The architecture builds on the validated design from Kica et al. (2024, 2025) — EC2 spot workers pulling SRA IDs from an SQS queue, with STAR index served via NFS — incorporating experimentally validated optimizations (early stopping, 8-vCPU right-sizing, Ensembl release 111 index, `--outSAMtype None`). Estimated cost: ~$400–475 with spot instances for the full dataset; estimated wall-clock time: ~22 hours with 50 workers.

This merged plan integrates the strongest elements from four specialized analyses: critical architectural review, performance optimization, portability assessment, and reliability engineering.

---

## 1. Architecture Overview

### 1.1 High-Level Design

```
                                    NFS on EC2 instance (c6in.xlarge)
                                    ┌─────────────┐
                                    │ STAR index   │
                                    │ (29.5 GiB)   │
                                    └──────┬───────┘
                                           │ mount
NCBI SRA ──► Metadata ──► SQS Queue ──► EC2 Spot Workers (AutoScaling Group)
  (S3)        Query         (SRA IDs)     │  prefetch → fasterq-dump → STAR
                                          │
                                          ├──► S3: GeneCounts + logs
                                          ├──► DynamoDB: metadata/status
                                          └──► CloudWatch: metrics

                           After all alignment completes:
                           R/DESeq2 normalization (per tissue) ──► S3: TSV matrices
```

### 1.2 AWS Services

| Service | Role | Rationale |
|---|---|---|
| **EC2 Spot** (r7a.2xlarge) | Worker instances: download, convert, align | Best cost-efficiency per Kica et al. Table 1; 8 physical cores avoid SMT inefficiency |
| **Auto Scaling Group** | Manage fleet of 50 workers (max 60) | Allows spot replacement and scale-out |
| **SQS** | Job queue holding SRA IDs + Dead Letter Queue | Pull-based model naturally load-balances across heterogeneous file sizes |
| **S3** | Store gene count files, logs, normalized matrices, index backup | Durable (11 nines), negligible cost for this data volume |
| **DynamoDB** | Track per-sample processing status, per-tissue accounting | Idempotency checks, resume capability, normalization triggers |
| **NFS on EC2** (c6in.xlarge) | Serve STAR genome index to workers | Validated: serves 50 workers in ~14 min [Source: performance] |
| **CloudWatch** | Instance-level CPU/memory metrics, alarms | Operational visibility |
| **ECR** | Store Docker image with pipeline tools | Reproducibility and portability [Source: portability] |
| **Terraform** | Infrastructure as code | Reproducible deployment and teardown |

### 1.3 Key Architecture Decisions

| Decision | Choice | Rationale | Trade-offs considered [Source: critical-review] |
|---|---|---|---|
| EC2+SQS vs AWS Batch | EC2+SQS | Validated at scale (7,216 files); simpler; lower per-job overhead | AWS Batch provides managed retry/dependency but adds abstraction. For simple linear pipelines, custom SQS is adequate. |
| EC2 vs Fargate | EC2 | 50% cheaper than Fargate ($96 vs $127 for 1K files, Kica et al. 2025) | Fargate eliminates instance management; viable for smaller/intermittent runs |
| Custom SQS vs Nextflow | Custom SQS | Validated; no additional learning curve | Nextflow Tower + AWS Batch gives better observability for free; recommended if pipeline will be reused across projects [Source: portability] |
| STAR vs Salmon | STAR | Project requires full genome alignment | Salmon is 10-20x faster with 1 GB RAM; would reduce cost from ~$500 to ~$50; scientifically adequate for gene-level quantification [Source: critical-review] |

---

## 2. Pipeline Stages in Detail

### 2.1 Stage 0: Reference Preparation (One-Time)

**STAR Genome Index Generation:**

```bash
STAR --runMode genomeGenerate \
     --runThreadN 8 \
     --genomeDir /data/star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 60000000000
```

- **Input**: `Homo_sapiens.GRCh38.dna.toplevel.fa` + GTF annotations (Ensembl release 111)
- **Output**: ~29.5 GiB genome index
- **Instance**: r7a.2xlarge (64 GiB RAM), ~1 hour
- Store index on NFS EBS volume and upload to S3 for backup/disaster recovery

**Critical: Use Ensembl release 111, not 108.** Release 111 produces a 29.5 GiB index (vs 85 GiB for release 108), runs 12x faster on average, and yields nearly identical mapping rates (<1% mean difference). Using the old index wastes ~$150 extra on larger instances and slower alignment. [Source: critical-review]

**Warning**: The GTF annotation version must match the genome release. Using release 111 FASTA with release 108 GTF (or vice versa) would silently produce incorrect gene counts. Verify both files come from the same Ensembl release before building. Store SHA-256 checksums of reference files in DynamoDB for validation. [Source: critical-review, reliability]

**Note**: The `--sjdbGTFfile` parameter was missing from the original SLURM script and must be added for `--quantMode GeneCounts` to work correctly. [Source: portability]

### 2.2 Stage 1: Download and Convert (Per Sample)

```bash
# Download compressed SRA file from NCBI (hosted on S3 in us-east-1)
prefetch "$SRA_ID" --max-size 35G --output-directory /scratch/sra/

# Convert to paired-end FASTQ
fasterq-dump "$SRA_ID" \
    --split-files \
    --outdir /scratch/fastq/ \
    --temp /scratch/tmp/ \
    --threads 4

# Clean up SRA file immediately
rm -rf /scratch/sra/"$SRA_ID"
```

**Resource profile:**
- CPU: Low-moderate (fasterq-dump uses 4 threads)
- Memory: ~2–4 GiB
- Disk: SRA file (0.2–30 GB) + FASTQ output (avg 7.5x SRA size, outliers up to 17x) + temp space
- Network: Download from NCBI S3 in us-east-1 (same region = free transfer)
- Duration: 2–15 minutes depending on file size [Source: performance]
- **Percentage of total pipeline time**: ~10–15% [Source: performance]

**Important considerations:**
- The existing SLURM script uses `fastq-dump` (single-threaded); `fasterq-dump` is 3–10x faster but requires more temporary disk space (budget 3x the SRA file size for temp). [Source: critical-review]
- Set `prefetch --timeout 600` and wrap with retry loop (max 3 attempts with exponential backoff: 30s, 120s, 480s). [Source: critical-review, reliability]
- The `--split-files` flag is correct for paired-end data. If `fasterq-dump` produces only one file instead of two, the sample is single-end despite metadata claiming paired-end — skip it. [Source: critical-review]
- **NCBI rate limiting**: With 50 workers downloading simultaneously, throttling is possible. Mitigation: use direct S3 copy from `s3://sra-pub-run-odp/` bucket instead of HTTPS when available. Implement circuit breaker pattern: if >50% of downloads fail in a 5-minute window, pause all downloads for 10 minutes. [Source: critical-review, reliability]

### 2.3 Stage 2: Alignment with STAR (Per Sample)

```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --readFilesIn /scratch/fastq/${SRA_ID}_1.fastq /scratch/fastq/${SRA_ID}_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix /scratch/star/${SRA_ID}_ \
     --genomeLoad LoadAndKeep
```

**Resource profile:**
- CPU: 8 threads, ~78% utilization during alignment [Source: performance]
- Memory: ~32–36 GiB (29.5 GiB index + working memory; no BAM sort buffer with `--outSAMtype None`)
- Disk: Only gene counts (~1 MB) and logs (~10 KB) — no BAM output
- Duration: 5–120 minutes depending on file size (mean ~8 min per Kica et al.)
- **Percentage of total pipeline time**: ~70–75% [Source: performance]

**Key output**: `${SRA_ID}_ReadsPerGene.out.tab` — the gene count matrix used by DESeq2.

**Critical design decision — `--outSAMtype None`:**
Since only gene counts are needed for the atlas, BAM output is skipped entirely. This provides multiple benefits [Source: critical-review, performance]:
- Eliminates BAM sorting OOM failures (1% of samples in the reference experiment)
- Reduces disk I/O by ~20 GiB per sample
- Speeds up STAR by an estimated 10–15%
- Reduces peak memory from ~55 GiB to ~36 GiB
- **Counter-argument**: BAMs enable future re-analysis without re-running STAR. At $0.066/sample, re-running is cheap enough that storing BAMs is likely not worth the cost and complexity. [Source: critical-review]

**Critical: Do NOT copy SLURM script parameters.** The original `star.slurm` uses `--soloCBwhitelist None --soloType CB_UMI_Simple`, which are single-cell RNA-seq parameters inappropriate for bulk RNA-seq. Use `--quantMode GeneCounts` instead. [Source: critical-review, portability]

### 2.4 Early Stopping Optimization

Monitor STAR's `Log.progress.out` file during alignment. After 10% of reads are processed, check the mapping rate. If it falls below 30%, terminate the STAR process immediately.

**Implementation:**
```bash
# Background monitor process (lightweight Python or bash)
while STAR is running:
    parse Log.progress.out
    if processed_reads > 10% of total AND mapping_rate < 30%:
        kill STAR process (SIGTERM)
        log "EARLY_STOP: mapping rate ${mapped_pct}% below threshold"
        break
    sleep 10
```

**Impact**: Reduces total STAR alignment time by ~23% (validated on 7,216 files). Saves approximately 160 node-hours and ~$35–50 in compute costs. [Source: performance]

**Considerations** [Source: critical-review]:
- The 30% threshold is domain-specific and lenient (many atlas projects use 60–70%). However, the goal is to maximize sample count per tissue (target: 100–200). With ~40% expected rejection, the 30% threshold is necessary to retain enough samples.
- Early-terminated samples are predominantly single-cell data misclassified in metadata — a known limitation that early stopping partially mitigates.
- Risk of false termination (maps poorly in first 10% but recovers) has not been observed in practice on this dataset.

### 2.5 Stage 3: Normalization with DESeq2 (Per Tissue)

This stage runs after all samples for a tissue type have been aligned and passed quality filtering.

```r
library(DESeq2)

# Read all gene count files for one tissue
count_files <- list.files("/data/counts/tissue_X/",
                          pattern = "ReadsPerGene.out.tab",
                          full.names = TRUE)

# Parse STAR gene count output (column determined by strandedness detection)
count_matrix <- do.call(cbind, lapply(count_files, function(f) {
    d <- read.table(f, header = FALSE, skip = 4)
    setNames(d$V2, d$V1)  # Column 2 = unstranded counts (default)
}))

# Minimal colData — normalization only, no experimental design
coldata <- data.frame(sample = basename(count_files),
                      row.names = basename(count_files))
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = coldata,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts,
            file = "tissue_X_normalized_counts.tsv",
            sep = "\t", quote = FALSE, col.names = NA)
```

**Important considerations:**
- **Use `DESeqDataSetFromMatrix`, not `DESeqDataSetFromTximport`**: The original R script imports Salmon output via tximport. Since we use STAR `--quantMode GeneCounts`, the import method must change. [Source: critical-review, portability]
- **Use `design = ~ 1`**: The original script uses `design = ~ condition` for differential expression. For the atlas (normalization only), use `design = ~ 1`. [Source: critical-review]
- **Per-tissue normalization**: DESeq2's size factor estimation assumes most genes are not differentially expressed. Normalizing across all 7,250 samples from 20 different tissues violates this assumption. Per-tissue normalization (100–200 samples from the same tissue) is appropriate. Cross-tissue comparisons of absolute expression levels will be unreliable — document this limitation. [Source: critical-review]
- **Resource requirements**: Lightweight — 200 samples x ~60,000 genes fits in ~4–8 GiB RAM. A single t3.xlarge (16 GiB) instance is sufficient. [Source: portability]
- **Completeness validation**: Before triggering normalization, compare DynamoDB "passed_qc" count against actual S3 count file count. Only proceed if they match. [Source: reliability]

---

## 3. Pipeline Orchestration

### 3.1 Job Queue Design

**SQS Queue Configuration:**

| Parameter | Value | Rationale |
|---|---|---|
| Queue type | Standard (not FIFO) | Ordering doesn't matter; higher throughput |
| Visibility timeout | 120 minutes | Covers largest files (~90 min end-to-end) [Source: reliability] |
| Message retention | 14 days | Maximum; allows re-processing after extended outages |
| Receive count before DLQ | 3 | Prevents infinite retry on consistently failing samples |
| Long polling wait | 20 seconds | Reduces empty responses and API costs [Source: reliability] |

**Message format:**
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "sra_size_gb": 2.5
}
```

**Message ordering optimization**: Sort SQS messages by file size, **largest first**, so large files start processing early and don't cause tail latency when most workers have finished. [Source: performance]

**Rationale for single-queue pull model**: The pull model naturally load-balances across heterogeneous file sizes. A worker that finishes a small file quickly picks up the next one immediately, while a worker processing a large file stays busy. This avoids the straggler problem inherent in static partitioning. [Source: performance]

### 3.2 Worker Lifecycle

```
1. Boot from custom AMI (Docker-based for reproducibility)
2. Mount NFS share from index server
3. Load STAR genome index into shared memory:
   STAR --genomeDir /mnt/nfs/star_index --genomeLoad LoadAndExit
   (takes ~5-10 minutes; 29.5 GiB read over network)
4. Health check: Run 30-second micro-alignment against known-good FASTQ snippet;
   verify output matches expected counts [Source: reliability]
5. Loop:
   a. Check disk space — if < 200 GiB available, force-clean scratch [Source: reliability]
   b. Poll SQS for next message (long polling, 20s wait)
   c. If no message after 5 minutes AND queue empty AND no in-flight messages:
      self-terminate
   d. Check DynamoDB for existing COMPLETED record (idempotency)
   e. If already completed, delete SQS message and continue loop
   f. Process sample (download → convert → align → upload)
   g. Record status in DynamoDB (success/failure, mapping rate, timing)
   h. Delete SQS message on success
   i. On failure: let visibility timeout expire (message returns to queue for retry)
6. On spot termination notice (2 min warning):
   - SIGTERM current STAR process
   - Set SQS message visibility to 0 (immediate re-queue) [Source: reliability]
   - Log interruption to DynamoDB
   - Exit gracefully
```

**Critical details:**
- **Shared memory (`/dev/shm`)**: `--genomeLoad LoadAndKeep` uses `/dev/shm`. On EC2, `/dev/shm` defaults to 50% of RAM (32 GiB on 64 GiB instance). The 29.5 GiB index fits, but verify sizing. Alternatively, use `--genomeLoad NoSharedMemory` (adds ~2 min per sample reload — acceptable for 8 min average). [Source: critical-review]
- **Self-termination race condition**: Check both queue size AND in-flight count before self-terminating, to avoid premature termination when messages are temporarily invisible. [Source: critical-review]
- **DynamoDB idempotency**: Before processing a sample, check for existing COMPLETED status. This prevents re-processing on spot interruption recovery when the message returns to the queue but was actually completed before termination. [Source: critical-review, reliability]

### 3.3 Auto Scaling Group Configuration

```
- AMI: Custom Docker-based image with SRA Toolkit, STAR 2.7.10b, R + DESeq2
- Instance type: r7a.2xlarge (primary); r6a.2xlarge, r7i.2xlarge (fallbacks)
- Capacity: min=0, desired=50, max=60
- Allocation strategy: capacity-optimized (diversified across instance types)
- Scaling policy: Target tracking on SQS ApproximateNumberOfMessagesVisible
  - Scale out when messages > 0
  - Scale in when queue is empty for 10 min
- Startup script:
    1. Mount NFS share (with S3 fallback if NFS unavailable) [Source: reliability]
    2. Load STAR index into shared memory
    3. Run index health check
    4. Begin worker loop
```

### 3.4 Per-Tissue Normalization Trigger

```json
// DynamoDB per-tissue accounting [Source: reliability]
{
  "tissue": "liver tissues",
  "enqueued": 400,
  "completed": 312,
  "passed_qc": 187,
  "failed_qc": 125,
  "target": 150,
  "status": "complete"
}
```

A coordinator script (Lambda or polling script) monitors DynamoDB:
- When `passed_qc` reaches the target (100–200), trigger normalization
- If all enqueued samples are exhausted without reaching target, alert for manual intervention [Source: reliability]

### 3.5 Resume Mode

If the pipeline is interrupted and must be restarted days later [Source: reliability]:
1. Query DynamoDB for all SRA IDs not marked as "completed"
2. Re-populate SQS with outstanding work
3. Resume with the same infrastructure

This is possible because DynamoDB has the authoritative record and all operations are idempotent. [Source: reliability]

---

## 4. Resource Management

### 4.1 Instance Sizing

| Component | Instance Type | vCPU | RAM | Storage | Count | Justification |
|---|---|---|---|---|---|---|
| STAR workers | r7a.2xlarge (Spot) | 8 | 64 GiB | 550 GB gp3 | 50 | Best cost-efficiency (Kica et al. Table 1); 8 physical AMD EPYC cores, no SMT |
| NFS index server | c6in.xlarge (On-demand) | 4 | 8 GiB | 50 GB gp3 | 1 | High network bandwidth for 50 concurrent reads; validated |
| DESeq2/Orchestrator | t3.xlarge (On-demand) | 4 | 16 GiB | 100 GB gp3 | 1 | Lightweight normalization + monitoring |
| Index build | r7a.2xlarge (On-demand) | 8 | 64 GiB | 100 GB gp3 | 1 | One-time, ~1 hour |

**Instance type fallbacks** [Source: critical-review, portability]: r7a.2xlarge → r6a.2xlarge → r7i.2xlarge. Specify in ASG mixed instances policy for spot diversification.

**RAM analysis** [Source: performance, critical-review]:
- With `--outSAMtype None`, workers use ~35 GiB of 64 GiB for 98%+ of runtime
- The 29.5 GiB index + ~6 GiB working memory requires minimum ~38 GiB for reliable operation
- No 8-vCPU instance offers less than 64 GiB with sufficient memory bandwidth
- This is an inherent inefficiency — the price of sufficient RAM ceiling

### 4.2 EBS Configuration

| Property | Value | Rationale |
|---|---|---|
| Type | gp3 | Baseline 3000 IOPS + configurable throughput |
| Size | 550 GiB per worker | Handles worst case: 30 GB SRA × 17x = 510 GB FASTQ + overhead |
| Throughput | 500 MiB/s (provisioned) | Needed for fasterq-dump and STAR sequential I/O; gp3 baseline is only 125 MiB/s [Source: critical-review] |
| IOPS | 3000 (baseline) | IOPS less critical than throughput for this workload (large sequential reads/writes) [Source: performance] |

**Note**: 97% of files use <75 GiB peak disk. The 550 GiB provisioning handles the 3% of files up to 30 GB. A dual-queue approach (200 GiB for small files, 550 GiB for large) would save ~$15 in EBS costs but doubles operational complexity — not recommended for a one-time run. [Source: critical-review, performance]

### 4.3 Storage Lifecycle (Per Sample)

```
Per sample, on worker's local EBS:
1. prefetch  → /scratch/sra/$SRA_ID.sra            (0.2–30 GB)
2. fasterq-dump → /scratch/fastq/${SRA_ID}_*.fastq  (1.5–510 GB)
   DELETE /scratch/sra/$SRA_ID.sra                   ← free space immediately
3. STAR     → /scratch/star/${SRA_ID}_*              (gene counts: ~1 MB; logs: ~10 KB)
   DELETE /scratch/fastq/${SRA_ID}_*.fastq           ← free space immediately
4. Upload gene counts + Log.final.out to S3
   DELETE all remaining local files for this sample
```

**Critical**: Workers process samples **sequentially, one at a time**. This ensures disk space is reclaimed between samples. Processing two samples in parallel on the same worker would require 2x disk space and is not recommended. [Source: critical-review]

### 4.4 Network Architecture

- All resources deployed in **us-east-1** (same region as NCBI SRA data on S3) — no cross-region transfer costs
- Workers and NFS server placed in the **same Availability Zone** when possible to avoid cross-AZ charges ($0.01/GB)
- **CRITICAL: Run workers in public subnets or use S3 VPC endpoints.** NAT Gateway costs would be catastrophic: $0.045/GB × 17 TB = $765+ for NCBI downloads alone. [Source: critical-review]
- If single-AZ spot capacity is insufficient, accept cross-AZ NFS costs (~$0.30/worker) rather than constraining spot availability. [Source: critical-review]

---

## 5. STAR Index Distribution

### 5.1 Primary: NFS on Dedicated EC2 Instance

1. Launch c6in.xlarge (on-demand) in target AZ with 50 GiB gp3 EBS
2. Install NFS server; export index directory: `/mnt/nfs/star_index *(ro,sync,no_subtree_check)`
3. Build or download STAR index (Ensembl release 111)
4. Workers mount NFS share and load index to RAM via `--genomeLoad LoadAndKeep`
5. **Distribution time**: ~14 minutes for 50 workers loading simultaneously (validated) [Source: performance]

### 5.2 NFS SPOF Mitigation [Source: reliability]

NFS is a single point of failure. Mitigations:
1. **S3 backup**: Keep a copy of the index on S3. If NFS fails, workers fall back to downloading index from S3 to local EBS (~3–5 min at ~1 Gbps)
2. **Auto-restart**: Configure instance with auto-restart on failure
3. **EBS snapshot**: Maintain a snapshot for rapid NFS server replacement
4. **Index checksum**: Store SHA-256 of index files in DynamoDB. Workers verify checksum after loading index (once, on first alignment) and refuse to proceed if mismatch. [Source: reliability]

### 5.3 Alternatives for Scaling Beyond 50 Workers

| Method | When to Use | Pros | Cons |
|---|---|---|---|
| **Amazon EFS** | >50 workers; need managed HA | Scales throughput automatically; no SPOF | Higher cost ($0.30/GiB-month); need Elastic throughput mode for burst |
| **S3 Express One Zone** | >100 workers; want to eliminate NFS | No server; scales to any worker count; ~2 min copy time | New service; requires local EBS copy before loading |
| **Pre-baked AMI** | Maximum startup speed | Zero network index load | 29.5 GiB AMI is unwieldy; can't memory-map directly |

**Recommendation**: NFS for this pipeline (validated, sufficient for 50 workers). Switch to EFS if running repeatedly or scaling beyond 50 workers. [Source: performance, portability]

---

## 6. Per-Sample Timing and Scalability

### 6.1 Per-Sample Timing Breakdown [Source: performance]

Based on the large-scale experiment (7,216 files, 50 workers) from Kica et al. 2025:

| Stage | % of pipeline time | Mean duration (2.5 GB SRA) | Bound by |
|---|---|---|---|
| prefetch (download) | ~10–15% | ~1 min | Network I/O |
| fasterq-dump (convert) | ~10–15% | ~1 min | Disk I/O + CPU |
| STAR alignment | ~70–75% | ~6 min | CPU + RAM |
| Result upload + cleanup | <5% | ~10 sec | Network I/O |
| **Total per sample** | **100%** | **~8 min (mean)** | — |

STAR dominates. The pipeline is **compute-bound** at steady state, with STAR consuming 78% CPU utilization during alignment.

### 6.2 Scalability Analysis [Source: performance]

**Throughput model (50 workers):**
- Mean processing time per sample: ~8 minutes
- Throughput: 375 samples/hour
- Total time for 7,250 samples: ~19.3 hours (actual: ~22 hours including initialization, spot interruptions, tail effects)

| Workers | Est. throughput (samples/hr) | Est. total time (hrs) | Bottleneck |
|---|---|---|---|
| 10 | 75 | 96.7 | None (linear) |
| 25 | 187 | 38.7 | None (linear) |
| 50 | 375 | 19.3 | NFS init (~14 min); spot availability |
| 100 | 750 | 9.7 | NFS bandwidth ceiling; spot capacity |
| 200 | ~1,200 | ~6 | NFS server becomes bottleneck; need EFS |

**Scalability ceilings:**
1. **NFS index distribution (50–100 workers)**: Beyond 50 workers, upgrade to c6in.2xlarge or switch to EFS
2. **Spot instance capacity**: Use diversified allocation across r7a/r7i/r6a families and multiple AZs
3. **NCBI SRA download bandwidth**: At 50 concurrent downloads (~2 GB/s total), no throttling expected. At 200+, implement circuit breaker [Source: reliability]
4. **Tail latency**: Largest files (25–30 GB) take 30–45 min. Sort messages largest-first to avoid tail delays [Source: performance]

### 6.3 Resource Utilization [Source: performance]

| Metric | Value | Assessment |
|---|---|---|
| Average CPU utilization (full pipeline) | 58% | 42% idle during I/O stages |
| Average CPU utilization (STAR only) | 78% | Good; 22% is memory access stalls |
| RAM utilization | 45–55% of 64 GiB (93% of time) | ~30 GiB wasted but unavoidable |
| RAM utilization > 60% | Eliminated with `--outSAMtype None` | Previously 1.7% of time during BAM sorts |

### 6.4 Missing Benchmarks [Source: performance]

These should be measured during Phase 2–3 testing:

| Gap | Recommended measurement |
|---|---|
| `fasterq-dump` I/O throughput vs gp3 provisioning | Profile on gp3 125 vs 500 MiB/s for median file |
| NCBI SRA download rate limits under concurrency | Test prefetch with 10/50/100 concurrent clients |
| `--outSAMtype None` impact on STAR runtime | A/B comparison on 100 samples |
| EFS vs NFS for index distribution at >50 workers | Benchmark STAR `--genomeLoad` from EFS vs NFS |
| Memory usage with `--outSAMtype None` | Monitor peak RSS across 1000 samples |

---

## 7. Quality Filtering

### 7.1 Pre-Alignment Filters (Metadata Level)

Applied during SRA ID selection before enqueuing:

| Filter | Criterion | Rationale |
|---|---|---|
| Organism | Homo sapiens | Exclude non-human data (note: metadata may be inaccurate) |
| Platform | Illumina | Standardize read characteristics |
| Library layout | Paired-end | Required by STAR parameters |
| Library strategy | RNA-seq | Exclude non-RNA-seq [Source: portability] |
| Compressed size | 200 MB – 30 GB | Exclude empty/corrupt (<200 MB) and oversized (>30 GB) |
| Single-cell exclusion | Exclude known scRNA-seq libraries | Based on library strategy metadata [Source: reliability] |

**Oversampling**: Select 400 IDs per tissue (8,000 total) despite only needing 100–200 — a 2x oversampling factor to absorb quality filtering losses. [Source: portability]

### 7.2 During-Alignment Filters (Early Stopping)

| Check | Trigger | Action |
|---|---|---|
| Mapping rate < 30% at 10% of reads | `Log.progress.out` | Kill STAR, mark as EARLY_STOPPED |
| Mapping rate < 5% at 10% of reads | `Log.progress.out` | Kill STAR, mark as NON_HUMAN [Source: reliability] |

### 7.3 Post-Alignment Filters

| Metric | Threshold | Source | Action |
|---|---|---|---|
| Final mapping rate | < 30% | `Log.final.out` | Exclude from normalization |
| Uniquely mapped reads | < 1 million | `Log.final.out` | Exclude (insufficient depth) |
| % reads multi-mapped | > 50% | `Log.final.out` | Flag for review (possible contamination) |
| Mismatch rate per base | > 5% | `Log.final.out` | Flag for review [Source: reliability] |
| Excessive rRNA content | > 50% of reads mapping to rRNA | Gene counts | Exclude (library prep failure) [Source: performance] |
| Gene detection | < 5,000 genes with ≥ 10 reads | Gene counts | Exclude [Source: performance] |
| Duplication rate | > 80% | Log metrics | Flag for manual review [Source: portability] |

### 7.4 Strandedness Detection [Source: critical-review]

STAR's `ReadsPerGene.out.tab` has 4 columns: gene ID, unstranded count, sense-strand count, antisense-strand count. The pipeline **must** detect which strandedness applies per sample (by comparing column ratios) and use the appropriate column. Mixing stranded and unstranded counts across samples would introduce systematic bias.

**Implementation**: For each sample, compare the sum of column 3 vs column 4. If one is >5x the other, the data is strand-specific; use the larger column. If roughly equal, data is unstranded; use column 2. Record the detected strandedness in DynamoDB.

### 7.5 Library Type Check [Source: critical-review]

No check exists for library type (mRNA vs total RNA). Total RNA samples have much higher ribosomal RNA content and different gene body coverage patterns. Mixing library types within the same tissue normalization distorts size factors.

**Implementation**: Flag samples with rRNA gene counts > 20% as likely total RNA. Separate them during normalization or apply appropriate corrections.

### 7.6 Post-Normalization QC

- PCA on normalized count matrix per tissue: identify and remove outlier samples (>3 SD from cluster center) [Source: critical-review]
- Check for batch effects (samples from same BioProject clustering together) [Source: critical-review]
- Verify tissue-specific marker gene expression (e.g., albumin high in liver, not in heart) [Source: critical-review]
- **Biological validation**: Compare normalized expression of 10 well-characterized tissue-specific genes against GTEx or Human Protein Atlas. If albumin isn't highest in liver samples, something is wrong. [Source: critical-review]

---

## 8. Error Handling

### 8.1 Error Categories and Responses

| Error | Detection | Response | Frequency |
|---|---|---|---|
| `prefetch` network failure | Non-zero exit code | Retry 3x with exponential backoff (30s, 120s, 480s) | ~2% |
| SRA file not found / withdrawn | `prefetch` error | Log as NOT_FOUND to DynamoDB, delete SQS message, skip | Rare |
| `fasterq-dump` disk full | Exit code + "no space" | Log, skip sample, alert if >5 failures | Rare if disk sized correctly |
| Corrupted SRA file | `fasterq-dump` error | Delete partial, return to SQS for retry on different worker [Source: reliability] | Rare |
| STAR OOM | Exit code != 0, "out of memory" | Log as OOM; should be eliminated with `--outSAMtype None` | Was ~1%, now ~0% |
| STAR segfault | Exit code 139 | Retry once on different worker; if persistent → DLQ [Source: reliability] | Very rare |
| Low mapping rate | Early stopping monitor | Kill, mark as EARLY_STOPPED | ~3.8–10% |
| Spot interruption | 2-min warning via metadata | SIGTERM STAR, set visibility=0, log to DynamoDB | ~2–3% of instance-hours |
| NFS server down | Mount fails or I/O errors | Fall back to S3 index download; alert via CloudWatch [Source: reliability] | Rare |
| SQS poison pill | 3 failed attempts | Move to DLQ, SNS notification | ~1% |

### 8.2 Spot Interruption Handling (Enhanced) [Source: reliability]

```bash
# Background process on each worker
while true; do
    HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" \
        http://169.254.169.254/latest/meta-data/spot/instance-action)
    if [ "$HTTP_CODE" -eq 200 ]; then
        echo "SPOT TERMINATION NOTICE — stopping current job"
        # 1. Kill current STAR process
        kill $STAR_PID 2>/dev/null
        # 2. Immediately re-queue SQS message (don't wait for visibility timeout)
        aws sqs change-message-visibility \
            --queue-url $QUEUE_URL \
            --receipt-handle "$RECEIPT_HANDLE" \
            --visibility-timeout 0
        # 3. Log interruption
        aws dynamodb put-item ... status=SPOT_INTERRUPTED
        exit 0
    fi
    sleep 5
done &
```

**Key improvement**: Setting SQS visibility to 0 makes the sample immediately available for another worker, rather than waiting up to 120 minutes for the visibility timeout to expire. [Source: reliability]

**Impact**: In the reference experiment, 138 interruptions occurred over 1,102.5 node-hours, wasting 2.9% of total runtime. Each interruption costs one index reload (~8.3 min on replacement worker). [Source: performance, reliability]

### 8.3 Circuit Breaker for NCBI Downloads [Source: reliability]

If >50% of download attempts fail within a 5-minute window, all workers pause downloads for 10 minutes before retrying. This prevents wasting spot instance hours during a systemic NCBI outage.

### 8.4 Smart Retry Based on Error History [Source: reliability]

On first failure, record error type in DynamoDB. On subsequent attempts, check error history:
- Previous failure was OOM → route to a larger instance (if available) or skip
- Previous failure was STAR segfault → try with different parameters
- Previous failure was download timeout → retry with different download method (direct S3 vs prefetch)

### 8.5 Disk Space Check [Source: reliability]

At the start of each sample processing, check available disk space. If available space < 200 GiB, force-clean the scratch directory before proceeding. This prevents silent cleanup failures from accumulating stale files.

---

## 9. Data Flow and Storage

### 9.1 S3 Output Structure

```
s3://transcriptomics-atlas/
├── index/                          # STAR genome index backup [Source: reliability]
│   └── star_index_grch38_r111/
├── counts/                         # Per-tissue gene count files
│   ├── adipose_tissue/
│   │   ├── SRR12345678_ReadsPerGene.out.tab
│   │   └── ...
│   ├── liver_tissues/
│   └── ... (20 tissue directories)
├── logs/                           # Per-sample alignment logs
│   ├── SRR12345678_Log.final.out
│   └── ...
├── normalized/                     # Final DESeq2 output
│   ├── adipose_tissue_normalized_counts.tsv
│   └── ... (20 TSV files)
└── metadata/                       # Pipeline run metadata exports
    └── processing_summary.json
```

### 9.2 Aggregate Data Volumes [Source: performance]

| Data type | Total volume | Storage location | Retention |
|---|---|---|---|
| Input SRA files (compressed) | ~17 TB | NCBI S3 (not copied) | N/A |
| Intermediate FASTQ (transient) | ~130 TB aggregate | Worker local EBS | Deleted immediately |
| Gene count files | ~1.5 GB (7,250 × 200 KB) | S3 | Permanent |
| STAR logs | ~15 MB | S3 | Permanent |
| Normalized matrices (20 tissues) | ~200 MB | S3 | Permanent |
| DynamoDB metadata | ~10 MB | DynamoDB | Permanent |

**S3 storage cost**: Gene counts + logs + matrices ≈ 2 GB total. At $0.023/GB-month, this is negligible (~$0.05/month). [Source: performance]

### 9.3 Data Durability Analysis [Source: reliability]

| Data | Location | Durability | Risk |
|---|---|---|---|
| Input SRA files | NCBI S3 | Extremely high | NCBI could withdraw files; record IDs and check availability |
| STAR index | NFS EBS + S3 backup | High | EBS is AZ-scoped; S3 copy provides cross-AZ durability |
| Intermediate files | Worker EBS (ephemeral) | **Low** | Lost on termination; acceptable (regenerable) |
| Gene count results | S3 | 99.999999999% | Effectively permanent |
| Processing metadata | DynamoDB | High (multi-AZ) | Enable point-in-time recovery |
| Normalized matrices | S3 | 99.999999999% | Effectively permanent |

---

## 10. Cost Estimation

### 10.1 Compute Costs

| Component | Instance | Hours | Price/hr | Cost |
|---|---|---|---|---|
| STAR workers (50 instances) | r7a.2xlarge (Spot) | ~22 hrs × 50 = 1,100 node-hours | ~$0.27 (55% discount) | **$297** |
| NFS server | c6in.xlarge (On-demand) | ~24 hrs | ~$0.46 | **$11** |
| DESeq2/Orchestrator | t3.xlarge (On-demand) | ~30 hrs | $0.17 | **$5** |
| Index build | r7a.2xlarge (On-demand) | ~1 hr | $0.61 | **$1** |
| **Compute subtotal** | | | | **~$314** |

### 10.2 Storage Costs

| Component | Size | Duration | Rate | Cost |
|---|---|---|---|---|
| EBS gp3 (50 workers × 550 GiB) | 27,500 GiB | ~1 day | $0.08/GiB-month | **$73** |
| EBS throughput provisioning (375 MiB/s extra × 50) | — | ~1 day | $0.040/MiB/s-month | **$25** |
| S3 output storage | <10 GiB | Ongoing | $0.023/GiB-month | **$0.23/month** |
| **Storage subtotal (experiment)** | | | | **~$98** |

### 10.3 Data Transfer Costs

| Transfer | Volume | Rate | Cost |
|---|---|---|---|
| SRA download (within us-east-1) | 17 TB | Free (same region) | **$0** |
| NFS index to workers (cross-AZ worst case) | 50 × 29.5 GiB | $0.01/GB | **$15** |
| S3 uploads (same region) | <10 GiB | Free | **$0** |
| **Transfer subtotal** | | | **~$15** |

### 10.4 Other Costs

| Service | Usage | Cost |
|---|---|---|
| DynamoDB (on-demand) | ~15,000 writes + reads | **<$5** |
| SQS | ~7,250 messages × 3 polls avg | **<$1** |
| CloudWatch | Custom metrics, logs, alarms | **~$10** |

### 10.5 Total Cost Summary

| Category | Cost |
|---|---|
| Compute | $314 |
| Storage (EBS + throughput) | $98 |
| Data transfer | $15 |
| Other services | $16 |
| **Contingency (retries/interruptions, ~10%)** | **~$44** |
| **TOTAL ESTIMATED** | **~$487** |
| **Cost per sample** | **~$0.067** |

**Comparison with published results**: Kica et al. reported $477 for 7,216 files. This estimate is consistent, accounting for EBS throughput provisioning costs that the paper did not break out explicitly. [Source: performance]

### 10.6 Hidden Cost Warnings [Source: critical-review]

| Hidden cost | Amount if ignored | Mitigation |
|---|---|---|
| **NAT Gateway** (if workers in private subnet) | $765+ (17 TB × $0.045/GB) | **Run in public subnets** or use S3 VPC endpoint |
| CloudWatch detailed monitoring | $4.50 (50 instances × $3/month, prorated) | Use basic monitoring unless debugging |
| Spot price spikes | Could push spot to $0.40+/hr | Budget for $500 conservative; run on weekend nights |
| On-demand fallback | $669 compute if all on-demand | Accept delayed start; don't fall back unless time-critical |
| BAM storage (if retained) | $828/month for 36 TB | Don't retain BAMs — use `--outSAMtype None` |

### 10.7 Cost Optimization Opportunities [Source: performance]

| Optimization | Savings | Status |
|---|---|---|
| `--outSAMtype None` | $30–45 (10–15% STAR time) | **Adopted** in this plan |
| Sort messages largest-first | Reduces tail latency, not cost | **Adopted** |
| Double queue (small/large EBS) | ~$15 in EBS | **Deferred** (not worth complexity for one-time run) |
| Reduce gp3 to baseline throughput | ~$25 | **Not recommended** (risks I/O bottleneck) |

---

## 11. Containerization and Portability

### 11.1 Docker Image [Source: portability]

A Docker image encapsulating all bioinformatics tools ensures reproducibility and enables deployment across environments:

```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y \
    sra-toolkit star r-base r-bioc-deseq2 \
    python3 awscli nfs-common
COPY worker_script.py /opt/pipeline/
ENTRYPOINT ["/opt/pipeline/worker_script.py"]
```

**Benefits**:
- Eliminates installation complexity across environments
- Guarantees identical tool versions (pin STAR 2.7.10b, SRA Toolkit 3.x)
- Enables deployment on Kubernetes, ECS/Fargate, or HPC (via Singularity conversion)
- Custom AMI built from this Docker image for EC2 deployment

### 11.2 AWS Service Dependencies and Lock-in [Source: portability]

| AWS Service | Lock-in Risk | Portable Alternative |
|---|---|---|
| EC2 + Autoscaling | Medium | GCE, Azure VMs; Kubernetes for cloud-agnostic |
| SQS | Medium | RabbitMQ, Redis queues; any message broker |
| S3 | Low | GCS, Azure Blob; MinIO for on-premise |
| DynamoDB | Medium | PostgreSQL, MongoDB; any key-value store |
| EC2 Spot | Medium | GCP Preemptible, Azure Spot; SLURM preemption |
| Custom AMI | Medium | Docker containers (fully portable) |

**Overall**: No component is deeply coupled to AWS-specific APIs. The core pipeline logic (prefetch → fasterq-dump → STAR → DESeq2) is entirely portable. Only orchestration and infrastructure layers need adaptation. [Source: portability]

### 11.3 Hard-Coded Assumptions [Source: portability]

| Assumption | Impact | Mitigation |
|---|---|---|
| us-east-1 region | SRA data hosted here; elsewhere costs ~$340 extra | Keep in us-east-1 |
| STAR version 2.7.10b | Index format may differ across versions | Pin in container |
| Ensembl release 111 | Newer releases change annotations | Parameterize release |
| GRCh38 toplevel | Alternative "primary_assembly" exists | Make configurable |
| 30% mapping threshold | May be too strict/lenient for other use cases | Expose as parameter |
| Paired-end only | Excludes single-end libraries | Add single-end mode as option |

### 11.4 Workflow Manager Alternatives [Source: portability]

For teams preferring established workflow managers over custom SQS:

| Manager | Best for | Trade-off |
|---|---|---|
| **Nextflow** | Maximum portability across clouds | Additional abstraction; learning curve |
| **Snakemake** | Teams familiar with it | Less mature cloud support |
| **AWS Step Functions** | AWS-native; visual workflow | Vendor lock-in |
| **Cromwell/WDL** | Broad Institute ecosystem | Complex setup |

**Recommendation**: For maximum portability, containerize the per-sample pipeline and use Nextflow. For maximum simplicity and cost-efficiency on AWS specifically, the custom SQS approach is well-validated. [Source: portability]

### 11.5 Multi-Cloud / On-Premise Migration Path [Source: portability]

To run this pipeline outside AWS:
1. **Containerize**: Package all tools into Docker (already done)
2. **Replace SQS**: Use RabbitMQ, Redis, or simple task file
3. **Replace S3**: Use any object store, or shared filesystem (NFS/Lustre on HPC)
4. **Replace DynamoDB**: Use PostgreSQL or SQLite for metadata
5. **Replace EC2 Spot**: Use equivalent preemptible VMs, or SLURM
6. **Replace Autoscaling**: Use Kubernetes HPA, SLURM job arrays
7. **NFS index**: Already portable (original HPC used shared filesystem at `/net/ascratch/`)

The core data processing logic requires **zero modification** across environments. [Source: portability]

---

## 12. Fault Tolerance Analysis

### 12.1 Single Points of Failure [Source: reliability]

| Component | SPOF? | Impact | Mitigation |
|---|---|---|---|
| **NFS server** | **Yes** | New workers can't load index | S3 fallback; auto-restart; EBS snapshot |
| **Terraform state** | **Yes** | Infrastructure unmanageable | Store in S3 with DynamoDB locking; enable versioning |
| **NAT/Internet Gateway** | **Yes** | Workers can't download from NCBI | Use VPC endpoints for S3; NAT only for SRA Toolkit API |
| **Orchestration script** | **Yes** | Pipeline stalls | Idempotent; can be re-run safely |
| SQS | No | AWS-managed, multi-AZ, 99.9% SLA | Inherently resilient |
| DynamoDB | No | AWS-managed, multi-AZ | Inherently resilient |
| S3 | No | 99.99% availability, 11 nines durability | Inherently resilient |

### 12.2 Recovery Scenarios [Source: reliability]

**Scenario 1: Worker dies mid-alignment (spot interruption)**
- Recovery: Automatic. Worker sets SQS visibility to 0 on 2-min warning. Another worker picks it up immediately.
- Data loss: Only in-progress intermediates (on terminated EBS). Completed results already in S3.
- If no 2-min warning: visibility timeout expires in 120 min; message re-appears.

**Scenario 2: NFS server failure during fleet initialization**
- Workers that haven't loaded index will fail on NFS mount
- Recovery: Auto-restart NFS; workers retry mount with exponential backoff; or fall back to S3 index download

**Scenario 3: Mass spot interruption (all 50 workers terminated)**
- Processing halts; all in-flight samples re-queued
- ASG requests new instances (10–30 min for capacity)
- **Improvement**: Configure ASG with 80% spot + 20% on-demand floor to guarantee minimum capacity for large/time-sensitive runs

**Scenario 4: NCBI download endpoint rate-limited or unavailable**
- Workers burn instance time on retries
- Circuit breaker pauses all downloads for 10 min if >50% failing
- After 3 failures per sample → DLQ

**Scenario 5: Corrupted STAR index on NFS**
- All alignments produce garbage or crash
- Detection: anomalous mapping rates on first N alignments
- Recovery: Re-download index from S3; re-queue affected samples
- Prevention: Checksum validation on worker startup

**Scenario 6: Pipeline partially complete — need to resume after days**
- DynamoDB has authoritative completion record
- Re-enqueue only SRA IDs not marked COMPLETED
- All operations are idempotent; no data corruption risk

### 12.3 Idempotency Analysis [Source: reliability]

| Operation | Idempotent? | Notes |
|---|---|---|
| prefetch | Yes | Re-downloads; overwrites |
| fasterq-dump | Yes | Re-converts; overwrites |
| STAR alignment | Yes | Deterministic for same input + parameters |
| S3 upload | Yes | PUT overwrites with identical content |
| DynamoDB write | Yes | Uses SRA ID as key |
| DESeq2 normalization | Yes | Deterministic for same input counts |

The entire pipeline is idempotent: any failure can be resolved by retrying. [Source: reliability]

---

## 13. Infrastructure as Code

### 13.1 Terraform Modules [Source: performance, portability]

```
terraform/
├── modules/
│   ├── networking/         # VPC, subnets (single AZ primary, multi-AZ fallback),
│   │                       # security groups, VPC endpoint for S3
│   ├── nfs_server/         # NFS instance, EBS, NFS config, auto-restart
│   ├── sqs/                # Main queue + Dead Letter Queue
│   ├── dynamodb/           # Processing metadata table + per-tissue counters
│   ├── s3/                 # Results bucket + index backup bucket
│   ├── autoscaling/        # Launch template (Docker AMI), ASG (mixed instances),
│   │                       # scaling policies, spot diversification
│   ├── iam/                # Instance profiles (SQS, S3, DynamoDB, CloudWatch)
│   ├── ami/                # Packer config for Docker-based custom AMI
│   └── monitoring/         # CloudWatch dashboards, alarms, SNS alerts
├── environments/
│   ├── test/               # 5 instances, small queue [Source: portability]
│   └── production/         # 50 instances, full dataset
├── main.tf
└── variables.tf            # Fleet size, instance type, queue parameters
```

### 13.2 Deployment Sequence [Source: performance]

1. `terraform apply -target=module.networking` — create VPC, subnets, S3 VPC endpoint
2. `terraform apply -target=module.nfs_server` — launch NFS server, build/load STAR index (~1 hr)
3. `terraform apply -target=module.sqs -target=module.dynamodb -target=module.s3` — create services
4. Run SRA ID loader script to populate SQS queue (sorted by file size, largest first)
5. `terraform apply -target=module.autoscaling` — launch workers
6. Monitor until SQS queue is empty and all workers self-terminate
7. Run DESeq2 normalization for each tissue
8. `terraform destroy` — tear down all infrastructure

### 13.3 Custom AMI Contents

Built with Packer from Docker image:
- Base: Amazon Linux 2023 or Ubuntu 22.04
- SRA Toolkit 3.0.x (`prefetch`, `fasterq-dump`)
- STAR 2.7.10b
- R 4.x + DESeq2 + dependencies
- Python 3.x (pipeline orchestration)
- AWS CLI v2
- NFS client utilities
- CloudWatch agent
- Pipeline worker script
- Known-good FASTQ snippet for index health check [Source: reliability]

---

## 14. Monitoring and Observability

### 14.1 CloudWatch Dashboard

| Metric | Source | What it shows |
|---|---|---|
| Queue depth | SQS `ApproximateNumberOfMessagesVisible` | Remaining work (should decrease monotonically) |
| In-flight messages | SQS `ApproximateNumberOfMessagesNotVisible` | Currently being processed |
| Active workers | ASG `GroupInServiceInstances` | Cluster size |
| Processing rate | Custom metric from DynamoDB writes | Samples completed per hour |
| Error rate | Custom metric | Failures per hour |
| Early stopping rate | Custom metric | % of samples aborted, by tissue |
| Per-tissue progress | DynamoDB query | Passed QC / target, per tissue [Source: reliability] |
| Spot interruptions | ASG events | Cost of interruptions |

### 14.2 Alarms (via SNS)

| Alarm | Condition | Action |
|---|---|---|
| Queue stalled | No messages processed in 30 min | Investigate worker health |
| High error rate | >20% failures in 1-hour window | Pause ASG, investigate |
| Spot capacity | ASG instances < 50% of desired for >30 min | Consider on-demand fallback or alternative AZ |
| NFS server down | Instance status check failed | Auto-restart; fall back to S3 index |
| DLQ growing | DLQ message count > 50 | Review failure patterns [Source: reliability] |
| Queue empty + all workers terminated | Processing complete | Trigger normalization |

### 14.3 DynamoDB Metadata Schema [Source: reliability, portability]

```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "status": "completed",
  "worker_id": "i-0abc123def456",
  "attempt": 1,
  "download_time_sec": 45,
  "fasterq_time_sec": 120,
  "star_time_sec": 480,
  "mapping_rate": 0.72,
  "uniquely_mapped_pct": 0.68,
  "total_reads": 45000000,
  "detected_strandedness": "reverse",
  "gene_count_s3_path": "s3://transcriptomics-atlas/counts/liver_tissues/SRR13696760_ReadsPerGene.out.tab",
  "error_message": null,
  "error_type": null,
  "timestamp": "2026-03-20T10:30:00Z"
}
```

Status values: `QUEUED | DOWNLOADING | ALIGNING | COMPLETED | FAILED | LOW_MAPPING_RATE | EARLY_STOPPED | NON_HUMAN | OOM | SPOT_INTERRUPTED | NOT_FOUND`

---

## 15. Testing Approach

### 15.1 Phase 1: Unit Validation (1–2 samples, ~$1, ~1 hour)

**Goal**: Verify each pipeline step works correctly on AWS.

1. Launch a single r7a.2xlarge on-demand instance
2. Build STAR index from Ensembl release 111 (verify both FASTA and GTF are from same release)
3. Run the full pipeline on 2 known-good SRA files (one small ~1 GB, one medium ~5 GB):
   - Verify `prefetch` + `fasterq-dump` produce valid paired-end FASTQ
   - Verify STAR produces `ReadsPerGene.out.tab` with ~60,000 gene rows
   - Verify `Log.final.out` mapping rate is reasonable (>60%)
   - Verify `--outSAMtype None` produces no BAM output
4. Run on 1 known-bad sample to verify early stopping triggers [Source: reliability]
5. Run DESeq2 normalization on the samples
6. Detect strandedness from `ReadsPerGene.out.tab` columns — determine which column to use [Source: critical-review]

**Validation checklist:**
- [ ] Correct Ensembl release (111) for both FASTA and GTF
- [ ] SHA-256 checksums match expected values
- [ ] `--quantMode GeneCounts` produces expected output format
- [ ] STAR strandedness columns checked
- [ ] fasterq-dump temporary space requirements measured
- [ ] NFS mount and index loading from NFS works
- [ ] Peak disk usage matches predictions
- [ ] Gene count values are non-zero and plausible

### 15.2 Phase 2: Integration Test (50–100 samples, ~$10, ~2–4 hours)

**Goal**: Validate orchestration, error handling, and early stopping.

1. Deploy full infrastructure via Terraform
2. Load 50–100 SRA IDs into SQS, including:
   - Known-good samples across 3–4 tissue types
   - Known low-quality samples (low mapping rate) to test early stopping
   - Known-failure samples (corrupted or withdrawn) to test DLQ [Source: reliability]
3. Launch ASG with 5 workers
4. Verify:
   - [ ] Workers poll SQS and process sequentially
   - [ ] DynamoDB records status for each sample with correct schema
   - [ ] Early stopping triggers for low-mapping-rate samples
   - [ ] Workers self-terminate when queue is empty (check race condition)
   - [ ] Gene count files appear in S3 with correct structure
   - [ ] Strandedness detection works across samples
5. Run DESeq2 on completed samples for one tissue type
6. Simulate spot interruption (terminate an instance manually) and verify:
   - [ ] SQS message becomes visible again (immediately via visibility=0)
   - [ ] Another worker picks up the interrupted sample
   - [ ] No duplicate processing (DynamoDB idempotency check)
7. **Terraform destroy/recreate cycle** to verify infrastructure reproducibility [Source: critical-review]

### 15.3 Phase 3: Scale Test (500–700 samples, ~$30–40, ~3–6 hours)

**Goal**: Validate performance at scale, measure actual costs, verify spot instance behavior.

1. Deploy with 20–25 workers
2. Process 500–700 samples (25–35 per tissue type) from all 20 tissues
3. Measure (filling in missing benchmarks from Section 6.4) [Source: performance]:
   - [ ] Average processing time per sample (by SRA file size) — compare to 8 min prediction
   - [ ] Throughput (samples/hour) — compare to 187/hr prediction with 25 workers
   - [ ] Spot interruption rate
   - [ ] NFS server load during initialization spike
   - [ ] EBS I/O throughput (is gp3 500 MiB/s necessary? Compare against baseline)
   - [ ] Early stopping rate and time savings
   - [ ] Memory usage with `--outSAMtype None` — confirm zero OOM
   - [ ] `fasterq-dump` disk I/O profile
4. Compare measured per-sample cost against estimates
5. Verify DESeq2 normalization produces reasonable results per tissue
6. **Biological validation**: Compare normalized expression of tissue-specific markers (albumin in liver, insulin in pancreas-adjacent) against GTEx or Human Protein Atlas [Source: critical-review]
7. Analyze cost/sample and extrapolate to full dataset

### 15.4 Phase 4: Full Production Run (7,250 samples, ~$487, ~22 hours)

1. Enqueue all ~8,000 SRA IDs (400 per tissue), sorted by size (largest first)
2. Deploy with 50 workers
3. Monitor via CloudWatch dashboard:
   - Active instances, queue depth, samples processed/hour
   - Per-tissue progress toward target
   - Error rate, spot interruptions, early stopping
4. Periodically check DynamoDB for failure patterns
5. Trigger DESeq2 normalization as each tissue reaches ≥100 qualifying samples
6. Post-processing QC:
   - [ ] PCA on normalized count matrices per tissue
   - [ ] Tissue-specific marker gene validation
   - [ ] Batch effect check (BioProject clustering)
   - [ ] Per-tissue sample counts and mapping rate histograms
7. Final cost report from AWS Cost Explorer
8. `terraform destroy`

### 15.5 Timeline Summary [Source: portability]

| Phase | Duration | Key Activities |
|---|---|---|
| Setup | 2–3 days | Build Docker image, write Terraform, build STAR index, prepare SRA ID lists |
| Phase 1 | 2 hours | Single-sample smoke test |
| Phase 2 | 4–6 hours | Integration test with full infrastructure |
| Phase 3 | 12–24 hours | Scale validation |
| Fix issues | 1–2 days | Address any failures from testing |
| Phase 4 | 24–30 hours | Full production run |
| Post-processing | 4 hours | Normalization, validation, QC |
| **Total** | **~1–2 weeks** | Including buffer for debugging |

---

## 16. Risk Registry

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **NAT Gateway costs ($765+)** | High if misconfigured | Budget overrun | Run in public subnets or use S3 VPC endpoint [Source: critical-review] |
| NCBI throttles concurrent prefetch | Medium | Pipeline stalls | Circuit breaker; use direct S3 copy from `sra-pub-run-odp` bucket [Source: critical-review, reliability] |
| Spot instances unavailable in us-east-1 | Medium | Delayed start | Multi-AZ; diversify across r7a/r7i/r6a; schedule weekend nights [Source: performance] |
| NFS server failure | Low | Workers blocked | S3 fallback; auto-restart; EBS snapshot [Source: reliability] |
| Wrong Ensembl release / GTF mismatch | Low | **Entire experiment wasted** | Automated checksum validation in Phase 1 [Source: critical-review, reliability] |
| Metadata false positives (non-human) | High (known) | Wasted compute on ~5–10% | Early stopping at 30% mapping rate [Source: critical-review] |
| Spot price spikes | Medium | Budget increase | Budget for $500 conservative estimate; run off-peak [Source: critical-review] |
| Cross-tissue normalization gives misleading results | Medium | Scientifically invalid | Normalize per-tissue; document limitation [Source: critical-review] |
| Strandedness mixing across samples | Medium | Systematic bias | Detect per-sample; use correct column [Source: critical-review] |
| SRA files withdrawn between query and download | Low | Missing samples | Over-sample (400/tissue); check availability [Source: critical-review] |
| Terraform state corruption | Low | Infrastructure unmanageable | S3 backend with versioning + DynamoDB locking [Source: reliability] |
| Corrupted STAR index | Very Low | Silent incorrect results | SHA-256 checksum + micro-alignment health check [Source: reliability] |
| `fasterq-dump` temp space exhaustion | Low-Medium | Worker crashes | Monitor disk usage; force-clean before each sample [Source: reliability] |

---

## 17. Tissue Types

The 20 target tissue types:

| # | Tissue | # | Tissue |
|---|---|---|---|
| 1 | adipose tissue | 11 | lymphocytes |
| 2 | breast cells | 12 | lymphoid tissue |
| 3 | endometrium | 13 | nervous cells |
| 4 | endothelium | 14 | neutrophiles |
| 5 | epithelium | 15 | ovarian cells |
| 6 | fibrocytes | 16 | prostate tissue |
| 7 | heart muscle | 17 | retina |
| 8 | intestine | 18 | smooth muscle |
| 9 | kidney cells | 19 | thyroid cells |
| 10 | liver tissues | 20 | urinary bladder |

---

## 18. Key Parameters Summary

| Parameter | Value | Source |
|---|---|---|
| STAR version | 2.7.10b | Pipeline scripts |
| Genome | GRCh38 Ensembl release 111, toplevel | Kica et al. 2024 |
| Index size | 29.5 GiB | Kica et al. 2024 |
| STAR threads | 8 | Kica et al. 2025 (optimal for 8-vCPU) |
| STAR quantMode | GeneCounts | Pipeline requirement |
| STAR outSAMtype | None | All plans agree (eliminates OOM, reduces cost) |
| Early stopping threshold | 30% mapping rate after 10% reads | Kica et al. 2024, 2025 |
| Instance type | r7a.2xlarge (8 vCPU, 64 GiB) | Kica et al. 2025 |
| Fleet size | 50 spot (max 60) | Kica et al. 2025 |
| EBS per worker | 550 GiB gp3, 500 MiB/s, 3000 IOPS | Kica et al. 2025 |
| SQS visibility timeout | 120 min | Derived from max processing time |
| Max retries before DLQ | 3 | Standard practice |
| Target per tissue | 100–200 passing QC | Project requirement |
| Enqueued per tissue | Up to 400 | Project requirement |
| Estimated total cost | ~$487 (spot) | Derived from all plans |
| Estimated wall-clock | ~22 hours with 50 workers | Kica et al. 2025 |
| Cost per sample | ~$0.067 | Derived |

---

## 19. Comparison Table: Dimension Winners

| Dimension | Weight | Winner | Justification |
|---|---|---|---|
| **Infrastructure & Portability** | 3 | Portability + Critical Review (COMPLEMENTARY) | Portability provides vendor lock-in matrix, migration path, Docker strategy; Critical Review provides `--outSAMtype None` analysis and hidden cost warnings |
| **Fault Tolerance & Reliability** | 3 | Reliability (primary) + Critical Review (complementary) | Reliability provides 7 recovery scenarios, SPOF analysis, idempotency, circuit breaker, graceful shutdown; Critical Review adds NFS SPOF concerns |
| **Cost & Performance** | 2 | Performance (primary) + Critical Review (complementary) | Performance provides scalability model, timing breakdowns, utilization analysis; Critical Review adds hidden cost identification (NAT $765) |
| **Data Management & Storage** | 1 | Critical Review (primary) | Unique strandedness detection, library type check, biological validation QC; other plans complementary on S3 structure |
| **Migration Sequencing & Testing** | 1 | All plans (COMPLEMENTARY) | Combined: 4-phase structure from all; biological validation from Critical Review; known-bad samples from Reliability; Terraform destroy/recreate from Critical Review; benchmarks measurement from Performance |

### Disagreement Classification

| Topic | Classification | Resolution |
|---|---|---|
| `--outSAMtype None` | **Unanimous agreement** | Adopted |
| NFS primary + alternatives | **Unanimous agreement** | NFS primary, EFS for scaling, S3 for fallback |
| Docker centrality | **COMPLEMENTARY** | Central for reproducibility + portability; AMI built from Docker |
| SQS visibility timeout (60 vs 120 min) | **ARBITRARY DIVERGENCE** | 120 min (Reliability's more conservative value) |
| Mixed fleet (spot/on-demand) | **GENUINE TRADE-OFF** | Optional for time-sensitive runs; not default |
| Double queue architecture | **ARBITRARY DIVERGENCE** | Deferred (not worth complexity for one-time run) |
| Visibility reset to 0 on spot warning | **Unanimous agreement** | Adopted |
| Index health check | **Unanimous agreement** | Adopted |
| Circuit breaker | **Unanimous agreement** | Adopted |
| Strandedness detection | **COMPLEMENTARY** | Adopted from Critical Review; all agreed it's needed |
| Biological validation | **Unanimous agreement** | Adopted |

---

## 20. Alternatives Not Taken (And Why) [Source: critical-review]

### Salmon Instead of STAR
Salmon is 10-20x faster, requires ~1 GB RAM, and would reduce costs from ~$500 to ~$50. However, the project explicitly requires STAR for full genome alignment. If the atlas is primarily for gene-level quantification (not splice variant analysis), Salmon is scientifically adequate — this is the most impactful design decision the project could reconsider.

### AWS Batch Instead of EC2 + SQS
AWS Batch provides managed retry, spot integration, and job dependencies. The paper's team validated EC2+SQS; switching adds migration risk. For a new project, AWS Batch would be the better choice.

### Nextflow/nf-core rnaseq Pipeline
The nf-core/rnaseq pipeline is production-grade and supports AWS Batch natively. It adds QC steps (FastQC, MultiQC) that increase cost, and may not support early stopping. However, it would provide better reproducibility and community support. This is a serious alternative for recurring runs.

### Preemptible Containers (ECS Fargate Spot)
Fargate Spot offers 70% discount but Kica et al. (2025) showed Fargate is 50% more expensive due to older CPUs. Not recommended for this scale.
