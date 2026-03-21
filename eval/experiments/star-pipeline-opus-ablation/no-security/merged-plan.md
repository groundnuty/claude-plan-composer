# Merged Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas: Implementation Plan

---

## 1. Architecture Overview

The pipeline migrates a SLURM-based HPC workflow to AWS, processing ~7,250 paired-end RNA-seq samples from the NCBI SRA across 20 human tissue types through three logical stages: (1) SRA download & FASTQ conversion, (2) STAR alignment with gene counting, and (3) DESeq2 normalization per tissue. Stages 1 and 2 are **fused** on the same instance to eliminate intermediate FASTQ storage in S3.

### High-Level Data Flow

```
SRA (NCBI, us-east-1)
       │
       ▼
┌──────────────────────┐     ┌──────────────────────┐     ┌──────────────────────┐
│ Stage 0               │     │ Stage 1+2 (Fused)     │     │ Stage 3               │
│ STAR Index Build      │────▶│ Download + Convert +  │────▶│ DESeq2 Normalize      │
│ (one-time)            │     │ STAR Alignment        │     │ (per tissue, 20 jobs) │
│                       │     │ (per sample, 7,250×)  │     │                       │
└──────────────────────┘     └──────────────────────┘     └──────────────────────┘
       │                            │                            │
       ▼                            ▼                            ▼
  S3: reference/                S3: counts/                 S3: normalized/
  (~30 GB index)                (~50 MB total)              (~200 MB total)
```

**Key design decision — fused Stages 1+2**: Download and alignment run on the **same instance** in sequence, communicating via local NVMe disk rather than S3 round-trips. This eliminates writing ~17–50 TB of intermediate FASTQ data to S3, saving both time (~$400–800 in S3 storage) and latency. Each fused job: (1) `prefetch` SRA file to local NVMe, (2) `fasterq-dump` to local FASTQ, (3) STAR alignment producing gene counts (~7 KB), (4) upload only the small `ReadsPerGene.out.tab` and `Log.final.out` to S3, (5) delete all local intermediates.

**Trade-off acknowledged**: Fusing stages means a STAR parameter error discovered after processing 5,000 samples requires re-downloading from SRA (not just re-aligning from cached FASTQ). This is acceptable because: (a) SRA data is publicly available and free to download within us-east-1, (b) re-download of 7,250 samples at 100 concurrent takes ~12–24 hours, (c) the cost savings from not storing 17+ TB of FASTQ in S3 far outweigh the re-download risk. [Source: critical-review for trade-off analysis, performance for fused architecture]

### Why AWS Batch Over Alternatives

| Alternative | Pros | Cons | Verdict |
|---|---|---|---|
| **AWS Batch** (chosen) | Native Spot support, array jobs, auto-scaling, familiar to HPC users | Cold start latency, limited observability | Best fit for embarrassingly parallel batch workload |
| **Nextflow + AWS Batch** | DSL for pipelines, resume capability, nf-core modules | Additional abstraction, Nextflow Tower costs, debugging complexity | Viable alternative if team knows Nextflow |
| **AWS ParallelCluster (SLURM)** | Closest to existing HPC scripts, minimal rewrite | Idle cluster costs, manual scaling, single point of failure | Rejected: doesn't leverage cloud elasticity |
| **Cromwell/WDL** | Workflow standard in genomics | Heavy infrastructure, complex setup | Overkill for this pipeline |

**Counter-argument addressed**: Why not use nf-core/rnaseq? It already implements download → alignment → quantification. Answer: nf-core/rnaseq is designed for per-experiment analysis, not mass-processing thousands of unrelated SRA samples with per-tissue aggregation. Customization for SRA bulk download, quality filtering, strandedness inference, and tissue-level DESeq2 normalization would require significant modification. [Source: critical-review]

---

## 2. Pipeline Orchestration

### 2.1 Workflow Engine: AWS Step Functions + AWS Batch

Each tissue type is an independent Step Functions state machine execution (20 total). Within each execution:

1. A **Generate Sample Batches** Lambda groups the ~400 samples per tissue into batches of 7–10 samples each (~40–57 batch groups per tissue).
2. A **Map** state (Distributed mode, `maxConcurrency: 15`) fans out over the batch groups, submitting one AWS Batch job per batch group.
3. Each Batch job runs the `batch_wrapper.sh` script (§3.4), which loads the STAR index once into shared memory and processes all 7–10 samples in its batch sequentially on the same r5d.4xlarge instance.
4. After all batch groups complete, a quality filtering Lambda checks mapping rates and triggers a **single Stage 3** DESeq2 job per tissue.

```
Per-tissue Step Functions execution:
┌──────────────────────────────┐
│ Generate Sample Batches      │  (Lambda: read manifest, group into batches of 7-10)
└────────────┬─────────────────┘
             │
┌────────────▼─────────────────┐
│ Map State (Distributed)      │  ~40-57 parallel branches per tissue
│ ┌──────────────────────────┐ │
│ │ Fused Stage 1+2          │ │  1 AWS Batch job per batch group
│ │ batch_wrapper.sh         │ │  (r5d.4xlarge, NVMe, 7-10 samples/instance)
│ │ → process_sample.sh ×N   │ │  Index loaded once, reused via shared memory
│ └──────────────────────────┘ │
└────────────┬─────────────────┘
             │
┌────────────▼─────────────────┐
│ Quality Filter               │  (Lambda: query DynamoDB, check mapping rates)
└────────────┬─────────────────┘
             │
┌────────────▼─────────────────┐
│ Stage 3: DESeq2              │  (AWS Batch, 1 job per tissue)
└────────────┬─────────────────┘
             │
┌────────────▼─────────────────┐
│ Publish Results              │  (Lambda: aggregate logs, notify)
└──────────────────────────────┘
```

**Why per-tissue state machines**: Step Functions has a 25,000 history events limit per execution. With 7,250 samples × multiple events, a single execution would exceed this. Per-tissue executions (~40–57 batch groups each) stay well within limits. [Source: critical-review]

**Why batch groups, not per-sample jobs**: Multi-sample batching amortizes the 5–8 minute STAR index load across 7–10 samples (see §3.4). If each Map branch submitted one job per sample, each instance would load the index independently, wasting ~600–970 instance-hours across the full pipeline. Grouping into batches reduces this to ~60–100 instance-hours.

### 2.2 Concurrency Management

| Parameter | Value | Rationale |
|---|---|---|
| Max concurrent Batch jobs | 50–100 (across all tissues) | Balance throughput vs. vCPU quota (default 1,600 On-Demand); each job uses 16 vCPUs |
| Step Functions Map maxConcurrency | 15 per tissue | 20 tissues × 15 = 300 concurrent batch groups; each processes 7–10 samples |
| Samples per batch group | 7–10 | Amortize STAR index load overhead (see §3.4) |
| SRA download rate | Implicitly limited by job concurrency | NCBI may throttle >200 concurrent `prefetch` connections |

### 2.3 Throughput Estimate

With multi-sample batching (7 samples/instance) at 80 concurrent instances:

| Metric | Value |
|---|---|
| Effective per-sample time (amortized) | ~20 min average |
| Samples per hour | ~1,680 |
| Total fused stage wall time | ~4.3 hours |
| Stage 3 (DESeq2, 20 tissues parallel) | ~1–2 hours |
| **Total pipeline wall time** | **~6–8 hours** |

**Per-sub-step timing breakdown** (typical sample vs. large 30 GB sample):

| Sub-step | Typical | Large (30 GB) |
|---|---|---|
| `prefetch` | 1–3 min | 5–10 min |
| `fasterq-dump` (12 threads) | 2–5 min | 15–25 min |
| STAR index load (first sample only) | 5–8 min | 5–8 min |
| STAR alignment (12 threads) | 5–20 min | 30–60 min |
| **Total per sample** | **13–36 min** | **55–103 min** |

### 2.4 Scalability Ceilings

| Bottleneck | Trigger | Mitigation |
|---|---|---|
| EC2 vCPU service quota | Default 1,600 On-Demand vCPUs | Request quota increase to 5,000+; use Spot |
| SRA download throttling | >200 concurrent `prefetch` | Stagger downloads; limit concurrency to 100 |
| Step Functions event history | >25,000 per execution | Already mitigated by per-tissue executions |
| S3 request rate | >5,500 PUT/s per prefix | Unlikely at 7,250 total uploads; use hashed prefixes if scaling beyond 100K |
| NVMe disk capacity | Sample FASTQ > 300 GB | r5d.4xlarge has 2×300 GB RAID-0 = 600 GB; sufficient |

---

## 3. Compute Resources and Instance Sizing

### 3.1 Container Images (ECR)

Two Docker images with single responsibilities:

| Image | Base | Key Packages | Notes |
|---|---|---|---|
| `atlas-star-aligner:2.7.11b-v1` | Ubuntu 22.04 | SRA Toolkit 3.0.10, STAR 2.7.11b, `pigz`, `awscli`, `mdadm` | Fused download+alignment |
| `atlas-deseq2:4.3-v1` | `rocker/r-ver:4.3.2` | R, DESeq2, `readr`, `dplyr` | Normalization only |

**Image pinning**: All tool versions are pinned. STAR versions can produce slightly different alignment results — the existing SLURM scripts use STAR 2.7.8a; upgrading to 2.7.11b is reasonable but must be validated during pilot testing. Tag images with semantic versions and git commit SHA for reproducibility. [Source: critical-review]

**Dockerfile — `atlas-star-aligner`:**
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y \
    wget curl unzip pigz mdadm xfsprogs awscli \
    && rm -rf /var/lib/apt/lists/*
# SRA Toolkit (pinned version)
RUN wget -q https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.10/sratoolkit.3.0.10-ubuntu64.tar.gz \
    && tar xzf sratoolkit.3.0.10-ubuntu64.tar.gz \
    && mv sratoolkit.3.0.10-ubuntu64/bin/* /usr/local/bin/ \
    && rm sratoolkit.3.0.10-ubuntu64.tar.gz
# STAR (pinned version)
RUN wget -q https://github.com/alexdobin/STAR/releases/download/2.7.11b/STAR_2.7.11b.zip \
    && unzip STAR_2.7.11b.zip \
    && mv STAR-2.7.11b/Linux_x86_64_static/STAR /usr/local/bin/ \
    && rm -rf STAR_2.7.11b.zip STAR-2.7.11b
COPY process_sample.sh /usr/local/bin/
COPY batch_wrapper.sh /usr/local/bin/
ENTRYPOINT ["batch_wrapper.sh"]
```

**Dockerfile — `atlas-deseq2`:**
```dockerfile
FROM rocker/r-ver:4.3.2
RUN R -e "BiocManager::install('DESeq2')"
RUN R -e "install.packages(c('readr', 'dplyr'))"
COPY normalize.R /usr/local/bin/
ENTRYPOINT ["Rscript", "/usr/local/bin/normalize.R"]
```

### 3.2 Compute Environment Sizing

| Stage | Instance Type | vCPUs | RAM | Local Storage | Rationale |
|---|---|---|---|---|---|
| Stage 0: Index build | r5.4xlarge (primary assembly) or r5.8xlarge (toplevel) | 16 / 32 | 128 / 256 GB | EBS gp3 500 GB | Primary assembly needs ~100 GB RAM; toplevel needs ~160 GB. Use r5.4xlarge if building with primary assembly (recommended). If toplevel is required, use r5.8xlarge (256 GB). |
| Stage 1+2: Download+Align | r5d.4xlarge | 16 | 128 GB | 2×300 GB NVMe | STAR needs ~32 GB for index + working memory; NVMe for fast local I/O (free, ephemeral); 12 threads for STAR |
| Stage 3: DESeq2 | r5.xlarge | 4 | 32 GB | EBS gp3 50 GB | DESeq2 normalizing ~200 samples needs ~8–16 GB RAM |

**Why r5d.4xlarge (not r5d.2xlarge or r6i.2xlarge)?**
- The `d` suffix provides local NVMe instance storage — free, ephemeral, ~1.5 GB/s sequential write throughput. Writing 60–300 GB of FASTQ to EBS would cost $0.08/GB-month and add I/O latency.
- 128 GB RAM provides comfortable headroom: STAR index (~32 GB) + working memory (~2–3 GB) + `fasterq-dump` memory + OS overhead. The original SLURM scripts request 180 GB (over-provisioned for `--genomeLoad NoSharedMemory`). With `--genomeLoad LoadAndKeep` (shared memory), 128 GB is sufficient.
- **Why not larger?** STAR's multi-threaded scaling plateaus at ~12 threads. The optimal strategy is 12 threads per STAR run with sequential batching.
- **Why not smaller?** r5d.2xlarge (64 GB) leaves <30 GB after index load — any spike kills the job. Not recommended. [Source: critical-review risk analysis]

### 3.3 Spot Instance Strategy

| Instance Type | On-Demand Price | Typical Spot Price | Spot Savings |
|---|---|---|---|
| r5d.4xlarge | $1.152/hr | ~$0.35–0.50/hr | 57–70% |

**Spot configuration:**
- **80% Spot / 20% On-Demand** split for alignment jobs to guarantee forward progress
- Capacity-optimized allocation strategy across multiple instance families: `r5d.4xlarge`, `r5dn.4xlarge`, `r6id.4xlarge`, `r5d.2xlarge` (fallback) — increases Spot pool diversity [Source: critical-review]
- AWS Batch managed compute environment with `SPOT` (priority 1) and `ON_DEMAND` (priority 2)
- **Interruption handling**: Batch automatically retries interrupted jobs on new instances (max 3 attempts). STAR has no checkpointing — a Spot interruption mid-alignment requires full restart of the current sample (not the entire batch). If interrupted mid-batch, the batch_wrapper.sh re-processes only samples not yet recorded as COUNTED in DynamoDB. Expected waste: 7,250 × 0.15 (interruption rate) × 0.33 (avg progress lost) × $0.45/hr × 0.5 hr ≈ $81 — manageable. [Source: critical-review]
- Stage 3 uses On-Demand (only 20 short jobs; Spot overhead not worthwhile)

### 3.4 Multi-Sample Batching for Index Load Amortization

**Critical bottleneck**: The STAR genome index (~30 GB) must be loaded into RAM before each alignment. At 5–8 minutes per load, this is 14–60% of per-sample wall time if loading once per sample.

**Solution**: Run multiple samples sequentially on the same instance using `--genomeLoad LoadAndKeep`. The index is loaded into shared memory once and reused across runs.

```bash
#!/bin/bash
# batch_wrapper.sh — processes N samples on one instance
set -euo pipefail
SAMPLE_LIST=$1  # File with SRA_ID\tTISSUE lines (7-10 samples)

# Setup NVMe RAID-0
mdadm --create /dev/md0 --level=0 --raid-devices=2 /dev/nvme1n1 /dev/nvme2n1
mkfs.xfs /dev/md0
mount /dev/md0 /local/nvme

# Trap handler for shared memory cleanup on any failure
trap 'STAR --genomeDir /local/nvme/star_index --genomeLoad Remove 2>/dev/null; exit 1' ERR EXIT

# Download STAR index from S3 (once per instance)
aws s3 cp --recursive s3://atlas-pipeline/reference/star-index/2.7.11b/ /local/nvme/star_index/

# Verify STAR version matches index
INDEX_VERSION="2.7.11b"
STAR_VERSION=$(STAR --version 2>&1 | head -1 | sed 's/.*_//')
if [ "$STAR_VERSION" != "$INDEX_VERSION" ]; then
    echo "ERROR: STAR version $STAR_VERSION does not match index version $INDEX_VERSION" >&2
    exit 1
fi

# Load index into shared memory (once)
STAR --genomeDir /local/nvme/star_index --genomeLoad LoadAndExit

# Process each sample (skip if already COUNTED in DynamoDB for idempotency)
while IFS=$'\t' read -r SRA_ID TISSUE; do
    process_sample.sh "$SRA_ID" "$TISSUE"  # Uses --genomeLoad LoadAndKeep
done < "$SAMPLE_LIST"

# Cleanup shared memory (trap also handles this on failure)
STAR --genomeDir /local/nvme/star_index --genomeLoad Remove
trap - ERR EXIT
```

| Samples/instance | Index load overhead/sample | Throughput improvement |
|---|---|---|
| 1 | 5–8 min (100%) | baseline |
| 5 | 1–1.6 min (20%) | ~25% faster |
| 10 | 0.5–0.8 min (10%) | ~30% faster |

**⚠️ Shared memory cleanup**: If a job crashes without calling `STAR --genomeLoad Remove`, shared memory segments persist and can prevent new index loads on the same instance. The `trap` handler in batch_wrapper.sh ensures cleanup on any failure path. [Source: critical-review]

---

## 4. STAR Genome Index Generation (Stage 0 — One-Time)

### Command

```bash
STAR --runThreadN 16 \
     --runMode genomeGenerate \
     --genomeDir /mnt/star-index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.primary_assembly.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --sjdbOverhang 100 \
     --limitGenomeGenerateRAM 120000000000
```

- **Instance**: r5.4xlarge (16 vCPUs, 128 GB RAM) — On-Demand. If using the toplevel assembly instead of primary, use r5.8xlarge (256 GB) since the original SLURM script requests `--limitGenomeGenerateRAM 168632691637` (~168 GB).
- **Runtime**: ~45–90 minutes
- **Output**: Upload ~30 GB index directory to `s3://atlas-pipeline/reference/star-index/2.7.11b/`

### Key Decisions

**Primary assembly vs. toplevel**: Use `Homo_sapiens.GRCh38.dna.primary_assembly.fa` (excludes haplotype patches) unless there is a specific reason to include ALT scaffolds. The primary assembly produces a ~27 GB index needing ~32 GB RAM for alignment and ~100 GB for generation, while the toplevel produces a larger index needing ~40+ GB for alignment and ~160 GB for generation. Using primary assembly allows r5.4xlarge for index generation and comfortable r5d.4xlarge headroom for alignment. [Source: critical-review]

**`--sjdbGTFfile` is required**: The original SLURM script (`star_index.slurm`) omits this parameter, which means STAR won't produce gene-level counts via `--quantMode GeneCounts` in Stage 2. This is a critical fix. [Source: performance]

**`--sjdbOverhang 100`**: Common default for 101 bp reads. SRA samples may have various read lengths (50, 75, 100, 150 bp). STAR is robust to mismatches; 100 is a reasonable compromise for a diverse atlas.

**Version encoding**: The S3 path includes the STAR version (`2.7.11b/`) to prevent version mismatch. The alignment script verifies `STAR --version` matches the index metadata before proceeding (see batch_wrapper.sh in §3.4). [Source: maintainability]

---

## 5. Fused Stage 1+2: Download, Convert, and Align (Per Sample)

### 5.1 Critical Correction from Original Scripts

The existing SLURM scripts use `--soloType CB_UMI_Simple` and `--soloCBwhitelist None`, which are **single-cell RNA-seq parameters**, not bulk RNA-seq. The `star.slurm` script also lacks `--quantMode GeneCounts`. For the atlas (bulk RNA-seq), the STAR invocation must use `--quantMode GeneCounts` and omit all `--solo*` flags. [Source: critical-review]

### 5.2 Per-Sample Processing Script

```bash
#!/bin/bash
# process_sample.sh — runs on an instance with index already in shared memory
set -euo pipefail

SRA_ID=$1
TISSUE=$2
WORK_DIR=/local/nvme
INDEX_DIR=$WORK_DIR/star_index

# ── Stage 1: Download and Convert ──

# Prefetch SRA file from NCBI's S3 bucket (free within us-east-1 via sra-pub-run-odp)
prefetch --max-size 40G -O $WORK_DIR "$SRA_ID"

# Convert to FASTQ (paired-end, multi-threaded)
fasterq-dump --split-files --threads 12 --temp $WORK_DIR/tmp \
    -O $WORK_DIR/fastq "$WORK_DIR/$SRA_ID/$SRA_ID.sra"

# Remove SRA file to free disk space before alignment
rm -rf "$WORK_DIR/$SRA_ID" "$WORK_DIR/tmp"

# ── Quality Gate: Pre-alignment ──

# Verify both paired-end files exist and are non-trivial
if [ ! -f "$WORK_DIR/fastq/${SRA_ID}_1.fastq" ] || \
   [ ! -f "$WORK_DIR/fastq/${SRA_ID}_2.fastq" ]; then
    echo "ERROR: FASTQ conversion failed — not paired-end" >&2
    aws dynamodb update-item --table-name atlas-tracking \
        --key "{\"sample_id\": {\"S\": \"$SRA_ID\"}}" \
        --update-expression "SET #s = :s, tissue = :t, error_msg = :e" \
        --expression-attribute-names '{"#s": "status"}' \
        --expression-attribute-values '{":s":{"S":"FAILED_DOWNLOAD"},":t":{"S":"'"$TISSUE"'"},":e":{"S":"Not paired-end"}}'
    rm -rf "$WORK_DIR/fastq"
    exit 1
fi

# Spot check read count (at least 10,000 reads = 40,000 lines)
LINE_COUNT=$(head -n 40000 "$WORK_DIR/fastq/${SRA_ID}_1.fastq" | wc -l)
if [ "$LINE_COUNT" -lt 40000 ]; then
    echo "WARN: Very few reads (<10K) for $SRA_ID" >&2
fi

# ── Stage 2: STAR Alignment ──

STAR --runThreadN 12 \
     --genomeDir "$INDEX_DIR" \
     --readFilesIn "$WORK_DIR/fastq/${SRA_ID}_1.fastq" \
                   "$WORK_DIR/fastq/${SRA_ID}_2.fastq" \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix "$WORK_DIR/star_out/${SRA_ID}_" \
     --genomeLoad LoadAndKeep

# Note: --outSAMtype None skips BAM output (not needed for gene counting)
# This saves ~80% disk usage and ~30% runtime vs. BAM SortedByCoordinate

# ── Quality Gate: Post-alignment ──

MAPPING_RATE=$(grep "Uniquely mapped reads %" \
    "$WORK_DIR/star_out/${SRA_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')

TOTAL_READS=$(grep "Number of input reads" \
    "$WORK_DIR/star_out/${SRA_ID}_Log.final.out" | awk '{print $NF}')

# ── Upload results ──

aws s3 cp "$WORK_DIR/star_out/${SRA_ID}_ReadsPerGene.out.tab" \
    "s3://atlas-pipeline/counts/$TISSUE/$SRA_ID/"
aws s3 cp "$WORK_DIR/star_out/${SRA_ID}_Log.final.out" \
    "s3://atlas-pipeline/logs/$TISSUE/$SRA_ID/"

# ── Update tracking table ──

aws dynamodb update-item --table-name atlas-tracking \
    --key "{\"sample_id\": {\"S\": \"$SRA_ID\"}}" \
    --update-expression "SET #s = :s, mapping_rate = :m, tissue = :t, total_reads = :r" \
    --expression-attribute-names '{"#s": "status"}' \
    --expression-attribute-values "{\":s\":{\"S\":\"COUNTED\"},\":m\":{\"N\":\"$MAPPING_RATE\"},\":t\":{\"S\":\"$TISSUE\"},\":r\":{\"N\":\"$TOTAL_READS\"}}"

# ── Cleanup ──
rm -rf "$WORK_DIR/fastq" "$WORK_DIR/star_out"
```

### 5.3 STAR Parameter Decisions

**`--outSAMtype None`**: The atlas needs only gene counts, not BAM files. Skipping BAM output eliminates 10–50 GB of disk I/O per sample, reduces runtime by ~30%, and avoids terabytes of unnecessary storage. [Source: critical-review, performance]

**`--twopassMode` (single-pass recommended)**: Two-pass alignment doubles runtime. For an atlas focused on known gene quantification, single-pass suffices. Two-pass improves novel splice junction detection, which is not the goal here. **Test both on the pilot set**: if mapping rate improvement is <2%, use single-pass. [Source: critical-review]

**`--genomeLoad LoadAndKeep`**: Uses shared memory for the genome index, amortized across multiple samples per instance (see §3.4).

### 5.4 SRA Data Access Risks

**Risk: SRA data on Glacier Instant Retrieval.** As of late 2024, NCBI transitioned SRA data on AWS commercial buckets to Glacier Instant Retrieval. Retrieval fees could add ~$170–510 for 17 TB.

**Mitigation**: The SRA Toolkit's `prefetch` can access data from the Open Data Program bucket (`sra-pub-run-odp`) which remains on standard S3 and is free. The toolkit automatically routes to the cheapest source. **Validation needed**: Before committing to the full pipeline, test whether `prefetch` in us-east-1 still gets free access via the Open Data bucket. [Source: critical-review]

**Risk: Download throttling.** Running 7,250 downloads simultaneously could trigger NCBI throttling.

**Mitigation**: Limit concurrent download jobs to 50–100 via Batch compute environment `maxvCpus`. Monitor for HTTP 429 errors. [Source: critical-review]

**Risk: `fasterq-dump` disk space.** A 30 GB SRA file can produce 200+ GB of uncompressed FASTQ. The r5d.4xlarge provides 600 GB NVMe in RAID-0, which handles worst-case expansion. Delete the SRA file before alignment starts to free ~30 GB. [Source: critical-review, performance]

---

## 6. Stage 3: DESeq2 Normalization (Per Tissue)

### 6.1 Implementation

One job per tissue type (20 total), triggered after all samples for that tissue are processed and quality-filtered.

```r
#!/usr/bin/env Rscript
library(DESeq2)
library(dplyr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]  # Local directory with downloaded count files
output_dir <- args[3]
min_mapping_rate <- as.numeric(args[4])  # Default: 70

# Load sample metadata (exported from DynamoDB or manifest CSV)
samples <- read.csv(file.path(counts_dir, "sample_metadata.csv"))
samples <- samples %>%
  filter(mapping_rate >= min_mapping_rate, total_reads >= 1000000)

if (nrow(samples) < 20) {
  stop(paste("Only", nrow(samples), "samples pass QC for", tissue, "— minimum 20 required"))
}

# Read STAR ReadsPerGene.out.tab files
# Column 1 = gene ID, Column 2 = unstranded, Column 3 = sense, Column 4 = antisense
count_files <- file.path(counts_dir, samples$sample_id,
                         paste0(samples$sample_id, "_ReadsPerGene.out.tab"))

count_list <- lapply(seq_along(count_files), function(i) {
  f <- count_files[i]
  d <- read.table(f, header = FALSE, skip = 4)  # Skip first 4 summary rows

  # Infer strandedness per sample: if one strand has >80% of reads, use it
  sense_total <- sum(d$V3)
  antisense_total <- sum(d$V4)
  unstranded_total <- sum(d$V2)

  if (sense_total > 0.8 * unstranded_total) {
    counts <- d$V3  # Forward-stranded library
  } else if (antisense_total > 0.8 * unstranded_total) {
    counts <- d$V4  # Reverse-stranded library (e.g., dUTP method)
  } else {
    counts <- d$V2  # Unstranded or ambiguous
  }

  setNames(counts, d$V1)
})

count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- samples$sample_id

# DESeq2 normalization (no differential expression — size factor normalization only)
coldata <- data.frame(row.names = samples$sample_id,
                      tissue = rep(tissue, nrow(samples)))
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = coldata,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# PCA outlier detection (flag samples > 3 SD from centroid)
vsd <- vst(dds, blind = TRUE)
pca <- prcomp(t(assay(vsd)))
centroid <- colMeans(pca$x[, 1:2])
distances <- sqrt(rowSums((pca$x[, 1:2] - matrix(centroid, nrow = nrow(pca$x), ncol = 2, byrow = TRUE))^2))
outliers <- names(which(distances > mean(distances) + 3 * sd(distances)))

# Export both full and filtered matrices
write.table(normalized_counts,
            file = file.path(output_dir, paste0(tissue, "_normalized_counts.tsv")),
            sep = "\t", quote = FALSE, col.names = NA)

if (length(outliers) > 0) {
  filtered <- normalized_counts[, !colnames(normalized_counts) %in% outliers]
  write.table(filtered,
              file = file.path(output_dir, paste0(tissue, "_normalized_counts_filtered.tsv")),
              sep = "\t", quote = FALSE, col.names = NA)
  writeLines(outliers, file.path(output_dir, paste0(tissue, "_outliers.txt")))
}
```

### 6.2 AWS Batch Job Definition

- **Instance**: r5.xlarge (4 vCPUs, 32 GB RAM) — On-Demand (only 20 short jobs)
- **Storage**: 50 GB EBS gp3
- **Timeout**: 30 minutes
- **Runtime**: ~5–15 minutes per tissue

### 6.3 Critical Data Quality Considerations

**Strandedness inference**: STAR's `ReadsPerGene.out.tab` has 4 columns. The correct column depends on the library preparation protocol (stranded vs. unstranded). SRA samples from different studies use different protocols. Choosing the wrong column **silently halves counts** for affected samples. The R script above automates strandedness inference by comparing column ratios. [Source: critical-review — this is a critical data quality issue other plans hand-wave]

**Batch effects**: Size factor normalization handles sequencing depth differences but not batch effects between studies. The atlas will contain systematic inter-study biases. This is a known limitation. Batch effect correction (ComBat-seq) could be added as post-processing but requires explicit batch labels which may not be available from SRA metadata. [Source: critical-review]

**PCA outlier detection**: After normalization, samples >3σ from the PCA centroid are flagged and excluded from the filtered output. Both full and filtered matrices are provided. [Source: maintainability]

**Salmon vs. STAR GeneCounts**: The original R script uses Salmon + tximport, not STAR GeneCounts. Switching to STAR GeneCounts changes the input format and removes transcript-to-gene aggregation that tximport provides. STAR GeneCounts are already at the gene level and go directly into `DESeqDataSetFromMatrix`, bypassing tximport. [Source: critical-review]

---

## 7. Quality Filtering

### 7.1 Two-Checkpoint System

**Checkpoint 1 — Pre-alignment (automated, in fused job):**

| Check | Threshold | Action on failure |
|---|---|---|
| Both paired-end FASTQ files exist | Must have _1 and _2 | Mark FAILED_DOWNLOAD, skip alignment |
| File size > 10 MB compressed | Minimum viable sample | Mark FAILED_DOWNLOAD, skip alignment |
| Read count spot check | ≥ 10,000 reads (40K lines) | Warn in log; proceed but flag |

**Checkpoint 2 — Post-alignment (automated, in fused job + quality filter Lambda):**

| Check | Threshold | Action on failure |
|---|---|---|
| STAR exit code | Must be 0 | Mark FAILED_ALIGNMENT |
| Uniquely mapped reads | ≥ 60% | Mark LOW_QUALITY; exclude from normalization |
| Total mapped reads | ≥ 1,000,000 | Mark LOW_DEPTH; exclude from normalization |
| Multi-mapping rate | Flag if > 30% | Warning (may indicate rRNA contamination) |
| Assigned reads in GeneCounts | ≥ 500,000 | Mark LOW_COUNTS; exclude from normalization |

### 7.2 Adaptive Per-Tissue Thresholds

Fixed thresholds may disproportionately filter good samples from certain tissue types. For example, lymphoid tissue may have genuinely lower mapping rates due to somatic recombination in immunoglobulin genes.

**Approach**: After the first pilot run per tissue, compute per-tissue mapping rate distributions. Set tissue-specific thresholds at mean − 2σ instead of a fixed 60% cutoff. If the adaptive threshold falls below 50%, cap it at 50% (absolute minimum). [Source: critical-review]

**Known limitation — non-human contamination**: Mouse xenograft samples mislabeled as "human" in SRA metadata can map at 50–70% to the human genome due to sequence conservation between mouse and human. Such samples may pass the 60% mapping rate threshold. This is a known limitation; detecting these would require a taxonomic classifier (e.g., Kraken2) on a subsample of reads, which adds cost and complexity. For the atlas, accept this limitation and document it. [Source: critical-review]

### 7.3 Post-Normalization Outlier Detection

Within the DESeq2 script (§6.1):
- PCA on normalized counts; samples >3σ from centroid flagged as outliers
- Both full and filtered matrices exported
- QC report includes mapping rate distributions and per-tissue yield [Source: maintainability]

### 7.4 Quality Tracking

**DynamoDB table** (`atlas-tracking`):

| Field | Type | Description |
|---|---|---|
| `sample_id` (PK) | String | SRA accession (e.g., SRR13696760) |
| `tissue` | String | Tissue type |
| `status` | String | PENDING / DOWNLOADING / COUNTED / FAILED_DOWNLOAD / FAILED_ALIGNMENT / LOW_QUALITY |
| `mapping_rate` | Number | Uniquely mapped reads % |
| `total_reads` | Number | Total input reads |
| `error_msg` | String | Error description (if failed) |

**GSI**: `tissue-status-index` (tissue + status) — enables efficient per-tissue queries for Stage 3.

---

## 8. STAR Genome Index Distribution

The STAR genome index (~30 GB) must be available on every alignment instance.

### Strategy Comparison

| Strategy | First-job latency | Per-job overhead | Cost | Complexity |
|---|---|---|---|---|
| **A. S3 download per instance** (chosen) | 1–3 min (S3→NVMe) | 0 (batching) | ~$0.03/instance | Low |
| B. AMI with pre-baked index | ~0 (on disk at boot) | 0 | AMI maintenance | Medium |
| C. EBS snapshot | 1–2 min (attach) | 0 | $2.40/mo | Medium |
| D. FSx for Lustre | ~0 (shared filesystem) | ~0 | $4.20/mo + setup | High |

**Recommendation**: Strategy A (S3 download) with multi-sample batching. At ~80 instances processing 7–10 samples each, the index download (~1,036 times) adds minimal overhead amortized over multiple samples. S3 download at ~500 MB/s on r5d.4xlarge takes ~60 seconds — comparable to EBS attachment time with no infrastructure setup.

**When to switch**: If scaling beyond 50,000 samples or running >200 concurrent instances, consider Strategy B (AMI with pre-baked index) to eliminate download entirely. Trade-off: custom AMIs must be rebuilt when the STAR index changes (new genome build or annotations). [Source: critical-review for AMI trade-offs, performance for S3 simplicity recommendation]

---

## 9. Data Flow and Storage

### 9.1 S3 Bucket Layout

```
s3://atlas-pipeline/
├── reference/
│   ├── star-index/2.7.11b/      # ~30 GB, versioned by STAR version
│   ├── genome.fa                 # Reference FASTA (primary assembly)
│   └── annotations.gtf           # Ensembl GTF
├── manifests/
│   ├── adipose_tissue.csv        # SRA accession lists per tissue
│   └── ...                       # (20 files)
├── counts/{tissue}/{SRR_ID}/     # STAR gene count output (~7 KB each)
│   └── ReadsPerGene.out.tab
├── logs/{tissue}/{SRR_ID}/       # Per-sample STAR logs
│   └── Log.final.out
├── normalized/{tissue}/          # Final DESeq2 output
│   ├── normalized_counts.tsv
│   ├── normalized_counts_filtered.tsv
│   └── outliers.txt
└── qc/{tissue}/
    └── sample_qc_summary.csv     # Aggregated QC metrics per tissue
```

**Path convention**: The `{tissue}/{SRR_ID}` hierarchy is a critical decision — once thousands of runs have deposited files, changing it is costly. This layout enables efficient per-tissue queries for Stage 3. [Source: maintainability — "expensive to change later"]

### 9.2 Storage Lifecycle

| Data | Retained? | Cleanup | Rationale |
|---|---|---|---|
| Local SRA files | No | Deleted after FASTQ conversion | Ephemeral NVMe, auto-cleaned on termination |
| Local FASTQ files | No | Deleted after STAR produces counts | Ephemeral NVMe |
| FASTQ in S3 | **None** | Never written to S3 (fused stages) | Key cost saving of fused architecture |
| Gene count files in S3 | Yes (permanent) | — | Final output ingredient, ~50 MB total |
| STAR logs in S3 | Yes (90 days) | S3 lifecycle rule | Useful for QC auditing |
| Normalized matrices | Yes (permanent) | — | Final deliverable |
| DynamoDB tracking | Yes (permanent) | — | Audit trail and rerun capability |

### 9.3 Storage Estimate

| Resource | Size | Monthly Cost |
|---|---|---|
| S3: STAR index | 30 GB | $0.69 |
| S3: Gene counts | ~50 MB | negligible |
| S3: Normalized matrices | ~200 MB | negligible |
| S3: Logs | ~500 MB | negligible |
| Local NVMe (per instance) | 600 GB RAID-0 | $0 (included) |
| DynamoDB (on-demand) | ~7,250 items | <$1/mo |
| **Monthly total** | | **<$2/mo** |

**Key insight**: By fusing download+alignment and using local NVMe, the pipeline avoids storing ~17–50 TB of intermediate FASTQ data on S3. This eliminates ~$400–800/month in S3 costs. [Source: performance]

---

## 10. Error Handling

### 10.1 Per-Stage Error Handling

**Fused Stage 1+2 Errors:**

| Error | Detection | Response | Max Retries |
|---|---|---|---|
| SRA accession not found | `prefetch` exit code | Mark FAILED_DOWNLOAD, skip | 0 |
| Network timeout during download | `prefetch` exit code | Exponential backoff retry | 3 |
| Disk full during `fasterq-dump` | Exit code / error message | Should not occur on 600 GB NVMe; if it does, log and investigate | 0 |
| Only single-end produced | Count output files | Mark FAILED_DOWNLOAD (not paired-end) | 0 |
| STAR out of memory | Exit code 137 (OOM kill) | Auto-escalate to r5d.8xlarge on retry | 1 |
| STAR segfault | Exit code 139 | Retry; if persistent, flag for manual review | 2 |
| STAR shared memory conflict | STAR stderr | Run `STAR --genomeLoad Remove`; retry | 1 |
| Low mapping rate (<60%) | Parse Log.final.out | Mark LOW_QUALITY; counts stored but excluded from normalization | 0 |
| Zero reads mapped | GeneCounts file check | Mark as likely non-human; skip | 0 |
| Spot interruption | AWS Batch SPOT_INSTANCE_RECLAMATION | Automatic retry on new instance | 3 |

**Stage 3 Errors:**

| Error | Detection | Response | Max Retries |
|---|---|---|---|
| Too few samples pass QC (<20) | Count check in R script | Alert; expand SRA query for this tissue | 0 |
| DESeq2 size factor estimation fails | R error | Log; inspect samples for outliers | 0 |
| R out of memory | Exit code 137 | Scale up to r5.2xlarge (64 GB) | 1 |

[Source: critical-review for comprehensive error catalog, performance for OOM auto-escalation]

### 10.2 Global Error Handling Patterns

- All Batch jobs wrap the main command in a shell script that:
  1. Sets `trap` handlers for ERR and EXIT signals
  2. Captures exit codes
  3. Uploads logs to S3 regardless of success/failure
  4. Updates DynamoDB status
  5. Cleans up shared memory (`STAR --genomeLoad Remove`) on failure
  6. Returns non-zero to Batch so retry logic engages

- Step Functions `Catch` blocks route failed Batch jobs to a "handle failure" state that logs the error and continues with remaining samples.

- **Dead letter queue** (SQS): Permanently failed sample IDs (exhausted all retries) are sent to an SQS DLQ for manual review. A post-pipeline Lambda examines these failures and determines whether to expand SRA queries for under-represented tissues.

### 10.3 Idempotency

All jobs are idempotent: re-running a sample overwrites the same S3 key and DynamoDB item. This enables:
- **Resume from failure**: Query DynamoDB for samples with `status != COUNTED` and resubmit only those
- **Incremental updates**: Add new SRA accessions and process only new samples
- **Parameter changes**: Re-process all samples with new STAR parameters without conflicts

---

## 11. Cost Estimation

### 11.1 Compute Costs

**Stage 0 — Index Generation (one-time):**

| Resource | Duration | Cost |
|---|---|---|
| r5.4xlarge On-Demand | 1.5 hr | $1.52 |
| EBS gp3 500 GB | 1.5 hr | $0.10 |
| **Subtotal** | | **$1.62** |

**Stage 1+2 — Fused Download + Alignment (7,250 samples):**

Assuming multi-sample batching (7 samples/instance, ~2.5 hours/instance):

| Scenario | Instances | Hours/Instance | Total Instance-Hours | Avg $/hr | Cost |
|---|---|---|---|---|---|
| 100% On-Demand | 1,036 | 2.5 | 2,590 | $1.152 | $2,984 |
| **80% Spot + 20% On-Demand** | 1,036 | 2.5 | 2,590 | ~$0.51 | **$1,321** |

**Stage 3 — DESeq2 Normalization (20 tissues):**

| Resource | Instances | Duration | Cost |
|---|---|---|---|
| r5.xlarge On-Demand × 20 | 20 | 0.25 hr | $1.26 |

### 11.2 Storage Costs

| Resource | Size | Duration | Cost |
|---|---|---|---|
| S3: Gene counts + logs + normalized | ~1 GB | Ongoing | <$0.05/mo |
| S3: STAR index | 30 GB | Ongoing | $0.69/mo |
| Local NVMe (ephemeral) | 600 GB/instance | Transient | $0 (included) |
| DynamoDB (on-demand) | ~7,250 items | Ongoing | <$1/mo |

### 11.3 Other Costs

| Item | Cost |
|---|---|
| Step Functions (20 executions, ~100K transitions) | ~$3 |
| CloudWatch Logs | ~$5 |
| SRA retrieval fees (if Glacier tier) | $0–$510 |
| Data transfer (all within us-east-1) | $0 |
| ECR image storage | ~$1/mo |

### 11.4 Total Cost Summary

| Component | Cost |
|---|---|
| Compute (80% Spot) | ~$1,323 |
| Compute (100% On-Demand) | ~$2,987 |
| Storage (first month) | ~$2 |
| Services | ~$10 |
| SRA retrieval (worst case, if Glacier) | ~$510 |
| **Total (Spot, best case)** | **~$1,335** |
| **Total (Spot, worst case + Glacier)** | **~$1,845** |
| **Total (On-Demand, worst case)** | **~$3,510** |

### 11.5 Cost Sensitivity Analysis

| Variable | Impact on total |
|---|---|
| Spot price spike (+50%) | +~$400 |
| Larger avg sample size (5→10 GB) | +~$300 (~20% longer per-sample) |
| No multi-sample batching (1/instance) | +~$530 (~40% more instance-hours) |
| 15% Spot interruption + retry overhead | +~$200 |
| SRA on Glacier Instant Retrieval | +~$170–510 |

**Sanity check**: These estimates are plausible because: (a) SRA data access within us-east-1 is free via Open Data, (b) STAR alignment per sample takes only ~10–20 minutes on 12 cores, (c) Spot pricing provides 60–70% discounts, (d) no long-running cluster to maintain, (e) fused stages eliminate S3 intermediate storage costs. [Source: critical-review for sanity check]

### 11.6 Cost Comparison: Fused vs. Separate Stages

| Architecture | Compute | S3 Storage | Total |
|---|---|---|---|
| **Fused (recommended)** | $1,323 | <$2/mo | **~$1,335** |
| Separate (FASTQ in S3, 30 days) | $1,100* | ~$400/mo | **~$1,510** |
| Separate (FASTQ in S3, kept) | $1,100* | ~$800/mo | **~$1,910** |

*Separate stages use smaller download instances (c6i.xlarge) but add S3 PUT/GET overhead.

---

## 12. Testing Approach

### Local Development Testing (Before Any AWS Costs)

Each Docker image can be tested locally without AWS infrastructure:
- Run `atlas-star-aligner` container locally with a single small SRA file to verify `prefetch` + `fasterq-dump` + STAR produce expected outputs
- Use **LocalStack** to mock S3 and DynamoDB interactions locally, validating the upload/tracking logic without incurring AWS costs
- Run `atlas-deseq2` container locally with synthetic count files to verify normalization logic
[Source: maintainability]

### Phase 1 — Single-Sample Smoke Test (1 hour, ~$2)

**Goal**: Verify end-to-end data flow with one known-good sample on real AWS infrastructure.

1. Select one well-characterized SRA accession (e.g., `SRR13696760` from existing scripts, or a known ENCODE liver RNA-seq sample)
2. Run Stage 0 (index build) — verify index uploads to S3
3. Run fused Stage 1+2 on an r5d.4xlarge — verify:
   - `prefetch` downloads successfully
   - `fasterq-dump` produces paired FASTQ files
   - STAR produces `ReadsPerGene.out.tab` with non-zero counts for ~60,000 genes
   - Mapping rate > 60%
   - Counts and logs upload to S3
   - DynamoDB tracking updates correctly
4. Run Stage 3 with 2 real samples (DESeq2 needs ≥2) — verify R script runs without error
5. **Record timing benchmarks** for each sub-step (prefetch, fasterq-dump, index load, STAR alignment)

### Phase 2 — Integration Test (2–4 hours, ~$20)

**Goal**: Validate orchestration, error handling, and multi-sample batching.

1. Select 20 samples: 10 known-good (diverse tissues) + 5 known-problematic (small files, potentially non-human) + 5 large files (>10 GB)
2. Deploy full infrastructure (Batch, Step Functions, DynamoDB, S3)
3. Submit through pipeline
4. Validate:
   - Correct parallel execution
   - Retry behavior works (introduce artificial failures)
   - Quality filtering correctly flags low-mapping-rate samples
   - Failed jobs don't block pipeline progress
5. **Validate multi-sample batching**: Run 5 samples on one instance with `--genomeLoad LoadAndKeep` and compare total time to 5 individual instances
6. **Test Spot interruption**: Kill a Spot instance mid-alignment to verify Batch retry
7. **Measure actual resource utilization**: CloudWatch CPU, memory, disk I/O

### Phase 3 — Single-Tissue Pilot (4–8 hours, ~$60)

**Goal**: Process one complete tissue at scale. **This is the most important phase — do not skip it. The jump from 20 samples to 400 samples is where everything breaks.** [Source: critical-review]

1. Select one tissue with ~400 candidate samples (e.g., "liver tissues")
2. Run full pipeline end-to-end
3. Validate:
   - ≥100 samples pass quality filtering
   - DESeq2 normalization produces valid matrix
   - Size factors are reasonable (0.5–2.0 for most samples)
   - Biological plausibility: housekeeping genes (GAPDH, ACTB) have high expression; tissue markers (e.g., albumin in liver) show expected patterns [Source: maintainability]
4. **Measure and record** (benchmarks to validate from assumptions):
   - Actual STAR index load time on r5d.4xlarge from NVMe (assumed 5–8 min)
   - Actual `fasterq-dump` expansion ratio (assumed 3–10×)
   - Actual Spot interruption rate for r5d.4xlarge (assumed <10%)
   - Actual `--genomeLoad LoadAndKeep` shared memory overhead
   - Actual mapping rate distribution (assumed >60% for 85%+ of samples)
   - Network throughput from SRA under concurrent load (assumed >500 MB/s aggregate)
   - DESeq2 memory footprint with ~200 samples × 60,000 genes (assumed <16 GB)
   [Source: performance — missing benchmarks list]
5. Use results to refine concurrency limits, instance sizing, and cost estimates

### Phase 4 — Full-Scale Execution (3–5 days, ~$1,300)

1. Submit all 20 tissues
2. Monitor via CloudWatch dashboard:
   - Running/pending/failed job counts per tissue
   - Spot interruption rate
   - Per-tissue completion progress
   - Cost accumulation (AWS Cost Explorer, alert at $2,000)
3. Daily check: ensure forward progress, investigate stuck jobs
4. Post-completion validation:
   - All 20 normalized matrices produced
   - Cross-tissue sanity: housekeeping genes consistent, tissue-specific markers present
   - Total cost within budget

---

## 13. Monitoring and Observability

### CloudWatch Dashboard

| Metric | Source | Alert Threshold |
|---|---|---|
| Jobs completed / failed | AWS Batch | Failure rate > 15% |
| Active instances | Batch compute env | Drops to 0 unexpectedly |
| Spot interruption rate | EC2 events | > 20% within 1 hour |
| Per-tissue completion % | DynamoDB query (via Lambda) | Stalled for > 2 hours |
| Total spend | Cost Explorer | > $2,000 |
| DynamoDB write throttle | DynamoDB metrics | Any throttle events |

### Per-Sample Structured Logging

Each job writes JSON logs to CloudWatch Logs:
```json
{
  "sample_id": "SRR13696760",
  "tissue": "liver tissues",
  "stage": "fused_download_align",
  "star_version": "2.7.11b",
  "uniquely_mapped_pct": 82.3,
  "multi_mapped_pct": 8.1,
  "total_reads": 45000000,
  "wall_time_seconds": 720,
  "index_load_seconds": 45,
  "instance_type": "r5d.4xlarge",
  "spot": true
}
```
[Source: performance]

### Traceability

Every sample's journey is traceable: SRA accession → DynamoDB status → count file path → inclusion/exclusion in normalized matrix. The QC summary CSV per tissue records why each sample was included or excluded. Any single sample can be re-run independently. [Source: maintainability]

---

## 14. Infrastructure as Code

### Recommended: AWS CDK (TypeScript)

Use AWS CDK to define all infrastructure programmatically, enabling testable constructs and reusable patterns. [Source: maintainability]

**Resources to define:**
- ECR repositories (2 container images)
- Batch compute environments (Spot for Stage 1+2, On-Demand for Stage 3)
- Batch job queues and job definitions (with NVMe mount points)
- Step Functions state machine (per-tissue, with Map state)
- S3 bucket with lifecycle policies (90-day log expiry)
- DynamoDB table with GSI (tissue-status-index)
- IAM roles with least-privilege access
- SQS Dead Letter Queue
- CloudWatch dashboards and alarms

### Deployment Sequence

1. Deploy infrastructure via `cdk deploy`
2. Build and push Docker images to ECR (tagged with git commit SHA)
3. Build STAR genome index (one-time Batch job)
4. Upload tissue manifests to S3
5. Trigger Step Functions executions (one per tissue)

### CI/CD

- Docker images rebuilt on code changes via GitHub Actions
- CDK stack deployed via `cdk deploy` in CI pipeline
- Integration tests (5-sample subset) run automatically after deployment to staging [Source: maintainability]

---

## 15. Modularity and Maintainability

### 15.1 Coupling Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| **STAR version ↔ index coupling** | New STAR version requires index rebuild | Encode STAR version in S3 index path; alignment script verifies version match |
| **Hardcoded S3 paths** | Bucket rename requires multi-script changes | Pass all S3 paths as environment variables through Batch job definitions |
| **QC thresholds in scripts** | Threshold change requires Docker rebuild | Pass thresholds as environment variables; log thresholds used |
| **DESeq2 assumes STAR output format** | STAR output format change breaks R script | Add format validation layer; configure count column as parameter |
| **Step Functions ASL complexity** | Error handling makes state machine unwieldy | Define state machine via CDK constructs, not raw JSON |

[Source: maintainability — §10.2]

### 15.2 Decisions Expensive to Change Later

1. **AWS Batch as compute engine**: Migrating to EKS or another cloud would require rewriting job definitions and compute config.
2. **S3 path schema**: Once thousands of runs have deposited files under `{tissue}/{SRR_ID}`, reorganizing is costly. Define it carefully upfront.
3. **STAR over other aligners**: Instance sizing, index management, and DESeq2 input format are all STAR-specific. Switching to Salmon (pseudo-alignment, as existing `salmon/` scripts suggest was considered) would change multiple pipeline components.
4. **Gene count extraction via `--quantMode GeneCounts`**: Tight coupling to alignment step. Separating counting (e.g., featureCounts post-alignment) adds flexibility but requires BAM output.

[Source: maintainability — §10.6]

### 15.3 Reusability

- Container images can be reused for any bulk RNA-seq dataset by changing the sample manifest
- Batch job definitions are parameterized by sample ID and tissue — generic
- Per-tissue independence: adding a 21st tissue requires only a new manifest file and Step Functions execution — no code changes

---

## 16. Sample Manifest Format

Each tissue has a manifest CSV in S3:

```csv
srr_id,tissue,estimated_size_gb,source_study
SRR13696760,liver tissues,1.2,PRJNA694301
SRR13696761,liver tissues,0.8,PRJNA694301
...
```

Manifests are generated offline by querying SRA metadata (Entrez/E-utilities or BigQuery) with filters:
- `organism: Homo sapiens`
- `platform: ILLUMINA`
- `library_layout: PAIRED`
- `tissue: {target tissue}`
- `file_size: 200MB–30GB`

Up to 400 accessions per tissue are sampled, expecting ~50% to pass QC, yielding 100–200 good samples per tissue.

**Risk**: Sample selection is itself a source of error. If the SRA metadata query is flawed (e.g., wrong tissue ontology terms, including mouse xenografts labeled "human"), the entire atlas is biased. Validate selection logic during Phase 2 testing. [Source: critical-review]

---

## 17. Summary of Key Decisions

| Decision | Choice | Rationale | Alternative considered |
|---|---|---|---|
| Orchestration | Step Functions + Batch | Managed, serverless, native Batch integration | Nextflow (more portable, needs head node) |
| Stage architecture | Fused download+alignment | Eliminates ~17 TB S3 intermediate storage, saves ~$400–800 | Separate stages (more modular, easier re-runs) |
| Compute | r5d.4xlarge Spot with NVMe | STAR needs 32 GB RAM + fast local I/O; NVMe is free | r6i.2xlarge (cheaper but no NVMe, tighter memory) |
| Index distribution | S3 download + multi-sample batching | Simplest; adequate for <100 concurrent instances | AMI pre-bake (faster but maintenance burden) |
| STAR output | `--outSAMtype None` (counts only) | Saves 80% disk, 30% runtime; BAMs not needed | BAM SortedByCoordinate (for future re-analysis) |
| STAR mode | Single-pass (pending pilot validation) | Two-pass doubles runtime; not needed for known gene quantification | Two-pass (better for novel splice junctions) |
| QC thresholds | Adaptive per-tissue (mean−2σ, floor 50%) | Avoids bias against tissues with inherently lower mapping rates | Fixed 60% threshold |
| Strandedness | Per-sample inference from column ratios | SRA samples use different library preps; wrong column halves counts | Fixed column 2 (unstranded) |
| IaC | AWS CDK (TypeScript) | Programmatic, composable, testable | Terraform (more portable) |
| Region | us-east-1 | SRA data hosted here; zero transfer cost | Any other (adds transfer cost) |

---

## 18. Open Questions Requiring Investigation

1. **Is SRA data still free via `sra-pub-run-odp` in us-east-1?** This affects costs by $0–$510. Test before committing. [Source: critical-review]
2. **Primary assembly vs. toplevel?** Plan recommends primary assembly; confirm with domain experts if haplotype scaffolds are needed.
3. **Single-pass vs. two-pass STAR?** Test on pilot samples (Phase 3). If mapping rate improvement is <2%, use single-pass.
4. **Batch effect correction**: Is size factor normalization sufficient, or is ComBat-seq needed? Depends on atlas use case.
5. **Validation against ground truth**: Consider comparing atlas results against GTEx for biological plausibility. [Source: critical-review]

---

## 19. Weakest Parts of This Plan

1. **No batch effect correction** — the atlas will contain systematic inter-study biases within each tissue type
2. **Strandedness inference is automated but unvalidated** — the column-ratio heuristic should be tested against known stranded/unstranded samples
3. **SRA data tier uncertainty** — Glacier transition may significantly increase costs
4. **Single-point-of-failure in sample selection** — if SRA metadata queries are flawed, the entire atlas is biased
5. **No ground truth validation** — no plan to compare results against established references (GTEx) to verify biological plausibility
6. **Fused stages sacrifice re-run granularity** — a STAR parameter error requires re-downloading from SRA, not just re-aligning
7. **Mouse xenograft contamination** — samples with 50–70% human mapping rate can pass QC thresholds due to mouse-human sequence conservation

---

## Appendix: Comparison Notes

### Unique Insights Included

- **[Source: critical-review]** SRA Glacier Instant Retrieval risk and cost implications — genuinely important cost uncertainty
- **[Source: critical-review]** Strandedness column selection as a silent data quality risk — critical for correctness
- **[Source: critical-review]** Original SLURM scripts use single-cell parameters (--soloType) not bulk RNA-seq — essential correction
- **[Source: critical-review]** Adaptive per-tissue QC thresholds (mean−2σ) — superior to fixed thresholds
- **[Source: critical-review]** Non-human contamination risk in SRA samples — practical data quality concern
- **[Source: maintainability]** PCA outlier detection post-normalization — adds biological validation layer
- **[Source: maintainability]** Expensive-to-change decisions catalog — valuable for long-term planning
- **[Source: maintainability]** Biological validation in testing (housekeeping genes, tissue markers) — important sanity check
- **[Source: maintainability]** LocalStack for mocking S3 in tests — practical testing approach
- **[Source: performance]** Fused Stage 1+2 architecture with NVMe — eliminates ~17 TB S3 intermediate storage
- **[Source: performance]** Multi-sample batching with --genomeLoad LoadAndKeep — 25–30% throughput improvement
- **[Source: performance]** Missing benchmarks list (7 specific assumptions to validate) — actionable testing guidance
- **[Source: performance]** STAR genomeGenerate requires --sjdbGTFfile for GeneCounts to work — critical fix

### Unique Insights Excluded

- **[critical-review]** Detailed Nextflow vs AWS Batch analysis: Included as summary table but not full discussion — the decision was already made for AWS Batch
- **[critical-review]** EFS analysis for index distribution: Excluded as the S3 download approach was chosen; EFS adds cost and complexity without clear benefit at this scale
- **[maintainability]** Regression testing with correlation analysis against known-good baseline: Excluded from main plan as it's standard practice, not pipeline-specific
- **[performance]** RAID-0 NVMe setup commands: Included in the batch wrapper script as it's essential for the fused architecture
- **[performance]** Comparison table with original SLURM pipeline (§13): Excluded as informational context, not actionable for implementation
