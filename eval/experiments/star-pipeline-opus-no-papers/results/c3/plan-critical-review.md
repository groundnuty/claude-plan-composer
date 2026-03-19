# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Critical Review

> **Analytical stance**: This document proposes an architecture and then systematically attacks it. Every design decision is challenged, hidden failure modes are named, and missing alternatives are evaluated. The goal is to arrive at a plan that has survived adversarial scrutiny — not one that merely sounds plausible.

---

## 1. Executive Summary

The pipeline processes ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three stages: download/FASTQ conversion (SRA Toolkit), splice-aware alignment with gene counting (STAR `--quantMode GeneCounts`), and per-tissue count normalization (DESeq2). The proposed architecture uses EC2 Spot instances (r7a.2xlarge) pulling work items from an SQS queue, the 29.5 GiB STAR genome index served via NFS from a dedicated instance, job state tracked in DynamoDB, and final results stored in S3.

**This architecture is grounded in published experimental data** from Kica et al. (IEEE CLUSTER 2024, ICCS 2025, CCGrid 2025), who ran exactly this pipeline at full scale on AWS and documented costs, instance types, failure modes, and optimizations. However, the following critical issues must be addressed:

### Top-5 Risks Requiring Resolution Before Provisioning

1. **The HPC reference scripts do not implement the specified pipeline.** The `star.slurm` script uses `--soloType CB_UMI_Simple` (STARsolo single-cell mode), not `--quantMode GeneCounts`. The DESeq2 R script reads Salmon `quant.sf` via tximport, not STAR's `ReadsPerGene.out.tab`. The SRA script uses the deprecated `fastq-dump`, not `fasterq-dump`. These scripts are a starting point for understanding the toolchain but cannot be executed as-is for bulk RNA-seq. New wrapper scripts must be written.

2. **FASTQ expansion ratio is unpredictable and can exhaust local disk.** The papers report FASTQ files are 7.5× larger than SRA on average but can be 17× larger. A 30 GB SRA file could expand to 510 GB, overflowing a 550 GB EBS volume when SRA, FASTQ, and BAM coexist. The plan must handle this.

3. **Spot interruptions at scale are non-negligible.** The large-scale experiment (7,216 files, 50 instances) experienced 138 spot interruptions wasting 2.9% of total runtime. With no checkpointing, each interruption discards all work on the current file. At scale, this cost is absorbed as overhead, but a burst of interruptions during a capacity squeeze could stall the pipeline.

4. **DESeq2 normalization is underspecified.** It is a batch step across all samples per tissue, not per-sample like stages 1–2. This creates a synchronization barrier: all ~200–400 samples per tissue must complete stages 1–2 before normalization begins. The architecture must handle this dependency explicitly.

5. **SRA metadata false positives waste compute.** Querying SRA for human paired-end Illumina data returns non-human samples and single-cell libraries. These are only detected after STAR alignment fails or returns low mapping rates. At 30% early-stopping threshold, some waste is inevitable.

---

## 2. Architecture Overview

### 2.1 Proposed Architecture

```
┌─────────────────┐     ┌──────────┐     ┌──────────────────────────┐
│ Metadata Query   │────▶│ SQS Queue│────▶│ EC2 Spot AutoScaling     │
│ System (offline) │     │ (SRA IDs)│     │ Group (r7a.2xlarge × 50) │
└─────────────────┘     └──────────┘     │                          │
                                          │  ┌─ Worker loop ──────┐ │
                                          │  │ 1. Poll SQS        │ │
                                          │  │ 2. prefetch SRA    │ │
┌─────────────────┐                       │  │ 3. fasterq-dump    │ │
│ NFS Instance     │◀── mount ───────────▶│  │ 4. STAR align      │ │
│ (c6in.xlarge)    │                      │  │ 5. Upload to S3    │ │
│ STAR index 29.5G │                      │  │ 6. Log to DynamoDB │ │
└─────────────────┘                       │  │ 7. Delete SQS msg  │ │
                                          │  └────────────────────┘ │
                                          └──────────────────────────┘
                                                      │
                                          ┌───────────┼───────────┐
                                          ▼           ▼           ▼
                                       ┌─────┐  ┌─────────┐  ┌──────────┐
                                       │ S3  │  │DynamoDB  │  │CloudWatch│
                                       │     │  │(metadata)│  │(metrics) │
                                       └─────┘  └─────────┘  └──────────┘
                                          │
                                          ▼
                                  ┌───────────────┐
                                  │ DESeq2 Step   │
                                  │ (per tissue,  │
                                  │  single node) │
                                  └───────────────┘
```

### 2.2 Why This Architecture (and What Alternatives Were Rejected)

| Decision | Chosen | Rejected Alternative | Rationale |
|---|---|---|---|
| Compute | EC2 Spot (r7a.2xlarge) | AWS Batch, ECS Fargate | EC2 + ASG gives direct control over instance type, EBS configuration, and NFS mounts. AWS Batch adds a scheduling layer but the SQS-based pull model is simpler and proven. Fargate is 30–50% more expensive (Kica CCGrid 2025: $127 Fargate vs $96 EC2 for 1000 files) and uses older CPUs. |
| Queue | SQS | Step Functions, Airflow | SQS is stateless, scales to millions of messages, and costs effectively nothing. Step Functions would add per-transition costs ($0.025/1000 transitions × 7250 × ~6 transitions = $1.09 — negligible, but SQS is simpler). Airflow adds an always-on orchestrator. |
| Index distribution | NFS (c6in.xlarge) | EFS, S3, AMI-baked | NFS serves 29.5 GiB to 50 workers in ~14 min. EFS would work but costs more per GiB-month and has variable latency. Baking the index into the AMI bloats it to ~30 GiB, slowing launch times. S3 download per instance wastes bandwidth. |
| State tracking | DynamoDB | RDS, S3 markers | DynamoDB is serverless, handles high write throughput, and requires no provisioning. RDS is overkill. S3 markers have eventual consistency issues. |
| Storage | EBS gp3 (550 GiB) | Instance store, EBS io2 | gp3 at 500 MiB/s and 3000 IOPS is sufficient. Instance store is faster but ephemeral data loss on spot termination is indistinguishable from normal termination (no checkpointing anyway). io2 is unnecessarily expensive. |

**Devil's advocate challenge — Is SQS + EC2 ASG really the best model?**

The SQS pull model means each worker processes files sequentially (one at a time). There is no global scheduler that can optimize for file size, tissue type, or load balancing. Large files (>20 GB SRA) take much longer, creating tail-latency problems. The papers' "double queue" future work proposal (separate queues for large/small files) acknowledges this. **Counter-argument**: The simplicity of a single queue with visibility timeout is a strength. Adding a scheduler introduces complexity and a single point of failure. The tail-latency issue is real but bounded — the largest files are 30 GB SRA, which even at 17× expansion completes in under 3 hours.

---

## 3. Pipeline Stages — Detailed Design

### 3.1 Stage 0: Metadata Query and SRA ID Selection (Offline, Pre-pipeline)

**What happens**: Query the NCBI SRA database for each of the 20 tissue types. Filter for: organism = Homo sapiens, platform = Illumina, library layout = paired-end, file size 200 MB–30 GB. Download metadata, randomly sample up to 400 SRA IDs per tissue, and enqueue them into SQS.

**Tool invocation**:
```bash
# Example NCBI Entrez query for one tissue
esearch -db sra -query '"adipose tissue"[tissue] AND "Homo sapiens"[orgn] \
  AND "illumina"[platform] AND "paired"[layout] AND "public"[access]' \
  | efetch -format runinfo > adipose_tissue_metadata.csv

# Filter by size (200MB–30GB) using the "size_MB" column
awk -F',' '$NF >= 200 && $NF <= 30000' adipose_tissue_metadata.csv \
  | shuf | head -400 > adipose_tissue_selected.csv
```

**Critical challenge — Metadata quality**:
- NCBI metadata is notoriously inconsistent. The "tissue" field may be free-text, missing, or misleading.
- Some entries labeled "paired" are actually single-end.
- Some entries labeled "Homo sapiens" contain contaminated or non-human data.
- **Mitigation**: Over-sample by 2× (400 per tissue for a target of 100–200 good samples). Accept that ~5–15% of selected IDs will fail during alignment. Use early stopping (Section 3.3) to minimize wasted compute on bad samples.

**Devil's advocate — Is random sampling the right strategy?**

Random sampling from the filtered set may oversample certain BioProjects (large studies dominate SRA). This introduces batch effects: if 50% of your "liver" samples come from one lab's protocol, your atlas is biased toward that protocol. **Mitigation**: After metadata download, enforce a maximum of N samples per BioProject (e.g., 10–20). This is not addressed in the current HPC scripts or the papers and represents a real scientific risk.

### 3.2 Stage 1: Download and FASTQ Conversion

**What happens**: Each worker pulls an SRA ID from SQS, downloads the compressed SRA file with `prefetch`, converts to paired-end FASTQ with `fasterq-dump`, and deletes the SRA file.

**Tool invocations** (adapted from the HPC scripts, corrected for bulk RNA-seq):
```bash
# Download SRA file (uses NCBI's AWS-hosted mirror in us-east-1)
prefetch --max-size 35G "$SRA_ID" -O /data/sra/

# Convert to paired-end FASTQ (NOT the deprecated fastq-dump from sra.slurm)
fasterq-dump --split-files --threads 8 --temp /data/tmp \
  /data/sra/"$SRA_ID"/"$SRA_ID".sra -O /data/fastq/

# Compress FASTQ files (STAR can read gzipped input)
pigz -p 4 /data/fastq/"${SRA_ID}"_1.fastq /data/fastq/"${SRA_ID}"_2.fastq

# Clean up SRA file
rm -rf /data/sra/"$SRA_ID"
```

**Resource requirements**:
- **Network**: `prefetch` downloads from NCBI's S3 bucket in us-east-1. Workers must also be in us-east-1 to avoid cross-region transfer costs.
- **Disk**: `fasterq-dump` requires temporary space roughly equal to the output FASTQ size. For a 30 GB SRA file with 17× expansion: 30 GB (SRA) + 510 GB (FASTQ temp) + 510 GB (FASTQ final) = 1,050 GB. This **exceeds the 550 GB EBS volume**.
- **CPU**: `fasterq-dump` is I/O-bound with 8 threads. It is not the bottleneck.

**Critical challenge — Disk overflow for large files**:

The 550 GB EBS volume is sized for the median case (97% of files are <10 GB SRA). For the 3% of files between 10–30 GB, the FASTQ expansion can overflow the disk.

**Options**:
1. **Stream and compress**: Pipe `fasterq-dump` output directly through `pigz` to avoid storing uncompressed FASTQ. Reduces peak disk by ~50%. But `fasterq-dump` writes files, it doesn't stream to stdout. Would require `fastq-dump` (deprecated, slower) or a named-pipe hack.
2. **Larger EBS for large files**: Use the double-queue approach — route files >10 GB to a separate queue whose workers have 1.5 TB EBS volumes.
3. **Abort and retry with larger disk**: If disk usage crosses 80%, abort, resize EBS, and retry. Complex and slow.
4. **Compress immediately**: Run `pigz` in parallel as soon as each FASTQ file is complete. This reduces storage from ~510 GB to ~100 GB for the compressed FASTQ.

**Recommendation**: Option 4 (immediate compression) combined with option 2 (separate queue for large files) for safety. This is the "double queue" architecture proposed as future work in Kica et al. (ICCS 2025).

**Devil's advocate — Is `fasterq-dump` reliable at scale?**

`fasterq-dump` is known to silently produce truncated files if temp space runs out, and its error handling is poor. It can also hang on corrupt SRA files. **Mitigation**: Validate FASTQ output by checking line count is divisible by 4, that R1 and R2 have equal read counts, and that the file is non-empty. Set a 30-minute timeout for conversion.

### 3.3 Stage 2: STAR Alignment

**What happens**: STAR loads the genome index from NFS into shared memory, aligns paired-end FASTQ reads to GRCh38, and outputs per-gene read counts.

**Tool invocation** (corrected from the HPC `star.slurm` which incorrectly uses STARsolo):
```bash
STAR \
  --runThreadN 8 \
  --genomeDir /mnt/nfs/star_index \
  --readFilesIn /data/fastq/"${SRA_ID}"_1.fastq.gz /data/fastq/"${SRA_ID}"_2.fastq.gz \
  --readFilesCommand zcat \
  --quantMode GeneCounts \
  --outSAMtype BAM SortedByCoordinate \
  --outFileNamePrefix /data/star_output/"${SRA_ID}"_ \
  --limitBAMsortRAM 20000000000 \
  --outBAMsortingBinsN 100
```

**Key differences from HPC scripts**:
- Uses `--quantMode GeneCounts` instead of `--soloType CB_UMI_Simple` (the HPC script was for single-cell)
- Uses `--readFilesCommand zcat` to read compressed FASTQ
- Sets `--limitBAMsortRAM` to 20 GiB to prevent OOM during BAM sorting (the large experiment reported 1% OOM failures from this step)

**Resource requirements (from published experiments)**:
- **RAM**: 29.5 GiB for index (loaded into shared memory) + up to 20.5 GiB for BAM sorting = ~50 GiB peak. The r7a.2xlarge has 64 GiB RAM, leaving ~14 GiB headroom.
- **CPU**: 8 threads on 8 vCPU (r7a.2xlarge has 8 physical cores, no SMT). Efficiency is ~84% at 8 threads per the scalability analysis.
- **Disk**: BAM output is typically 1–2 GiB but can be 20+ GiB for large inputs.
- **Time**: 70–75% of total per-sample pipeline time. For a median 2.5 GB SRA file (15.9 GiB FASTQ), alignment takes ~5–15 minutes.

**Early stopping optimization** (from Kica et al. 2024, 2025):

STAR writes intermediate mapping statistics to `Log.progress.out`. A monitoring process checks the mapping rate after 10% of reads are processed. If the mapping rate is below 30%, the alignment is aborted.

```bash
# Background monitoring script (simplified)
while true; do
  sleep 30
  if [ -f /data/star_output/"${SRA_ID}"_Log.progress.out ]; then
    pct_mapped=$(parse_mapping_rate Log.progress.out)
    pct_reads=$(parse_pct_processed Log.progress.out)
    if (( pct_reads >= 10 )) && (( pct_mapped < 30 )); then
      kill $STAR_PID
      echo "EARLY_STOP: ${SRA_ID} mapping_rate=${pct_mapped}%" >> /data/logs/early_stop.log
      break
    fi
  fi
done
```

**Impact**: Early stopping saved 23% of total STAR alignment time in the large-scale experiment (Kica et al. ICCS 2025) and 19.5% in the initial 1000-file experiment (Kica et al. CLUSTER 2024). Files terminated early were primarily single-cell sequencing data that passed the metadata filter.

**Critical challenge — Index loading time**:

Each worker must load the 29.5 GiB index into memory on startup. This takes 5–10 minutes depending on NFS throughput and instance cold-start time. If a spot interruption occurs immediately after loading, the initialization cost is wasted.

**STAR's `--genomeLoad LoadAndKeep` option** keeps the index in shared memory (POSIX shm). Once loaded by the first STAR invocation, subsequent invocations on the same instance reuse it without re-reading from NFS. This is critical for the worker-loop model where each instance processes many files sequentially.

**Devil's advocate — Is the 30% mapping rate threshold correct?**

The threshold determines how aggressively low-quality samples are discarded. At 30%, the papers found that terminated files were single-cell data (metadata false positives). But a 30% threshold also keeps genuinely poor-quality bulk RNA-seq. The mapping rate distribution across tissues varies (57–87% average). For tissues with inherently lower mapping rates (e.g., due to RNA degradation in post-mortem samples), a 30% threshold may be too aggressive or too lenient. **Recommendation**: Log the full mapping rate for every sample and apply tissue-specific thresholds in post-processing rather than hard-coding 30% into early stopping.

**Devil's advocate — Is BAM output even needed?**

The pipeline specification says the output is gene-level counts from `--quantMode GeneCounts`. BAM files are multi-gigabyte intermediates that are never used downstream. Changing `--outSAMtype BAM SortedByCoordinate` to `--outSAMtype None` would:
- Eliminate BAM sorting RAM spikes (the source of 1% OOM failures)
- Reduce disk usage by gigabytes per sample
- Speed up alignment by skipping the sort step

**Counter-argument**: BAM files are useful for quality control (e.g., IGV visualization, coverage plots) and for re-analysis if the gene counting approach changes. **Recommendation**: For the atlas production run, use `--outSAMtype None` to maximize throughput and reliability. Generate BAMs only for a small QC subset.

### 3.4 Stage 3: DESeq2 Normalization

**What happens**: After all samples for a tissue complete stages 1–2, collect the `ReadsPerGene.out.tab` files from S3, load them into R, run DESeq2 size-factor normalization, and export the normalized count matrix.

**Tool invocation** (new script — the HPC R script uses Salmon/tximport, which is incompatible):
```R
library(DESeq2)

# Read STAR GeneCounts for all samples in a tissue
tissue <- "adipose_tissue"
sample_files <- list.files(
  path = paste0("s3_download/", tissue),
  pattern = "ReadsPerGene.out.tab",
  full.names = TRUE
)

# STAR ReadsPerGene.out.tab has 4 columns:
# gene_id, unstranded_count, sense_count, antisense_count
# Use column 2 (unstranded) unless library prep is strand-specific
count_matrix <- do.call(cbind, lapply(sample_files, function(f) {
  d <- read.table(f, header = FALSE, row.names = 1, skip = 4)
  d[, 1, drop = FALSE]  # unstranded counts
}))

colnames(count_matrix) <- gsub("_ReadsPerGene.out.tab", "", basename(sample_files))

# Create DESeq2 dataset (no experimental design — just normalization)
col_data <- data.frame(
  tissue = rep(tissue, ncol(count_matrix)),
  row.names = colnames(count_matrix)
)
dds <- DESeqDataSetFromMatrix(
  countData = count_matrix,
  colData = col_data,
  design = ~ 1  # intercept-only, no differential expression
)

dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)
write.table(normalized_counts,
  file = paste0(tissue, "_normalized_counts.tsv"),
  sep = "\t", quote = FALSE, col.names = NA
)
```

**Key difference from HPC script**: The HPC R script uses `tximport` to read Salmon `quant.sf` files, then calls `DESeqDataSetFromTximport`. Since we use STAR `--quantMode GeneCounts`, we read `ReadsPerGene.out.tab` directly into a count matrix and use `DESeqDataSetFromMatrix`.

**Resource requirements**:
- **RAM**: For 400 samples × ~60,000 genes, the count matrix is ~190 MB (as doubles). DESeq2 size-factor estimation is lightweight. A single r7a.2xlarge (64 GiB) is more than sufficient.
- **Time**: Minutes per tissue. This is not a bottleneck.
- **Trigger**: Must wait for all samples of a tissue to complete stages 1–2.

**Critical challenge — The synchronization barrier**:

Stages 1–2 are embarrassingly parallel (per-sample). Stage 3 is a barrier synchronization (per-tissue). How does the pipeline know when all samples for a tissue are done?

**Options**:
1. **DynamoDB scan**: After each sample completes, increment an atomic counter in DynamoDB. When the counter equals the expected sample count for that tissue, trigger Stage 3 via SNS → Lambda.
2. **Manual trigger**: Run Stage 3 manually after monitoring shows all samples are done.
3. **S3 event notification**: Watch for the Nth upload to a tissue-specific S3 prefix.

**Recommendation**: Option 1 (DynamoDB atomic counter) for automation, with Option 2 as a fallback. Stage 3 is infrequent (20 tissues) and fast, so manual triggering is acceptable.

**Devil's advocate — Is `design = ~ 1` scientifically valid?**

Using an intercept-only design means DESeq2 performs pure size-factor normalization (correcting for library size differences) without any differential expression analysis. This is correct for an atlas — you want normalized baseline expression, not fold-changes. However, DESeq2's size-factor estimation assumes most genes are not differentially expressed across samples. If samples within a tissue have highly variable expression profiles (e.g., due to heterogeneous sample sources), size factors could be biased. **Mitigation**: After normalization, compute pairwise correlations and PCA. Flag outlier samples with atypical size factors or that cluster separately.

**Devil's advocate — Strandedness assumption**:

The R script above uses column 2 (unstranded counts) from `ReadsPerGene.out.tab`. But many modern RNA-seq libraries are strand-specific. Using unstranded counts for a strand-specific library wastes ~50% of the signal. **Problem**: SRA metadata does not reliably report strandedness. **Mitigation**: For each sample, compare the three count columns. If column 3 (sense) or column 4 (antisense) has >80% of reads, the library is strand-specific — use that column. This heuristic should be automated.

---

## 4. Resource Management

### 4.1 Instance Sizing

| Component | Instance | vCPU | RAM | Storage | Count | Rationale |
|---|---|---|---|---|---|---|
| Worker | r7a.2xlarge | 8 | 64 GiB | 550 GB EBS gp3 | 50 (spot) | Optimal cost/perf per Kica et al. Table 1 |
| NFS server | c6in.xlarge | 4 | 8 GiB | 50 GB EBS | 1 (on-demand) | 25 Gbps network, serves 29.5 GiB index |
| DESeq2 runner | r7a.2xlarge | 8 | 64 GiB | 100 GB EBS | 1 (on-demand) | Runs 20 normalization jobs |

**Devil's advocate — Why r7a.2xlarge specifically?**

The papers benchmark r6a.2xlarge, r6i.2xlarge, r7a.2xlarge, and r7i.2xlarge. r7a.2xlarge won on both speed (5.48h for 50 files vs 8.0h for r6a) and cost ($3.33 vs $3.63). The r7a uses AMD EPYC 9R14 (Genoa) with 8 physical cores (no SMT), which STAR prefers. **But**: r7a spot availability fluctuates. If r7a.2xlarge spot capacity is exhausted in us-east-1, the ASG should fall back to r7i.2xlarge or r6a.2xlarge. Define a mixed-instances policy in the ASG with priority ordering: r7a.2xlarge > r7i.2xlarge > r6a.2xlarge.

### 4.2 EBS Configuration

| Parameter | Value | Rationale |
|---|---|---|
| Volume type | gp3 | Baseline 3000 IOPS, 125 MiB/s; provisioned to 500 MiB/s |
| Size | 550 GiB | Fits 97% of samples. 3% large files need separate handling. |
| Throughput | 500 MiB/s | STAR and fasterq-dump are throughput-sensitive |
| IOPS | 3000 | Sufficient; STAR is sequential-read dominant |

**Critical risk**: EBS volumes are per-AZ and per-instance. On spot termination, the EBS volume is deleted (if `DeleteOnTermination` = true, which is the default for ASG-launched instances). Any in-progress work is lost. This is acceptable because we don't checkpoint — the SQS message becomes visible again after the visibility timeout expires, and another worker retries.

### 4.3 Storage Lifecycle

```
Per-sample disk usage timeline on a 550 GB EBS volume:

Time     Event                           Disk used
──────   ─────────────────────────────   ─────────
t=0      prefetch downloads SRA file     +2.5 GB (median)
t+2m     fasterq-dump starts             +2.5 GB (temp) + 18.75 GB (FASTQ output)
t+5m     fasterq-dump completes          ~21.25 GB (SRA + FASTQ)
t+5m     Delete SRA file                 ~18.75 GB (FASTQ only)
t+6m     pigz compresses FASTQ           ~3.75 GB (compressed FASTQ)
t+7m     STAR starts                     ~3.75 GB + index in RAM (not disk)
t+15m    STAR completes                  ~3.75 GB + 0.01 GB (ReadsPerGene)
t+15m    Upload ReadsPerGene to S3       ~3.75 GB
t+16m    Delete all local files          0 GB
```

For the median case (2.5 GB SRA), peak disk usage is ~21 GB. For a worst-case 30 GB SRA with 17× expansion, peak is ~540 GB (SRA + FASTQ before compression). This is tight but feasible on 550 GB if we delete the SRA before FASTQ expansion completes.

### 4.4 STAR Index Distribution

**Approach**: A dedicated c6in.xlarge instance runs an NFS server exporting the 29.5 GiB STAR index directory. Workers mount this NFS share read-only and STAR's `--genomeLoad LoadAndKeep` loads the index into POSIX shared memory on first invocation.

**Performance** (from Kica et al. ICCS 2025): A single c6in.xlarge serves 50 workers in ~14 minutes. After initial load, no further NFS reads are needed — the index stays in shared memory until the instance terminates.

**Cost**: c6in.xlarge on-demand is ~$0.2268/h. Running for the full experiment (~22h) costs ~$5. Negligible.

**Cross-AZ transfer cost**: If workers and NFS server are in different AZs, data transfer costs $0.01/GB × 29.5 GiB × 50 workers = ~$14.75. **Mitigation**: Pin workers and NFS server to the same AZ. This reduces spot pool diversity — a tradeoff.

**Devil's advocate — Is NFS a single point of failure?**

Yes. If the NFS instance fails, all workers stall on their next STAR invocation (though currently-running STAR processes continue since the index is in shared memory). **Mitigation**: Use an on-demand instance (not spot) for NFS. Monitor with CloudWatch. If it fails, a new NFS server can be provisioned in minutes and the index reloaded from S3.

**Alternative considered — Amazon EFS**:
EFS eliminates the single-server risk (managed, multi-AZ). But: EFS throughput in bursting mode is tied to the amount of data stored. For 29.5 GiB, burst credits are limited. Provisioned throughput mode at 500 MiB/s costs $3/h — far more than the NFS instance. EFS One Zone with provisioned throughput is cheaper but still ~$1.5/h. **Conclusion**: NFS on a dedicated instance is more cost-effective for this workload.

**Alternative considered — Bake index into AMI**:
Creates a ~30 GiB AMI. Launch time increases. AMI storage costs $0.05/GB/month = $1.48/month (negligible). But: every index update requires a new AMI build. And the launch time penalty with a 30 GiB AMI on EBS could be significant. **Conclusion**: Viable but less flexible than NFS.

---

## 5. Pipeline Orchestration

### 5.1 Job Scheduling and Dependencies

```
Phase 1: Enqueue (one-time)
  ├── Query NCBI metadata for 20 tissues
  ├── Select ≤400 SRA IDs per tissue
  └── Send SRA IDs to SQS (with tissue type as message attribute)

Phase 2: Per-sample processing (embarrassingly parallel)
  ├── 50 EC2 spot workers poll SQS
  ├── Each worker: prefetch → fasterq-dump → STAR → upload → log
  └── ~7,250 samples processed over ~22 hours

Phase 3: Normalization (20 sequential jobs after Phase 2)
  ├── Triggered when all samples for a tissue complete
  ├── Download ReadsPerGene.out.tab files from S3
  ├── Run DESeq2 normalization
  └── Upload normalized matrix to S3
```

### 5.2 SQS Configuration

| Parameter | Value | Rationale |
|---|---|---|
| Visibility timeout | 120 minutes | Worst-case per-sample processing time |
| Message retention | 14 days | Maximum; allows reprocessing if pipeline stalls |
| Receive wait time | 20 seconds | Long polling to reduce empty receives |
| Dead-letter queue | After 3 receives | Permanently failed samples go to DLQ for investigation |

**Critical challenge — Visibility timeout sizing**:

If a sample takes longer than the visibility timeout, SQS makes it visible again, and another worker picks it up — leading to duplicate processing. The median processing time is ~8 minutes, but large files can take 2+ hours. A 120-minute timeout wastes time if a worker dies (the message is invisible for 2 hours). **Mitigation**: Workers extend the visibility timeout periodically (e.g., every 30 minutes via `ChangeMessageVisibility`). This allows a shorter default timeout (e.g., 45 minutes) while preventing premature re-delivery for long-running files.

### 5.3 Worker Lifecycle

```bash
#!/bin/bash
# worker_init.sh — runs on EC2 instance launch via user-data

# 1. Mount NFS
mount -t nfs4 ${NFS_IP}:/star_index /mnt/nfs/star_index

# 2. Load STAR index into shared memory (first invocation)
STAR --genomeLoad LoadAndKeep --genomeDir /mnt/nfs/star_index --runMode alignReads \
     --readFilesIn /dev/null --outSAMtype None --limitBAMsortRAM 0 2>/dev/null || true

# 3. Enter processing loop
while true; do
  # Poll SQS
  MSG=$(aws sqs receive-message --queue-url "$QUEUE_URL" \
    --max-number-of-messages 1 --wait-time-seconds 20 \
    --message-attribute-names tissue)

  if [ -z "$MSG" ]; then
    # No messages — check if queue is empty and all in-flight are done
    APPROX_COUNT=$(aws sqs get-queue-attributes --queue-url "$QUEUE_URL" \
      --attribute-names ApproximateNumberOfMessages,ApproximateNumberOfMessagesNotVisible \
      | jq -r '.Attributes | to_entries | map(.value|tonumber) | add')
    if [ "$APPROX_COUNT" -eq 0 ]; then
      # Self-terminate
      aws ec2 terminate-instances --instance-ids "$(curl -s http://169.254.169.254/latest/meta-data/instance-id)"
      exit 0
    fi
    continue
  fi

  SRA_ID=$(echo "$MSG" | jq -r '.Messages[0].Body')
  RECEIPT=$(echo "$MSG" | jq -r '.Messages[0].ReceiptHandle')
  TISSUE=$(echo "$MSG" | jq -r '.Messages[0].MessageAttributes.tissue.StringValue')

  # Process sample
  process_sample "$SRA_ID" "$TISSUE" "$RECEIPT"

  # Delete message on success
  aws sqs delete-message --queue-url "$QUEUE_URL" --receipt-handle "$RECEIPT"
done
```

**Devil's advocate — Self-termination race condition**:

The `ApproximateNumberOfMessages` attribute is eventually consistent. A worker might see 0 messages and self-terminate while another worker is still processing the last few samples. The ASG then scales in further. When those last samples' messages become visible again (after timeout or success), there are no workers left. **Mitigation**: Don't self-terminate based on queue count alone. Use a two-phase check: if queue appears empty, wait 5 minutes and check again. Additionally, the ASG desired capacity should be managed externally (e.g., a Lambda that checks DynamoDB completion counts).

---

## 6. Error Handling

### 6.1 Failure Taxonomy

| Failure mode | Detection | Impact | Mitigation |
|---|---|---|---|
| `prefetch` download fails | Non-zero exit code | Sample skipped | Retry up to 3 times with exponential backoff. If persistent, let DLQ capture it. |
| `fasterq-dump` disk overflow | Non-zero exit code or `ENOSPC` | Sample skipped, disk full | Check available disk before starting. Skip files >10 GB on standard workers (route to large-file queue). |
| `fasterq-dump` produces truncated FASTQ | Validation check (line count % 4, R1/R2 read count match) | Silent data corruption | Always validate output. Fail fast if validation fails. |
| STAR OOM during BAM sort | Non-zero exit code, dmesg OOM killer | Sample skipped | Set `--limitBAMsortRAM 20000000000`. Or use `--outSAMtype None` to skip BAM entirely. |
| STAR low mapping rate | Early stopping monitor | Wasted compute | Abort after 10% reads if mapping <30%. Log as quality failure. |
| STAR hang/crash | Timeout (2 hours) | Worker stuck | `timeout 7200 STAR ...`. Kill and move on. |
| Spot interruption | 2-minute warning via instance metadata | In-progress sample lost | SQS message becomes visible again. Another worker retries. DynamoDB tracks that this sample was interrupted (for metrics). |
| NFS server failure | Workers fail to read index | All new STAR invocations fail | Detect via CloudWatch. Relaunch NFS instance. Currently-loaded indices in shared memory continue working. |
| S3 upload failure | Non-zero exit code from `aws s3 cp` | Results not persisted | Retry 3 times. If persistent, keep local copy and alert. |

### 6.2 Dead Letter Queue Handling

Samples that fail 3 times are moved to the DLQ. A daily Lambda scans the DLQ and:
1. Logs the SRA ID and failure reason to DynamoDB
2. If >20% of a tissue's samples are in the DLQ, raises a CloudWatch alarm
3. Optionally re-enqueues with adjusted parameters (e.g., larger timeout, skip FASTQ validation)

### 6.3 Idempotency

Workers must be idempotent — processing the same SRA ID twice should produce the same result. This is naturally true for the alignment pipeline (deterministic tools, same reference). DynamoDB should be checked before processing: if a sample already has a successful completion record, delete the SQS message without reprocessing.

---

## 7. Quality Filtering

### 7.1 Multi-Stage Filtering Strategy

```
Stage 0: Metadata filtering (before pipeline)
  ├── Organism = Homo sapiens
  ├── Platform = Illumina
  ├── Layout = paired-end
  ├── Size: 200 MB – 30 GB
  ├── Max N samples per BioProject per tissue
  └── Reject known problematic accessions (if a blocklist exists)

Stage 2: Early stopping during STAR alignment
  ├── Monitor Log.progress.out every 30 seconds
  ├── After 10% of reads processed:
  │   └── If mapping rate < 30%, terminate STAR
  └── Record mapping rate in DynamoDB regardless

Stage 3: Post-alignment filtering (before DESeq2)
  ├── Minimum final mapping rate (e.g., >50%)
  ├── Minimum number of uniquely mapped reads (e.g., >1M)
  ├── Minimum number of genes with >10 counts (e.g., >10,000)
  └── Strandedness consistency check

Stage 3b: Post-normalization outlier detection
  ├── PCA on normalized counts
  ├── Flag samples >3 SD from tissue centroid
  └── Manual review of flagged samples
```

**Devil's advocate — Are these thresholds evidence-based?**

The 30% early-stopping threshold comes from the papers' analysis of 1000 `Log.progress.out` files. The post-alignment thresholds (50% mapping, 1M reads, 10K genes) are common heuristics but not specifically validated for this dataset. Different tissue types have different baseline characteristics. **Risk**: Overly aggressive filtering on challenging tissues (e.g., retina, where RNA quality may be lower due to limited sample availability) could leave insufficient samples. **Mitigation**: Run initial filtering with lenient thresholds, then tighten per-tissue based on the distribution.

---

## 8. Cost Estimation

### 8.1 Compute Costs

Based on published experimental data (Kica et al. ICCS 2025): processing 7,216 SRA files on 50 r7a.2xlarge spot instances took 1,102.5 node-hours.

| Component | Calculation | Cost |
|---|---|---|
| EC2 Spot workers | 1,102.5 h × $0.30/h (spot ~50% of $0.6086 on-demand) | **$330.75** |
| NFS server (on-demand) | 24h × $0.2268/h | **$5.44** |
| DESeq2 runner | 4h × $0.6086/h | **$2.43** |
| **Compute subtotal** | | **$338.62** |

### 8.2 Storage Costs

| Component | Calculation | Cost |
|---|---|---|
| EBS gp3 (50 workers × 550 GiB) | 50 × 550 GiB × $0.08/GiB-month × (1/720 h) × 24h = prorated | **$73.33** |
| EBS provisioned throughput (500 MiB/s - 125 baseline = 375 MiB/s) | 50 × 375 × $0.04/MiB/s-month × (1/720) × 24h | **$25.00** |
| S3 (final results ~50 GiB) | 50 GiB × $0.023/GiB-month | **$1.15** |
| S3 (ReadsPerGene intermediate, ~1 GiB) | Negligible | **~$0** |
| **Storage subtotal** | | **$99.48** |

### 8.3 Data Transfer Costs

| Component | Calculation | Cost |
|---|---|---|
| NFS → workers (cross-AZ, if not pinned) | 29.5 GiB × 50 × $0.01/GB | **$14.75** |
| NFS → workers (same AZ) | Free | **$0.00** |
| SRA download (S3 same-region) | Free (NCBI S3 bucket is in us-east-1) | **$0.00** |
| **Transfer subtotal (same AZ)** | | **$0.00** |
| **Transfer subtotal (cross AZ)** | | **$14.75** |

### 8.4 Other Costs

| Component | Calculation | Cost |
|---|---|---|
| SQS | ~7,250 sends + ~7,250 receives + polling = ~50K requests | **$0.02** |
| DynamoDB | ~7,250 writes × 1 WCU + ~7,250 reads | **$0.01** |
| CloudWatch | Metrics + log groups | **~$5.00** |
| **Other subtotal** | | **$5.03** |

### 8.5 Total Cost Estimate

| Scenario | Total |
|---|---|
| **Optimistic (same-AZ, spot ~50%)** | **~$443** |
| **Realistic (cross-AZ, spot ~50%, 5% overhead for retries)** | **~$490** |
| **Pessimistic (on-demand fallback for 20% of compute)** | **~$560** |

**Validation**: Kica et al. (ICCS 2025) report $477 for the full experiment including compute (70%), storage (18.5%), and data transfer (11.5%). Our estimate of ~$490 is consistent.

**Devil's advocate — Hidden costs**:
- **AMI storage**: Custom AMI with all tools is ~2 GiB. $0.05/GiB/month = $0.10/month. Negligible.
- **NAT gateway**: If workers are in a private subnet, NAT gateway data processing is $0.045/GB. For 17 TB of SRA downloads: $765. **This would nearly double the cost.** Workers must use a public IP or a VPC endpoint for S3.
- **EBS snapshot costs**: If using launch templates with snapshots, storage costs accumulate. Delete snapshots after use.

---

## 9. Testing Approach

### 9.1 Phase 1: Single-Sample Validation (Day 1)

**Goal**: Verify the complete pipeline on one sample, end to end.

1. Launch one r7a.2xlarge on-demand instance
2. Manually run: `prefetch` → `fasterq-dump` → STAR → inspect `ReadsPerGene.out.tab`
3. Validate:
   - FASTQ is valid (paired-end, read counts match)
   - STAR exits 0
   - `ReadsPerGene.out.tab` has ~60,000 gene rows
   - Mapping rate is reasonable (>50% for a known-good sample)
4. Run DESeq2 on this single sample (trivially, just to test the R script loads the file)

**Sample choice**: Use a well-characterized SRA accession (e.g., from GTEx or ENCODE) where expected gene counts are known.

### 9.2 Phase 2: Small-Scale Integration Test (Day 2–3)

**Goal**: Validate the SQS → worker → S3 → DynamoDB flow with 50 samples (2–3 per tissue).

1. Enqueue 50 SRA IDs into SQS
2. Launch ASG with 5 spot instances
3. Monitor:
   - All 50 samples process successfully
   - DynamoDB has 50 completion records
   - S3 has 50 `ReadsPerGene.out.tab` files
   - Early stopping triggers on at least one low-quality sample (intentionally include a known-bad accession)
   - Spot interruption handling works (manually terminate one instance mid-processing)
4. Run DESeq2 on the collected counts for one tissue

### 9.3 Phase 3: Medium-Scale Stress Test (Day 4–5)

**Goal**: Test at 10% scale (725 samples, 50 instances) to validate scaling behavior.

1. Enqueue 725 SRA IDs (36 per tissue)
2. Launch full ASG (50 instances)
3. Validate:
   - Queue drains in ~2.5 hours (expected: 725 files / 50 workers × 10 min/file ≈ 2.4h)
   - Disk usage never exceeds 90% on any worker
   - Spot interruptions are handled correctly
   - DLQ captures genuine failures (not false positives)
   - Cost tracks to ~$65 (10% of full estimate)

### 9.4 Phase 4: Full Production Run (Day 6–7)

**Goal**: Process all ~7,250 samples.

1. Enqueue all SRA IDs
2. Launch ASG
3. Monitor via CloudWatch dashboard:
   - Queue depth over time
   - Instance count over time
   - DynamoDB completion rate
   - DLQ depth
4. Expected duration: ~22 hours
5. Expected cost: ~$490

### 9.5 Rollback Plan

If the production run fails catastrophically (e.g., all instances OOM, NFS server unreachable, SRA rate-limited):
1. Set ASG desired capacity to 0
2. Investigate logs in CloudWatch and DynamoDB
3. Fix the issue
4. Re-enqueue only unprocessed SRA IDs (query DynamoDB for IDs without completion records)
5. Restart ASG

---

## 10. Infrastructure as Code

### 10.1 Terraform Resources (Summary)

```hcl
# Core infrastructure
resource "aws_sqs_queue" "pipeline_queue" { ... }
resource "aws_sqs_queue" "dead_letter_queue" { ... }
resource "aws_dynamodb_table" "pipeline_state" { ... }
resource "aws_s3_bucket" "results" { ... }

# NFS server
resource "aws_instance" "nfs_server" {
  instance_type = "c6in.xlarge"
  ami           = var.base_ami
  # user-data: install NFS, download index from S3, export
}

# Worker ASG
resource "aws_launch_template" "worker" {
  instance_type = "r7a.2xlarge"
  ami           = var.worker_ami  # pre-built with STAR, SRA Toolkit, pigz
  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size = 550
      volume_type = "gp3"
      throughput  = 500
      iops        = 3000
    }
  }
  user_data = base64encode(file("worker_init.sh"))
}

resource "aws_autoscaling_group" "workers" {
  desired_capacity = 50
  max_size         = 60
  min_size         = 0
  mixed_instances_policy {
    instances_distribution {
      spot_allocation_strategy = "capacity-optimized"
    }
    launch_template {
      override {
        instance_type = "r7a.2xlarge"  # priority 1
      }
      override {
        instance_type = "r7i.2xlarge"  # fallback
      }
      override {
        instance_type = "r6a.2xlarge"  # fallback
      }
    }
  }
}
```

### 10.2 Custom AMI Contents

The worker AMI should be pre-built with:
- STAR 2.7.10b (matching the version used in the papers)
- SRA Toolkit 3.0+ (`prefetch`, `fasterq-dump`)
- pigz (parallel gzip)
- AWS CLI v2
- R 4.x + DESeq2 (for potential on-instance normalization, though typically run separately)
- Pipeline scripts (`worker_init.sh`, `process_sample.sh`, `early_stop_monitor.sh`)

Build with Packer or EC2 Image Builder. Store the build recipe in version control.

---

## 11. Monitoring and Observability

### 11.1 CloudWatch Dashboard

| Metric | Source | Alert threshold |
|---|---|---|
| Queue depth (visible + in-flight) | SQS | Stuck at >0 for >4 hours |
| Active instance count | ASG | Drops below 10 during processing |
| DLQ depth | SQS | >50 messages (>0.7% failure rate) |
| Samples completed | DynamoDB (counter) | < expected rate (350/h for 50 instances) |
| Disk usage (% per worker) | CloudWatch Agent | >85% on any instance |
| NFS server health | EC2 status check | Any failure |

### 11.2 DynamoDB Schema

```
Table: pipeline_state
  PK: sra_id (String)
  Attributes:
    - tissue (String)
    - status (String): QUEUED | PROCESSING | COMPLETED | FAILED | EARLY_STOPPED
    - worker_instance_id (String)
    - start_time (Number, epoch)
    - end_time (Number, epoch)
    - mapping_rate (Number, percentage)
    - total_reads (Number)
    - uniquely_mapped_reads (Number)
    - star_exit_code (Number)
    - error_message (String, optional)
    - s3_result_path (String, optional)
```

---

## 12. Weakest Arguments and Open Risks

This section catalogues the assumptions in this plan that are most likely to be wrong or that have insufficient evidence.

### 12.1 Assumption: 50 spot instances will be continuously available

**Evidence against**: The large-scale experiment (Kica et al. ICCS 2025) reported that at the start of the experiment, available spot instances were fewer than requested (visible as a ramp-up in Fig. 9). Additionally, 138 spot interruptions occurred. Spot capacity for r7a.2xlarge in us-east-1 is not guaranteed. **Impact if wrong**: Pipeline takes 2–3× longer. **Mitigation**: Mixed-instance ASG with fallback types. Accept on-demand pricing for a fraction of workers.

### 12.2 Assumption: NCBI SRA download bandwidth is unlimited

**Evidence against**: NCBI does not publish rate limits for `prefetch` from their S3 bucket. With 50 workers downloading simultaneously, each pulling 2–30 GB files, sustained aggregate bandwidth could exceed 10 Gbps. NCBI may throttle. **Impact if wrong**: Download step becomes the bottleneck. **Mitigation**: Stagger worker start times. Monitor download throughput. If throttled, reduce parallelism.

### 12.3 Assumption: The 30% mapping rate threshold is appropriate for all 20 tissues

**Evidence against**: Mapping rates vary 57–87% across tissues. Tissues with inherently lower mapping rates (e.g., immune cells with high V(D)J recombination, or degraded post-mortem samples) may have a different "bad sample" threshold. **Impact if wrong**: Over-filtering of valid samples for some tissues, under-filtering for others. **Mitigation**: Use 30% only for early stopping (to save compute on clearly bad data). Apply tissue-specific post-hoc thresholds.

### 12.4 Assumption: `--outSAMtype BAM SortedByCoordinate` is needed

**Evidence against**: The only downstream consumer is `ReadsPerGene.out.tab`. BAM files are not used by DESeq2. BAM sorting caused 1% OOM failures in the large experiment. **Impact if wrong**: ~1% unnecessary failures, wasted disk and RAM. **Recommendation**: Switch to `--outSAMtype None` for production. Generate BAMs for a 5% QC sample only.

### 12.5 Assumption: DESeq2 size-factor normalization is the right method

**Evidence against**: DESeq2 was designed for differential expression experiments with two or more conditions, not for atlas-style normalization of hundreds of heterogeneous samples from different labs. The size-factor estimation (median of ratios method) assumes most genes are not differentially expressed between samples — but samples from different labs may have systematic biases (batch effects) that violate this assumption. **Alternatives**: TPM (transcripts per million), which is simpler and doesn't assume a reference sample. Or ComBat/RUV for explicit batch correction. **Impact if wrong**: Normalized counts may retain lab-specific batch effects, reducing atlas utility. **Mitigation**: This is a scientific decision, not an engineering one. The papers use DESeq2, so we follow the established protocol. But the plan should include a post-normalization batch-effect assessment (PCA by BioProject).

### 12.6 Risk: Data reproducibility

The pipeline processes a snapshot of SRA data at a point in time. SRA accessions can be retracted, and file contents can be updated by submitters. If the pipeline is re-run months later, results may differ. **Mitigation**: Record the exact SRA accession list, file checksums (from `prefetch`), and all tool versions. Store the frozen accession list in version control.

### 12.7 Risk: GTF annotation version mismatch

STAR gene counts depend on the GTF annotation file used during index generation. The HPC `star_index.slurm` script generates an index from the genome FASTA only, without specifying `--sjdbGTFfile`. Without the GTF at index time, `--quantMode GeneCounts` still works but uses the GTF provided at alignment time. If the GTF is not provided at all, gene counting fails. **Mitigation**: Generate the index with `--sjdbGTFfile Homo_sapiens.GRCh38.111.gtf` and document the exact annotation version.

---

## 13. Summary of Concrete Action Items

| # | Action | Priority | Effort |
|---|---|---|---|
| 1 | Write new STAR alignment wrapper using `--quantMode GeneCounts` (not STARsolo) | Critical | 2h |
| 2 | Write new DESeq2 R script reading `ReadsPerGene.out.tab` (not Salmon quant.sf) | Critical | 2h |
| 3 | Build STAR index with `--sjdbGTFfile` from Ensembl release 111 | Critical | 4h (compute) |
| 4 | Implement early-stopping monitor script | High | 4h |
| 5 | Build worker AMI with all tools | High | 4h |
| 6 | Write Terraform for SQS, DynamoDB, ASG, NFS, S3 | High | 8h |
| 7 | Implement strandedness auto-detection in DESeq2 input | Medium | 2h |
| 8 | Implement BioProject deduplication in metadata selection | Medium | 2h |
| 9 | Implement double-queue architecture for large files (>10 GB) | Medium | 4h |
| 10 | Implement post-normalization PCA/batch-effect assessment | Medium | 4h |
| 11 | Run Phase 1–3 testing (see Section 9) | Critical | 5 days |
| 12 | Switch to `--outSAMtype None` for production | Low (easy change) | 0.5h |
| 13 | Add per-tissue mapping rate threshold analysis | Low | 4h |
| 14 | Document exact software versions, GTF version, and accession lists | Critical | 1h |

---

## 14. Timeline

| Day | Activity |
|---|---|
| 1–2 | Write pipeline scripts (items 1–4), build AMI (item 5) |
| 3 | Write Terraform (item 6), deploy infrastructure |
| 4 | Phase 1 test: single-sample validation |
| 5 | Phase 2 test: 50-sample integration test |
| 6–7 | Phase 3 test: 725-sample stress test |
| 8 | Fix issues found in testing |
| 9–10 | Phase 4: full production run (~22h) |
| 11 | DESeq2 normalization for all 20 tissues |
| 12 | Post-normalization QC, PCA, outlier detection |
| 13 | Documentation, cleanup, cost reconciliation |

Total: ~2 weeks from start to finished atlas.

---

## 15. Final Assessment

The SQS + EC2 Spot + NFS architecture is **validated by published experimental data** at the exact scale of this pipeline. The estimated cost of ~$490 for processing 7,250 samples is well-established. The primary risks are:

1. **Engineering risks** (manageable): The HPC scripts must be rewritten for bulk RNA-seq, disk overflow on large files needs the double-queue pattern, and BAM output should be disabled.

2. **Operational risks** (moderate): Spot availability, NFS single point of failure, and NCBI download throttling are real but have well-understood mitigations.

3. **Scientific risks** (requires domain expertise): Metadata false positives, strandedness detection, BioProject bias, and the appropriateness of DESeq2 for atlas-scale normalization are decisions that affect the scientific validity of the output, not just the engineering reliability.

The plan is sound. The biggest danger is not the architecture — it's executing it without understanding that the HPC scripts are for a different pipeline (STARsolo + Salmon), and blindly reusing them would produce incorrect results.
