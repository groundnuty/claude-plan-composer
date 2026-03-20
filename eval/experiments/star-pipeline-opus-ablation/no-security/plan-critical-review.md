# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas: Implementation Plan with Critical Review

---

## 1. Architecture Overview

### Proposed Architecture

The pipeline uses **AWS Batch** as the orchestration layer, with **S3** for storage, **ECR** for container images, and **Step Functions** for high-level workflow coordination across three stages:

```
SRA (NCBI S3) → [Stage 1: Download/Convert] → S3 (FASTQ)
                                                    ↓
S3 (FASTQ) + STAR Index (S3/EBS) → [Stage 2: STAR Alignment] → S3 (GeneCounts)
                                                                      ↓
S3 (GeneCounts per tissue) → [Stage 3: DESeq2 Normalization] → S3 (Normalized TSV)
```

**Per-sample parallelism**: Stages 1 and 2 run independently per sample (up to 7,250 parallel jobs). Stage 3 runs once per tissue type (20 jobs) after all samples for that tissue complete.

### Critical Review of Architecture Choice

**Why AWS Batch over alternatives?**

| Alternative | Pros | Cons |
|---|---|---|
| **AWS Batch** (chosen) | Native Spot support, array jobs, automatic scaling, familiar to HPC users | Cold start latency, limited observability, job scheduling overhead |
| **Nextflow + AWS Batch** | DSL for pipelines, resume capability, community nf-core modules | Additional abstraction layer, Nextflow Tower costs, debugging complexity |
| **AWS Step Functions + Lambda + ECS** | Fine-grained orchestration, serverless | Lambda memory/time limits (10 GB / 15 min) exclude STAR; ECS adds complexity |
| **AWS ParallelCluster (SLURM)** | Closest to existing HPC scripts, minimal rewrite | Idle cluster costs, manual scaling, single point of failure |
| **Cromwell/WDL on AWS** | Workflow standard in genomics | Heavy infrastructure, complex setup |

**Devil's advocate**: AWS Batch is the pragmatic choice but has real risks:
- **Spot interruption during STAR alignment** can waste 20-40 minutes of compute. STAR does not checkpoint — if a Spot instance is reclaimed mid-alignment, the entire sample must be restarted.
- **AWS Batch queue depth**: Submitting 7,250 jobs simultaneously may hit API rate limits or queue depth limits. Array jobs (max 10,000) help but add constraints on per-job parameterization.
- **Nextflow is arguably better** for this use case: it provides native retry logic, resume from failure, and workflow-level DAG management. The counter-argument is that Nextflow adds a dependency and potential debugging complexity for a team unfamiliar with it. However, the nf-core/rnaseq pipeline is a mature, well-tested alternative that would avoid reinventing wheel entirely.

**Strongest counter-argument**: Why not just use nf-core/rnaseq? It already implements download → alignment → quantification with STAR, and runs on AWS Batch. The answer: nf-core/rnaseq is designed for per-experiment analysis, not for mass-processing thousands of unrelated SRA samples with per-tissue aggregation. Customization for SRA bulk download, quality filtering, and tissue-level DESeq2 normalization would require significant modification. Building a purpose-built pipeline gives more control over error handling and cost optimization.

---

## 2. Container Images

### Three Docker images, stored in ECR

**Image 1: SRA Download** (`sra-download:latest`)
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget pigz
RUN wget -qO- https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.10/sratoolkit.3.0.10-ubuntu64.tar.gz | tar xz
ENV PATH="/sratoolkit.3.0.10-ubuntu64/bin:$PATH"
```

**Image 2: STAR Alignment** (`star-aligner:latest`)
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget build-essential
RUN wget https://github.com/alexdobin/STAR/archive/2.7.11b.tar.gz && \
    tar xzf 2.7.11b.tar.gz && \
    cd STAR-2.7.11b/source && make STAR
ENV PATH="/STAR-2.7.11b/source:$PATH"
```

**Image 3: DESeq2 Normalization** (`deseq2-norm:latest`)
```dockerfile
FROM rocker/r-ver:4.3.2
RUN R -e "BiocManager::install(c('DESeq2', 'tximport'))"
RUN R -e "install.packages(c('readr', 'dplyr'))"
```

### Critical Review

- **Image pinning**: The images above use specific tool versions. This is essential — STAR versions can produce slightly different alignment results. The existing SLURM scripts use STAR 2.7.8a; upgrading to 2.7.11b is reasonable but must be validated.
- **Image size**: The STAR image will be ~1-2 GB. ECR pull time on cold starts adds 30-60 seconds. Consider using ECR pull-through cache or pre-pulling images onto a custom AMI.
- **Missing from current scripts**: The existing SLURM scripts do not use `--quantMode GeneCounts` in STAR. They use `--soloType CB_UMI_Simple` which is for single-cell data, not bulk RNA-seq. The `star.slurm` script also references `--soloCBwhitelist None`, confirming it was adapted from a single-cell workflow. **This is a critical issue** — the STAR invocation must be rewritten for bulk RNA-seq with `--quantMode GeneCounts`.

---

## 3. Stage 1: Download and Convert

### Implementation

Each sample is an independent AWS Batch job:

```bash
#!/bin/bash
set -euo pipefail
SRR_ID=$1
OUTDIR="s3://atlas-pipeline/fastq/${SRR_ID}"

# Prefetch SRA file from NCBI's S3 bucket (free within us-east-1)
prefetch --max-size 35G "$SRR_ID" -O /tmp/sra/

# Convert to FASTQ (paired-end)
fasterq-dump --split-files --threads 4 --temp /tmp/fasterq-tmp \
  /tmp/sra/"$SRR_ID"/"$SRR_ID".sra -O /tmp/fastq/

# Compress and upload
pigz -p 4 /tmp/fastq/"${SRR_ID}"_1.fastq /tmp/fastq/"${SRR_ID}"_2.fastq
aws s3 cp /tmp/fastq/"${SRR_ID}"_1.fastq.gz "$OUTDIR/"
aws s3 cp /tmp/fastq/"${SRR_ID}"_2.fastq.gz "$OUTDIR/"

# Cleanup
rm -rf /tmp/sra/ /tmp/fasterq-tmp/ /tmp/fastq/
```

### AWS Batch Job Definition

- **Instance type**: `c6i.xlarge` (4 vCPUs, 8 GB RAM) — sufficient for download + fasterq-dump
- **Storage**: 200 GB EBS gp3 (to hold SRA file + uncompressed FASTQ temporarily; largest files are 30 GB compressed, expanding to ~90 GB FASTQ)
- **Spot**: Yes, with retry on interruption (download is idempotent)
- **Timeout**: 2 hours per job
- **Retry strategy**: 3 attempts with exponential backoff

### Critical Review

**Risk 1: SRA data now on Glacier Instant Retrieval.** As of late 2024, NCBI transitioned SRA data on AWS commercial buckets to Glacier Instant Retrieval. This means:
- Data is still accessible, but retrieval costs apply (~$0.01/GB for retrieval + $0.03/GB for Glacier Instant Access retrieval fees).
- For 17 TB of data: **~$170-510 in retrieval fees** on top of compute costs.
- **Mitigation**: Use the SRA Toolkit's `prefetch` which can access data from the Open Data Program bucket (`sra-pub-run-odp`) which remains on standard S3 and is free. The toolkit automatically routes to the cheapest source. Alternatively, access from NCBI servers directly (no AWS storage tier fees) but slower.
- **Validation needed**: Before committing to the pipeline, test whether `prefetch` in us-east-1 still gets free access via the Open Data bucket or whether it routes through the Glacier-tiered commercial bucket.

**Risk 2: fasterq-dump disk space.** `fasterq-dump` writes uncompressed FASTQ to disk before compression. A 30 GB SRA file can produce 200+ GB of uncompressed FASTQ. The 200 GB EBS volume may be insufficient for the largest samples.
- **Mitigation**: Use `fastq-dump --gzip` instead (slower but streams compressed output), or increase EBS to 500 GB for the large-file job definition, or pipe `fasterq-dump` output through `pigz`.
- **Alternative**: `fasterq-dump` supports `--stdout` only for single-end data. For paired-end, disk staging is unavoidable.

**Risk 3: Download throttling.** NCBI may rate-limit concurrent `prefetch` calls. Running 7,250 downloads simultaneously could trigger throttling or IP bans.
- **Mitigation**: Rate-limit to ~50-100 concurrent download jobs via AWS Batch compute environment max vCPUs. Monitor for HTTP 429 errors.

**Risk 4: The existing SLURM script uses `fastq-dump` (old), not `fasterq-dump` (new/faster).** `fasterq-dump` is 5-10x faster but requires more temporary disk space. This is the right upgrade to make.

### Storage estimate for FASTQ files

- 7,250 samples × ~5 GB average compressed FASTQ per sample = **~36 TB in S3**
- S3 Standard cost: $0.023/GB/month = **~$830/month**
- These are intermediate files — delete after Stage 2 completes per sample

---

## 4. Stage 2: STAR Alignment

### The STAR Genome Index Problem

The STAR genome index for GRCh38 with Ensembl annotations is **~27-32 GB** in RAM and **~27 GB** on disk. Every alignment job must load this index into memory before processing can begin. Index loading takes **2-5 minutes** depending on I/O speed.

This is the most critical design decision in the pipeline.

### Index Distribution Strategy Options

| Strategy | Load time | Cost | Complexity |
|---|---|---|---|
| **A: Download from S3 per job** | 5-10 min per job | High (repeated downloads) | Low |
| **B: Pre-bake into AMI** | 0 min (on disk at boot) | Low (no transfer) | Medium (custom AMI management) |
| **C: EBS snapshot, mount at boot** | 1-2 min | Low | Medium |
| **D: EFS shared filesystem** | 2-5 min first load, cached after | Medium ($0.30/GB/month) | Low |
| **E: FSx for Lustre backed by S3** | Near-instant after first access | High ($140/TB/month) | Medium |

**Recommended: Strategy B (AMI with pre-loaded index) + fallback to C (EBS snapshot)**

Build a custom AMI with the STAR index pre-loaded on the root EBS volume (or a secondary volume snapshot). When AWS Batch launches a Spot instance, the index is already on disk. STAR's `--genomeLoad LoadAndKeep` loads the index into shared memory once; subsequent STAR invocations on the same instance reuse the shared memory copy.

**Why not EFS?** EFS is tempting for shared access but introduces latency and throughput constraints. The first read of a 27 GB index from EFS takes 2-5 minutes even on Max I/O mode. With 100+ concurrent workers all requesting the index simultaneously, EFS throughput (even in Elastic mode) may become a bottleneck. EFS costs $0.30/GB/month × 27 GB = $8.10/month — negligible, but the performance risk is real.

**Why not FSx for Lustre?** Excellent performance but expensive and operationally complex for a batch workload. Overkill.

**Devil's advocate on AMI approach**: Custom AMIs must be rebuilt when the STAR index changes (e.g., new genome build or annotations). This creates a maintenance burden. If the team updates genome annotations quarterly, AMI management becomes a real cost. Also, AMIs are region-specific — not a problem here (all in us-east-1) but worth noting.

### STAR Invocation (corrected from original scripts)

The original SLURM scripts use single-cell parameters (`--soloType`, `--soloCBwhitelist`). For bulk RNA-seq, the correct invocation is:

```bash
#!/bin/bash
set -euo pipefail
SRR_ID=$1
INDEX="/mnt/star-index"  # Pre-loaded from AMI or EBS snapshot

# Download FASTQ from S3
aws s3 cp "s3://atlas-pipeline/fastq/${SRR_ID}/${SRR_ID}_1.fastq.gz" /tmp/fastq/
aws s3 cp "s3://atlas-pipeline/fastq/${SRR_ID}/${SRR_ID}_2.fastq.gz" /tmp/fastq/

# Run STAR alignment with gene counting
STAR \
  --runThreadN 8 \
  --genomeDir "$INDEX" \
  --readFilesIn /tmp/fastq/"${SRR_ID}"_1.fastq.gz /tmp/fastq/"${SRR_ID}"_2.fastq.gz \
  --readFilesCommand zcat \
  --outSAMtype BAM SortedByCoordinate \
  --quantMode GeneCounts \
  --outFileNamePrefix /tmp/star_out/"${SRR_ID}_" \
  --outSAMattributes NH HI AS NM MD \
  --twopassMode Basic \
  --genomeLoad LoadAndKeep

# Extract mapping rate from Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" /tmp/star_out/"${SRR_ID}_"Log.final.out | awk '{print $NF}' | tr -d '%')

# Upload results
aws s3 cp /tmp/star_out/"${SRR_ID}_"ReadsPerGene.out.tab "s3://atlas-pipeline/counts/${SRR_ID}/"
aws s3 cp /tmp/star_out/"${SRR_ID}_"Log.final.out "s3://atlas-pipeline/logs/${SRR_ID}/"

# Record mapping rate for quality filtering
echo "${SRR_ID},${MAPPING_RATE}" >> /tmp/mapping_rates.csv
aws s3 cp /tmp/mapping_rates.csv "s3://atlas-pipeline/qc/${SRR_ID}_mapping_rate.csv"

# Cleanup - delete FASTQ intermediates from S3 to save storage
aws s3 rm "s3://atlas-pipeline/fastq/${SRR_ID}/" --recursive

# Local cleanup
rm -rf /tmp/fastq/ /tmp/star_out/
```

### AWS Batch Job Definition for STAR

- **Instance type**: `r6i.2xlarge` (8 vCPUs, 64 GB RAM) — STAR needs ~32 GB for the genome index + working memory, plus OS overhead. 64 GB provides sufficient headroom.
- **Storage**: 500 GB EBS gp3 (FASTQ input + BAM output + temporary files)
- **Spot**: Yes, but with **important caveats** (see below)
- **Timeout**: 1 hour per job
- **Retry strategy**: 3 attempts

### Critical Review of STAR Stage

**Risk 1: Memory — 64 GB may not be enough.** The original SLURM scripts request 180 GB. This is because they used `--genomeLoad NoSharedMemory` (default), where each STAR process loads its own copy of the index. With `--genomeLoad LoadAndKeep`, the index is loaded into shared memory once and reused. On an `r6i.2xlarge` with 64 GB, a single STAR process with shared memory should work. But if AWS Batch schedules two alignment jobs on the same instance, memory pressure could kill both.
- **Mitigation**: Set AWS Batch job `memory` to 56 GB (hard reservation), leaving only ~8 GB for OS. This prevents Batch from scheduling a second job on the same instance.
- **Alternative**: Use `r6i.xlarge` (32 GB) — this is cutting it very close. STAR index (~27 GB) + OS (~2 GB) + STAR working memory (~2-3 GB) = ~32 GB. Any spike kills the job. Not recommended.

**Risk 2: Spot interruption.** STAR alignment takes 5-30 minutes depending on sample size and read count. Spot interruptions give 2 minutes warning. STAR has no checkpointing.
- **Mitigation**: Use Spot with automatic retry (3 attempts). At typical Spot interruption rates of 5-15% for r6i instances, the expected waste is manageable. Worst case: 7,250 × 0.15 × 0.33 (avg progress lost) × $0.15/hr × 0.5 hr = ~$27 in wasted compute. Negligible.
- **Alternative**: Use On-Demand for alignment if Spot interruption rates exceed 20%. The cost difference is ~$0.25/hr (Spot) vs ~$0.50/hr (On-Demand) per instance.

**Risk 3: `--twopassMode Basic` doubles runtime.** Two-pass alignment improves novel splice junction detection but doubles the time per sample (STAR runs alignment twice). For a Transcriptomics Atlas focused on known gene quantification, single-pass may suffice.
- **Recommendation**: Use single-pass (`--twopassMode None`) for the atlas. Two-pass is more valuable for novel transcript discovery, which is not the goal here. This halves Stage 2 compute costs.
- **Counter-argument**: Two-pass mode improves mapping rates at novel splice junctions, which may recover reads that would otherwise be unmapped, improving quantification for poorly-annotated genes. For 20 diverse tissue types, some of which may have tissue-specific splicing, two-pass may matter. **Test both on the pilot set and compare mapping rates.**

**Risk 4: The `--genomeLoad LoadAndKeep` flag leaves shared memory segments.** If a job crashes without cleanup, shared memory persists and can prevent new index loads on the same instance. The cleanup command `STAR --genomeLoad Remove` must be called in error handlers.

**Risk 5: BAM output storage.** `--outSAMtype BAM SortedByCoordinate` produces large BAM files (5-50 GB per sample) that are not needed for the atlas (only GeneCounts are needed). Consider `--outSAMtype None` to skip BAM creation entirely. This reduces disk I/O, speeds up alignment, and eliminates terabytes of unnecessary storage.
- **Recommendation**: Use `--outSAMtype None` unless BAM files are needed for downstream QC. The gene counts from `--quantMode GeneCounts` are sufficient for DESeq2.

---

## 5. Stage 3: DESeq2 Normalization

### Implementation

One job per tissue type (20 total), triggered after all samples for that tissue pass quality filtering.

```r
#!/usr/bin/env Rscript
library(DESeq2)
library(dplyr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]  # Local directory with downloaded count files
output_file <- args[3]

# Read sample manifest (pre-filtered for quality)
manifest <- read.csv(file.path(counts_dir, "manifest.csv"))

# Build count matrix from STAR ReadsPerGene.out.tab files
# Column 2 = unstranded, Column 3 = sense, Column 4 = antisense
# Use column 2 (unstranded) as default; adjust based on library prep
count_files <- file.path(counts_dir, manifest$srr_id,
                          paste0(manifest$srr_id, "_ReadsPerGene.out.tab"))

# Read and merge count matrices
count_list <- lapply(count_files, function(f) {
  df <- read.table(f, header = FALSE, skip = 4)  # Skip first 4 summary lines
  setNames(df[, c(1, 2)], c("gene_id", basename(dirname(f))))
})

count_matrix <- Reduce(function(x, y) merge(x, y, by = "gene_id"), count_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix$gene_id <- NULL

# DESeq2 normalization (no differential expression — just size factor normalization)
col_data <- data.frame(
  row.names = colnames(count_matrix),
  tissue = rep(tissue, ncol(count_matrix))
)

dds <- DESeqDataSetFromMatrix(
  countData = as.matrix(count_matrix),
  colData = col_data,
  design = ~ 1  # No experimental design — normalization only
)

dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts, file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)
```

### AWS Batch Job Definition

- **Instance type**: `r6i.xlarge` (4 vCPUs, 32 GB RAM) — DESeq2 with 100-200 samples and ~60,000 genes requires ~8-16 GB RAM
- **Storage**: 50 GB EBS gp3
- **Spot**: Yes (job takes 5-15 minutes, easily retried)
- **Timeout**: 30 minutes

### Critical Review

**Risk 1: DESeq2 size factor estimation assumes comparable library sizes.** Publicly sourced SRA samples come from different labs, protocols, and sequencing depths. Size factor normalization handles sequencing depth differences, but not batch effects. The resulting atlas will contain systematic biases between studies.
- **Mitigation**: This is a known limitation. For the atlas, size factor normalization is a reasonable first pass. Batch effect correction (e.g., ComBat-seq) could be added as a post-processing step but requires explicit batch labels which may not be available from SRA metadata.
- **Counter-argument**: The atlas is meant to provide baseline expression estimates, not publication-quality differential expression. Users should be aware that cross-study comparisons within a tissue type will have batch effects.

**Risk 2: Which column from STAR GeneCounts?** STAR's `ReadsPerGene.out.tab` has 4 columns: gene ID, unstranded count, sense-strand count, antisense-strand count. The correct column depends on the library preparation protocol (stranded vs. unstranded). SRA samples from different studies will use different protocols.
- **Mitigation**: Infer strandedness per sample by comparing the ratio of sense to antisense counts. If one strand has >80% of reads, the library is stranded; use the appropriate column. Otherwise, use unstranded (column 2). This logic should be automated.
- **This is a real data quality issue** that can silently halve your counts if the wrong column is chosen.

**Risk 3: The original R script uses Salmon + tximport, not STAR GeneCounts.** The DESeq2 script (`salmon_deseq_tximport_export_atlas.R`) imports Salmon quantification via tximport, not STAR counts. Switching from Salmon to STAR GeneCounts changes the input format and removes the transcript-to-gene aggregation that tximport provides. The plan must account for this: STAR GeneCounts are already at the gene level and go directly into `DESeqDataSetFromMatrix`, bypassing tximport entirely.

---

## 6. Pipeline Orchestration

### AWS Step Functions State Machine

```
                    ┌─────────────────────────┐
                    │   Generate Sample List   │
                    │   (Lambda: query SRA     │
                    │    metadata per tissue)  │
                    └────────────┬────────────┘
                                 │
                    ┌────────────▼────────────┐
                    │   Stage 1: Download     │
                    │   (AWS Batch Array Job)  │
                    │   7,250 jobs, 100 max    │
                    │   concurrent             │
                    └────────────┬────────────┘
                                 │ (per-sample completion triggers)
                    ┌────────────▼────────────┐
                    │   Stage 2: STAR Align    │
                    │   (AWS Batch Array Job)  │
                    │   7,250 jobs, 50 max     │
                    │   concurrent             │
                    └────────────┬────────────┘
                                 │
                    ┌────────────▼────────────┐
                    │   Quality Filter         │
                    │   (Lambda: check mapping │
                    │    rates, filter <60%)   │
                    └────────────┬────────────┘
                                 │ (per-tissue grouping)
                    ┌────────────▼────────────┐
                    │   Stage 3: DESeq2       │
                    │   (AWS Batch, 20 jobs)   │
                    └────────────┬────────────┘
                                 │
                    ┌────────────▼────────────┐
                    │   Publish Results        │
                    │   (Lambda: aggregate     │
                    │    logs, notify)         │
                    └─────────────────────────┘
```

### Job Dependencies

- **Stage 1 → Stage 2**: Per-sample dependency. Each Stage 2 job depends on its corresponding Stage 1 job completing. Implement via AWS Batch job dependencies or Step Functions Map state.
- **Stage 2 → Stage 3**: Per-tissue dependency. Stage 3 for tissue T starts only after ALL Stage 2 jobs for tissue T complete and quality filtering is done.
- **Concurrency control**: AWS Batch compute environment `maxvCpus` limits parallelism. Set to 400-800 vCPUs for Stage 1 (download-bound) and 400-800 vCPUs for Stage 2 (compute-bound).

### Critical Review of Orchestration

**Risk 1: Step Functions has a 25,000 history events limit per execution.** With 7,250 samples × 2 stages × (start + succeed/fail events), a single execution will exceed this limit.
- **Mitigation**: Use Step Functions Express Workflows (higher event limits, lower cost) or split into per-tissue executions (20 independent state machines, ~362 samples each).

**Risk 2: AWS Batch array jobs have a maximum of 10,000 elements.** 7,250 fits within this limit, but if the sample count grows, this becomes a constraint.

**Risk 3: Chaining Stage 1 → Stage 2 per sample within Batch is awkward.** AWS Batch job dependencies work but create complex dependency graphs. A simpler approach: have the Stage 1 job submit the Stage 2 job upon completion (fire-and-forget). But this loses centralized orchestration.
- **Better approach**: Use a Step Functions **Map** state in Distributed mode, which can handle up to 10,000 parallel child executions, each running a Stage 1 → Stage 2 sequence for a single sample.

---

## 7. Quality Filtering

### Criteria for Discarding Samples

| Check | Threshold | Stage |
|---|---|---|
| Download failure (corrupt SRA, network error) | Any failure after 3 retries | Stage 1 |
| Not paired-end (only 1 FASTQ produced) | Single file output | Stage 1 |
| FASTQ too small (<1M reads) | `wc -l` < 4M lines | Stage 1 |
| STAR alignment failure (exit code != 0) | Non-zero exit | Stage 2 |
| Uniquely mapped reads < 60% | From Log.final.out | Stage 2 |
| Total mapped reads < 70% (unique + multi) | From Log.final.out | Stage 2 |
| Excessive ribosomal RNA contamination | rRNA mapping > 30% | Stage 2 |
| Too few assigned reads in GeneCounts | < 500K assigned reads | Stage 2 |

### Quality Tracking

Store a DynamoDB table (or a simple S3 CSV) with per-sample status:

```
srr_id | tissue | stage1_status | stage2_status | mapping_rate | assigned_reads | passed_qc
```

### Critical Review

**Risk 1: 60% mapping rate threshold is arbitrary.** Some tissues (especially those with high immune cell content like lymphoid tissue) may have genuinely lower mapping rates due to somatic recombination in immunoglobulin genes. A fixed threshold may disproportionately filter good samples from immune-related tissues.
- **Mitigation**: Compute per-tissue mapping rate distributions first, then set tissue-specific thresholds at mean - 2σ instead of a fixed cutoff.

**Risk 2: Non-human contamination.** The prompt warns that SRA metadata queries return false positives — samples labeled "human" may contain mouse xenograft data, bacterial contamination, or other organisms. A 60% mapping rate threshold catches some of these, but a mouse sample could map at 50-70% to the human genome due to sequence conservation.
- **Mitigation**: Check the ratio of reads mapping to known mouse-conserved regions, or run a fast taxonomic classifier (Kraken2) on a subsample of reads. However, this adds cost and complexity. For the atlas, accepting the 60% threshold and documenting the limitation is pragmatic.

**Risk 3: The prompt says 400 samples are queried per tissue, expecting 100-200 to pass QC.** This implies a 50-75% failure/rejection rate. If actual rejection rates are lower, the atlas will have more samples per tissue than needed (increasing DESeq2 normalization time but improving statistical power). If higher, some tissues may have fewer than 100 samples. Monitor tissue-level yield during pilot runs.

---

## 8. Data Flow and Storage Lifecycle

### Storage Layout in S3

```
s3://atlas-pipeline/
├── reference/
│   ├── star-index/              # STAR genome index (~27 GB)
│   └── gtf/                     # Ensembl GTF annotations
├── fastq/{SRR_ID}/              # Intermediate FASTQ files (DELETED after Stage 2)
│   ├── {SRR_ID}_1.fastq.gz
│   └── {SRR_ID}_2.fastq.gz
├── counts/{SRR_ID}/             # STAR GeneCounts (KEPT)
│   └── {SRR_ID}_ReadsPerGene.out.tab
├── logs/{SRR_ID}/               # Per-sample logs (KEPT)
│   └── {SRR_ID}_Log.final.out
├── qc/                          # Quality metrics
│   └── {SRR_ID}_mapping_rate.csv
├── normalized/                  # Final output (KEPT)
│   └── {tissue}_normalized_counts.tsv
└── manifests/                   # Sample lists per tissue
    └── {tissue}_samples.csv
```

### Storage Lifecycle Policies

| Path | Retention | Rationale |
|---|---|---|
| `fastq/` | Delete after Stage 2 completes | Intermediate; can be regenerated from SRA |
| `counts/` | Keep 6 months, then Glacier | Needed for re-normalization if thresholds change |
| `logs/` | Keep indefinitely | Small files, useful for auditing |
| `normalized/` | Keep indefinitely | Final deliverable |

### Peak Storage Estimate

- FASTQ intermediates: If 100 samples are in-flight simultaneously, ~500 GB peak (100 × 5 GB avg)
- Gene counts: 7,250 × ~5 MB = ~36 GB
- Logs: negligible
- Normalized outputs: 20 × ~50 MB = ~1 GB
- **Peak S3 usage**: ~600 GB if FASTQ cleanup is immediate; up to 36 TB if all FASTQ files are retained

### Critical Review

**Risk: Deleting FASTQ immediately after alignment means any Stage 2 issue discovered later requires re-downloading from SRA.** If a systematic STAR parameter error is found after processing 5,000 samples, all must be re-downloaded.
- **Mitigation**: Keep FASTQ files in S3 Intelligent-Tiering for 30 days after alignment. Cost: ~$300 for 36 TB for one month. This provides a buffer for re-processing without re-downloading.
- **Alternative**: Since SRA data is publicly available, re-downloading is always possible (unlike proprietary data). The cost of re-download (~17 TB × $0 within us-east-1) is just compute time for `prefetch` + `fasterq-dump`. A full re-download of 7,250 samples at 100 concurrent would take ~12-24 hours.

---

## 9. STAR Genome Index Generation

### One-time preparation step

```bash
STAR --runMode genomeGenerate \
  --runThreadN 16 \
  --genomeDir /mnt/star-index \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
  --sjdbOverhang 100 \
  --limitGenomeGenerateRAM 180000000000
```

- **Instance**: `r6i.4xlarge` (16 vCPUs, 128 GB RAM) — index generation needs ~160 GB RAM for toplevel assembly per the SLURM script's `--limitGenomeGenerateRAM 168632691637`
- **Runtime**: ~45-90 minutes
- **Output**: Upload index to S3, bake into AMI, create EBS snapshot

### Critical Review

**Risk: The toplevel assembly includes unlocalized scaffolds and patches.** This inflates index size and RAM requirements. Most RNA-seq analyses use the **primary assembly** (`Homo_sapiens.GRCh38.dna.primary_assembly.fa`) which excludes haplotype patches. The primary assembly produces a ~27 GB index that needs ~32 GB RAM, while the toplevel produces a larger index needing ~40+ GB RAM.
- **Recommendation**: Use the primary assembly unless there is a specific reason to include haplotype scaffolds. This reduces alignment instance requirements from `r6i.2xlarge` (64 GB) to potentially `r6i.xlarge` (32 GB), halving per-sample alignment costs.
- **Counter-argument**: The prompt explicitly specifies `Homo_sapiens.GRCh38.dna.toplevel.fa`. If this is intentional (e.g., for samples with known ALT haplotype involvement), respect it, but document the cost implications.

**Risk: `--sjdbOverhang` should match read length - 1.** Setting it to 100 is a common default (for 101 bp reads), but SRA samples may have various read lengths (50, 75, 100, 150 bp). STAR is somewhat robust to mismatches, but optimal quantification requires matching overhang. For a diverse atlas, 100 is a reasonable compromise.

---

## 10. Cost Estimation

### Compute Costs

**Stage 1: Download + Convert** (per sample)
- Instance: `c6i.xlarge` Spot (~$0.06/hr)
- Runtime: ~20 min average (download + fasterq-dump + upload)
- Cost per sample: $0.02
- Total: 7,250 × $0.02 = **$145**

**Stage 2: STAR Alignment** (per sample)
- Instance: `r6i.2xlarge` Spot (~$0.15/hr)
- Runtime: ~20 min average (download FASTQ from S3 + alignment + upload)
- Cost per sample: $0.05
- Total: 7,250 × $0.05 = **$362**

**Stage 3: DESeq2 Normalization** (per tissue)
- Instance: `r6i.xlarge` Spot (~$0.07/hr)
- Runtime: ~10 min
- Cost per tissue: $0.01
- Total: 20 × $0.01 = **$0.20**

**Index Generation** (one-time)
- Instance: `r6i.4xlarge` On-Demand (~$1.01/hr)
- Runtime: ~1.5 hr
- Total: **$1.50**

### Storage Costs

| Item | Size | Duration | Cost |
|---|---|---|---|
| S3: FASTQ intermediates (peak) | ~500 GB | 1 week | ~$2 |
| S3: Gene counts | 36 GB | 6 months | ~$5 |
| S3: STAR index | 27 GB | 1 month | ~$0.60 |
| S3: Normalized outputs | 1 GB | Indefinite | ~$0.02/month |
| EBS: Compute volumes | 500 GB × 50 concurrent | 1 week | ~$20 |
| ECR: Container images | ~5 GB | 1 month | ~$0.50 |

### Other Costs

| Item | Cost |
|---|---|
| Step Functions (Standard, 7,500 transitions) | ~$3 |
| DynamoDB (tracking table) | ~$1 |
| CloudWatch Logs | ~$5 |
| SRA retrieval fees (if Glacier tier) | $0-$510 |
| Data transfer (all within us-east-1) | $0 |

### Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (Spot) | ~$510 |
| Storage | ~$30 |
| Services | ~$10 |
| SRA retrieval (worst case) | ~$510 |
| **Total (best case)** | **~$550** |
| **Total (worst case with Glacier fees)** | **~$1,060** |

### Critical Review of Cost Estimates

**Risk 1: Spot pricing volatility.** The estimates assume stable Spot prices at ~30% of On-Demand. During high-demand periods, Spot prices can spike to 60-90% of On-Demand or instances may be unavailable. If running during a period of high demand (e.g., re:Invent, fiscal quarter-end), actual costs could be 2-3x higher.
- **Mitigation**: Use multiple instance types in the Batch compute environment (e.g., `r6i.2xlarge`, `r6a.2xlarge`, `r5.2xlarge`, `m6i.4xlarge`). This increases Spot capacity pool diversity.

**Risk 2: Retry costs are not included.** If 15% of Spot jobs are interrupted and retried, add ~15% to compute costs. If 10% of samples fail QC and must be replaced with new SRA accessions, add ~10% more. Realistic total: **$600-$1,200**.

**Risk 3: EBS costs scale with concurrency.** If running 200 concurrent alignment jobs (each needing 500 GB EBS), that's 100 TB of EBS gp3 provisioned simultaneously. At $0.08/GB-month, that's ~$267/day if sustained. Keep concurrency at 50-100 to manage EBS costs.

**Risk 4: These estimates are suspiciously low.** For processing 17 TB of genomics data through a compute-intensive pipeline, $550-$1,200 seems very cheap. Sanity check: Caris Life Sciences processed 400,000 RNA-seq samples on AWS Batch — orders of magnitude larger. Our 7,250 samples are comparatively modest. The low cost estimate is plausible because:
- SRA data access within us-east-1 is free (or nearly free)
- STAR alignment per sample takes only ~10-20 minutes on 8 cores
- Spot pricing provides 60-70% discounts
- No long-running cluster to maintain

However, hidden costs to watch: CloudWatch log ingestion ($0.50/GB), excessive S3 PUT/GET requests (7,250 samples × ~10 API calls each = 72,500 requests, negligible), and EBS IOPS if gp3 baseline (3,000 IOPS) is insufficient for STAR's I/O pattern.

---

## 11. Error Handling

### Per-Stage Error Handling

**Stage 1 Failures:**
| Error | Detection | Response |
|---|---|---|
| SRA accession not found | `prefetch` exit code | Log and skip; sample may have been withdrawn |
| Network timeout | `prefetch` exit code | Retry 3x with exponential backoff |
| Disk full during `fasterq-dump` | Exit code / disk check | Increase EBS volume size; retry |
| Corrupt FASTQ (truncated) | File size check, line count validation | Retry from download |
| Only single-end produced | Count output files | Log as QC failure; skip Stage 2 |

**Stage 2 Failures:**
| Error | Detection | Response |
|---|---|---|
| STAR out of memory | Exit code 137 (OOM kill) | Log; do not retry on same instance type |
| STAR segfault | Exit code 139 | Retry; if persistent, flag sample for manual review |
| Index load failure | STAR stderr | Check shared memory; run `STAR --genomeLoad Remove`; retry |
| Low mapping rate (<60%) | Parse Log.final.out | Log as QC failure; do not proceed to Stage 3 |
| Spot interruption | AWS Batch SPOT_INSTANCE_RECLAMATION | Automatic retry by Batch |
| Zero reads mapped | GeneCounts file check | Log as non-human sample; skip |

**Stage 3 Failures:**
| Error | Detection | Response |
|---|---|---|
| Too few samples pass QC for tissue | Count check (<20 samples) | Alert; lower threshold or expand SRA query |
| DESeq2 size factor estimation fails | R error | Log; inspect samples for outliers |
| R out of memory | Exit code | Increase instance size |

### Centralized Error Tracking

Use a DynamoDB table or S3-backed CSV to track all sample statuses. A Lambda function triggered by Batch job state changes updates this table. After all jobs complete, generate a summary report:
- Total samples attempted: 7,250
- Download failures: X
- QC failures: Y
- Successfully processed: Z
- Per-tissue yield

### Dead Letter Queue

Failed jobs that exhaust all retries go to an SQS Dead Letter Queue. A post-pipeline review step examines these failures and determines whether to:
- Expand the SRA query for under-represented tissues
- Flag systematic issues (e.g., all samples from one BioProject failing)

---

## 12. Testing Approach

### Phase 1: Single-Sample Smoke Test (1 hour, ~$1)

Process one known-good SRA sample (e.g., `SRR13696760` from the existing scripts) through the complete pipeline:
1. Download + convert
2. STAR align
3. Verify GeneCounts output
4. Run DESeq2 (with a small dummy second sample for size factor estimation)

**Validate:**
- Correct FASTQ pair produced (both _1 and _2)
- STAR completes without error
- Mapping rate > 60%
- GeneCounts file has ~60,000 gene rows
- DESeq2 normalization produces output

### Phase 2: Per-Tissue Pilot (1 day, ~$20)

Process 5 samples from each of 3 diverse tissues (e.g., liver, lymphocytes, nervous cells):
- Test SRA metadata query → accession list pipeline
- Verify tissue-specific mapping rate distributions
- Test quality filtering logic
- Validate DESeq2 with 5-sample groups
- Test data flow: S3 paths, cleanup, log aggregation

**Validate:**
- End-to-end data integrity
- Correct strandedness inference
- Quality thresholds are reasonable across tissue types
- No S3 race conditions in concurrent writes

### Phase 3: Stress Test (2 days, ~$50)

Process 50 samples concurrently across multiple tissues:
- Test AWS Batch scaling behavior
- Verify Spot instance management
- Monitor for download throttling from NCBI
- Test error handling with intentionally bad accessions
- Measure actual per-sample costs vs. estimates

**Validate:**
- Batch queue depth handling
- EBS provisioning at scale
- CloudWatch log volume
- STAR shared memory behavior across concurrent jobs on same instance

### Phase 4: Full-Scale Execution (3-5 days, ~$550-$1,200)

Process all 7,250 samples. Monitor via CloudWatch dashboard:
- Running/pending/failed job counts
- Per-tissue completion progress
- Spot interruption rate
- Cost accumulation (AWS Cost Explorer)

### Critical Review of Testing

**Risk: Pilot results may not predict production behavior.** The most common failure modes at scale are:
- NCBI rate limiting (only appears at 50+ concurrent downloads)
- Spot capacity exhaustion (only appears at 200+ concurrent instances)
- S3 request throttling (only at >5,500 PUT/s per prefix — unlikely here)
- DynamoDB write throttling (only at scale)

**Recommendation**: Phase 3 is the most important phase. Do not skip it. The jump from 5 samples to 7,250 samples is where everything breaks.

---

## 13. Operational Considerations

### Monitoring

- **CloudWatch Dashboard**: Job status counts, EC2 Spot interruption events, S3 storage growth, DynamoDB throttle events
- **CloudWatch Alarms**: Alert if >20% of Stage 2 jobs fail, if any tissue has <50 passing samples, if total cost exceeds $1,500
- **Job-level logging**: STAR's `Log.final.out` uploaded to S3 for every sample

### Reproducibility

- All container images tagged with git commit SHA
- STAR index built with documented reference versions (genome build, GTF version, STAR version)
- Pipeline parameters (thresholds, instance types, concurrency limits) stored in a configuration file versioned in git
- S3 bucket versioning enabled on `normalized/` prefix

### Security

- IAM roles for Batch jobs: minimal permissions (S3 read/write to pipeline bucket only, ECR pull, CloudWatch logs)
- No AWS credentials in containers — use instance roles
- S3 bucket policy: deny public access
- VPC endpoints for S3 and ECR to avoid NAT Gateway costs

### Timeline Estimate

| Phase | Duration | Parallelism |
|---|---|---|
| Infrastructure setup (Batch, ECR, S3, IAM) | 1-2 days | — |
| Container image development and testing | 2-3 days | — |
| STAR index generation | 2 hours | — |
| AMI creation with STAR index | 1 hour | — |
| Phase 1-2 testing | 1 day | — |
| Phase 3 testing | 2 days | — |
| Phase 4 full execution | 3-5 days | 50-100 concurrent |
| Post-processing and validation | 1-2 days | — |
| **Total** | **~2-3 weeks** | |

---

## 14. Summary of Key Decisions and Open Questions

### Decisions Made

1. **AWS Batch** over Nextflow/ParallelCluster for orchestration simplicity
2. **Spot instances** for all stages with automatic retry
3. **AMI-baked STAR index** for fast availability on new instances
4. **Single-pass STAR alignment** recommended (pending pilot validation)
5. **`--outSAMtype None`** to skip BAM generation (counts only)
6. **FASTQ deletion after alignment** with 30-day S3 Intelligent-Tiering buffer
7. **Per-tissue Step Functions executions** to avoid event history limits

### Open Questions Requiring Investigation

1. **Is SRA data still free via `sra-pub-run-odp` in us-east-1, or has it moved to Glacier?** This affects costs by $0-$510. Test before committing.
2. **Primary assembly vs. toplevel?** The prompt says toplevel, but primary assembly halves memory requirements and costs. Confirm with domain experts.
3. **Single-pass vs. two-pass STAR?** Test on pilot samples. If mapping rate improvement is <2%, use single-pass.
4. **Strandedness inference**: Must be automated per-sample. Test the column 3 vs. column 4 ratio approach.
5. **Batch effect correction**: Is size factor normalization alone sufficient for the atlas use case, or is ComBat-seq needed?
6. **Sample selection strategy**: How exactly are the 7,250 SRA accessions chosen? The pipeline assumes a pre-curated list, but if the list is generated dynamically from SRA metadata queries, the query logic is itself a source of error.

### Weakest Parts of This Plan

1. **No batch effect correction** — the atlas will contain systematic inter-study biases within each tissue
2. **Strandedness handling is hand-waved** — incorrect strandedness choice silently halves counts for affected samples
3. **SRA data tier uncertainty** — the Glacier transition may significantly increase costs
4. **Single-point-of-failure in sample selection** — if the SRA metadata query is flawed, the entire atlas is biased
5. **No validation against a ground truth** — there is no plan to compare the atlas results against established references (e.g., GTEx) to verify biological plausibility
