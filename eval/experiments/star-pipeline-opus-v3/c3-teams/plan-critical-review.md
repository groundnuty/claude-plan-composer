# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas — Critical Review

---

## 1. Architecture Overview

### Proposed Architecture: AWS Batch + Step Functions + S3

The pipeline processes ~7,250 SRA samples through three stages (download/convert, alignment, normalization) to produce per-tissue normalized gene expression matrices. The architecture uses:

- **AWS Step Functions** — top-level orchestrator managing per-tissue and per-sample workflows
- **AWS Batch** — elastic compute for download, alignment, and normalization jobs
- **Amazon S3** — durable storage for intermediates, STAR index, and final outputs
- **Amazon ECR** — container images for each pipeline stage

```
                    ┌─────────────────────┐
                    │   Step Functions     │
                    │  (Orchestrator)      │
                    └──────────┬──────────┘
                               │
              ┌────────────────┼────────────────┐
              ▼                ▼                 ▼
     ┌────────────┐   ┌──────────────┐   ┌──────────────┐
     │ AWS Batch  │   │  AWS Batch   │   │  AWS Batch   │
     │ Download/  │──▶│  STAR        │──▶│  DESeq2      │
     │ Convert    │   │  Alignment   │   │  Normalize   │
     └────────────┘   └──────────────┘   └──────────────┘
          │                  │                   │
          ▼                  ▼                   ▼
     ┌─────────────────────────────────────────────┐
     │              Amazon S3 Bucket               │
     │  /fastq/  /star-index/  /counts/  /results/ │
     └─────────────────────────────────────────────┘
```

### Devil's Advocate: Why Not Nextflow/Snakemake?

**Risk**: AWS Step Functions + Batch is more custom code to maintain. Nextflow with AWS Batch integration is a proven pattern for genomics — it handles retries, dependency management, and container orchestration natively. The nf-core/rnaseq pipeline is production-tested.

**Counter-argument**: nf-core/rnaseq includes many QC steps (FastQC, trimming, MultiQC) we don't need. We need a minimal 3-stage pipeline. Step Functions give us fine-grained control over per-tissue batching for the DESeq2 step, which doesn't map cleanly to Nextflow's per-sample paradigm. However, the engineering cost of building Step Functions state machines is non-trivial.

**Recommendation**: Use **Nextflow** with AWS Batch as the primary orchestrator. It dramatically reduces boilerplate, handles retries natively, and has first-class support for AWS Batch. Write a custom Nextflow DSL2 pipeline rather than using nf-core/rnaseq (too much overhead). Fall back to Step Functions only if Nextflow proves insufficient for the tissue-level DESeq2 aggregation step.

**Strongest objection**: Nextflow introduces a dependency on the Nextflow runtime and Seqera Tower (optional but helpful for monitoring). If the team has no Nextflow experience, the learning curve may offset the benefits. In that case, a simpler approach — a Python script submitting AWS Batch jobs with dependency chains — may be more pragmatic, though less resilient.

---

## 2. Pipeline Stages — Detailed Design

### Stage 1: Download and Convert (prefetch + fasterq-dump)

**Process per sample:**
```bash
# Download SRA file from NCBI (data is in us-east-1)
prefetch --max-size 35G ${SRR_ID} -O /scratch/sra/

# Convert SRA to paired-end FASTQ
fasterq-dump --split-files --threads 4 --temp /scratch/tmp \
  /scratch/sra/${SRR_ID}/${SRR_ID}.sra -O /scratch/fastq/

# Compress FASTQ files for S3 upload
pigz -p 4 /scratch/fastq/${SRR_ID}_1.fastq
pigz -p 4 /scratch/fastq/${SRR_ID}_2.fastq

# Upload to S3
aws s3 cp /scratch/fastq/${SRR_ID}_1.fastq.gz s3://atlas-bucket/fastq/${TISSUE}/${SRR_ID}_1.fastq.gz
aws s3 cp /scratch/fastq/${SRR_ID}_2.fastq.gz s3://atlas-bucket/fastq/${TISSUE}/${SRR_ID}_2.fastq.gz
```

**Container**: Docker image with SRA Toolkit 3.x, pigz, awscli
**Instance type**: c6i.xlarge (4 vCPU, 8 GB RAM) or c6id.xlarge (with NVMe local disk)
**Storage**: 100 GB local scratch per job (SRA files expand ~3-5x during conversion; a 30 GB SRA file could produce ~90 GB of uncompressed FASTQ)
**Time estimate**: 10–60 minutes per sample depending on file size

**Critical risks:**
- **NCBI throttling**: NCBI rate-limits downloads. Running 200+ concurrent prefetch jobs will trigger throttling or IP bans. **Mitigation**: Limit concurrency to 20–50 simultaneous download jobs. Use AWS Batch job queue with max compute environments. Consider using NCBI cloud-hosted data directly from S3 (`s3://sra-pub-run-odp/`) which avoids NCBI API throttling entirely.
- **SRA files on S3**: NCBI provides SRA data directly in S3 (us-east-1). Using `aws s3 cp s3://sra-pub-run-odp/sra/${SRR_ID}/${SRR_ID} /scratch/` avoids the prefetch step entirely, eliminating the NCBI API bottleneck. **This is the recommended approach.** However, not all SRA accessions may be available in the S3 bucket — validate availability first.
- **fasterq-dump disk blowup**: fasterq-dump writes uncompressed FASTQs and uses temp space. A 30 GB SRA file can require 150+ GB of scratch space. If the instance has insufficient EBS, the job fails silently or is OOM-killed. **Mitigation**: Use c6id instances with NVMe local storage (118 GB on c6id.xlarge, 237 GB on c6id.2xlarge). For the largest samples, use c6id.2xlarge.
- **Network egress**: Data transfer from S3 to EC2 within us-east-1 is free. Ensure all compute is in us-east-1.

### Stage 2: STAR Alignment

**Process per sample:**
```bash
# Download STAR index from S3 to local SSD (one-time per instance, cached if using shared genome)
aws s3 cp --recursive s3://atlas-bucket/star-index/ /scratch/star-index/

# Download FASTQ files
aws s3 cp s3://atlas-bucket/fastq/${TISSUE}/${SRR_ID}_1.fastq.gz /scratch/fastq/
aws s3 cp s3://atlas-bucket/fastq/${TISSUE}/${SRR_ID}_2.fastq.gz /scratch/fastq/

# Run STAR alignment with gene counting
STAR \
  --runThreadN 8 \
  --genomeDir /scratch/star-index/ \
  --readFilesIn /scratch/fastq/${SRR_ID}_1.fastq.gz /scratch/fastq/${SRR_ID}_2.fastq.gz \
  --readFilesCommand zcat \
  --outSAMtype BAM SortedByCoordinate \
  --quantMode GeneCounts \
  --outFileNamePrefix /scratch/output/${SRR_ID}_ \
  --outBAMsortingThreadN 4 \
  --limitBAMsortRAM 10000000000

# Extract mapping rate from Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" /scratch/output/${SRR_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')

# Upload counts and logs to S3
aws s3 cp /scratch/output/${SRR_ID}_ReadsPerGene.out.tab \
  s3://atlas-bucket/counts/${TISSUE}/${SRR_ID}_ReadsPerGene.out.tab
aws s3 cp /scratch/output/${SRR_ID}_Log.final.out \
  s3://atlas-bucket/logs/${TISSUE}/${SRR_ID}_Log.final.out
```

**STAR Genome Index Build (one-time):**
```bash
STAR --runMode genomeGenerate \
  --runThreadN 16 \
  --genomeDir /scratch/star-index/ \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
  --sjdbOverhang 100 \
  --limitGenomeGenerateRAM 170000000000
```
- Index generation requires ~170 GB RAM, ~45 minutes on 16 threads
- Instance: r6i.4xlarge (16 vCPU, 128 GB) — **WARNING**: 128 GB may be insufficient. Use r6i.8xlarge (32 vCPU, 256 GB) to be safe.
- Resulting index: ~27–31 GB on disk
- Upload once to S3, reuse for all alignment jobs

**Alignment instance type**: r6i.2xlarge (8 vCPU, 64 GB RAM)
- STAR loads the genome index into shared memory (~32 GB for GRCh38)
- Alignment itself uses ~32 GB RAM for the index + ~2-8 GB for read processing
- 64 GB provides adequate headroom
- 8 vCPU matches the `--runThreadN 8` setting

**Storage per alignment job**: ~200 GB local scratch (index + FASTQ + BAM output)
**Time estimate**: 15–45 minutes per sample (alignment), plus 5–10 minutes for index loading on first job

**Critical risks:**
- **Index loading cost**: Each Batch job downloads ~30 GB index from S3 before alignment can start. For 7,250 jobs, that's 7,250 × 30 GB = ~210 TB of S3 GET traffic. While intra-region transfer is free, the S3 GET request costs and download time (3-5 min per job) are significant. **Mitigation options**:
  1. **Amazon EFS**: Store the index on an EFS filesystem mounted by all Batch workers. One copy, many readers. EFS throughput scales with size — a 30 GB file system would have limited baseline throughput, but adding a provisioned throughput mode (e.g., 500 MB/s) solves this. Cost: ~$0.30/GB-month for storage + throughput provisioning.
  2. **Amazon FSx for Lustre**: Higher performance shared filesystem. Can be backed by S3. Better for high-concurrency access patterns. Cost: ~$0.145/GB-month (persistent) but minimum 1.2 TB.
  3. **AMI with baked-in index**: Build a custom AMI that includes the STAR index on the root volume. No download needed. But AMI root volumes are limited to 64 GB by default (expandable) and EBS snapshots add cost.
  4. **S3 download per job (baseline)**: Simplest approach. 3-5 min overhead per job is acceptable if jobs run 30+ min.

  **Recommendation**: Use **EFS** with provisioned throughput. The engineering complexity is low (just mount the filesystem), and it eliminates the per-job download overhead. FSx for Lustre is overkill for read-only access to a single 30 GB directory.

  **Devil's advocate on EFS**: EFS has higher latency than local NVMe. But STAR loads the index into RAM at startup — it reads the files sequentially once, not randomly. EFS throughput, not latency, is the bottleneck. With provisioned throughput at 500 MB/s, loading 30 GB takes ~60 seconds, which is acceptable.

- **Memory-killed jobs**: If STAR encounters very large FASTQ files (30 GB compressed = 100+ GB uncompressed, hundreds of millions of read pairs), the BAM sorting step can exceed memory. The `--limitBAMsortRAM` flag caps sorting memory, but if set too low, STAR falls back to disk-based sorting which is slow. **Mitigation**: Set `--limitBAMsortRAM 10000000000` (10 GB) and accept slower sorting for the largest files. Alternatively, skip BAM output entirely (`--outSAMtype None`) since we only need GeneCounts — this dramatically reduces memory and disk requirements.

  **Key insight**: We don't need BAM files. The only output we need is `ReadsPerGene.out.tab`. Setting `--outSAMtype None` eliminates BAM writing entirely, reducing disk I/O and memory by >50%. This is a major optimization. However, **without BAM files, we lose the ability to re-analyze or visualize alignments later**. If BAM files are not needed for downstream use, `--outSAMtype None` is strongly recommended.

- **Existing scripts use single-cell parameters**: The reference `star.slurm` uses `--soloType CB_UMI_Simple` and `--soloCBwhitelist None`, which are single-cell RNA-seq (10x Genomics) parameters. Our pipeline is for **bulk RNA-seq**. The STAR command must use `--quantMode GeneCounts` instead, as specified in the task. The existing scripts should not be copied verbatim.

- **Missing GTF annotation in existing index build**: The reference `star_index.slurm` runs `genomeGenerate` without `--sjdbGTFfile`, meaning junction annotations are not included. For `--quantMode GeneCounts` to work, the GTF must be provided either at index time or alignment time. Providing it at index time (via `--sjdbGTFfile`) is more efficient. This is a correctness bug in the reference scripts.

### Stage 3: DESeq2 Normalization

**Process per tissue type:**
```R
library(DESeq2)

# Read all ReadsPerGene.out.tab files for this tissue
count_files <- list.files("counts/", pattern = "ReadsPerGene.out.tab", full.names = TRUE)

# Parse STAR gene count files (column 2 = unstranded counts)
counts_list <- lapply(count_files, function(f) {
  d <- read.table(f, header = FALSE, skip = 4, sep = "\t")
  setNames(d$V2, d$V1)
})
count_matrix <- do.call(cbind, counts_list)
colnames(count_matrix) <- gsub("_ReadsPerGene.out.tab", "", basename(count_files))

# Create minimal colData (all samples are from the same tissue)
col_data <- data.frame(
  sample = colnames(count_matrix),
  tissue = rep(tissue_name, ncol(count_matrix)),
  row.names = colnames(count_matrix)
)

# DESeq2 normalization
dds <- DESeqDataSetFromMatrix(
  countData = count_matrix,
  colData = col_data,
  design = ~ 1  # No differential expression, just normalization
)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(normalized_counts,
  file = paste0(tissue_name, "_normalized_counts.tsv"),
  sep = "\t", quote = FALSE, col.names = NA
)
```

**Container**: Docker image with R, DESeq2, BiocGenerics
**Instance type**: r6i.large (2 vCPU, 16 GB RAM) — DESeq2 normalization of 200 samples × ~60,000 genes is not memory-intensive
**Time estimate**: 5–15 minutes per tissue type
**This stage runs once per tissue (20 times total), not per sample.**

**Critical risks:**
- **Column selection in STAR counts**: `ReadsPerGene.out.tab` has 4 columns: gene ID, unstranded count, sense-strand count, antisense-strand count. The correct column depends on library strandedness. Most Illumina RNA-seq is unstranded or reverse-stranded. Using the wrong column produces garbage results. **Mitigation**: Auto-detect strandedness from the STAR output (if the unstranded column has the highest total counts, the library is likely unstranded; if column 4 dominates, it's reverse-stranded). Or use a tool like `infer_experiment.py` from RSeQC. For an atlas, default to **column 2 (unstranded)** as the safest choice, but document this assumption clearly.
- **Batch effects**: Samples from different studies, sequencing centers, and timepoints will have batch effects. DESeq2's size factor normalization corrects for sequencing depth but not for batch effects. **Mitigation**: This is a known limitation. Document it. Consider adding ComBat-seq or SVA as an optional post-processing step. Alternatively, include study/BioProject as a covariate in the DESeq2 design formula: `design = ~ batch + 1` — but this requires metadata curation.
- **Existing R script uses Salmon/tximport**: The reference `salmon_deseq_tximport_export_atlas.R` uses Salmon quantification with tximport, not STAR GeneCounts. Our pipeline uses STAR, so we must use `DESeqDataSetFromMatrix()` instead of `DESeqDataSetFromTximport()`. This is a completely different input pathway.

---

## 3. Pipeline Orchestration

### Job Dependency Graph

```
[Index Build] ──────────────────────────────────────────────┐
                                                             │
For each tissue (20):                                        │
  For each sample (up to 400):                               │
    [Download/Convert] ──▶ [STAR Alignment] ────────┐        │
    [Download/Convert] ──▶ [STAR Alignment] ────────┤        │
    [Download/Convert] ──▶ [STAR Alignment] ────────┤        │
    ...                                             │        │
                                                    ▼        │
                                        [Quality Filter] ◀──┘
                                              │
                                              ▼
                                    [DESeq2 Normalization]
```

### Nextflow Pipeline Structure (Recommended)

```groovy
workflow {
    // One-time: build or retrieve STAR index
    star_index = build_star_index(genome_fasta, gtf_annotation)

    // Per-sample: download and align
    sample_ch = Channel.fromPath("sample_manifest.csv").splitCsv(header: true)

    fastqs = download_and_convert(sample_ch)
    counts = star_align(fastqs, star_index)

    // Per-tissue: collect counts, filter, normalize
    counts_by_tissue = counts.groupTuple(by: [tissue])
    filtered = quality_filter(counts_by_tissue)
    normalize_deseq2(filtered)
}
```

### Alternative: AWS Batch with Python Orchestrator

If avoiding Nextflow, use a Python script that:
1. Submits all download jobs to an AWS Batch queue
2. For each completed download, submits a dependent alignment job
3. Tracks completion per tissue
4. When all alignment jobs for a tissue finish, submits the normalization job

Use AWS Batch job dependencies (`dependsOn` parameter) to chain download → align. Use a DynamoDB table to track per-tissue completion status.

**Devil's advocate**: The Python orchestrator approach is fragile. If the orchestrator process dies, state is lost. Nextflow maintains state in its work directory and can resume. Step Functions are durable but verbose for 7,250+ parallel branches.

---

## 4. Resource Management

### Compute Environment Sizing

| Stage | Instance Type | vCPU | RAM | Local Storage | Count (concurrent) |
|-------|--------------|------|-----|---------------|-------------------|
| Index Build | r6i.8xlarge | 32 | 256 GB | 200 GB EBS gp3 | 1 |
| Download/Convert | c6id.xlarge | 4 | 8 GB | 118 GB NVMe | 30–50 |
| STAR Alignment | r6i.2xlarge | 8 | 64 GB | 200 GB EBS gp3 | 30–50 |
| DESeq2 Normalize | r6i.large | 2 | 16 GB | 50 GB EBS gp3 | 1–5 |

### Why These Instances?

- **r6i.2xlarge for STAR**: 64 GB accommodates the ~32 GB genome index in memory plus working memory. The r6i family is memory-optimized (8 GB/vCPU). **Risk**: Could we use r5.2xlarge (cheaper, previous gen)? Yes, but r6i has better price/performance. Could we use 32 GB instances? No — STAR needs ~38 GB RAM for human GRCh38 index + overhead.
- **c6id.xlarge for download**: NVMe local storage avoids EBS provisioning for temp files. 118 GB suffices for most samples. For the largest (30 GB SRA → 150 GB temp), use c6id.2xlarge.
- **Spot instances**: Download and alignment jobs are idempotent and can use Spot for 60-70% savings. Set up Batch compute environments with Spot allocation strategy `SPOT_CAPACITY_OPTIMIZED`.

### Storage Architecture

| Location | Type | Size | Lifecycle |
|----------|------|------|-----------|
| STAR index | EFS (provisioned 500 MB/s throughput) | 31 GB | Persistent during pipeline run |
| FASTQ intermediates | S3 Standard | ~50 TB uncompressed (gzipped: ~17 TB) | Delete after alignment completes |
| Gene count files | S3 Standard | ~1 GB total (7,250 × ~150 KB) | Persistent |
| Normalized matrices | S3 Standard | <100 MB total | Persistent (final output) |
| Processing logs | S3 Standard | <1 GB total | Persistent |

**Devil's advocate on FASTQ storage**: Storing 17 TB of gzipped FASTQs on S3 costs ~$400/month. If the pipeline runs for a week, that's ~$100. But if alignment failures force re-runs, FASTQs linger. **Alternative**: Stream directly from SRA → STAR without intermediate FASTQ storage. This is possible using named pipes:

```bash
mkfifo /tmp/read1.fastq /tmp/read2.fastq
fasterq-dump --split-files --stdout SRR_ID > ... # Doesn't support stdout for paired-end
```

Unfortunately, `fasterq-dump` does not support streaming output for paired-end reads. The FASTQ intermediate is unavoidable. **Mitigation**: Implement aggressive cleanup — delete FASTQs from S3 immediately after successful alignment. Use S3 lifecycle rules as a safety net (delete objects in `/fastq/` after 7 days).

**Stronger alternative**: Skip S3 for FASTQs entirely. Download SRA, convert to FASTQ, and run STAR **on the same instance** in a single Batch job. This eliminates the S3 upload/download of FASTQs. The alignment instance (r6i.2xlarge) has enough CPU for fasterq-dump and STAR sequentially. This requires ~200 GB local storage (EBS gp3) per job but eliminates ~34 TB of S3 round-trip transfer.

**Recommendation**: Combine download+alignment into a single Batch job. This is simpler, faster, and cheaper. Separate them only if you need to decouple failure modes (e.g., retry alignment without re-downloading).

---

## 5. Error Handling and Quality Filtering

### Failure Modes and Mitigations

| Failure Mode | Detection | Response |
|-------------|-----------|----------|
| Download fails (network timeout, SRA unavailable) | Non-zero exit code from prefetch/fasterq-dump | Retry up to 3 times with exponential backoff. If SRA accession doesn't exist in S3 mirror, fall back to NCBI HTTPS. Log and skip after 3 failures. |
| FASTQ conversion produces empty files | Check file size after fasterq-dump | Skip sample, log error. Likely corrupt SRA file. |
| STAR alignment fails (OOM, crash) | Non-zero exit code, missing output files | Retry once on a larger instance (r6i.4xlarge, 128 GB). If still fails, log and skip. |
| Low mapping rate | Parse `Log.final.out`: uniquely mapped reads % | Filter out samples with <50% uniquely mapped reads. These are likely non-human contamination, adapter-only reads, or wrong organism. |
| Extremely high rRNA mapping | Parse `Log.final.out`: reads mapped to too many loci | Flag samples with >40% multi-mapped reads (indicates poor rRNA depletion). Include in QC report but still use for normalization. |
| STAR produces zero gene counts | Check ReadsPerGene.out.tab for all-zero rows | Likely wrong annotation file or index mismatch. This is a pipeline bug, not a sample issue. Halt and investigate. |
| DESeq2 fails on a tissue | R error in normalization | Usually caused by too few samples or all-zero genes. Ensure at least 10 samples pass QC per tissue. Remove genes with zero counts across all samples before normalization. |

### Quality Filtering Pipeline

```
After STAR alignment, for each sample:
1. Parse Log.final.out
2. Extract:
   - uniquely_mapped_pct
   - multi_mapped_pct
   - total_reads
3. Apply filters:
   - FAIL if uniquely_mapped_pct < 50%
   - FAIL if total_reads < 1,000,000
   - WARN if uniquely_mapped_pct < 70%
   - WARN if multi_mapped_pct > 30%
4. Write QC status to S3: s3://atlas-bucket/qc/${TISSUE}/${SRR_ID}_qc.json
```

**Devil's advocate on 50% threshold**: A 50% uniquely mapped threshold is aggressive. Some legitimate human RNA-seq samples have mapping rates of 40-60% due to rRNA contamination, adapter read-through, or low-quality libraries. Setting the threshold at 50% may discard usable data. **Counter**: For an atlas, we want high-quality baselines. 50% is a reasonable floor. We start with 400 samples per tissue and need only 100-200 — we can afford to be selective. But: **for tissues with limited SRA data (e.g., retina, urinary bladder), we may not have 400 candidates**. Lower the threshold to 30% for tissues with <200 available samples.

---

## 6. Data Flow and Cleanup

### Option A: Two-Stage Pipeline (Download → Align separately)

```
SRA (S3/NCBI) → [Download Job] → S3:/fastq/ → [Align Job] → S3:/counts/ → [Normalize Job] → S3:/results/
                                     ↓                            ↓
                              Delete after 7 days         Persistent
```

### Option B: Merged Pipeline (Download+Align in one job) — RECOMMENDED

```
SRA (S3/NCBI) → [Download+Align Job] → S3:/counts/ + S3:/logs/ → [Normalize Job] → S3:/results/
                   (local scratch)              ↓
                   No S3 intermediates     Persistent
```

### Cleanup Strategy

1. **Job-level cleanup**: Each container deletes local scratch on exit (Docker handles this automatically when the container stops).
2. **S3 lifecycle rules**: Objects under `s3://atlas-bucket/fastq/` auto-delete after 7 days (safety net for Option A).
3. **Post-pipeline cleanup**: After all normalization completes, delete the `/counts/` prefix from S3 (these are intermediate files reproducible from SRA). Or keep them for reproducibility — 1 GB is negligible cost.
4. **EFS teardown**: Delete the EFS filesystem after the pipeline completes to avoid ongoing charges.

---

## 7. Index Distribution Strategy

### Approach: Amazon EFS (Recommended)

1. Create an EFS filesystem in us-east-1 with provisioned throughput (500 MB/s)
2. Run the index build job (r6i.8xlarge) with EFS mounted at `/mnt/efs/star-index/`
3. STAR writes the index directly to EFS
4. All alignment Batch jobs mount the same EFS filesystem
5. STAR reads the index from EFS into RAM at job start (~60 seconds at 500 MB/s)

**Cost**: EFS storage: 31 GB × $0.30/GB-month = $9.30/month. Provisioned throughput (500 MB/s): ~$300/month. **For a 1-week pipeline run, this is ~$75 for throughput + $2 for storage.**

**Devil's advocate**: Is provisioned throughput necessary? If 50 alignment jobs start simultaneously, each trying to read 31 GB, that's 1.5 TB of concurrent reads. EFS bursting mode provides 100 MB/s baseline for 31 GB of storage (too low) but can burst to higher throughput using burst credits. For a sustained workload with 50 concurrent readers, bursting credits will deplete quickly. **Provisioned throughput is necessary** unless you stagger job starts.

**Alternative considered: S3 download per job**
- Simpler (no EFS setup)
- Each job downloads 31 GB from S3 (takes 3-5 minutes on EC2)
- 7,250 jobs × 31 GB = 220 TB of S3 GET requests
- S3 GET cost: 220 TB / 31 GB per download ≈ 7,250 requests × ~0.8 GET requests per GB × 31 GB ≈ negligible ($0.004/10K requests)
- Time overhead: 3-5 min per job vs 1 min with EFS
- **Actually viable** for a simple pipeline. The 3-5 min overhead per 30-min job is 10-15%.

**Decision**: If simplicity is prioritized, use S3 download per job. If maximizing throughput, use EFS. For 7,250 samples, the EFS approach saves ~3 min × 7,250 = 362 hours of wasted alignment instance time. At $0.504/hr (r6i.2xlarge), that's ~$182 saved — roughly equal to EFS cost. **It's a wash.** Default to S3 download for simplicity unless you need more than 50 concurrent alignment workers.

---

## 8. Sample Selection and Metadata

### SRA Query Strategy

Use NCBI Entrez/E-utilities or the BigQuery SRA metadata tables to find candidate samples:

```python
# Example: query SRA for a tissue type
from Bio import Entrez
Entrez.email = "atlas@example.com"

query = (
    f'"{tissue_name}"[All Fields] AND '
    '"Homo sapiens"[Organism] AND '
    '"ILLUMINA"[Platform] AND '
    '"PAIRED"[Layout] AND '
    '"RNA-Seq"[Strategy]'
)
handle = Entrez.esearch(db="sra", term=query, retmax=500)
```

Then filter by file size (200 MB – 30 GB) using SRA Run Info tables.

**Critical risk**: SRA metadata is noisy. Searching for "heart muscle" may return cardiac organoid, iPSC-derived cardiomyocytes, diseased tissue, or cell lines. **Mitigation**: Manually curate the sample manifest. Restrict to "primary tissue" where possible. Use BioSample attributes (tissue, cell_type) rather than free-text search. This curation step is **the most labor-intensive part of the entire project** and cannot be fully automated.

**Devil's advocate**: The task says "100-200 good-quality files per tissue type, up to 400 sampled per tissue." For rare tissues like retina or urinary bladder, finding 400 high-quality paired-end Illumina RNA-seq samples from primary human tissue may be difficult. **Validate sample counts before committing to the pipeline design.** If a tissue has only 80 candidate samples, the 50% QC failure rate would leave only 40 — below the target.

---

## 9. Cost Estimation

### Compute Costs

| Stage | Instance | $/hr (On-Demand) | $/hr (Spot ~65% savings) | Hours per job | Total jobs | Total cost (Spot) |
|-------|----------|-------------------|--------------------------|---------------|------------|-------------------|
| Index Build | r6i.8xlarge | $2.016 | N/A (use On-Demand) | 1 | 1 | $2 |
| Download+Align | r6i.2xlarge | $0.504 | $0.176 | 0.75 (avg) | 7,250 | $957 |
| Normalization | r6i.large | $0.126 | $0.044 | 0.25 | 20 | $0.22 |

**Compute total: ~$960 (Spot) or ~$2,740 (On-Demand)**

### Storage Costs

| Resource | Size | Duration | Monthly rate | Cost |
|----------|------|----------|-------------|------|
| S3: FASTQ intermediates (Option A) | 17 TB | 2 weeks | $0.023/GB | $184 |
| S3: Gene counts | 1 GB | 1 month | $0.023/GB | $0.02 |
| S3: Final outputs | 100 MB | 1 month | $0.023/GB | <$0.01 |
| EFS: STAR index | 31 GB + provisioned throughput | 2 weeks | ~$600/month | $300 |
| EBS: Job scratch (gp3) | 200 GB × 50 concurrent | 2 weeks | $0.08/GB-month | $400 |

**Storage total: ~$700 (Option A with EFS) or ~$400 (Option B, no FASTQ on S3, no EFS)**

### Data Transfer Costs

- All compute in us-east-1, SRA data in us-east-1: **$0** for intra-region transfer
- S3 → EC2 in same region: **$0**
- S3 GET requests: ~$3

### Total Estimated Cost

| Scenario | Cost |
|----------|------|
| Optimized (Spot + merged jobs + S3 index) | **~$1,400** |
| Conservative (On-Demand + separate stages + EFS) | **~$3,500** |
| Worst case (On-Demand + retries + extended runtime) | **~$5,000** |

**Devil's advocate on cost estimates:**
- These estimates assume 45 minutes average per alignment. STAR on human RNA-seq typically takes 15-30 minutes for the alignment itself, but index loading + FASTQ download + upload adds time. 45 minutes total is conservative but realistic.
- Spot interruption rate for r6i.2xlarge in us-east-1 is typically 5-15%. With Batch retry configuration (3 attempts), this adds ~10% overhead.
- The largest risk is **download time variance**. A 30 GB SRA file takes 10-15 minutes to download and 15-20 minutes to convert. The pipeline is I/O-bound for large files, making alignment jobs run 60-90 minutes instead of 45. Budget for 30% cost overrun.
- **Hidden cost: EBS volumes**. Each AWS Batch job provisions an EBS volume. If jobs are queued but not running (waiting for Spot capacity), EBS volumes still incur charges. Batch mitigates this by not provisioning until the job starts, but be aware of this with custom launch templates.

---

## 10. Testing Approach

### Phase 1: Unit Testing (1 day)

Test each stage independently with 1 sample:

1. **Download test**: Download SRR13696760 (from the reference script), convert to FASTQ, verify paired-end files exist and are non-empty.
2. **Index build test**: Build STAR index on r6i.8xlarge. Verify index files exist (~27-31 GB).
3. **Alignment test**: Align the test sample. Verify `ReadsPerGene.out.tab` exists, has ~60,000 gene rows, and `Log.final.out` shows >50% uniquely mapped.
4. **Normalization test**: Run DESeq2 on 3-5 pre-existing count files. Verify output TSV has correct dimensions.

### Phase 2: Integration Testing (2-3 days)

Test the full pipeline on 1 tissue type with 10 samples:

1. Select 10 known-good samples from one tissue (e.g., liver — well-represented in SRA)
2. Run the complete pipeline end-to-end
3. Validate:
   - All 10 samples download successfully
   - STAR produces counts for all 10
   - QC filtering correctly identifies low-quality samples (intentionally include 2 known-bad accessions)
   - DESeq2 produces a normalized matrix with correct dimensions
   - Total cost matches estimate (should be ~$1-2)
4. Compare gene expression patterns against published liver expression data (GTEx) for sanity check

### Phase 3: Scale Testing (3-5 days)

Test with 3 tissue types, 50 samples each (150 total):

1. Run all 150 samples through the pipeline
2. Stress-test:
   - Verify concurrent job execution (target 30 simultaneous alignment jobs)
   - Monitor Spot interruption handling (verify retries work)
   - Test NCBI throttling behavior with 30 concurrent downloads
   - Measure actual per-job timing distribution
3. Validate:
   - Quality filtering produces expected pass/fail ratios
   - DESeq2 runs successfully for each tissue
   - Size factor distributions are reasonable (0.5-2.0 range)
4. Refine cost estimates based on actual timing data

### Phase 4: Full Production Run (1-2 weeks)

Run all 20 tissues, ~7,250 samples:

1. Stagger tissue starts (5 tissues per day) to avoid overwhelming Spot market
2. Monitor dashboard for failures, cost accumulation, and completion rate
3. Run DESeq2 for each tissue as soon as its samples complete (don't wait for all tissues)

**Devil's advocate on testing**:
- Phase 2 with only 10 samples won't reveal scaling issues (NCBI throttling, Spot exhaustion, S3 rate limiting).
- Phase 3 with 150 samples is more realistic but still only 2% of full scale. The real issues (e.g., Batch scheduler backpressure at 200+ concurrent jobs, S3 request rate partitioning) may not appear until full scale.
- **Missing**: There's no validation of the biological output. How do we know the normalized matrices are correct? Compare at least one tissue against GTEx v8 (publicly available normalized counts). If our liver expression profile doesn't correlate with GTEx liver, something is wrong.

---

## 11. Critical Risks and Mitigations Summary

### Risk Matrix

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| NCBI/SRA download throttling | High | Medium (delays) | Use S3-hosted SRA data, limit concurrency |
| Spot instance interruptions | Medium | Low (retry handles it) | Batch retry policy, On-Demand fallback |
| Insufficient samples for rare tissues | Medium | High (incomplete atlas) | Pre-validate sample counts, relax QC thresholds |
| Wrong strandedness column in STAR counts | Medium | Critical (wrong results) | Auto-detect or default to unstranded, validate against known expression |
| Batch effects across studies | High | Medium (noisy data) | Document limitation, optional ComBat-seq post-processing |
| STAR OOM on large files | Low | Low (retry on bigger instance) | Set memory limits, use `--outSAMtype None` |
| SRA metadata false positives (non-human) | High | Low (caught by QC filter) | Low mapping rate → auto-filtered |
| Pipeline state loss (orchestrator crash) | Medium | High (lost progress) | Use Nextflow resume or Step Functions (durable state) |
| EFS throughput saturation | Low | Medium (slow index loading) | Provision throughput, or fall back to S3 per-job download |
| Cost overrun | Medium | Medium | Set AWS Budgets alerts, Batch max vCPU limits |

### Weakest Points in This Plan

1. **Sample curation is hand-waved**. The plan assumes a curated manifest of ~7,250 SRA accessions exists. In reality, building this manifest — querying SRA, filtering by tissue type, verifying metadata quality — is a multi-week effort that requires domain expertise. This is the single largest unaddressed risk.

2. **Strandedness handling is fragile**. The plan defaults to unstranded counts but the SRA samples come from hundreds of different library preparation protocols. A one-size-fits-all approach will introduce systematic errors for reverse-stranded libraries. A proper solution would infer strandedness per sample from the STAR output (compare columns 2, 3, 4 of ReadsPerGene.out.tab) and select the appropriate column automatically.

3. **No adapter trimming or QC**. The plan skips FastQC and adapter trimming (Trimmomatic/fastp). STAR can soft-clip adapters, but heavily contaminated reads will reduce mapping rates. For a production atlas, adding a fastp step before alignment (5 min per sample) would improve data quality at minimal cost.

4. **DESeq2 normalization across heterogeneous studies**. Size factor normalization assumes samples are comparable. Mixing samples from different studies with different sequencing depths (10M to 200M reads), different library prep methods, and different RNA extraction protocols will produce noisy size factors. The plan would benefit from a more robust normalization approach (e.g., TPM for cross-sample comparison, or TMM normalization via edgeR).

5. **No provenance tracking**. The plan doesn't describe how to track which SRA accession mapped to which output row in the final matrix, or how to reproduce the results. A metadata table linking SRR_ID → tissue → QC status → inclusion in final matrix is essential.

---

## 12. Recommended Implementation Order

1. **Week 1**: Sample curation — build and validate the SRA manifest for all 20 tissues
2. **Week 2**: Infrastructure setup — Docker images, Batch compute environments, S3 bucket, EFS/VPC configuration, Nextflow pipeline code
3. **Week 3**: Phase 1 + Phase 2 testing — single-sample and 10-sample integration tests
4. **Week 4**: Phase 3 testing — 150-sample scale test, cost validation
5. **Weeks 5-6**: Full production run — all 7,250 samples, DESeq2 normalization
6. **Week 7**: Validation — compare against GTEx, generate QC reports, document results

**Total calendar time: ~7 weeks**
**Total active engineering: ~3-4 weeks (Weeks 1, 3, 5 overlap with pipeline execution)**

---

## 13. Appendix: Container Definitions

### Download+Align Container (Merged Job)

```dockerfile
FROM ubuntu:22.04

RUN apt-get update && apt-get install -y \
    wget curl pigz awscli \
    && rm -rf /var/lib/apt/lists/*

# Install SRA Toolkit
RUN wget -q https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.7/sratoolkit.3.0.7-ubuntu64.tar.gz \
    && tar -xzf sratoolkit.3.0.7-ubuntu64.tar.gz \
    && cp -r sratoolkit.3.0.7-ubuntu64/bin/* /usr/local/bin/

# Install STAR
RUN wget -q https://github.com/alexdobin/STAR/releases/download/2.7.11b/STAR_2.7.11b.zip \
    && unzip STAR_2.7.11b.zip \
    && cp STAR_2.7.11b/Linux_x86_64_static/STAR /usr/local/bin/

COPY run_sample.sh /usr/local/bin/
ENTRYPOINT ["run_sample.sh"]
```

### Normalization Container

```dockerfile
FROM bioconductor/bioconductor_docker:RELEASE_3_18

RUN R -e 'BiocManager::install(c("DESeq2"), ask=FALSE)'

COPY normalize.R /usr/local/bin/
ENTRYPOINT ["Rscript", "/usr/local/bin/normalize.R"]
```

---

## 14. Appendix: Monitoring and Observability

- **AWS Batch dashboard**: Monitor job queue depth, running/failed/succeeded counts
- **CloudWatch Logs**: All container stdout/stderr → CloudWatch log groups
- **Custom CloudWatch metrics**: Publish per-tissue completion percentage, average mapping rate, QC pass rate
- **Cost tracking**: AWS Budgets alert at $1,000, $2,000, $3,500 thresholds
- **Completion tracking**: DynamoDB table or S3 manifest file tracking per-sample status (queued → downloading → aligning → completed → failed)

---

## 15. Appendix: Alternative Architectures Considered

| Alternative | Pros | Cons | Verdict |
|-------------|------|------|---------|
| AWS ParallelCluster (HPC) | Familiar SLURM interface, direct port from existing scripts | Over-provisioned (fixed cluster), complex setup, no Spot integration | Rejected |
| AWS HealthOmics | Managed service for genomics workflows | Opaque pricing, limited customization, vendor lock-in | Rejected for this use case |
| Kubernetes (EKS) | Flexible, portable | Massive ops overhead for a one-shot pipeline | Rejected |
| Lambda + Step Functions | Serverless, no idle cost | Lambda 15-min timeout and 10 GB memory limit incompatible with STAR's 32+ GB RAM requirement | Impossible |
| Single large EC2 instance | Simplest possible approach | A single r6i.16xlarge (512 GB RAM) could run 8 concurrent STAR jobs. 7,250 samples ÷ 8 concurrent × 45 min = ~380 hours = ~16 days. Cost: $6,450 On-Demand. Viable but slow and expensive. | Last resort |
