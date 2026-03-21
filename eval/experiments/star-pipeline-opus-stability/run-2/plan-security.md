# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### Executive Summary

This plan describes a scalable AWS Batch pipeline to uniformly process ~7,250 RNA-seq samples from the NCBI SRA across 20 human tissue types into normalized gene expression matrices. The pipeline uses three stages (download/convert, STAR alignment, DESeq2 normalization) orchestrated via AWS Step Functions, with all compute running in containers on AWS Batch. Estimated cost: ~$4,500–$7,000 for the full run.

---

## 1. Architecture Overview

```
┌─────────────┐     ┌──────────────┐     ┌──────────────┐     ┌────────────┐
│  Step        │────▶│  AWS Batch   │────▶│  AWS Batch   │────▶│ AWS Batch  │
│  Functions   │     │  Stage 1:    │     │  Stage 2:    │     │ Stage 3:   │
│  Orchestrator│     │  SRA Download│     │  STAR Align  │     │ DESeq2     │
└─────────────┘     └──────┬───────┘     └──────┬───────┘     └─────┬──────┘
                           │                     │                    │
                           ▼                     ▼                    ▼
                    ┌──────────────┐     ┌──────────────┐     ┌────────────┐
                    │   S3 Bucket  │     │   S3 Bucket  │     │  S3 Bucket │
                    │  /fastq/     │     │  /counts/    │     │  /atlas/   │
                    └──────────────┘     └──────────────┘     └────────────┘
```

**Core AWS services:**
- **AWS Batch** — managed compute for all three stages (container-based, auto-scaling)
- **AWS Step Functions** — orchestrate per-sample workflows and tissue-level fan-out/fan-in
- **Amazon S3** — persistent storage for intermediates and outputs
- **Amazon ECR** — container image registry for pipeline Docker images
- **Amazon DynamoDB** — sample tracking, status, and QC metadata
- **Amazon CloudWatch** — logging, metrics, alarms

---

## 2. Pipeline Orchestration

### 2.1 Step Functions State Machine

A top-level Step Functions workflow manages the entire atlas build:

1. **Fan-out by tissue** — A `Map` state iterates over the 20 tissue types from `tissues_list.txt`.
2. **Fan-out by sample** — For each tissue, a nested `Map` state iterates over the ~400 candidate SRA accessions (up to 7,250 total across all tissues, with concurrency limited to 200 parallel samples).
3. **Per-sample pipeline** — Each sample runs three sequential steps:
   - `DownloadAndConvert` → submit Batch job, wait for completion
   - `AlignWithSTAR` → submit Batch job (depends on download success), wait
   - `RecordCounts` → write QC metrics to DynamoDB, mark sample as complete or failed
4. **Fan-in per tissue** — After all samples for a tissue complete, a `NormalizeTissue` step submits the DESeq2 Batch job using all passing samples' count files.
5. **Final aggregation** — Collect per-tissue matrices, generate summary report.

### 2.2 Job Dependencies and Concurrency

- Stages 1 and 2 are strictly sequential per sample (Stage 2 depends on Stage 1 output).
- Stage 3 (DESeq2) runs once per tissue after all samples in that tissue have finished Stages 1–2.
- Step Functions `Map` state `MaxConcurrency` limits parallel samples to **200** to avoid overwhelming NCBI servers and to stay within AWS Batch scaling limits.
- AWS Batch compute environments use managed auto-scaling with max vCPUs set to **3,200** (approximately 100 r5.4xlarge-equivalent instances).

### 2.3 Sample Manifest

A JSON manifest per tissue is stored in S3, listing SRA accessions with metadata:

```json
{
  "tissue": "liver tissues",
  "samples": [
    {"accession": "SRR13696760", "expected_size_gb": 2.1},
    {"accession": "SRR13696761", "expected_size_gb": 1.8}
  ]
}
```

This manifest is the input to Step Functions and is generated in a pre-pipeline step by querying NCBI SRA metadata via the Entrez API with filters: `Homo sapiens[Organism] AND ILLUMINA[Platform] AND PAIRED[Layout]`, plus tissue-specific keywords.

---

## 3. Resource Management

### 3.1 Compute Environment Sizing

| Stage | Instance Family | vCPUs | Memory | Local Storage | Time/Sample |
|-------|----------------|-------|--------|---------------|-------------|
| Stage 1 (Download) | c5/c5a (2 vCPU) | 2 | 8 GB | 100 GB EBS gp3 | 10–30 min |
| Stage 2 (STAR) | r5/r6i (16 vCPU) | 16 | 64 GB | 200 GB EBS gp3 | 15–45 min |
| Stage 3 (DESeq2) | r5 (8 vCPU) | 8 | 32 GB | 50 GB EBS gp3 | 10–30 min/tissue |

**STAR memory requirements:** The STAR genome index for GRCh38 (toplevel with all contigs) requires ~32 GB RAM. The original SLURM scripts allocate 180 GB, which is excessive. With `--genomeLoad NoSharedMemory` (default), 64 GB per container is sufficient (32 GB index + headroom for sorting and BAM output). Using 16 threads matches the original SLURM `--ntasks-per-node=12` with additional headroom.

### 3.2 AWS Batch Compute Environments

Two separate managed compute environments:

1. **Download CE** — Uses `c5.large` or `c5a.large` Spot instances (2 vCPU, 4 GB). Low memory, network-bound workload ideal for Spot.
2. **Alignment CE** — Uses `r5.4xlarge` or `r6i.4xlarge` Spot instances (16 vCPU, 128 GB). Memory-intensive workload. Spot savings ~60–70% over On-Demand. Fallback to On-Demand via mixed allocation strategy.
3. **Normalization CE** — Uses `r5.2xlarge` Spot instances. Only 20 jobs total (one per tissue), so minimal cost.

**Spot interruption handling:** AWS Batch automatically retries Spot-terminated jobs. Set `attempts: 3` in job definitions. Step Functions catches Batch failures and retries with exponential backoff.

### 3.3 Storage Provisioning

| Storage | Type | Estimated Size | Lifecycle |
|---------|------|---------------|-----------|
| SRA compressed files | S3 (not stored; streamed) | N/A | Not persisted |
| FASTQ files (intermediate) | S3 Standard | ~50 TB (uncompressed, peak) | Deleted after alignment |
| STAR genome index | S3 + EBS snapshot | ~30 GB | Persistent |
| STAR count files | S3 Standard | ~500 MB total | Persistent |
| Normalized matrices | S3 Standard | ~100 MB total | Persistent (final output) |
| Processing logs | S3 Standard-IA | ~2 GB | Persistent |

**Total S3 peak:** ~50 TB. With rolling cleanup of FASTQ files after successful alignment, peak can be reduced to ~5–10 TB at any time by controlling concurrency.

### 3.4 EBS Launch Templates

AWS Batch launch templates configure:
- **Root volume:** 30 GB gp3
- **Data volume:** 200 GB gp3, mounted at `/data`, for local scratch during processing
- Encrypted with AWS-managed KMS key (`aws/ebs`)

---

## 4. Container Images

Three Docker images stored in Amazon ECR:

### 4.1 SRA Download Image
```dockerfile
FROM public.ecr.aws/amazonlinux/amazonlinux:2023
RUN yum install -y aws-cli pigz
# Install SRA Toolkit 3.x
RUN curl -L https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/current/sratoolkit.current-centos_linux64.tar.gz | tar xz
ENV PATH="/sratoolkit/bin:$PATH"
COPY scripts/download_and_convert.sh /opt/
ENTRYPOINT ["/opt/download_and_convert.sh"]
```

### 4.2 STAR Alignment Image
```dockerfile
FROM public.ecr.aws/amazonlinux/amazonlinux:2023
RUN yum install -y aws-cli samtools
# Install STAR 2.7.11b
RUN curl -L https://github.com/alexdobin/STAR/releases/download/2.7.11b/STAR_2.7.11b.tar.gz | tar xz
ENV PATH="/STAR-2.7.11b/bin/Linux_x86_64:$PATH"
COPY scripts/align.sh /opt/
ENTRYPOINT ["/opt/align.sh"]
```

### 4.3 DESeq2 Normalization Image
```dockerfile
FROM rocker/r-ver:4.3
RUN R -e 'BiocManager::install(c("DESeq2", "tximport", "readr", "dplyr"))'
COPY scripts/normalize.R /opt/
ENTRYPOINT ["Rscript", "/opt/normalize.R"]
```

---

## 5. Data Flow and Stage Details

### 5.1 Stage 1: Download and Convert

**Script:** `download_and_convert.sh`

```bash
#!/bin/bash
set -euo pipefail
SRR_ID=$1
TISSUE=$2
WORKDIR=/data/${SRR_ID}
mkdir -p ${WORKDIR}

# Configure SRA Toolkit for cloud access (no local cache)
mkdir -p ~/.ncbi && cat > ~/.ncbi/user-settings.mkfg <<'EOF'
/repository/user/main/public/root = "/data/sra-cache"
/repository/user/cache-disabled = "true"
EOF

# Download SRA file from NCBI cloud storage
prefetch ${SRR_ID} --output-directory ${WORKDIR} --max-size 35G 2>&1 | tee ${WORKDIR}/prefetch.log

# Convert to FASTQ (paired-end)
fasterq-dump ${WORKDIR}/${SRR_ID}/${SRR_ID}.sra \
  --outdir ${WORKDIR} \
  --split-files \
  --threads 2 \
  --temp /data/tmp 2>&1 | tee ${WORKDIR}/fasterq.log

# Compress FASTQs for S3 upload
pigz -p 2 ${WORKDIR}/${SRR_ID}_1.fastq ${WORKDIR}/${SRR_ID}_2.fastq

# Upload to S3
aws s3 cp ${WORKDIR}/${SRR_ID}_1.fastq.gz s3://${BUCKET}/fastq/${TISSUE}/${SRR_ID}_1.fastq.gz
aws s3 cp ${WORKDIR}/${SRR_ID}_2.fastq.gz s3://${BUCKET}/fastq/${TISSUE}/${SRR_ID}_2.fastq.gz

# Upload log
aws s3 cp ${WORKDIR}/prefetch.log s3://${BUCKET}/logs/${TISSUE}/${SRR_ID}/prefetch.log
aws s3 cp ${WORKDIR}/fasterq.log s3://${BUCKET}/logs/${TISSUE}/${SRR_ID}/fasterq.log

# Cleanup local
rm -rf ${WORKDIR}
```

**Key difference from original SLURM scripts:** The original `sra.slurm` uses `fastq-dump --split-files` which is single-threaded and slow. This plan uses `fasterq-dump` (multi-threaded replacement) plus `pigz` for parallel gzip compression.

### 5.2 Stage 2: STAR Alignment

**Script:** `align.sh`

```bash
#!/bin/bash
set -euo pipefail
SRR_ID=$1
TISSUE=$2
WORKDIR=/data/${SRR_ID}
INDEX_DIR=/data/star_index
mkdir -p ${WORKDIR} ${INDEX_DIR}

# Download STAR index from S3 (or use EBS snapshot)
aws s3 sync s3://${BUCKET}/reference/star_index/ ${INDEX_DIR}/ --only-show-errors

# Download FASTQ files from S3
aws s3 cp s3://${BUCKET}/fastq/${TISSUE}/${SRR_ID}_1.fastq.gz ${WORKDIR}/
aws s3 cp s3://${BUCKET}/fastq/${TISSUE}/${SRR_ID}_2.fastq.gz ${WORKDIR}/

# Run STAR alignment with gene counting
STAR \
  --genomeDir ${INDEX_DIR} \
  --readFilesIn ${WORKDIR}/${SRR_ID}_1.fastq.gz ${WORKDIR}/${SRR_ID}_2.fastq.gz \
  --readFilesCommand zcat \
  --runThreadN 16 \
  --outSAMtype BAM SortedByCoordinate \
  --quantMode GeneCounts \
  --outFileNamePrefix ${WORKDIR}/STAR_${SRR_ID}_ \
  --outTmpDir /data/tmp/STARtmp_${SRR_ID} \
  --limitBAMsortRAM 20000000000 2>&1 | tee ${WORKDIR}/star.log

# Extract mapping rate from STAR Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" ${WORKDIR}/STAR_${SRR_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')

# Upload gene counts
aws s3 cp ${WORKDIR}/STAR_${SRR_ID}_ReadsPerGene.out.tab \
  s3://${BUCKET}/counts/${TISSUE}/${SRR_ID}_ReadsPerGene.out.tab

# Upload alignment log
aws s3 cp ${WORKDIR}/STAR_${SRR_ID}_Log.final.out \
  s3://${BUCKET}/logs/${TISSUE}/${SRR_ID}/STAR_Log.final.out

# Output QC metrics as JSON for Step Functions
echo "{\"accession\":\"${SRR_ID}\",\"mapping_rate\":${MAPPING_RATE},\"status\":\"complete\"}"

# Cleanup local scratch
rm -rf ${WORKDIR} /data/tmp/STARtmp_${SRR_ID}
```

**Key differences from original SLURM `star.slurm`:**
- Added `--quantMode GeneCounts` to produce per-gene read counts (the original script uses solo-mode parameters for single-cell, which is not appropriate for bulk RNA-seq).
- Added `--readFilesCommand zcat` for compressed FASTQ input.
- Uses 16 threads instead of 12.
- No BAM output is retained (we only need gene counts), though sorted BAM is produced temporarily for QC.

### 5.3 Stage 3: DESeq2 Normalization

**Script:** `normalize.R`

```r
library(DESeq2)
library(dplyr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]  # local path with downloaded count files
output_dir <- args[3]

# Read all ReadsPerGene.out.tab files for this tissue
count_files <- list.files(counts_dir, pattern = "_ReadsPerGene.out.tab$", full.names = TRUE)
sample_ids <- gsub("_ReadsPerGene.out.tab", "", basename(count_files))

# Parse STAR gene count files (column 2 = unstranded counts)
count_list <- lapply(count_files, function(f) {
  df <- read.table(f, header = FALSE, sep = "\t", skip = 4)  # skip first 4 summary rows
  setNames(df$V2, df$V1)
})
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- sample_ids

# Create minimal colData
col_data <- data.frame(
  sample = sample_ids,
  tissue = rep(tissue, length(sample_ids)),
  row.names = sample_ids
)

# DESeq2 size-factor normalization (no differential expression)
dds <- DESeqDataSetFromMatrix(
  countData = count_matrix,
  colData = col_data,
  design = ~ 1  # no experimental design, just normalization
)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
output_file <- file.path(output_dir, paste0(tissue, "_normalized_counts.tsv"))
write.table(normalized_counts, file = output_file, sep = "\t", quote = FALSE, col.names = NA)

# Also export size factors for reproducibility
sf <- sizeFactors(dds)
write.table(data.frame(sample = names(sf), size_factor = sf),
            file = file.path(output_dir, paste0(tissue, "_size_factors.tsv")),
            sep = "\t", quote = FALSE, row.names = FALSE)
```

**Key difference from original DESeq2 script:** The original uses `tximport` with Salmon quantification files. This plan uses STAR `ReadsPerGene.out.tab` directly with `DESeqDataSetFromMatrix`, which is simpler and eliminates the Salmon dependency. The design formula is `~ 1` (intercept only) since we are doing normalization only, not differential expression.

---

## 6. STAR Genome Index Distribution

The STAR genome index (~30 GB) is the key shared resource. Strategy:

### 6.1 One-Time Index Build

Run as a single AWS Batch job on an `r5.4xlarge` (128 GB RAM):

```bash
STAR --runMode genomeGenerate \
  --genomeDir /data/star_index \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
  --runThreadN 16 \
  --limitGenomeGenerateRAM 120000000000
```

**Note:** The original `star_index.slurm` omits `--sjdbGTFfile`, which means splice junctions are not included. For `--quantMode GeneCounts` to work correctly, the GTF **must** be provided either at index-build time or at alignment time via `--sjdbGTFfile`. Including it at index time is more efficient.

Upload the index to S3: `s3://${BUCKET}/reference/star_index/`

### 6.2 Distribution to Workers

**Primary strategy — EBS Snapshot:**
1. Build the index, write to an EBS volume, create a snapshot.
2. In the Batch launch template, attach this snapshot as a pre-populated volume at `/data/star_index`.
3. Workers start with the index already on disk — no S3 download required.
4. EBS snapshots are lazy-loaded: blocks are fetched from S3 on first access but this is transparent and fast.

**Fallback strategy — S3 sync:**
- If EBS snapshots are impractical, each worker runs `aws s3 sync` to download the index (~5 min on r5 instances with 10 Gbps networking).
- Use S3 Transfer Acceleration or place the bucket in us-east-1 (same region as compute).

### 6.3 Shared Memory Optimization (optional)

For instances running multiple STAR jobs (not recommended in this design, but possible):
- Use `--genomeLoad LoadAndKeep` to load the index into shared memory once.
- Subsequent STAR invocations on the same host use `--genomeLoad LoadAndRemove`.

---

## 7. Quality Filtering

### 7.1 Pre-Alignment Filtering

- **File size check:** Reject SRA files outside the 200 MB–30 GB compressed range (metadata-based, no download needed).
- **Download validation:** Verify `fasterq-dump` produces two non-empty FASTQ files (paired-end). If only one file or zero-length files, mark sample as failed.

### 7.2 Post-Alignment Filtering

After STAR alignment, parse `Log.final.out` for quality metrics:

| Metric | Threshold | Action |
|--------|-----------|--------|
| Uniquely mapped reads % | < 50% | Flag as low quality |
| % of reads mapped to multiple loci | > 30% | Flag as potential contamination |
| % of reads unmapped: too short | > 40% | Flag as degraded/low-quality library |
| Number of input reads | < 1,000,000 | Flag as insufficient depth |

**Decision logic:**
- Samples with uniquely mapped reads < 50% are **excluded** from DESeq2 normalization.
- Samples failing multiple thresholds are flagged for manual review.
- All QC metrics are recorded in DynamoDB regardless of pass/fail.
- Per tissue: if fewer than 100 samples pass QC, the tissue is flagged for review (may need additional SRA accessions).

### 7.3 QC Tracking in DynamoDB

Table: `atlas_sample_status`

| Attribute | Type | Description |
|-----------|------|-------------|
| `accession` (PK) | String | SRA accession (SRRxxxxxxx) |
| `tissue` (SK) | String | Tissue type |
| `stage` | String | Current stage: download/align/normalize/complete/failed |
| `mapping_rate` | Number | Uniquely mapped reads % |
| `total_reads` | Number | Input read count |
| `qc_pass` | Boolean | Whether sample passed QC thresholds |
| `error_message` | String | Error details if failed |
| `timestamp` | String | ISO 8601 timestamp |

---

## 8. Error Handling

### 8.1 Download Failures

| Error | Detection | Recovery |
|-------|-----------|----------|
| Network timeout | `prefetch` non-zero exit code | Retry up to 3 times with exponential backoff (30s, 120s, 480s) |
| SRA file corrupted | `fasterq-dump` validation failure | Re-download with `prefetch --force yes`; if still fails, mark as permanently failed |
| Disk full | Exit code or `No space left on device` | Should not occur with 100 GB provisioned; if it does, log and fail |
| NCBI rate limiting | HTTP 429 or connection refused | Backoff 5 min, retry; limit concurrency of download jobs |

### 8.2 Alignment Failures

| Error | Detection | Recovery |
|-------|-----------|----------|
| STAR out of memory | Exit code 137 (OOM killed) | Should not occur with 64 GB for 32 GB index; if it does, retry on larger instance |
| Corrupted FASTQ | STAR error in log | Mark sample as failed, do not retry |
| Low mapping rate | Post-alignment QC check | Exclude from normalization, record in DynamoDB |
| Spot instance termination | AWS Batch automatic detection | Auto-retry on new instance (up to 3 attempts) |

### 8.3 Normalization Failures

| Error | Detection | Recovery |
|-------|-----------|----------|
| Too few samples | DESeq2 error (< 2 samples) | Alert; expand SRA query for that tissue |
| R memory error | Exit code | Retry on larger instance; unlikely with < 400 samples |
| Singular count matrix | DESeq2 error | Remove zero-variance genes, re-run |

### 8.4 Step Functions Error Handling

- Each Batch job submission is wrapped in a `Try/Catch` in Step Functions.
- Failed samples are recorded but do not block other samples or the tissue-level normalization.
- A final `ReportFailures` state generates a summary of all failed samples.

---

## 9. Intermediate Data Lifecycle and Cleanup

| Data | Created | Deleted | Retention |
|------|---------|---------|-----------|
| SRA files (local) | Stage 1 start | Stage 1 end (after FASTQ conversion) | Ephemeral, container-local |
| FASTQ files (S3) | Stage 1 end | After Stage 2 completes successfully | S3 lifecycle rule: delete after 7 days |
| STAR BAM files | Stage 2 (local) | Stage 2 end (not uploaded) | Ephemeral, container-local |
| Gene count files (S3) | Stage 2 end | Never (small, ~50 KB each) | Permanent |
| Normalized matrices (S3) | Stage 3 end | Never | Permanent |

**S3 Lifecycle Policy:**
- `fastq/` prefix: Transition to no storage class; delete objects 7 days after creation.
- `logs/` prefix: Transition to S3 Standard-IA after 30 days, Glacier after 90 days.
- `counts/` and `atlas/` prefixes: Remain in S3 Standard indefinitely.

---

## 10. Cost Estimation

### 10.1 Compute Costs (Spot Pricing, us-east-1)

| Stage | Instance | Spot $/hr | Time/Sample | Samples | Total Hours | Cost |
|-------|----------|-----------|-------------|---------|-------------|------|
| Stage 1 (Download) | c5.large | $0.03 | 0.33 hr | 7,250 | 2,393 | ~$72 |
| Stage 2 (STAR) | r5.4xlarge | $0.30 | 0.50 hr | 7,250 | 3,625 | ~$1,088 |
| Stage 3 (DESeq2) | r5.2xlarge | $0.15 | 0.33 hr | 20 | 7 | ~$1 |
| Index build | r5.4xlarge | $0.30 | 1.0 hr | 1 | 1 | ~$0.30 |

**Compute subtotal: ~$1,160**

With Spot interruptions and retries (assume 15% overhead): **~$1,340**

### 10.2 Storage Costs

| Storage | Size | Duration | Monthly Cost | Total |
|---------|------|----------|-------------|-------|
| S3 FASTQ (peak ~10 TB rolling) | 10 TB | 1 month | $230 | $230 |
| S3 counts + atlas | 1 GB | Ongoing | $0.02/mo | Negligible |
| S3 data transfer (within region) | N/A | N/A | $0 | $0 |
| EBS volumes (200 concurrent × 200 GB) | 40 TB peak | ~1 week | ~$400 | $400 |
| EBS snapshots (STAR index) | 30 GB | 1 month | $1.50 | $1.50 |

**Storage subtotal: ~$630**

### 10.3 Other Costs

| Service | Estimated Cost |
|---------|---------------|
| Step Functions (state transitions, ~500K) | $12.50 |
| DynamoDB (7,250 writes + reads) | < $1 |
| CloudWatch Logs (10 GB) | $5 |
| ECR (3 images, < 5 GB) | < $1 |
| NAT Gateway (if in private VPC) | $100–300 |

### 10.4 Total Estimated Cost

| Category | Cost |
|----------|------|
| Compute (Spot) | $1,340 |
| Storage | $630 |
| Other services | $120 |
| **Total** | **~$2,100** |

**With safety margin (1.5×) for retries, suboptimal Spot, debugging: ~$3,000–$4,500**

**Cost optimization levers:**
- Delete FASTQ files immediately after successful alignment (rather than S3 lifecycle) to reduce storage.
- Use Graviton instances (r6g) for ~20% lower cost if STAR ARM builds are available.
- Reduce EBS volume sizes based on actual per-sample file sizes.

---

## 11. Testing Approach

### 11.1 Unit Testing (Day 1–2)

**Single-sample end-to-end test:**
1. Pick one known-good SRA accession per tissue (20 samples total).
2. Run the full pipeline manually via AWS Batch console or CLI.
3. Verify:
   - FASTQ files are valid (check read counts, paired-end consistency).
   - STAR produces `ReadsPerGene.out.tab` with expected gene count format.
   - Mapping rate is reasonable (> 70% for a known-good sample).
   - DESeq2 produces a normalized matrix TSV.

### 11.2 Integration Testing (Day 3–4)

**Small-scale batch test:**
1. Select 10 samples per tissue × 3 tissues = 30 samples.
2. Deploy the full Step Functions workflow.
3. Verify:
   - Parallelism works correctly (30 concurrent samples).
   - Failed samples are handled gracefully (intentionally include 2–3 known-bad accessions).
   - DynamoDB tracking records correct status for all samples.
   - FASTQ cleanup occurs after alignment.
   - DESeq2 normalization runs correctly with mixed pass/fail samples.

### 11.3 Scale Testing (Day 5–6)

**Medium-scale stress test:**
1. Run 200 samples (1 tissue, full candidate set of 400).
2. Verify:
   - Spot instance scaling behaves correctly.
   - No S3 throttling (request rate limits).
   - EBS volume provisioning doesn't hit account limits.
   - Total cost matches projections.
   - Wall-clock time is acceptable (target: < 6 hours for 200 samples).

### 11.4 Validation Criteria

- At least 100 QC-passing samples per tissue (minimum for atlas inclusion).
- Gene count files contain ~60,000 rows (Ensembl gene IDs).
- Normalized expression values are in expected range (not all zeros, no extreme outliers).
- Cross-check a subset of results against published expression data (e.g., GTEx) for known tissue-specific genes (e.g., ALB high in liver, TNNT2 high in heart).

---

## 12. Security, Confidentiality, and Compliance Analysis

### 12.1 Data Classification and Regulatory Scope

**Key consideration:** Although the SRA data is publicly available, some RNA-seq datasets may be derived from human subjects. While raw sequence data in SRA's open-access tier has been de-identified, processed expression matrices combined with metadata could theoretically contribute to re-identification.

- **HIPAA:** Not directly applicable (public data, no PHI), but derived datasets should be treated with care if combined with clinical metadata.
- **dbGaP controlled-access data:** This pipeline targets **open-access SRA only**. The manifest generation step MUST filter out dbGaP-controlled accessions (those requiring dbGaP authorization). Accessions in controlled-access tiers have distinct access patterns — `prefetch` will fail without proper dbGaP credentials, providing a fail-safe.

### 12.2 Attack Surfaces and Threats

| Attack Surface | Threat | Mitigation |
|---------------|--------|------------|
| **S3 bucket (pipeline data)** | Unauthorized access to expression data or intermediate files | Private bucket with no public access; bucket policy denying `s3:PutBucketPolicy` changes except by admin; S3 Block Public Access enabled at account level |
| **S3 bucket (accidental public exposure)** | Data leak via misconfigured bucket policy | Enable AWS Config rule `s3-bucket-public-read-prohibited`; use SCPs to prevent public bucket creation |
| **Container images (ECR)** | Supply-chain attack via compromised base images or tools | Pin base image digests (not just tags); scan images with ECR image scanning (Clair/Trivy); use private ECR repositories with immutable tags |
| **SRA Toolkit configuration** | Credential leakage if dbGaP tokens are misconfigured | Do not configure dbGaP credentials in the pipeline; use `--disable-multithreading` for prefetch if rate-limiting is needed |
| **DynamoDB table** | Unauthorized modification of QC records (integrity) | IAM policy restricts write access to Batch job roles only; enable DynamoDB point-in-time recovery; use condition expressions to prevent overwriting completed records |
| **AWS Batch job definitions** | Privilege escalation via container escape | Use Fargate launch type (or EC2 with hardened AMIs); disable privileged mode in job definitions; set `readonlyRootFilesystem: true` where feasible |
| **Step Functions execution** | Unauthorized triggering of pipeline runs | IAM policy restricts `states:StartExecution` to specific principals; use resource-based policies |
| **Network egress** | Exfiltration of processed data | Place Batch compute in private subnets with NAT Gateway; restrict Security Group egress to S3 (via VPC endpoint), NCBI (for SRA download), and ECR |
| **IAM roles** | Over-privileged roles allowing lateral movement | Separate IAM roles per stage; each role has least-privilege access (see below) |

### 12.3 IAM Role Design (Least Privilege)

**Role: `atlas-download-role`**
```json
{
  "Effect": "Allow",
  "Action": [
    "s3:PutObject"
  ],
  "Resource": [
    "arn:aws:s3:::atlas-bucket/fastq/*",
    "arn:aws:s3:::atlas-bucket/logs/*"
  ]
}
```
- No S3 read access (doesn't need to read from the bucket).
- No DynamoDB access (Step Functions updates tracking).

**Role: `atlas-alignment-role`**
```json
{
  "Effect": "Allow",
  "Action": ["s3:GetObject"],
  "Resource": [
    "arn:aws:s3:::atlas-bucket/fastq/*",
    "arn:aws:s3:::atlas-bucket/reference/*"
  ]
},
{
  "Effect": "Allow",
  "Action": ["s3:PutObject"],
  "Resource": [
    "arn:aws:s3:::atlas-bucket/counts/*",
    "arn:aws:s3:::atlas-bucket/logs/*"
  ]
}
```
- Read access only to FASTQ and reference data.
- Write access only to counts and logs.

**Role: `atlas-normalization-role`**
```json
{
  "Effect": "Allow",
  "Action": ["s3:GetObject"],
  "Resource": "arn:aws:s3:::atlas-bucket/counts/*"
},
{
  "Effect": "Allow",
  "Action": ["s3:PutObject"],
  "Resource": "arn:aws:s3:::atlas-bucket/atlas/*"
}
```

**Role: `atlas-stepfunctions-role`**
- `batch:SubmitJob`, `batch:DescribeJobs` on specific job queues.
- `dynamodb:PutItem`, `dynamodb:UpdateItem`, `dynamodb:GetItem` on the tracking table.
- `states:StartExecution` (for nested workflows, if needed).

### 12.4 Encryption

| Data State | Encryption | Mechanism |
|-----------|-----------|-----------|
| S3 at rest | Yes | SSE-S3 (AES-256) default; consider SSE-KMS with customer-managed key for audit trail |
| EBS at rest | Yes | Encrypted by default using `aws/ebs` KMS key in launch template |
| DynamoDB at rest | Yes | AWS-owned key (default) or customer-managed KMS key |
| Data in transit (S3) | Yes | TLS 1.2+ enforced via bucket policy `aws:SecureTransport` condition |
| Data in transit (NCBI) | Partial | NCBI SRA uses HTTPS for prefetch; verify `prefetch` uses HTTPS by default |

**S3 bucket policy enforcing TLS:**
```json
{
  "Effect": "Deny",
  "Principal": "*",
  "Action": "s3:*",
  "Resource": ["arn:aws:s3:::atlas-bucket/*"],
  "Condition": {
    "Bool": {"aws:SecureTransport": "false"}
  }
}
```

### 12.5 Logging and Accountability (Audit Trail)

| Log Source | Destination | Purpose |
|-----------|-------------|---------|
| S3 access logs | Separate S3 bucket (`atlas-access-logs`) | Track who accessed which data and when |
| CloudTrail | S3 + CloudWatch Logs | API-level audit of all AWS actions (IAM, S3, Batch, DynamoDB) |
| AWS Batch job logs | CloudWatch Logs (`/aws/batch/job`) | Container stdout/stderr for debugging |
| Step Functions execution history | Built-in (90-day retention) | Workflow execution audit |
| DynamoDB Streams | Optional Lambda → S3 | Change history for sample tracking records |
| VPC Flow Logs | CloudWatch Logs or S3 | Network traffic audit |

**CloudTrail configuration:**
- Enable for all regions (prevent actions in unmonitored regions).
- Enable S3 data events for the atlas bucket (log every GetObject/PutObject).
- Store in a separate, locked-down S3 bucket with Object Lock (WORM) to prevent log tampering.
- Set up CloudWatch Alarms for: IAM policy changes, S3 bucket policy changes, unauthorized API calls.

### 12.6 Network Security

```
┌──────────────────── VPC ──────────────────────┐
│  ┌─────── Private Subnet ──────────────────┐  │
│  │  AWS Batch Compute (Fargate or EC2)     │  │
│  │  - No public IPs                        │  │
│  │  - SG: egress to S3 VPC Endpoint,       │  │
│  │    NCBI (443), ECR VPC Endpoint         │  │
│  └──────────────┬──────────────────────────┘  │
│                 │                               │
│  ┌──────────────▼──────────────────────────┐  │
│  │  S3 Gateway VPC Endpoint                │  │
│  │  - Policy: restrict to atlas-bucket only│  │
│  └─────────────────────────────────────────┘  │
│                                                │
│  ┌─────────────────────────────────────────┐  │
│  │  NAT Gateway (public subnet)            │  │
│  │  - For NCBI SRA access only             │  │
│  └─────────────────────────────────────────┘  │
└───────────────────────────────────────────────┘
```

- **S3 VPC Gateway Endpoint** — keeps S3 traffic within AWS network; apply endpoint policy restricting to the atlas bucket.
- **ECR VPC Endpoints** (interface) — for pulling container images without NAT.
- **NAT Gateway** — required only for NCBI SRA access (external). Consider restricting Security Group egress to NCBI IP ranges if stable.
- **No SSH/RDP access** to compute instances; all debugging via CloudWatch Logs.

### 12.7 Identified Gaps and Recommendations

| # | Finding | Severity | Recommendation |
|---|---------|----------|----------------|
| 1 | **No input validation on SRA accessions** — Manifest could contain accessions that resolve to non-public (dbGaP controlled) data | Medium | Pre-validate accessions against NCBI Entrez to confirm open-access status before pipeline launch. Reject any accession in dbGaP controlled tiers. |
| 2 | **STAR binary downloaded from GitHub at build time** — Supply chain risk | Medium | Verify SHA-256 checksum of STAR tarball in Dockerfile. Pin to specific release (2.7.11b). Consider building from source in a multi-stage Docker build. |
| 3 | **SRA Toolkit cloud configuration** — If misconfigured, could attempt to use AWS credentials to access controlled data | Low | Explicitly disable cloud provider integration in SRA config: set `/libs/cloud/accept_aws_charges = "false"`. |
| 4 | **No data integrity verification after S3 upload** — Silent corruption possible | Medium | Enable S3 `Content-MD5` header on PutObject calls; use `--checksum-algorithm SHA256` with AWS CLI v2. Enable S3 Object Lock for final output files. |
| 5 | **Container images could drift** — Rebuilds may pull different package versions | Medium | Use multi-stage builds with pinned versions. Tag images with pipeline version + Git SHA. Enable ECR image immutability. |
| 6 | **DynamoDB table lacks fine-grained access control** — Batch jobs could overwrite other samples' records | Low | Use IAM condition keys to restrict DynamoDB writes to the specific accession being processed (via `dynamodb:LeadingKeys` condition). |
| 7 | **No MFA or approval gate for production runs** — Anyone with Step Functions access could launch the full pipeline | Medium | Require IAM role assumption with MFA for `states:StartExecution` on the production state machine. Consider a manual approval step in Step Functions before large-scale fan-out. |
| 8 | **CloudTrail log integrity** — Logs could be deleted by compromised admin | Medium | Enable CloudTrail Log File Validation. Store logs in a separate AWS account (organizational trail) or use S3 Object Lock with Governance mode. |
| 9 | **Secrets in environment variables** — AWS credentials in Batch containers | Low | AWS Batch on EC2/Fargate uses instance role / task role credentials automatically. Ensure no hardcoded credentials in Dockerfiles or scripts. Scan images with `docker history` and secret scanning tools. |
| 10 | **NAT Gateway as single egress point** — If compromised container exfiltrates data, NAT Gateway allows outbound to any IP | Medium | Apply Security Group egress rules to restrict outbound traffic to known NCBI IP ranges (for SRA) and AWS service endpoints only. Consider AWS Network Firewall for URL-level filtering if budget allows. |

### 12.8 Compliance Checklist

- [ ] S3 Block Public Access enabled at account level
- [ ] All S3 buckets encrypted (SSE-S3 or SSE-KMS)
- [ ] S3 bucket policy enforces TLS
- [ ] CloudTrail enabled for all regions with log file validation
- [ ] VPC Flow Logs enabled
- [ ] No public IP addresses on compute instances
- [ ] IAM roles follow least privilege principle
- [ ] Container images scanned for vulnerabilities
- [ ] DynamoDB point-in-time recovery enabled
- [ ] CloudWatch Alarms for security-relevant events
- [ ] All dbGaP-controlled accessions excluded from manifest
- [ ] No hardcoded credentials in container images or scripts

---

## 13. Deployment Checklist and Timeline

### Phase 1: Infrastructure Setup (Days 1–3)
- [ ] Create VPC with private subnets, S3 VPC endpoint, NAT Gateway
- [ ] Create S3 bucket with encryption, lifecycle rules, access logging
- [ ] Create ECR repositories; build and push container images
- [ ] Create DynamoDB tracking table
- [ ] Create IAM roles (one per stage + Step Functions role)
- [ ] Build STAR genome index (single Batch job)
- [ ] Create EBS snapshot from index volume
- [ ] Create Batch compute environments, job definitions, job queues
- [ ] Deploy Step Functions state machine

### Phase 2: Testing (Days 4–7)
- [ ] Single-sample end-to-end test (1 sample)
- [ ] Integration test (30 samples, 3 tissues)
- [ ] Scale test (200 samples, 1 tissue)
- [ ] Validate QC thresholds against known-good and known-bad samples
- [ ] Verify cost projections

### Phase 3: Production Run (Days 8–14)
- [ ] Generate manifests for all 20 tissues (~7,250 accessions)
- [ ] Launch Step Functions execution
- [ ] Monitor via CloudWatch dashboard
- [ ] Review failed samples after completion
- [ ] Run DESeq2 normalization for all tissues
- [ ] Validate output matrices

### Phase 4: Post-Processing (Days 15–17)
- [ ] Aggregate per-tissue matrices into atlas
- [ ] Generate summary statistics and QC report
- [ ] Clean up intermediate data (FASTQ files)
- [ ] Archive logs to S3 Glacier
- [ ] Document final sample counts per tissue

**Expected total wall-clock time for production run:** 3–5 days (limited by download concurrency and Spot availability, not compute).
