# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas: Critical Review

---

## 1. Architecture Overview

### 1.1 Proposed Architecture

The pipeline uses **AWS Batch** for job orchestration, **S3** for storage, **ECR** for container images, and an **SQS queue** to decouple job submission from processing. The three stages are:

```
SRA (NCBI S3, us-east-1) → [Stage 1: Download + FASTQ Convert] → S3 (FASTQ)
                                                                      ↓
S3 (FASTQ) + STAR Index → [Stage 2: STAR Alignment + GeneCounts] → S3 (counts + logs)
                                                                      ↓
S3 (GeneCounts per tissue) → [Stage 3: DESeq2 Normalization] → S3 (normalized TSV)
```

**Per-sample parallelism**: Stages 1 and 2 run independently per sample (up to 7,250 jobs). Stage 3 runs once per tissue type (20 jobs) after all samples for that tissue complete quality filtering.

### 1.2 AWS Services

| Service | Role |
|---|---|
| **AWS Batch** | Job scheduling, Spot management, retry logic, array jobs |
| **EC2 Spot** (r6i.2xlarge) | Worker instances for STAR alignment |
| **EC2 Spot** (c6i.xlarge) | Worker instances for download/convert |
| **SQS** | Dead letter queue for failed jobs |
| **S3** | All data storage (FASTQ, counts, logs, normalized outputs, STAR index) |
| **DynamoDB** | Per-sample status tracking |
| **ECR** | Docker images for each pipeline stage |
| **CloudWatch** | Monitoring, alarms, dashboards |
| **Step Functions** | High-level workflow coordination (per-tissue) |

### 1.3 Critical Review: Why AWS Batch?

| Alternative | Pros | Cons |
|---|---|---|
| **AWS Batch** (chosen) | Native Spot support, array jobs, automatic scaling, retry logic, job dependencies | Cold start latency, limited observability vs. workflow engines |
| **Nextflow + AWS Batch** | DSL for pipelines, resume capability, nf-core/rnaseq community modules | Additional abstraction layer, Nextflow Tower licensing, debugging complexity |
| **EC2 + SQS + Auto Scaling** | Maximum control, validated at scale in published work | Custom retry logic, custom monitoring, more operational code |
| **AWS ParallelCluster (SLURM)** | Closest to existing HPC scripts, minimal rewrite | Idle cluster costs, manual scaling, single point of failure |
| **Cromwell/WDL** | Workflow standard in genomics (Broad Institute) | Heavy infrastructure, complex setup for this relatively linear pipeline |

**Devil's advocate on AWS Batch**: The strongest counter-argument is Nextflow. The nf-core/rnaseq pipeline already implements download-alignment-quantification with STAR and runs on AWS Batch. Why reinvent it? The answer: nf-core/rnaseq is designed for per-experiment analysis (tens of samples from one study), not mass-processing thousands of unrelated SRA samples with per-tissue aggregation and custom quality filtering. Customizing nf-core for this use case would require significant modification — at which point you've lost the "community-maintained" advantage. However, this argument has a weakness: if the team has Nextflow expertise, the time saved on retry/resume logic alone may justify using it. **This is the weakest architectural decision in the plan — revisit if the implementation team has Nextflow experience.**

**Why not EC2 + SQS (no Batch)?** This pattern was validated at scale (processing 7,000+ SRA files) and offers maximum control. However, it requires building custom retry logic, monitoring, and auto-scaling triggers. AWS Batch provides these out of the box. The trade-off is: Batch adds a scheduling layer (~10-30 second overhead per job) but eliminates custom orchestration code. For a one-time or periodic atlas build, Batch's managed features outweigh the overhead.

---

## 2. Container Images

### Three Docker images, stored in ECR

**Image 1: SRA Download** (`sra-download:1.0.0`)
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget pigz awscli ca-certificates && rm -rf /var/lib/apt/lists/*
RUN wget -qO- https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.10/sratoolkit.3.0.10-ubuntu64.tar.gz | tar xz
ENV PATH="/sratoolkit.3.0.10-ubuntu64/bin:$PATH"
COPY download_and_convert.sh /opt/pipeline/
RUN chmod +x /opt/pipeline/download_and_convert.sh
ENTRYPOINT ["/opt/pipeline/download_and_convert.sh"]
```

**Image 2: STAR Alignment** (`star-aligner:1.0.0`)
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget build-essential awscli ca-certificates && rm -rf /var/lib/apt/lists/*
RUN wget https://github.com/alexdobin/STAR/archive/2.7.11b.tar.gz && \
    tar xzf 2.7.11b.tar.gz && cd STAR-2.7.11b/source && make STAR && \
    rm /2.7.11b.tar.gz
ENV PATH="/STAR-2.7.11b/source:$PATH"
COPY align.sh /opt/pipeline/
RUN chmod +x /opt/pipeline/align.sh
ENTRYPOINT ["/opt/pipeline/align.sh"]
```

**Image 3: DESeq2 Normalization** (`deseq2-norm:1.0.0`)
```dockerfile
FROM rocker/r-ver:4.3.2
RUN R -e "install.packages('BiocManager', repos='https://cloud.r-project.org')" && \
    R -e "BiocManager::install(c('DESeq2'))" && \
    R -e "install.packages(c('readr', 'dplyr'), repos='https://cloud.r-project.org')"
RUN apt-get update && apt-get install -y awscli && rm -rf /var/lib/apt/lists/*
COPY normalize.R /opt/pipeline/
ENTRYPOINT ["Rscript", "/opt/pipeline/normalize.R"]
```

### 2.1 Critical Review

- **Version pinning is essential.** STAR 2.7.11b vs. 2.7.8a (used in some SLURM scripts) can produce slightly different alignment results. Any version change invalidates comparison with prior runs. Pin all tool versions and record them in a run manifest.
- **Image size**: The STAR image will be ~1.5 GB. ECR pull time adds 30-60 seconds on cold starts. Consider using a custom AMI with the image pre-pulled, or use ECR pull-through cache. For 7,250 jobs, this overhead is minor per-job but could create a thundering herd on ECR if hundreds of jobs start simultaneously.
- **Missing `awscli`**: The containers need AWS CLI to upload results to S3. Include it in the Dockerfile or use the AWS SDK. The example images above include it.
- **`fasterq-dump` vs `fastq-dump`**: The SLURM scripts may use the older `fastq-dump`. `fasterq-dump` is 5-10x faster but requires more temporary disk. This is the correct upgrade — but it changes the disk space equation significantly (see Stage 1).

---

## 3. Stage 1: Download and Convert

### 3.1 Implementation

Each sample is an independent AWS Batch job:

```bash
#!/bin/bash
set -euo pipefail

SRR_ID=$1
S3_BUCKET="s3://atlas-pipeline"
WORKDIR="/tmp/work"
mkdir -p "$WORKDIR"/{sra,fastq,tmp}

# Configure SRA Toolkit for cloud access
mkdir -p ~/.ncbi
echo '/repository/user/main/public/root = "/tmp/sra-cache"' > ~/.ncbi/user-settings.mkfg
echo '/repository/user/cache-disabled = "false"' >> ~/.ncbi/user-settings.mkfg

# Download SRA file from NCBI (uses sra-pub-run-odp Open Data bucket in us-east-1)
prefetch "$SRR_ID" --max-size 35G -O "$WORKDIR/sra/" || {
    echo "ERROR: prefetch failed for $SRR_ID" >&2
    exit 1
}

# Convert to FASTQ (paired-end)
fasterq-dump --split-files --threads 4 --temp "$WORKDIR/tmp" \
    "$WORKDIR/sra/$SRR_ID/$SRR_ID.sra" -O "$WORKDIR/fastq/" || {
    echo "ERROR: fasterq-dump failed for $SRR_ID" >&2
    exit 1
}

# Validate paired-end output
if [[ ! -f "$WORKDIR/fastq/${SRR_ID}_1.fastq" || ! -f "$WORKDIR/fastq/${SRR_ID}_2.fastq" ]]; then
    echo "ERROR: Expected paired-end files not found for $SRR_ID. Single-end?" >&2
    aws dynamodb put-item --table-name atlas-pipeline-status \
        --item "{\"srr_id\":{\"S\":\"$SRR_ID\"},\"status\":{\"S\":\"FAILED_SINGLE_END\"}}"
    exit 1
fi

# Compress and upload
pigz -p 4 "$WORKDIR/fastq/${SRR_ID}_1.fastq" "$WORKDIR/fastq/${SRR_ID}_2.fastq"
aws s3 cp "$WORKDIR/fastq/${SRR_ID}_1.fastq.gz" "$S3_BUCKET/fastq/$SRR_ID/" --quiet
aws s3 cp "$WORKDIR/fastq/${SRR_ID}_2.fastq.gz" "$S3_BUCKET/fastq/$SRR_ID/" --quiet

# Update tracking
aws dynamodb put-item --table-name atlas-pipeline-status \
    --item "{\"srr_id\":{\"S\":\"$SRR_ID\"},\"status\":{\"S\":\"DOWNLOAD_COMPLETE\"}}"

# Cleanup
rm -rf "$WORKDIR"
```

### 3.2 AWS Batch Job Definition

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | `c6i.xlarge` (4 vCPUs, 8 GB RAM) | Sufficient for download + fasterq-dump |
| Storage | 300 GB EBS gp3 | Largest SRA files (30 GB) expand to ~200+ GB uncompressed FASTQ + temp space |
| Spot | Yes | Download is idempotent, safe to retry |
| Timeout | 2 hours | Covers largest files (30 GB download + conversion) |
| Retry strategy | 3 attempts | Handles transient network failures |
| vCPUs per job | 4 | Matches fasterq-dump thread count |
| Memory per job | 7 GB | Prevents Batch from packing 2 jobs per instance |

### 3.3 Critical Review

**Risk 1: Disk space for `fasterq-dump`.** This is the most under-estimated risk in download stage designs. `fasterq-dump` writes uncompressed FASTQ + internal temp files. A 30 GB SRA file can produce:
- SRA file on disk: 30 GB
- fasterq-dump temp files: up to 90 GB
- Uncompressed FASTQ pair: up to 200 GB
- Total peak: **320 GB**

The 300 GB EBS volume is insufficient for the largest files. **Mitigations:**
1. Increase to **500 GB** for a separate "large file" job definition (triggered when SRA metadata shows file size > 15 GB).
2. Delete the SRA file before running fasterq-dump (loses ability to retry conversion without re-downloading).
3. Use `fastq-dump --gzip` instead for large files (slower but streams compressed output, needing much less disk). However, `fastq-dump` is deprecated and 5-10x slower.
4. **Recommended**: Use a tiered approach — 300 GB default, 500 GB for files > 10 GB compressed. Files > 20 GB get 750 GB.

**Risk 2: NCBI rate limiting.** With 50-100 concurrent `prefetch` calls, NCBI may throttle or block. The SRA Toolkit auto-routes to the `sra-pub-run-odp` S3 Open Data bucket in us-east-1, which should not have rate limits for standard S3 GET operations. However, the toolkit's routing logic has changed over time and may fall back to HTTPS from NCBI servers.
- **Mitigation**: Limit Stage 1 concurrency to 100 jobs. Monitor for HTTP 429 or connection timeout errors. If throttled, back off to 50 concurrent.
- **Test this during Phase 3 (stress test)** — throttling only appears at scale.

**Risk 3: SRA data access — Glacier transition.** As of October 2024, NCBI transitioned SRA data on AWS commercial buckets to Glacier Instant Retrieval. However, the `sra-pub-run-odp` Open Data bucket is unaffected — it remains standard S3 and is free to access. The SRA Toolkit's `prefetch` should route to the Open Data bucket by default. **Verify this before the production run** by checking `prefetch --verbose` output for a few test samples to confirm the data source.
- If data routes through the commercial bucket: retrieval cost = ~$170-510 for 17 TB.
- If data routes through Open Data bucket: **$0**.

**Risk 4: Some SRA entries labeled "paired-end" are actually single-end.** The script above checks for two output files. This is necessary but not sufficient — some corrupt files produce two empty FASTQs. Add a minimum file size check (e.g., each file > 10 MB).

---

## 4. Stage 2: STAR Alignment

### 4.1 The STAR Genome Index Problem

The STAR genome index for GRCh38 (toplevel assembly with Ensembl annotations) is **~27-32 GB on disk** and requires **~32 GB RAM** to load. Every alignment job must have this index available. Index loading takes 2-5 minutes depending on I/O speed. This is the most consequential design decision in the pipeline.

### 4.2 Index Generation (One-Time)

```bash
STAR --runMode genomeGenerate \
    --runThreadN 16 \
    --genomeDir /mnt/star-index \
    --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
    --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
    --sjdbOverhang 100
```

- **Instance**: `r6i.4xlarge` (16 vCPUs, 128 GB RAM) — index generation for the toplevel assembly needs 60-100+ GB RAM
- **Runtime**: ~45-90 minutes
- **Output**: Upload to S3, create EBS snapshot, bake into custom AMI

**Critical note on Ensembl release**: Use the same Ensembl release for both the FASTA and GTF. Mismatched versions silently produce incorrect gene counts. Document the exact versions in a manifest file.

**Critical note on `--sjdbOverhang`**: Should ideally be read_length - 1. Setting 100 (for 101 bp reads) is a common default, but SRA samples span read lengths from 50 to 150 bp. STAR tolerates mismatches, but quantification accuracy degrades for short reads (50 bp) with overhang 100. For a diverse atlas, 100 is an acceptable compromise — document this limitation.

### 4.3 Index Distribution Strategy

| Strategy | Load time | Per-job cost | Complexity | Scalability |
|---|---|---|---|---|
| **A: S3 download per job** | 5-10 min | High (27 GB transfer × 7,250) | Low | Excellent |
| **B: Pre-baked AMI** | 0 (on disk at boot) | Low | Medium (AMI management) | Good |
| **C: EBS snapshot mount** | 1-2 min | Low | Medium | Good |
| **D: EFS shared filesystem** | 2-5 min (first), cached | $8/month | Low | Medium |
| **E: NFS on dedicated EC2** | 2-5 min | $50-100 | Medium | Bottleneck at >80 workers |
| **F: FSx for Lustre** | Near-instant | $140/TB/month | Medium | Excellent |

**Recommended: Strategy C (EBS snapshot) as primary, B (AMI) as optimization.**

Create an EBS snapshot of a volume containing the STAR index. When AWS Batch launches an EC2 instance, the launch template attaches a volume from this snapshot. STAR loads the index from the attached volume.

**Why not AMI?** AMIs work well but create a maintenance burden — rebuilding the AMI for every index update or tool version change. EBS snapshots are cheaper to create and can be updated independently of the AMI. However, if the team expects to run the pipeline frequently (monthly), baking the index into the AMI saves 1-2 minutes per job.

**Why not EFS?** EFS is attractive for shared access, but with 50+ workers simultaneously loading a 27 GB index, EFS throughput becomes a bottleneck. EFS Elastic throughput mode handles bursts but at premium cost. More critically, NFS-over-network latency adds variance to job startup times.

**Why not NFS on EC2?** Validated at scale in published work (supports ~50 workers well), but becomes a bottleneck at ~80+ concurrent workers and introduces a single point of failure. If the NFS server goes down, all workers stall.

**Devil's advocate on all strategies**: The real question is whether STAR's `--genomeLoad LoadAndKeep` (shared memory) works reliably in a containerized Batch environment. Shared memory requires the `/dev/shm` device, which must be sized correctly in the container definition (at least 32 GB). If two alignment jobs land on the same EC2 instance and both try to load the index, the second one should reuse shared memory — but only if the first has finished loading. Race conditions here can cause segfaults. **Test this carefully in Phase 2.**

### 4.4 STAR Alignment Invocation

```bash
#!/bin/bash
set -euo pipefail

SRR_ID=$1
S3_BUCKET="s3://atlas-pipeline"
INDEX="/mnt/star-index"  # From EBS snapshot
WORKDIR="/tmp/work"
mkdir -p "$WORKDIR"/{fastq,star_out}

# Download FASTQ from S3
aws s3 cp "$S3_BUCKET/fastq/$SRR_ID/${SRR_ID}_1.fastq.gz" "$WORKDIR/fastq/" --quiet
aws s3 cp "$S3_BUCKET/fastq/$SRR_ID/${SRR_ID}_2.fastq.gz" "$WORKDIR/fastq/" --quiet

# Run STAR alignment with gene counting
STAR \
    --runThreadN 8 \
    --genomeDir "$INDEX" \
    --readFilesIn "$WORKDIR/fastq/${SRR_ID}_1.fastq.gz" "$WORKDIR/fastq/${SRR_ID}_2.fastq.gz" \
    --readFilesCommand zcat \
    --outSAMtype None \
    --quantMode GeneCounts \
    --outFileNamePrefix "$WORKDIR/star_out/${SRR_ID}_"

# Extract mapping rate from Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" "$WORKDIR/star_out/${SRR_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')
TOTAL_READS=$(grep "Number of input reads" "$WORKDIR/star_out/${SRR_ID}_Log.final.out" | awk '{print $NF}')

echo "Sample: $SRR_ID | Mapping rate: ${MAPPING_RATE}% | Total reads: $TOTAL_READS"

# Upload results
aws s3 cp "$WORKDIR/star_out/${SRR_ID}_ReadsPerGene.out.tab" "$S3_BUCKET/counts/$SRR_ID/" --quiet
aws s3 cp "$WORKDIR/star_out/${SRR_ID}_Log.final.out" "$S3_BUCKET/logs/$SRR_ID/" --quiet

# Update tracking with QC metrics
aws dynamodb put-item --table-name atlas-pipeline-status \
    --item "{\"srr_id\":{\"S\":\"$SRR_ID\"},\"status\":{\"S\":\"ALIGNED\"},\"mapping_rate\":{\"N\":\"$MAPPING_RATE\"},\"total_reads\":{\"N\":\"$TOTAL_READS\"}}"

# Delete FASTQ intermediates from S3
aws s3 rm "$S3_BUCKET/fastq/$SRR_ID/" --recursive --quiet

# Local cleanup
rm -rf "$WORKDIR"
```

### 4.5 AWS Batch Job Definition for STAR

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | `r6i.2xlarge` (8 vCPUs, 64 GB RAM) | STAR index ~32 GB + working memory + OS overhead |
| Storage | 200 GB EBS gp3 + 30 GB EBS snapshot (index) | FASTQ input (~10 GB avg) + STAR tmp files |
| Spot | Yes, with caveats | See Risk 2 below |
| Timeout | 1 hour | Covers largest samples |
| Retry strategy | 3 attempts | Handles Spot interruptions |
| Memory per job | 56 GB | Prevents 2 jobs on same instance |
| vCPUs per job | 8 | Matches STAR thread count |
| Shared memory | 33 GB | For `--genomeLoad LoadAndKeep` |

### 4.6 Critical Review of STAR Stage

**Risk 1: `--outSAMtype None` vs BAM output.** The script above uses `--outSAMtype None` to skip BAM generation. This is critical for cost and performance:
- BAM files are 5-50 GB per sample, totaling potentially 100+ TB across all samples.
- Writing sorted BAMs doubles STAR's memory requirements (BAM sort buffer).
- GeneCounts are sufficient for DESeq2 normalization.
- **Trade-off**: Without BAMs, you cannot perform downstream QC (e.g., RSeQC, Picard CollectRnaSeqMetrics) or revisit alignment quality. If BAMs are needed later, the entire alignment must be re-run.
- **Recommendation**: Use `--outSAMtype None` for the production run. If specific QC metrics are needed, add them as STAR output options (e.g., `--outWigType bedGraph` for coverage) without full BAM.

**Risk 2: Spot interruption during alignment.** STAR alignment takes 5-30 minutes. Spot gives 2 minutes warning. STAR has no checkpointing — interruption means complete restart.
- At 5-15% Spot interruption rate for r6i instances: ~725-1,087 interrupted jobs, each losing 5-15 minutes of compute.
- Wasted cost: ~$25-75 (minor relative to total).
- **Mitigation**: AWS Batch automatic retry handles this. Use a diverse set of instance types (`r6i.2xlarge`, `r6a.2xlarge`, `r5.2xlarge`, `m6i.4xlarge`) to increase Spot capacity pool.
- **On-Demand fallback**: If Spot interruption rate exceeds 20%, Batch can automatically fall back to On-Demand. The cost difference is ~$0.15/hr (Spot) vs ~$0.50/hr (On-Demand) per instance.

**Risk 3: Memory — is 64 GB enough?** The SLURM scripts request 180 GB. This is because they may use `--genomeLoad NoSharedMemory` (each STAR process loads its own copy) or the toplevel assembly produces a larger index than expected.
- With `--genomeLoad LoadAndKeep` and the memory reservation at 56 GB, a single STAR process should work on 64 GB.
- **However**: Index generation for the full toplevel assembly (including all scaffolds/patches) may produce an index larger than 32 GB. The primary assembly index is ~27 GB; the toplevel could be 30-35 GB.
- **Mitigation**: Test index size on a `r6i.2xlarge` in Phase 1. If it exceeds 32 GB working memory, upgrade to `r6i.4xlarge` (128 GB, $1.01/hr On-Demand, ~$0.30/hr Spot).
- **Counter-argument**: The task specifies `toplevel.fa`. Using `primary_assembly.fa` instead would halve memory requirements and cost. Unless haplotype scaffolds are specifically needed, the primary assembly is the better choice. **Flag this for domain expert review.**

**Risk 4: `--genomeLoad LoadAndKeep` and shared memory cleanup.** If a job crashes without running `STAR --genomeLoad Remove`, shared memory segments persist and can prevent new index loads or cause segfaults for subsequent jobs on the same instance.
- **Mitigation**: Add a trap handler in the script:
```bash
cleanup() {
    STAR --genomeLoad Remove --genomeDir "$INDEX" 2>/dev/null || true
    rm -rf "$WORKDIR"
}
trap cleanup EXIT
```
- **But**: In a container environment, shared memory may be isolated per container (depends on Docker `--ipc` settings). If containers share the host IPC namespace (needed for `LoadAndKeep` to work across invocations), cleanup is critical. If isolated, `LoadAndKeep` has no benefit — each container loads its own copy. **Verify IPC namespace configuration in the Batch launch template.**

**Risk 5: Two-pass mode.** The script above uses single-pass alignment (no `--twopassMode`). Two-pass mode improves detection of novel splice junctions but doubles runtime. For a Transcriptomics Atlas focused on known gene quantification using annotated GTF, single-pass is sufficient. Two-pass is more valuable for novel transcript discovery.
- **Test in Phase 2**: Compare mapping rates between single-pass and two-pass on 20 diverse samples. If the improvement is < 2%, use single-pass and save ~50% of Stage 2 compute cost.

---

## 5. Stage 3: DESeq2 Normalization

### 5.1 Implementation

One job per tissue type (20 total), triggered after all samples for that tissue pass quality filtering.

```r
#!/usr/bin/env Rscript
library(DESeq2)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]
manifest_file <- args[3]
output_file <- args[4]

# Read manifest of QC-passing samples
manifest <- read.csv(manifest_file)
cat(sprintf("Processing tissue '%s' with %d samples\n", tissue, nrow(manifest)))

if (nrow(manifest) < 20) {
    stop(sprintf("Too few samples for tissue '%s': %d (minimum 20)", tissue, nrow(manifest)))
}

# Build count matrix from STAR ReadsPerGene.out.tab files
# Column 1: gene ID, Column 2: unstranded, Column 3: sense, Column 4: antisense
# Infer strandedness per sample from sense/antisense ratio
count_list <- lapply(manifest$srr_id, function(srr) {
    f <- file.path(counts_dir, srr, paste0(srr, "_ReadsPerGene.out.tab"))
    df <- read.table(f, header = FALSE, skip = 4)  # Skip 4 summary lines

    # Strandedness inference: if one strand has >80% of reads, use it
    sense_total <- sum(df$V3)
    antisense_total <- sum(df$V4)
    ratio <- sense_total / (sense_total + antisense_total)

    if (ratio > 0.8) {
        col <- 3  # sense-stranded
    } else if (ratio < 0.2) {
        col <- 4  # antisense-stranded
    } else {
        col <- 2  # unstranded
    }

    result <- data.frame(gene_id = df$V1, count = df[, col])
    colnames(result)[2] <- srr
    return(result)
})

count_matrix <- Reduce(function(x, y) merge(x, y, by = "gene_id"), count_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix$gene_id <- NULL

# DESeq2 normalization (no differential expression — size factor estimation only)
col_data <- data.frame(
    row.names = colnames(count_matrix),
    tissue = rep(tissue, ncol(count_matrix))
)

dds <- DESeqDataSetFromMatrix(
    countData = as.matrix(count_matrix),
    colData = col_data,
    design = ~ 1  # Intercept-only: normalization, not DE
)

dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts, file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)

cat(sprintf("Wrote normalized counts to %s (%d genes x %d samples)\n",
            output_file, nrow(normalized_counts), ncol(normalized_counts)))
```

### 5.2 AWS Batch Job Definition

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | `r6i.xlarge` (4 vCPUs, 32 GB RAM) | DESeq2 with 200 samples × 60K genes needs ~8-16 GB |
| Storage | 50 GB EBS gp3 | Count files (~5 MB each × 200 = 1 GB) |
| Spot | Yes | Job takes 5-15 min, trivially retried |
| Timeout | 30 minutes | |

### 5.3 Critical Review

**Risk 1: Strandedness inference is fragile.** The R script above infers strandedness per-sample from the sense/antisense ratio. This works for most samples, but edge cases exist:
- Samples with very low read counts may have unstable ratios.
- Some library preps have ~60/40 ratios that are ambiguous.
- Mixing stranded and unstranded columns in the same count matrix introduces systematic bias.
- **Mitigation**: Log the inferred strandedness per sample. After inference, check for consistency within BioProject (samples from the same study should have the same strandedness). Flag tissue groups where > 20% of samples have ambiguous strandedness.

**Risk 2: Batch effects.** Publicly sourced SRA samples come from different labs, protocols, sequencing depths, and years. DESeq2 size factor normalization corrects for sequencing depth but not for batch effects (systematic differences between studies). The resulting atlas will contain inter-study biases.
- **Mitigation**: This is a known, accepted limitation. Batch effect correction (e.g., ComBat-seq, limma::removeBatchEffect) requires explicit batch labels, which may not be reliably available from SRA metadata. Document this limitation clearly in the atlas metadata.
- **Counter-argument**: For the stated use case (baseline expression estimates for experiment planning), batch effects within a tissue are somewhat smoothed by averaging over 100-200 samples from diverse studies. The atlas should not be used for differential expression between tissues without additional normalization.

**Risk 3: Which normalization method?** DESeq2's size factor estimation is appropriate for comparing expression levels within a tissue across samples. However, for cross-tissue comparisons (a natural use case for an atlas), additional normalization (e.g., TPM, or upper-quartile normalization) may be more appropriate. The plan only produces DESeq2-normalized counts per tissue — cross-tissue comparison requires additional steps not covered here.

**Risk 4: Memory for large tissues.** If a tissue type has 400 passing samples (the max before filtering), the count matrix is 60,000 genes × 400 samples. This fits easily in 16 GB RAM. Not a real risk.

---

## 6. Pipeline Orchestration

### 6.1 Workflow Design

Use **AWS Step Functions** with per-tissue state machines (20 independent executions) to stay within Step Functions' 25,000 event history limit per execution.

```
Per tissue (20 parallel executions):
┌────────────────────────────────┐
│ 1. Generate sample list        │  Lambda: query SRA metadata
│    (SRA accessions for tissue) │
└────────────┬───────────────────┘
             ↓
┌────────────────────────────────┐
│ 2. Submit Stage 1 array job    │  AWS Batch: download + convert
│    (~400 samples)              │  Max concurrent: 50 per tissue
└────────────┬───────────────────┘
             ↓ (wait for completion)
┌────────────────────────────────┐
│ 3. Submit Stage 2 array job    │  AWS Batch: STAR alignment
│    (~400 samples)              │  Max concurrent: 30 per tissue
└────────────┬───────────────────┘
             ↓ (wait for completion)
┌────────────────────────────────┐
│ 4. Quality filter              │  Lambda: check mapping rates,
│                                │  build passing-sample manifest
└────────────┬───────────────────┘
             ↓
┌────────────────────────────────┐
│ 5. Submit Stage 3 job          │  AWS Batch: DESeq2 normalization
│    (1 job for tissue)          │
└────────────┬───────────────────┘
             ↓
┌────────────────────────────────┐
│ 6. Notify completion           │  SNS: email/Slack notification
└────────────────────────────────┘
```

### 6.2 Concurrency Management

- **Total Batch compute environment**: Max 800 vCPUs across all tissues
- **Stage 1**: 100 max concurrent jobs (rate-limit NCBI downloads)
- **Stage 2**: 50-80 max concurrent jobs (memory-intensive, limited Spot capacity for r6i.2xlarge)
- **Stage 3**: 20 concurrent jobs (one per tissue)

### 6.3 Job Dependency Mechanism

**Option A: Stage-level dependencies (recommended)**
- Stage 1 runs as an AWS Batch array job (all samples for a tissue). Stage 2 array job depends on Stage 1 array job completing (Batch native dependency).
- Simpler but coarse: if one Stage 1 job fails, the entire Stage 2 array waits until retries exhaust.

**Option B: Per-sample chaining via Step Functions Map**
- Step Functions Distributed Map runs per-sample: Stage 1 → Stage 2 in sequence for each sample.
- More fine-grained but 7,250 child executions × $0.025/1000 transitions = ~$5-10.

**Recommendation**: Option A for simplicity. Failed Stage 1 jobs go to a dead-letter queue for later manual review. Stage 2 processes whatever successfully downloaded.

### 6.4 Critical Review of Orchestration

**Risk 1: AWS Batch array job limit is 10,000 elements.** With ~400 samples per tissue, array jobs are well within limits. Not a concern.

**Risk 2: Step Functions Standard Workflows have a 25,000 event limit.** With 20 independent per-tissue executions of ~400 samples each, each execution generates ~2,400 events (400 samples × 3 state transitions × 2 events). This is within limits. Use Standard (not Express) for the visibility and history retention.

**Risk 3: Ordering between tissues.** All 20 tissue pipelines run in parallel. This means up to 20 × 50 = 1,000 concurrent Stage 1 jobs, which may trigger NCBI throttling. **Mitigation**: Use a single shared Batch compute environment with maxvCpus = 800, which naturally limits total concurrency across all tissues.

**Devil's advocate: Is Step Functions worth it?** For a batch pipeline with no branching logic, Step Functions adds cost ($0.025 per 1,000 state transitions) and complexity. A simpler alternative: a single Python script that submits Batch array jobs with dependencies and polls for completion. This is less observable but operationally simpler. Step Functions wins on visibility (visual workflow status) and automatic retry.

---

## 7. Quality Filtering

### 7.1 Filtering Criteria

| Check | Threshold | Stage | Action |
|---|---|---|---|
| Download failure after retries | 3 failed attempts | Stage 1 | Skip; DLQ |
| Not paired-end | Single FASTQ output | Stage 1 | Skip |
| FASTQ too small | < 1M reads (~4M lines) | Stage 1 | Skip |
| STAR alignment failure | Non-zero exit code | Stage 2 | Retry → DLQ |
| Uniquely mapped reads | < 60% | Stage 2 | Flag as QC_FAIL |
| Total mapped reads (unique + multi) | < 70% | Stage 2 | Flag as QC_FAIL |
| Assigned reads in GeneCounts | < 500K | Stage 2 | Flag as QC_FAIL |
| Zero mapped reads | 0% mapping | Stage 2 | Flag as NON_HUMAN |

### 7.2 Critical Review

**Risk 1: The 60% uniquely mapped threshold is arbitrary and tissue-biased.** Some tissues genuinely produce lower mapping rates:
- Immune tissues (lymphocytes, thymus): V(D)J recombination creates unmappable reads.
- Tissues with high mitochondrial content: many reads map to chrM but may not count as "uniquely mapped" depending on STAR settings.
- Contaminated samples (xenografts) map at 50-70% to human.
- **Mitigation**: Compute per-tissue mapping rate distributions during Phase 2. Set tissue-specific thresholds at median - 2 MAD (median absolute deviation) rather than a fixed cutoff. This accommodates tissue-specific baselines.
- **Counter-argument**: The goal is 100-200 passing samples per tissue, from an initial pool of 400. A 50% rejection rate is expected. Using a fixed threshold is simpler and more reproducible. If a tissue has fewer than 100 passing samples, expand the SRA query for that tissue.

**Risk 2: Non-human contamination.** SRA metadata queries may return non-human samples despite "Homo sapiens" filters. Mouse samples map at 50-70% to human due to sequence conservation. A 60% threshold may not catch these.
- **Mitigation**: Check the ratio of reads mapping to chromosomes vs. unplaced scaffolds. Mouse reads tend to have more multi-mapping and higher rates of mapping to non-syntenic regions. However, implementing this adds complexity. For the atlas, accept the risk and document it.
- **Better mitigation**: After normalization, check per-sample expression profiles against tissue-type expectations. A mouse liver sample will have different gene expression patterns than human liver. Outlier detection in the normalized matrix (PCA, UMAP) can flag contaminated samples post-hoc.

**Risk 3: The 400 → 100-200 yield assumption.** If actual quality is better than expected (80% pass rate), you'll have 320 passing samples per tissue — more than needed but harmless. If worse (30% pass rate), you'll have 120 passing samples — potentially too few for tissues with inherently poor SRA quality. Monitor per-tissue yield early and expand queries for under-performing tissues.

---

## 8. Data Flow and Storage Lifecycle

### 8.1 Storage Layout

```
s3://atlas-pipeline/
├── reference/
│   ├── star-index/                      # STAR genome index (~30 GB)
│   ├── genome/                          # Reference FASTA
│   └── annotations/                     # Ensembl GTF
├── manifests/
│   └── {tissue}_accessions.csv          # Input sample lists
├── fastq/{SRR_ID}/                      # INTERMEDIATE: deleted after Stage 2
│   ├── {SRR_ID}_1.fastq.gz
│   └── {SRR_ID}_2.fastq.gz
├── counts/{SRR_ID}/                     # KEPT: gene count files
│   └── {SRR_ID}_ReadsPerGene.out.tab
├── logs/{SRR_ID}/                       # KEPT: alignment logs
│   └── {SRR_ID}_Log.final.out
├── normalized/{tissue}/                 # FINAL OUTPUT
│   └── {tissue}_normalized_counts.tsv
└── qc/
    └── pipeline_run_report.json         # Aggregate QC report
```

### 8.2 Storage Lifecycle Policies

| Path | Lifecycle | Rationale |
|---|---|---|
| `fastq/` | Delete immediately after Stage 2 per sample | Intermediate; regenerable from SRA |
| `counts/` | S3 Intelligent-Tiering after 30 days | Needed if re-normalization is required |
| `logs/` | Keep indefinitely (tiny files) | Auditing and debugging |
| `normalized/` | Keep indefinitely; versioned | Final deliverable |
| `reference/` | Keep indefinitely | Reproducibility |

### 8.3 Peak Storage Estimate

| Item | Size | Duration | S3 Cost |
|---|---|---|---|
| FASTQ intermediates (100 concurrent) | ~500 GB peak | ~1 week | ~$2 |
| Gene counts (7,250 × 5 MB) | ~36 GB | 6 months | ~$5 |
| Logs | ~1 GB | Indefinite | ~$0.02/month |
| Normalized outputs (20 × 50 MB) | ~1 GB | Indefinite | ~$0.02/month |
| STAR index on S3 | ~30 GB | 1 month | ~$0.70 |
| **Peak total** | **~570 GB** | | |

### 8.4 Critical Review

**Risk: Deleting FASTQ immediately after alignment is irreversible.** If a systematic STAR parameter error is discovered after processing 5,000 samples, all FASTQ must be re-downloaded.
- **Mitigation**: Keep FASTQ in S3 for 7 days after alignment (add an S3 lifecycle rule). Cost: 7,250 × 5 GB × $0.023/GB/month × (7/30) = ~$19. Cheap insurance.
- **Counter-argument**: SRA data is publicly available and free to re-download in us-east-1. Re-downloading 7,250 samples at 100 concurrent takes ~12-24 hours. The time cost may be acceptable vs. the storage cost of retaining 36 TB for a week (~$190).
- **Recommendation**: Delete immediately for the production run (FASTQ are regenerable). If re-processing is needed, re-download is cheaper than storage.

---

## 9. Error Handling

### 9.1 Stage 1 Failure Modes

| Failure | Detection | Response |
|---|---|---|
| SRA accession withdrawn | `prefetch` "not found" error | Log; skip permanently |
| Network timeout | `prefetch` non-zero exit | Retry 3x with exponential backoff (30s, 60s, 120s) |
| Disk full during `fasterq-dump` | Exit code / trap | Log OOM_DISK; retry with larger EBS |
| Corrupt SRA file | `fasterq-dump` error | Retry from `prefetch`; if persistent, skip |
| Only single-end produced | File count check | Log SINGLE_END; skip Stage 2 |
| NCBI rate limiting | HTTP 429 / connection refused | Back off concurrency; retry after 5 min |

### 9.2 Stage 2 Failure Modes

| Failure | Detection | Response |
|---|---|---|
| STAR out of memory | Exit code 137 (OOM) | Log OOM; do NOT retry on same instance type |
| STAR segfault | Exit code 139 | Retry once; if persistent, skip sample |
| Index load failure (shared memory) | STAR stderr "Cannot allocate" | Run `STAR --genomeLoad Remove`; retry |
| Low mapping rate | Parse Log.final.out | Mark QC_FAIL; do not proceed to Stage 3 |
| Spot interruption | Batch SPOT_INSTANCE_RECLAMATION | Automatic retry (up to 3 attempts) |
| S3 upload failure | aws s3 exit code | Retry 3x |
| Zero reads mapped | GeneCounts all zeros | Mark NON_HUMAN; skip |

### 9.3 Stage 3 Failure Modes

| Failure | Detection | Response |
|---|---|---|
| Too few samples pass QC | < 20 samples for tissue | Alert; expand SRA query for this tissue |
| DESeq2 size factor failure | R error | Log; inspect for outlier samples |
| R out of memory | Exit code | Retry with larger instance |

### 9.4 Dead Letter Queue and Post-Mortem

- Failed jobs that exhaust all retries are sent to an SQS Dead Letter Queue.
- A Lambda function monitors the DLQ and logs failure details to DynamoDB.
- After pipeline completion, generate a failure report:
  - Total attempted / succeeded / failed per stage
  - Per-tissue yield
  - Common failure modes
  - Recommendations (expand queries for low-yield tissues, investigate systematic failures)

### 9.5 Critical Review

**Risk: OOM failures are silent killers.** If STAR OOMs on 2% of samples (those with very large read counts), the retries will also OOM on the same instance type. The retry strategy must detect OOM (exit code 137) and NOT retry — or retry on a larger instance type.
- **Mitigation**: AWS Batch supports multi-node retry strategies but not instance-type escalation. Instead, mark OOM samples in DynamoDB and run a second pass on `r6i.4xlarge` for failed samples only.

**Risk: Silent data corruption.** The most dangerous failures are those that produce output that looks valid but is wrong (e.g., using the wrong strandedness column, or counting reads from a contaminated sample). These cannot be caught by exit-code monitoring.
- **Mitigation**: Post-pipeline validation (see Section 12.4): check that normalized expression profiles cluster by tissue type in PCA/UMAP. Outliers likely indicate contamination or systematic errors.

---

## 10. Cost Estimation

### 10.1 Compute Costs

| Stage | Instance | Spot price/hr | Avg runtime | Per-sample cost | Total (7,250) |
|---|---|---|---|---|---|
| Stage 1: Download | c6i.xlarge | ~$0.06 | 20 min | $0.02 | **$145** |
| Stage 2: STAR | r6i.2xlarge | ~$0.15 | 20 min | $0.05 | **$362** |
| Stage 3: DESeq2 | r6i.xlarge | ~$0.07 | 10 min | $0.01 | **$0.20** (20 tissues) |
| Index generation | r6i.4xlarge On-Demand | ~$1.01 | 1.5 hr | one-time | **$1.50** |
| **Compute subtotal** | | | | | **~$510** |

### 10.2 Storage Costs

| Item | Size | Duration | Cost |
|---|---|---|---|
| S3: FASTQ peak | ~500 GB | 1 week | ~$2 |
| S3: Gene counts | 36 GB | 6 months | ~$5 |
| S3: STAR index | 30 GB | 1 month | ~$0.70 |
| S3: Final outputs | 1 GB | Indefinite | ~$0.02/month |
| EBS: Compute volumes | 100 concurrent × 300 GB avg | 1 week | ~$20 |
| EBS: STAR index snapshot | 30 GB | 1 month | ~$1.50 |
| ECR: Images | ~5 GB | 1 month | ~$0.50 |
| **Storage subtotal** | | | **~$30** |

### 10.3 Service Costs

| Service | Usage | Cost |
|---|---|---|
| Step Functions | 20 executions × ~2,000 transitions | ~$1 |
| DynamoDB | 7,250 writes + reads | ~$1 |
| CloudWatch Logs | ~5 GB | ~$2.50 |
| SQS | ~15,000 messages | ~$0.01 |
| SRA data access (Open Data bucket) | 17 TB | **$0** |
| Data transfer (within us-east-1) | All | **$0** |
| **Services subtotal** | | **~$5** |

### 10.4 Total Cost Summary

| Scenario | Compute | Storage | Services | SRA fees | **Total** |
|---|---|---|---|---|---|
| Best case (Spot, Open Data) | $510 | $30 | $5 | $0 | **~$545** |
| With retries (+15%) | $587 | $35 | $6 | $0 | **~$628** |
| Worst case (Glacier + retries) | $587 | $35 | $6 | $510 | **~$1,138** |
| On-Demand fallback (no Spot) | $1,450 | $30 | $5 | $0 | **~$1,485** |

### 10.5 Critical Review of Cost Estimates

**Risk 1: These estimates look suspiciously cheap for 17 TB of genomics data.** Sanity check: Caris Life Sciences processed 400,000 RNA-seq samples on AWS Batch — 55x more than this pipeline. Our 7,250 samples are comparatively modest. The cost is plausible because:
- SRA access is free within us-east-1 (Open Data Program)
- STAR alignment takes only 10-20 minutes per sample on 8 cores
- Spot pricing provides 60-70% discounts
- No persistent cluster to maintain

**Risk 2: Spot pricing volatility.** Estimates assume Spot at ~30% of On-Demand. During high-demand periods, Spot prices can spike or instances become unavailable. Using a diverse instance type pool mitigates this, but the worst case (full On-Demand) is ~$1,450 — still reasonable.

**Risk 3: EBS costs scale with concurrency.** Running 200 concurrent alignment jobs with 200 GB EBS each = 40 TB of provisioned EBS. At $0.08/GB/month (~$0.003/GB/day), that's $107/day. At 50 concurrent jobs: $27/day. **Keep Stage 2 concurrency at 50-80 to manage EBS costs.**

**Risk 4: Hidden CloudWatch costs.** CloudWatch log ingestion costs $0.50/GB. If STAR produces verbose logs and each job generates 10 MB of logs: 7,250 × 10 MB = 72.5 GB × $0.50 = $36. Not catastrophic but worth noting. Reduce log verbosity or sample logs.

**Risk 5: Re-processing costs.** If a systematic error requires re-running all alignments, the cost roughly doubles. Budget $1,200 as the realistic "plan for mistakes" number.

---

## 11. Reproducibility and Provenance

### 11.1 Run Manifest

Each pipeline execution produces a manifest file:

```json
{
    "pipeline_version": "1.0.0",
    "run_id": "atlas-2026-03-20",
    "star_version": "2.7.11b",
    "sra_toolkit_version": "3.0.10",
    "deseq2_version": "1.40.2",
    "r_version": "4.3.2",
    "genome_assembly": "GRCh38",
    "genome_fasta": "Homo_sapiens.GRCh38.dna.toplevel.fa",
    "ensembl_release": 111,
    "gtf_file": "Homo_sapiens.GRCh38.111.gtf",
    "sjdb_overhang": 100,
    "star_index_sha256": "abc123...",
    "star_params": "--quantMode GeneCounts --outSAMtype None",
    "mapping_rate_threshold": 0.60,
    "min_assigned_reads": 500000,
    "docker_images": {
        "sra-download": "123456789.dkr.ecr.us-east-1.amazonaws.com/sra-download:1.0.0",
        "star-aligner": "123456789.dkr.ecr.us-east-1.amazonaws.com/star-aligner:1.0.0",
        "deseq2-norm": "123456789.dkr.ecr.us-east-1.amazonaws.com/deseq2-norm:1.0.0"
    }
}
```

### 11.2 Infrastructure as Code

All infrastructure defined in Terraform:
- Batch compute environments, job definitions, job queues
- S3 buckets with lifecycle policies
- DynamoDB table
- IAM roles (least-privilege)
- Step Functions state machines
- CloudWatch dashboards and alarms
- VPC endpoints for S3 and ECR (avoid NAT Gateway costs)

### 11.3 Container Image Tagging

Tag images with both semantic version AND git commit SHA:
```
star-aligner:1.0.0
star-aligner:git-a1b2c3d
```

### 11.4 Critical Review

**Risk: Reproducibility is only as good as your inputs.** The SRA data itself may change (accessions withdrawn, data updated). If the pipeline is re-run 6 months later with the same accession list, some files may be unavailable or modified.
- **Mitigation**: Record the MD5/SHA256 of each downloaded SRA file. On re-run, verify checksums match.
- **Counter-argument**: For a one-time atlas build, this is low priority. For a regularly updated atlas, it becomes critical.

---

## 12. Testing Approach

### 12.1 Phase 1: Single-Sample Smoke Test (~1 hour, ~$1)

**Objective**: Verify that each pipeline stage works end-to-end.

**Steps**:
1. Pick one known-good SRA accession (e.g., a well-characterized liver sample).
2. Run Stage 1: download + convert. Verify two FASTQ files produced, reasonable size.
3. Run Stage 2: STAR alignment. Verify mapping rate > 70%, GeneCounts file has ~60,000 gene rows.
4. Run Stage 3: DESeq2 with this sample plus a second sample (DESeq2 needs n ≥ 2). Verify normalized output produced.

**Validate**:
- [ ] FASTQ files are paired and non-empty
- [ ] STAR completes without error
- [ ] GeneCounts format is correct (4 columns, gene IDs match GTF)
- [ ] Mapping rate is biologically plausible (>60%)
- [ ] DESeq2 output is a valid TSV with normalized counts
- [ ] All S3 paths are correct
- [ ] DynamoDB tracking updates correctly
- [ ] EBS volume sizing is sufficient

### 12.2 Phase 2: Per-Tissue Pilot (~1 day, ~$20)

**Objective**: Validate across tissue types and test quality filtering.

**Steps**:
1. Process 10 samples from each of 3 diverse tissues (e.g., liver, lymphocytes, brain).
2. Test the full workflow: SRA query → download → alignment → QC filter → normalization.

**Validate**:
- [ ] Strandedness inference works (compare inferred vs. expected for known samples)
- [ ] Mapping rates vary by tissue (immune tissues may be lower)
- [ ] Quality thresholds produce reasonable pass rates (50-80%)
- [ ] DESeq2 normalization completes for each tissue
- [ ] Compare single-pass vs. two-pass STAR on these samples (mapping rate delta)
- [ ] Verify STAR shared memory / `--genomeLoad LoadAndKeep` behavior in containers
- [ ] Test EBS snapshot-based index distribution

### 12.3 Phase 3: Stress Test (~2 days, ~$50-100)

**Objective**: Validate at scale; identify throttling, capacity, and concurrency issues.

**Steps**:
1. Process 100 samples across 5 tissues concurrently.
2. Set concurrency to production levels (50-80 concurrent Stage 2 jobs).

**Validate**:
- [ ] NCBI download throttling behavior (monitor HTTP errors)
- [ ] Spot instance availability and interruption rates for r6i.2xlarge
- [ ] AWS Batch queue depth and scheduling latency
- [ ] EBS provisioning speed at scale
- [ ] CloudWatch log volume and cost
- [ ] Error handling: intentionally submit 5 bad accessions, verify DLQ behavior
- [ ] Actual per-sample cost vs. estimates
- [ ] STAR shared memory behavior with multiple jobs on same EC2 instance
- [ ] Total wall-clock time to estimate full pipeline duration

### 12.4 Phase 4: Full-Scale Execution (~3-5 days, ~$550-1,200)

**Objective**: Process all 7,250 samples.

**Monitoring**:
- CloudWatch dashboard: running/pending/failed job counts, per-tissue progress
- Spot interruption rate tracking
- Cost accumulation (AWS Cost Explorer, budget alarm at $1,500)
- Per-tissue yield tracking in DynamoDB

**Post-completion validation**:
- [ ] Per-tissue sample yield: all 20 tissues have 100-200 passing samples
- [ ] PCA/UMAP of normalized expression profiles: samples cluster by tissue type
- [ ] Known marker gene check: tissue-specific genes (e.g., albumin in liver, hemoglobin in blood) show expected patterns
- [ ] Compare against GTEx median expression per tissue (if available) as a sanity check
- [ ] No unexpected outliers that suggest contamination or systematic error

### 12.5 Critical Review of Testing

**Risk: Phase 2 results will not predict Phase 4 behavior.** The most common at-scale failure modes are:
- NCBI throttling (appears at 50+ concurrent downloads)
- Spot capacity exhaustion (appears at 100+ concurrent r6i.2xlarge)
- Step Functions throttling (unlikely at this scale)
- AWS Batch cold start queuing (hundreds of pending jobs)

**Phase 3 is the most critical test phase. Do not skip it.** The jump from 10 to 7,250 samples is where most pipelines fail, and Phase 3 at 100 samples is the minimum viable stress test.

**Missing from the test plan: validation against ground truth.** There is no plan to compare atlas results against an independent reference (e.g., GTEx, Human Protein Atlas). Without this, there is no way to know if the pipeline produces biologically correct results. **Recommendation**: Add a Phase 4 validation step comparing a subset of tissues against GTEx median TPM values.

---

## 13. Risk Register

| # | Risk | Likelihood | Impact | Mitigation | Status |
|---|---|---|---|---|---|
| 1 | SRA data on Glacier (not Open Data) | Medium | High ($510 extra) | Test `prefetch --verbose` routing before production | Verify in Phase 1 |
| 2 | STAR OOM on toplevel assembly index | Medium | High (wrong instance sizing) | Test in Phase 1; consider primary assembly | Verify in Phase 1 |
| 3 | NCBI download throttling at scale | Medium | Medium (slower pipeline) | Limit concurrency to 100; monitor in Phase 3 | Monitor |
| 4 | Wrong strandedness column chosen | High | High (silently halved counts) | Automated inference + per-BioProject consistency check | Implement and test |
| 5 | Spot capacity unavailable for r6i.2xlarge | Low | Medium (cost increase) | Diverse instance pool; On-Demand fallback | Configure in Batch |
| 6 | Non-human contamination in SRA data | Medium | Medium (biased atlas) | Mapping rate filter + post-hoc PCA outlier detection | Implement |
| 7 | `--genomeLoad LoadAndKeep` fails in containers | Medium | High (redesign index strategy) | Test in Phase 2; fallback to `NoSharedMemory` | Verify in Phase 2 |
| 8 | Systematic STAR parameter error found late | Low | High (full re-processing) | Thorough Phase 2 validation; keep FASTQ 7 days | Accept |
| 9 | DESeq2 batch effects render atlas unusable | Low | High (project failure) | Document limitation; post-hoc validation against GTEx | Accept |
| 10 | EBS costs spike due to high concurrency | Medium | Medium ($100-200 extra) | Cap concurrency at 80 for Stage 2 | Configure |

---

## 14. Security Considerations

- **IAM roles**: Each Batch job assumes a minimal IAM role:
  - Stage 1: `s3:PutObject` on `fastq/`, `dynamodb:PutItem` on tracking table
  - Stage 2: `s3:GetObject` on `fastq/`, `s3:PutObject` on `counts/` and `logs/`, `s3:DeleteObject` on `fastq/`, `dynamodb:PutItem`
  - Stage 3: `s3:GetObject` on `counts/`, `s3:PutObject` on `normalized/`
- **No credentials in containers**: Use EC2 instance roles via instance metadata service
- **S3 bucket policy**: Deny public access; enable server-side encryption (SSE-S3)
- **VPC endpoints**: S3 Gateway endpoint and ECR/DynamoDB Interface endpoints to avoid NAT Gateway costs ($0.045/GB processed, which at 17 TB would be $765 — more than the compute cost!)
- **Logging**: CloudTrail for API audit; CloudWatch Logs for job output
- **Network**: Run Batch in a private subnet; SRA access via S3 Gateway endpoint (sra-pub-run-odp is an S3 bucket)

**Critical note on VPC design**: If Batch instances run in a public subnet with public IPs, data transfer costs are $0 for S3 same-region access. If in a private subnet without a VPC endpoint, a NAT Gateway is required and would cost ~$765 for 17 TB — **more than the entire compute budget.** Always use S3 VPC Gateway endpoints.

---

## 15. Implementation Sequence

### Week 1: Infrastructure + Smoke Test
1. Create S3 bucket with lifecycle policies
2. Set up ECR repositories
3. Create DynamoDB tracking table
4. Build Docker images, push to ECR
5. Create Batch compute environments (Spot + On-Demand fallback)
6. Create Batch job definitions
7. Build STAR genome index on `r6i.4xlarge`, upload to S3, create EBS snapshot
8. Run Phase 1 smoke test (single sample)
9. **Decision gate**: Verify SRA data access path (Open Data vs. Glacier), STAR memory requirements, index distribution strategy

### Week 2: Pilot + Stress Test
10. Set up Step Functions state machines
11. Set up CloudWatch dashboard and alarms
12. Run Phase 2 pilot (30 samples, 3 tissues)
13. Analyze pilot results: mapping rates, strandedness, resource utilization
14. **Decision gate**: Confirm instance types, concurrency limits, quality thresholds
15. Run Phase 3 stress test (100 samples, 5 tissues)
16. Analyze stress test: throttling, Spot interruption rates, actual costs
17. **Decision gate**: Approve full-scale run or iterate on parameters

### Week 3-4: Full-Scale Execution
18. Submit all 20 tissue pipelines
19. Monitor daily: CloudWatch dashboard, cost tracking, per-tissue yield
20. Handle DLQ failures: expand queries for low-yield tissues
21. Run DESeq2 normalization as tissues complete
22. Post-completion validation: PCA, marker genes, GTEx comparison
23. Generate final pipeline report
24. Archive results, tag infrastructure, document lessons learned

---

## 16. Summary of Key Decisions and Open Questions

### Decisions Made

1. **AWS Batch** for orchestration (over Nextflow, EC2+SQS, ParallelCluster)
2. **Spot instances** for all stages with automatic retry and diverse instance pools
3. **EBS snapshot** for STAR index distribution (over AMI, EFS, NFS, FSx)
4. **Single-pass STAR** recommended (pending Phase 2 comparison with two-pass)
5. **`--outSAMtype None`** to skip BAM generation (counts only)
6. **Per-tissue Step Functions** to manage orchestration within event limits
7. **Immediate FASTQ deletion** after alignment (FASTQ are regenerable from SRA)
8. **Automated strandedness inference** per sample in the DESeq2 stage

### Open Questions Requiring Investigation

1. **SRA data routing**: Does `prefetch` in us-east-1 use the free Open Data bucket or the Glacier-tiered commercial bucket? (Test in Phase 1)
2. **Primary assembly vs. toplevel**: The prompt specifies `toplevel.fa`, but `primary_assembly.fa` halves memory needs. (Confirm with domain expert)
3. **Single-pass vs. two-pass STAR**: Test on pilot samples; use single-pass if < 2% mapping rate improvement.
4. **Shared memory in containers**: Does `--genomeLoad LoadAndKeep` work in AWS Batch containers? (Test in Phase 2)
5. **Strandedness column**: Validate the automated inference against known samples.
6. **Sample selection methodology**: How are the 7,250 accessions curated? The pipeline assumes a pre-generated list. If dynamic, the SRA metadata query is itself a source of error.

### Weakest Arguments in This Plan

1. **No batch effect correction**: The atlas will contain systematic inter-study biases that DESeq2 size factors cannot address. This limits cross-study comparisons within a tissue. However, for baseline expression estimates averaged over 100-200 diverse samples, the biases may partially cancel out.
2. **No ground-truth validation**: Without comparing against GTEx or similar references, there is no way to confirm biological plausibility of the atlas. This should be a hard requirement, not optional.
3. **Strandedness handling is fragile**: Incorrect strandedness choice silently halves counts for affected samples. The automated inference mitigates this but has not been validated at scale.
4. **Single point of failure in sample selection**: If the input accession list is flawed (wrong tissue labels, non-human samples), the entire atlas is biased. The quality filtering catches some errors but not systematic metadata issues.
5. **Cost estimate uncertainty**: The $545-$1,138 range depends heavily on SRA access path, Spot availability, and error rates. A realistic "plan for problems" budget is $1,500.

### What Could Make This Plan Fail

1. **NCBI changes SRA access policies** — if Open Data access is restricted or requires sign-up, costs and complexity increase dramatically.
2. **STAR index for toplevel assembly exceeds 64 GB RAM** — would require r6i.4xlarge ($0.30/hr Spot), roughly doubling Stage 2 costs.
3. **Fewer than 100 quality samples per tissue for rare tissues** — some tissues (e.g., specific gland types) may have limited public RNA-seq data.
4. **Strandedness inference fails silently** — producing a plausible-looking but incorrect atlas. This is the highest-impact, hardest-to-detect failure mode.
5. **Team spends more on debugging infrastructure than on compute** — the complexity of AWS Batch + Step Functions + DynamoDB + CloudWatch is non-trivial. A simpler architecture (EC2 + SQS + a bash script) might get to results faster for a one-time run.
