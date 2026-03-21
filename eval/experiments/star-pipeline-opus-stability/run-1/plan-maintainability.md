# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### 1. Architecture Overview

The pipeline migrates a SLURM-based HPC workflow to AWS, processing ~7,250 RNA-seq samples from NCBI SRA across 20 human tissue types. The architecture uses AWS Batch for compute orchestration, S3 for data storage, and Step Functions for workflow coordination.

**Three pipeline stages:**
1. **Download & Convert** — `prefetch` + `fasterq-dump` (SRA → FASTQ)
2. **Alignment & Counting** — STAR aligner with `--quantMode GeneCounts`
3. **Normalization** — DESeq2 in R (per tissue type)

```
┌─────────────┐     ┌──────────────┐     ┌──────────────┐     ┌──────────────┐
│  SRA Sample  │────▶│  Download &  │────▶│  STAR Align  │────▶│   DESeq2     │
│    List      │     │   Convert    │     │  & Count     │     │  Normalize   │
└─────────────┘     └──────────────┘     └──────────────┘     └──────────────┘
  (per tissue)        (per sample)        (per sample)         (per tissue)
                      AWS Batch           AWS Batch            AWS Batch
                      4 vCPU, 16 GB       12 vCPU, 64 GB       8 vCPU, 32 GB
```

---

### 2. Pipeline Orchestration

#### 2.1 Workflow Engine: AWS Step Functions

Use AWS Step Functions to orchestrate the three stages with a state machine per tissue type. This decouples scheduling from compute and provides built-in retry, error handling, and visualization.

**State machine structure (per tissue):**

```
StartState
  → Map(samples) → DownloadAndConvert (AWS Batch job)
    → Map(samples) → STARAlign (AWS Batch job)
      → QualityFilter (Lambda — filter by mapping rate)
        → DESeq2Normalize (AWS Batch job — one per tissue)
          → EndState
```

- **Per-sample parallelism**: Step Functions Map state fans out up to 400 samples per tissue concurrently. AWS Batch handles queuing and scheduling.
- **Inter-stage dependencies**: Each sample's alignment job waits for its download job. DESeq2 waits until all alignment jobs for a tissue complete and quality filtering is done.
- **Tissue-level parallelism**: All 20 tissue state machines can execute concurrently, giving theoretical max parallelism of ~8,000 samples (20 tissues × 400 samples).

#### 2.2 AWS Batch Configuration

Three job definitions, one per stage:

| Job Definition | vCPUs | Memory | Storage | Timeout | Container Image |
|---|---|---|---|---|---|
| `download-convert` | 4 | 16 GB | 200 GB EBS gp3 | 2 hours | Custom: SRA Toolkit 3.x |
| `star-align` | 12 | 64 GB | 300 GB EBS gp3 | 2 hours | Custom: STAR 2.7.11b |
| `deseq2-normalize` | 8 | 32 GB | 50 GB EBS gp3 | 1 hour | Custom: R 4.3 + DESeq2 |

**Compute environments:**
- **Download queue**: Spot instances, `c6i.xlarge` (4 vCPU, 8 GB) or `m6i.xlarge` (4 vCPU, 16 GB). Downloads are network-bound and restartable, ideal for Spot.
- **Alignment queue**: Spot instances, `r6i.4xlarge` (16 vCPU, 128 GB). STAR requires ~32 GB RAM for the genome index plus working memory. Using `r6i.4xlarge` provides headroom. Spot is acceptable because failed jobs can be retried from FASTQ.
- **Normalization queue**: On-Demand instances, `r6i.2xlarge` (8 vCPU, 64 GB). Runs once per tissue; On-Demand avoids interruption on this short, critical step.

**Max vCPU limits**: Set AWS Batch compute environment max vCPUs to ~2,000 to control costs and avoid account limits. This allows ~160 concurrent STAR alignment jobs.

---

### 3. Container Design

#### 3.1 Container Images (ECR)

Three separate Docker images, one per stage. This keeps images small, reduces build times, and allows independent versioning.

**`sra-download` image:**
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget pigz
RUN wget -O sratoolkit.tar.gz https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.7/sratoolkit.3.0.7-ubuntu64.tar.gz \
    && tar -xzf sratoolkit.tar.gz && mv sratoolkit.3.0.7-ubuntu64 /opt/sratoolkit
ENV PATH="/opt/sratoolkit/bin:$PATH"
COPY scripts/download_and_convert.sh /opt/scripts/
ENTRYPOINT ["/opt/scripts/download_and_convert.sh"]
```

**`star-align` image:**
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget build-essential
RUN wget -O STAR.tar.gz https://github.com/alexdobin/STAR/archive/2.7.11b.tar.gz \
    && tar -xzf STAR.tar.gz && cd STAR-2.7.11b/source && make STAR \
    && mv STAR /usr/local/bin/
COPY scripts/star_align.sh /opt/scripts/
ENTRYPOINT ["/opt/scripts/star_align.sh"]
```

**`deseq2-normalize` image:**
```dockerfile
FROM rocker/r-ver:4.3.2
RUN R -e "BiocManager::install(c('DESeq2'), ask=FALSE)"
COPY scripts/normalize_counts.R /opt/scripts/
ENTRYPOINT ["Rscript", "/opt/scripts/normalize_counts.R"]
```

#### 3.2 Design Rationale

Each container accepts all configuration via environment variables and command-line arguments:
- `SRA_ACCESSION` — sample accession ID
- `S3_BUCKET` — output bucket
- `S3_PREFIX` — output prefix (tissue/sample)
- `STAR_INDEX_S3` — S3 URI of genome index archive
- `THREADS` — thread count

This makes containers reusable across different datasets and testable locally.

---

### 4. Data Flow and Storage

#### 4.1 S3 Bucket Layout

```
s3://transcriptomics-atlas-pipeline/
├── reference/
│   ├── star-index/                    # Pre-built STAR genome index (~27 GB)
│   │   └── star_index_grch38.tar.gz
│   └── gtf/
│       └── Homo_sapiens.GRCh38.110.gtf
├── manifests/
│   ├── adipose_tissue.txt             # Sample accession lists per tissue
│   ├── breast_cells.txt
│   └── ...
├── fastq/
│   └── {tissue}/{SRR_ID}/
│       ├── {SRR_ID}_1.fastq.gz
│       └── {SRR_ID}_2.fastq.gz
├── star-output/
│   └── {tissue}/{SRR_ID}/
│       ├── ReadsPerGene.out.tab
│       ├── Log.final.out
│       └── Aligned.sortedByCoord.out.bam  # Optional, large
├── counts/
│   └── {tissue}/
│       └── merged_counts.tsv
├── results/
│   └── {tissue}/
│       └── normalized_counts.tsv
└── logs/
    └── {tissue}/{SRR_ID}/
        ├── download.log
        ├── alignment.log
        └── qc_metrics.json
```

#### 4.2 Data Flow Per Sample

```
NCBI SRA (us-east-1)
    │  prefetch → fasterq-dump → pigz
    ▼
Local EBS (container) ─── upload ──▶ s3://…/fastq/{tissue}/{SRR_ID}/
    │                                    │
    │  (cleanup local SRA + FASTQ)       │ download
    │                                    ▼
    │                              Local EBS (STAR container)
    │                                    │  STAR --quantMode GeneCounts
    │                                    ▼
    │                              s3://…/star-output/{tissue}/{SRR_ID}/
    │                                    │
    │                                    │  (DESeq2 aggregates all samples)
    │                                    ▼
    │                              s3://…/results/{tissue}/normalized_counts.tsv
```

#### 4.3 Temporary Storage Lifecycle

- **Download stage**: SRA file is deleted immediately after FASTQ conversion succeeds. FASTQ files are compressed with `pigz` and uploaded to S3, then local copies are deleted.
- **Alignment stage**: FASTQ files are downloaded from S3, STAR runs, `ReadsPerGene.out.tab` and `Log.final.out` are uploaded to S3. BAM files are not uploaded by default (they are large and not needed for the atlas). Local files are deleted.
- **S3 lifecycle policy**: FASTQ files in `s3://…/fastq/` are set with an S3 lifecycle policy to transition to Glacier after 30 days and delete after 90 days. They can be regenerated from SRA if needed.

#### 4.4 Storage Estimates

| Data type | Per sample | Total (~7,250) | Retained |
|---|---|---|---|
| Compressed SRA | ~2.3 GB | ~17 TB | No (deleted) |
| Compressed FASTQ (paired) | ~5 GB | ~36 TB | Temporary (90 days) |
| STAR ReadsPerGene.out.tab | ~2 MB | ~14 GB | Yes |
| STAR Log.final.out | ~5 KB | ~36 MB | Yes |
| Normalized count matrices | ~10 MB/tissue | ~200 MB | Yes |
| **Peak S3 usage** | | **~36 TB** | |
| **Final S3 usage** | | **~15 GB** | |

---

### 5. STAR Genome Index Distribution

The STAR genome index for GRCh38 is approximately 27 GB uncompressed. This is the single largest shared dependency and a critical bottleneck.

#### 5.1 Strategy: Pre-built Index on S3 + Local Caching

1. **Build index once** as a standalone AWS Batch job:
   ```bash
   STAR --runMode genomeGenerate \
        --runThreadN 12 \
        --genomeDir /tmp/star_index \
        --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
        --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
        --limitGenomeGenerateRAM 168632691637
   ```
   Run on an `r6i.4xlarge` (128 GB RAM). Takes ~1-2 hours. Upload the result as a tarball to `s3://…/reference/star-index/star_index_grch38.tar.gz`.

2. **Each STAR alignment job** downloads and extracts the index to local NVMe/EBS at job start:
   ```bash
   aws s3 cp s3://…/reference/star-index/star_index_grch38.tar.gz /tmp/
   tar -xzf /tmp/star_index_grch38.tar.gz -C /tmp/star_index/
   ```

3. **Optimization — shared genome loading**: STAR supports `--genomeLoad LoadAndKeep` to load the genome into shared memory. However, AWS Batch jobs are isolated containers, so this is not directly usable. Instead, when running multiple samples on the same instance (see Section 5.2), a wrapper script can process multiple samples sequentially on the same node, loading the index once.

#### 5.2 Optimization: Multi-Sample Batching Per Instance

To amortize the ~5-minute index download + extraction cost, batch multiple samples onto a single large instance:

- Launch `r6i.4xlarge` instances via AWS Batch with multi-node parallelism or use a custom AMI with an EBS volume pre-loaded with the STAR index.
- Each instance processes 5–10 samples sequentially (or 2 concurrently with `--runThreadN 6` each).
- **Trade-off**: Increased complexity vs. reduced index transfer overhead. For the full dataset (~7,250 samples), this saves ~600 instance-hours of index download time.

#### 5.3 Alternative: Custom AMI with Pre-loaded Index

Create an AMI that has the STAR index pre-loaded on an attached EBS snapshot. AWS Batch launches instances from this AMI, eliminating download time entirely.

- **Pros**: Zero index transfer time, simple.
- **Cons**: AMI must be rebuilt if index changes; ties compute to a specific region.
- **Recommendation**: Use this approach for production runs. The index changes infrequently (only with new genome assemblies).

---

### 6. Script Implementations

#### 6.1 Download and Convert Script

```bash
#!/bin/bash
set -euo pipefail

SRR_ID="$1"
TISSUE="$2"
S3_BUCKET="$3"
WORKDIR="/tmp/sra_work/${SRR_ID}"

mkdir -p "${WORKDIR}"
cd "${WORKDIR}"

echo "[$(date)] Starting download for ${SRR_ID}" | tee download.log

# Download SRA file
prefetch "${SRR_ID}" --max-size 35G -O . 2>&1 | tee -a download.log
if [ $? -ne 0 ]; then
    echo "[$(date)] ERROR: prefetch failed for ${SRR_ID}" | tee -a download.log
    aws s3 cp download.log "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/download.log"
    exit 1
fi

# Convert to FASTQ (paired-end)
fasterq-dump "${SRR_ID}" --split-files --threads 4 2>&1 | tee -a download.log
if [ $? -ne 0 ]; then
    echo "[$(date)] ERROR: fasterq-dump failed for ${SRR_ID}" | tee -a download.log
    aws s3 cp download.log "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/download.log"
    exit 1
fi

# Compress FASTQ with pigz
pigz -p 4 "${SRR_ID}_1.fastq" "${SRR_ID}_2.fastq"

# Validate paired-end files exist
if [[ ! -f "${SRR_ID}_1.fastq.gz" ]] || [[ ! -f "${SRR_ID}_2.fastq.gz" ]]; then
    echo "[$(date)] ERROR: Expected paired-end files not found for ${SRR_ID}" | tee -a download.log
    aws s3 cp download.log "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/download.log"
    exit 1
fi

# Upload to S3
aws s3 cp "${SRR_ID}_1.fastq.gz" "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/"
aws s3 cp "${SRR_ID}_2.fastq.gz" "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/"
aws s3 cp download.log "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/download.log"

# Cleanup
rm -rf "${WORKDIR}"
echo "[$(date)] Download complete for ${SRR_ID}"
```

#### 6.2 STAR Alignment Script

```bash
#!/bin/bash
set -euo pipefail

SRR_ID="$1"
TISSUE="$2"
S3_BUCKET="$3"
STAR_INDEX_S3="$4"
THREADS="${5:-12}"
WORKDIR="/tmp/star_work/${SRR_ID}"
INDEX_DIR="/tmp/star_index"

mkdir -p "${WORKDIR}" "${INDEX_DIR}"
cd "${WORKDIR}"

echo "[$(date)] Starting alignment for ${SRR_ID}" | tee alignment.log

# Download STAR index (if not already present from previous run on same instance)
if [ ! -f "${INDEX_DIR}/SA" ]; then
    echo "[$(date)] Downloading STAR index..." | tee -a alignment.log
    aws s3 cp "${STAR_INDEX_S3}" /tmp/star_index.tar.gz
    tar -xzf /tmp/star_index.tar.gz -C "${INDEX_DIR}"
    rm /tmp/star_index.tar.gz
fi

# Download FASTQ files
aws s3 cp "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz" .
aws s3 cp "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_2.fastq.gz" .

# Run STAR alignment
STAR --runThreadN "${THREADS}" \
     --genomeDir "${INDEX_DIR}" \
     --readFilesIn "${SRR_ID}_1.fastq.gz" "${SRR_ID}_2.fastq.gz" \
     --readFilesCommand zcat \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix "STAR_${SRR_ID}_" \
     --outBAMsortingThreadN 4 \
     2>&1 | tee -a alignment.log

# Check alignment success
if [ ! -f "STAR_${SRR_ID}_ReadsPerGene.out.tab" ]; then
    echo "[$(date)] ERROR: STAR did not produce gene counts for ${SRR_ID}" | tee -a alignment.log
    aws s3 cp alignment.log "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/alignment.log"
    exit 1
fi

# Extract mapping rate from Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" "STAR_${SRR_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')
echo "[$(date)] Mapping rate: ${MAPPING_RATE}%" | tee -a alignment.log

# Write QC metrics as JSON
cat > qc_metrics.json <<QCEOF
{
    "srr_id": "${SRR_ID}",
    "tissue": "${TISSUE}",
    "mapping_rate": ${MAPPING_RATE},
    "pass_qc": $(echo "${MAPPING_RATE} > 50" | bc -l)
}
QCEOF

# Upload results to S3
aws s3 cp "STAR_${SRR_ID}_ReadsPerGene.out.tab" "s3://${S3_BUCKET}/star-output/${TISSUE}/${SRR_ID}/ReadsPerGene.out.tab"
aws s3 cp "STAR_${SRR_ID}_Log.final.out" "s3://${S3_BUCKET}/star-output/${TISSUE}/${SRR_ID}/Log.final.out"
aws s3 cp qc_metrics.json "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/qc_metrics.json"
aws s3 cp alignment.log "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/alignment.log"
# BAM files intentionally NOT uploaded to save storage

# Cleanup
rm -rf "${WORKDIR}"
echo "[$(date)] Alignment complete for ${SRR_ID}"
```

#### 6.3 DESeq2 Normalization Script

```r
#!/usr/bin/env Rscript
# normalize_counts.R — Aggregate STAR gene counts and normalize with DESeq2

library(DESeq2)
library(dplyr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]      # local dir with downloaded ReadsPerGene.out.tab files
output_file <- args[3]     # output path for normalized counts TSV
metadata_file <- args[4]   # TSV with columns: sample_id, tissue, pass_qc

# Read metadata and filter to passing samples
metadata <- read.delim(metadata_file, stringsAsFactors = FALSE)
passing_samples <- metadata %>% filter(pass_qc == 1, tissue == !!tissue)

if (nrow(passing_samples) < 10) {
    stop(paste("Too few passing samples for tissue:", tissue,
               "(", nrow(passing_samples), "samples)"))
}

# Read and merge count files
count_list <- lapply(passing_samples$sample_id, function(sid) {
    f <- file.path(counts_dir, sid, "ReadsPerGene.out.tab")
    tab <- read.delim(f, header = FALSE, skip = 4,
                      col.names = c("gene_id", "unstranded", "sense", "antisense"))
    data.frame(gene_id = tab$gene_id, count = tab$unstranded)
})
names(count_list) <- passing_samples$sample_id

# Build count matrix
gene_ids <- count_list[[1]]$gene_id
count_matrix <- do.call(cbind, lapply(count_list, function(x) x$count))
rownames(count_matrix) <- gene_ids
colnames(count_matrix) <- passing_samples$sample_id

# DESeq2 normalization (size factor estimation only, no differential expression)
col_data <- data.frame(
    row.names = passing_samples$sample_id,
    tissue = rep(tissue, nrow(passing_samples))
)
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = col_data,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(normalized_counts, file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)
cat(paste("[", Sys.time(), "] Normalized counts written for", tissue,
          ":", ncol(normalized_counts), "samples,",
          nrow(normalized_counts), "genes\n"))
```

---

### 7. Error Handling

#### 7.1 Download Failures

| Failure mode | Detection | Response |
|---|---|---|
| Network timeout | `prefetch` non-zero exit | Retry up to 3 times with exponential backoff (Step Functions retry config) |
| SRA file not found | `prefetch` error message | Log and skip sample; mark in manifest |
| `fasterq-dump` crash | Non-zero exit or missing output files | Retry once; if persists, skip sample |
| Single-end data despite paired-end filter | Only `_1.fastq` produced, no `_2.fastq` | Log and skip sample |
| File too large (>30 GB compressed) | Check `prefetch` download size | Skip; already filtered in manifest but double-check |

#### 7.2 Alignment Failures

| Failure mode | Detection | Response |
|---|---|---|
| STAR out of memory | Exit code or OOM in logs | Retry on larger instance (Step Functions catch/retry) |
| Low mapping rate (<50%) | Parse `Log.final.out` | Mark `pass_qc=0` in QC metrics; exclude from DESeq2 |
| Very low mapping rate (<10%) | Parse `Log.final.out` | Flag as likely non-human or contaminated; exclude |
| STAR crash / corrupt input | Non-zero exit, no output | Retry once; if persists, skip sample |
| Spot instance interruption | AWS Batch automatic retry | AWS Batch retries on a new instance (configure `attempts: 3`) |

#### 7.3 Normalization Failures

| Failure mode | Detection | Response |
|---|---|---|
| Too few samples per tissue | Count check in R script | Halt with error; review QC thresholds |
| DESeq2 convergence issues | R error messages | Log and investigate; may need to remove outlier samples |

#### 7.4 Retry Configuration (Step Functions)

```json
{
    "Retry": [
        {
            "ErrorEquals": ["States.TaskFailed"],
            "IntervalSeconds": 60,
            "MaxAttempts": 3,
            "BackoffRate": 2.0
        }
    ],
    "Catch": [
        {
            "ErrorEquals": ["States.ALL"],
            "Next": "LogFailureAndContinue"
        }
    ]
}
```

---

### 8. Quality Filtering

Quality filtering happens at two points:

#### 8.1 Pre-alignment Filtering (Manifest Curation)

Before launching the pipeline, curate sample manifests using NCBI SRA metadata queries:
- Filter for: `organism = "Homo sapiens"`, `platform = "ILLUMINA"`, `library_layout = "PAIRED"`, `source = "TRANSCRIPTOMIC"`
- Size filter: 200 MB – 30 GB compressed
- Over-sample: select ~400 accessions per tissue to account for ~50% loss from QC

This step is a one-time preparation task, not part of the automated pipeline.

#### 8.2 Post-alignment Filtering (Automated)

After STAR alignment completes for all samples in a tissue, a Lambda function (or lightweight Batch job) aggregates QC metrics:

1. Collect all `qc_metrics.json` files from S3 for the tissue.
2. Apply filters:
   - **Mapping rate ≥ 50%** (uniquely mapped reads)
   - **Total reads ≥ 1 million** (from `Log.final.out`)
   - **Gene detection ≥ 10,000 genes** (from `ReadsPerGene.out.tab`, count > 0)
3. Generate a filtered sample list for DESeq2.
4. Target: retain 100–200 samples per tissue after filtering.

If fewer than 100 samples pass, alert for manual review (may need to relax thresholds or add more samples to the manifest).

---

### 9. Cost Estimation

#### 9.1 Compute Costs

**Download & Convert (Stage 1):**
- Instance: `m6i.xlarge` Spot (~$0.06/hr)
- Time per sample: ~20 min average (varies with file size)
- Total: 7,250 × 0.33 hr × $0.06 = **~$144**

**STAR Alignment (Stage 2):**
- Instance: `r6i.4xlarge` Spot (~$0.30/hr)
- Time per sample: ~30 min average (including index download)
- Total: 7,250 × 0.5 hr × $0.30 = **~$1,088**

**DESeq2 Normalization (Stage 3):**
- Instance: `r6i.2xlarge` On-Demand (~$0.504/hr)
- Time per tissue: ~15 min
- Total: 20 × 0.25 hr × $0.504 = **~$3**

**Total compute: ~$1,235**

#### 9.2 Storage Costs

| Item | Size | Duration | Cost |
|---|---|---|---|
| FASTQ intermediate (S3 Standard) | ~36 TB peak | ~2 weeks | ~$830/month × 0.5 = **~$415** |
| STAR output (counts + logs) | ~15 GB | Permanent | **~$0.35/month** |
| Normalized results | ~200 MB | Permanent | Negligible |
| STAR genome index | ~27 GB | Permanent | **~$0.62/month** |

#### 9.3 Data Transfer Costs

- SRA data is hosted in us-east-1; running the pipeline in us-east-1 means **no cross-region transfer costs** for downloads.
- S3 to EC2 in the same region: **free**.
- Total data transfer: **~$0**

#### 9.4 Other Costs

- Step Functions: 7,250 × 3 transitions × $0.000025 = **~$0.54**
- Lambda (QC filtering): Negligible
- CloudWatch Logs: ~$5

#### 9.5 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (Spot + On-Demand) | ~$1,235 |
| Storage (S3, transient) | ~$415 |
| Storage (S3, permanent) | <$1/month |
| Data transfer | $0 |
| Orchestration + Logging | ~$6 |
| **Total** | **~$1,656** |

**Note**: These estimates assume Spot pricing holds and there are no unusual retries. A 30% contingency buffer ($500) is prudent, bringing the budget to **~$2,150**.

---

### 10. Testing Approach

#### 10.1 Unit Testing (Single Sample)

1. Select one known-good SRA accession (e.g., `SRR13696760` from the original scripts).
2. Run each stage independently, validating:
   - Download produces two gzipped FASTQ files
   - STAR produces `ReadsPerGene.out.tab` with expected number of genes
   - DESeq2 runs on a single-sample count file (test with ≥2 samples)
3. Verify S3 upload paths and log file contents.
4. Run locally with Docker before deploying to AWS Batch.

#### 10.2 Integration Testing (Single Tissue, Small Scale)

1. Select one tissue type (e.g., "retina" — likely fewer available samples).
2. Run with 10 samples end-to-end through all three stages.
3. Validate:
   - Step Functions state machine completes successfully
   - QC filtering correctly excludes low-quality samples
   - DESeq2 produces a normalized count matrix
   - All logs are present in S3
4. Verify error handling by intentionally including one bad accession.

#### 10.3 Scale Testing (Multiple Tissues)

1. Run 3 tissue types with 50 samples each (~150 total).
2. Validate:
   - Concurrent execution across tissues
   - AWS Batch queue behavior under load
   - Spot instance interruption recovery
   - Total runtime and cost align with estimates
3. Check for resource contention (S3 throttling, Batch scheduling delays).

#### 10.4 Acceptance Criteria

- ≥ 90% of samples in the manifest complete processing (download + alignment)
- ≥ 50% of processed samples pass QC (mapping rate ≥ 50%)
- Each tissue produces a normalized count matrix with 100–200 samples
- Per-sample cost < $0.30
- End-to-end runtime for full dataset < 1 week (with ~160 concurrent alignment jobs)

---

### 11. Maintainability Assessment

#### 11.1 Modularity

**Strengths:**
- The three-stage design with S3 as the interface between stages creates clean boundaries. Each stage reads from and writes to well-defined S3 paths, and the stages can be developed, tested, and deployed independently.
- Separate container images per stage allow independent versioning of tools (SRA Toolkit, STAR, R/DESeq2).
- Step Functions state machine is declarative and separate from the compute logic in containers.

**Weaknesses / Risks:**
- **S3 path convention is an implicit contract.** The path structure `s3://…/{stage}/{tissue}/{SRR_ID}/` is not enforced by a schema — it's duplicated across shell scripts and the Step Functions definition. A change to the path layout requires coordinated updates across multiple scripts and the state machine.
  - *Mitigation*: Define S3 path patterns as environment variables in a single configuration file (e.g., a YAML manifest) that is injected into all containers and the state machine definition. This creates a single source of truth.

- **QC metrics JSON schema is implicit.** The `qc_metrics.json` file format is defined in the alignment script and consumed by the quality filter Lambda. No schema validation exists.
  - *Mitigation*: Define a JSON Schema for QC metrics and validate in both producer and consumer.

#### 11.2 Reusability

**Strengths:**
- Container images are parameterized via environment variables, making them reusable for different organisms, genome assemblies, or sample sets.
- The pipeline design is organism-agnostic — changing the STAR index and GTF file would adapt it for mouse or other species.

**Weaknesses / Risks:**
- **Hardcoded quality thresholds.** The 50% mapping rate and 10,000-gene detection thresholds are embedded in the alignment script and QC filter. Different projects may need different thresholds.
  - *Mitigation*: Externalize thresholds as parameters in the Step Functions input or a configuration file.

- **DESeq2 normalization assumes `design = ~ 1`.** This is correct for atlas-building (no differential expression), but reusing the script for DE analysis requires modification.
  - *Mitigation*: Accept the design formula as a parameter, but document that `~ 1` is the intended use for the atlas.

#### 11.3 Analyzability

**Strengths:**
- Comprehensive logging at each stage (download.log, alignment.log, qc_metrics.json) makes debugging straightforward.
- Step Functions provides visual execution history, making it easy to identify which samples failed and at which stage.
- QC metrics in structured JSON enable aggregation and dashboarding.

**Weaknesses / Risks:**
- **No centralized metrics dashboard.** Logs are distributed across S3 paths. Aggregating them requires a separate script.
  - *Mitigation*: Add a post-pipeline summary step that aggregates all `qc_metrics.json` files into a single TSV and computes per-tissue statistics. Optionally, push metrics to CloudWatch for dashboarding.

#### 11.4 Testability

**Strengths:**
- Each stage can be tested independently via Docker locally.
- The tiered testing approach (unit → integration → scale) allows incremental validation.
- S3-based interfaces make it easy to inject test data.

**Weaknesses / Risks:**
- **No automated regression tests.** If a tool version changes (e.g., STAR 2.7.11b → 2.8.x), there is no automated way to verify that output is consistent.
  - *Mitigation*: Maintain a small "golden dataset" (5 samples with known expected gene counts). Run this dataset after any tool version upgrade and compare outputs against the reference.

#### 11.5 Tightly Coupled Components

1. **STAR script ↔ QC filter ↔ DESeq2 script**: Coupled through the `ReadsPerGene.out.tab` file format (STAR output format) and the `qc_metrics.json` schema. A STAR version change that modifies the output format would break downstream stages.
   - *Risk*: Medium. STAR's output format is stable.
   - *Mitigation*: Pin STAR version in the Docker image. Add a validation step that checks `ReadsPerGene.out.tab` has the expected number of columns and header lines.

2. **Step Functions state machine ↔ AWS Batch job definitions**: The state machine references job definition names and passes parameters. Changes to job definition parameters require synchronized state machine updates.
   - *Risk*: Low if using Infrastructure as Code (e.g., CDK or Terraform) where both are defined together.
   - *Mitigation*: Use AWS CDK or Terraform to define the state machine and Batch job definitions in the same codebase.

3. **Sample manifest format ↔ all stages**: The manifest file (list of SRA accessions per tissue) is the entry point for the pipeline. Its format (one accession per line, grouped by tissue) must be consistent.
   - *Risk*: Low. Simple format.

#### 11.6 Decisions That Would Be Expensive to Change

1. **Choice of S3 as the inter-stage data store.** All scripts, the state machine, and IAM policies are built around S3. Switching to EFS or FSx would require rewriting data transfer logic in all containers.
   - *Assessment*: S3 is the right choice. Unlikely to need changing.

2. **Choice of AWS Batch over ECS/EKS/Lambda.** Job definitions, compute environments, and the Step Functions integration are all Batch-specific.
   - *Assessment*: AWS Batch is well-suited for this workload (long-running, heterogeneous resource requirements). Low risk of needing to change.

3. **Choice of STAR over alternative aligners (HISAT2, Salmon).** The entire alignment stage, index generation, QC metrics parsing, and output format handling are STAR-specific.
   - *Assessment*: STAR is the standard for this use case. The existing scripts already use STAR. The Salmon scripts in the repo suggest this was considered; keeping the alignment stage as a replaceable module (separate container, parameterized inputs) mitigates this risk.

4. **Region lock to us-east-1.** SRA data is hosted in us-east-1; custom AMIs and EBS snapshots are region-specific.
   - *Assessment*: Running in us-east-1 is the only sensible choice for this dataset due to data transfer costs. Not a concern.

---

### 12. Infrastructure as Code

Define all AWS resources using AWS CDK (TypeScript) or Terraform:

```
infrastructure/
├── lib/
│   ├── batch-stack.ts          # Job definitions, compute environments, queues
│   ├── step-functions-stack.ts # State machine definition
│   ├── storage-stack.ts        # S3 buckets, lifecycle policies
│   ├── networking-stack.ts     # VPC, subnets, security groups
│   └── iam-stack.ts            # IAM roles for Batch, Step Functions, Lambda
├── containers/
│   ├── sra-download/
│   │   ├── Dockerfile
│   │   └── scripts/download_and_convert.sh
│   ├── star-align/
│   │   ├── Dockerfile
│   │   └── scripts/star_align.sh
│   └── deseq2-normalize/
│       ├── Dockerfile
│       └── scripts/normalize_counts.R
├── manifests/
│   ├── adipose_tissue.txt
│   └── ...
└── tests/
    ├── golden-dataset/          # 5 samples with expected outputs
    └── validate_outputs.sh
```

This ensures all infrastructure is version-controlled, reviewable, and reproducible.

---

### 13. Operational Runbook

#### 13.1 Launching the Full Pipeline

```bash
# 1. Build and push container images
for stage in sra-download star-align deseq2-normalize; do
    docker build -t ${ACCOUNT_ID}.dkr.ecr.us-east-1.amazonaws.com/${stage}:latest containers/${stage}/
    docker push ${ACCOUNT_ID}.dkr.ecr.us-east-1.amazonaws.com/${stage}:latest
done

# 2. Deploy infrastructure
cd infrastructure && cdk deploy --all

# 3. Upload STAR index (one-time)
aws s3 cp star_index_grch38.tar.gz s3://transcriptomics-atlas-pipeline/reference/star-index/

# 4. Upload sample manifests
aws s3 sync manifests/ s3://transcriptomics-atlas-pipeline/manifests/

# 5. Start pipeline for all tissues
for tissue_file in manifests/*.txt; do
    tissue=$(basename "$tissue_file" .txt)
    aws stepfunctions start-execution \
        --state-machine-arn arn:aws:states:us-east-1:${ACCOUNT_ID}:stateMachine:rna-seq-pipeline \
        --input "{\"tissue\": \"${tissue}\", \"manifest_s3\": \"s3://transcriptomics-atlas-pipeline/manifests/${tissue}.txt\"}"
done
```

#### 13.2 Monitoring

- **Step Functions console**: Visual execution status per tissue, per sample
- **AWS Batch dashboard**: Queue depth, running/pending jobs, instance utilization
- **CloudWatch**: Custom metrics for mapping rates, failure counts
- **Post-run summary**: Aggregate QC metrics script produces a per-tissue summary table

#### 13.3 Cost Controls

- Set AWS Batch max vCPUs to limit concurrent spend
- Use AWS Budgets alert at $1,500 and $2,000
- Tag all resources with `project=transcriptomics-atlas` for cost allocation
- Review Spot pricing before launching; consider Spot Fleet with multiple instance types for availability
