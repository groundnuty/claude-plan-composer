# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

---

## 1. Architecture Overview

The pipeline is organized into four distinct phases, each running as an independent, containerized service orchestrated by AWS Step Functions:

```
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐
│  Phase 0:       │     │  Phase 1:       │     │  Phase 2:       │     │  Phase 3:       │
│  Index Build    │────▶│  Download &     │────▶│  STAR           │────▶│  DESeq2         │
│  (one-time)     │     │  Convert (SRA)  │     │  Alignment      │     │  Normalization  │
│                 │     │  per-sample     │     │  per-sample     │     │  per-tissue     │
└─────────────────┘     └─────────────────┘     └─────────────────┘     └─────────────────┘
```

**Key design principle:** Each phase is a self-contained unit with well-defined inputs and outputs communicated via S3 paths. No phase knows the internal implementation of any other phase. This enables independent testing, replacement (e.g., swapping STAR for HISAT2), and debugging.

### AWS Services Used

| Service | Role |
|---|---|
| **AWS Batch** | Compute orchestration for containerized jobs (download, alignment, normalization) |
| **AWS Step Functions** | Workflow orchestration, retry logic, conditional branching |
| **Amazon S3** | All persistent data storage (inputs, intermediates, outputs, index) |
| **Amazon ECR** | Docker image registry for pipeline containers |
| **Amazon DynamoDB** | Sample tracking table (status, metrics, errors) |
| **Amazon CloudWatch** | Logging, metrics, cost monitoring, alarms |

### Why AWS Batch (Not ECS/EKS/Lambda)

- AWS Batch natively handles job queues, dependencies, and automatic instance provisioning/termination
- It supports heterogeneous instance types per job (different memory/CPU for download vs. alignment)
- Managed compute environments auto-scale to zero when idle — no cost for idle infrastructure
- Spot instance integration is first-class, critical for cost control at this scale
- Unlike Lambda, there are no 15-minute timeout or 10 GB storage limits (STAR needs 32+ GB RAM and large local storage)

---

## 2. Pipeline Orchestration

### 2.1 Step Functions State Machine

A single Step Functions state machine governs the end-to-end workflow per tissue type. A top-level "orchestrator" state machine fans out across all 20 tissues.

```
Orchestrator State Machine
├── For each tissue (Map state, max concurrency = 5):
│   └── Tissue Pipeline State Machine
│       ├── Generate sample manifest (from SRA metadata query)
│       ├── Fan-out: Download & Convert (Map state, max concurrency = 100)
│       │   └── Submit AWS Batch job (sra-download)
│       │       ├── On success → record in DynamoDB, proceed
│       │       └── On failure → retry 2x, then mark FAILED in DynamoDB
│       ├── Fan-out: STAR Alignment (Map state, max concurrency = 50)
│       │   └── Submit AWS Batch job (star-align)
│       │       ├── On success → extract mapping rate, record in DynamoDB
│       │       ├── On low mapping rate (<60%) → mark FILTERED in DynamoDB
│       │       └── On failure → retry 1x, then mark FAILED
│       ├── Quality gate: Check if ≥100 samples passed filtering
│       │   ├── Yes → proceed to normalization
│       │   └── No → alert, attempt to recruit additional samples
│       ├── DESeq2 Normalization (single Batch job per tissue)
│       └── Cleanup: Delete intermediate FASTQ and BAM files from S3
```

### 2.2 Per-Sample Parallelism

- Download jobs: Up to 100 concurrent per tissue (limited by NCBI rate limits and Batch compute capacity)
- Alignment jobs: Up to 50 concurrent per tissue (limited by available high-memory instances)
- Total system-wide: Controlled via Batch compute environment `maxvCpus` (e.g., 4,000 vCPUs) to cap spending
- Normalization: 1 job per tissue (DESeq2 processes all samples for a tissue together)

### 2.3 Job Dependencies

Dependencies are enforced at two levels:

1. **Step Functions level**: The Map state for alignment only begins after all download jobs for that tissue complete (or are marked failed/filtered)
2. **Data level**: Each alignment job checks for the existence of its input FASTQ files on S3 before starting; if missing, it fails fast with a clear error

This separation means the orchestration logic (Step Functions) and the compute logic (container scripts) are independently testable.

---

## 3. Resource Management

### 3.1 Instance Types and Sizing

| Phase | Instance Type | vCPUs | RAM | Local Storage | Rationale |
|---|---|---|---|---|---|
| Download & Convert | `c6i.2xlarge` | 8 | 16 GB | 200 GB EBS gp3 | `fasterq-dump` is I/O-bound; moderate CPU for decompression |
| STAR Alignment | `r6i.4xlarge` | 16 | 128 GB | 500 GB EBS gp3 | STAR loads ~32 GB genome index into RAM; 16 threads for alignment; needs space for BAM output |
| STAR Index Build | `r6i.8xlarge` | 32 | 256 GB | 200 GB EBS gp3 | One-time job; index generation peaks at ~160 GB RAM |
| DESeq2 Normalization | `r6i.2xlarge` | 8 | 64 GB | 100 GB EBS gp3 | R/DESeq2 for ~200 count matrices per tissue |

### 3.2 Spot vs. On-Demand Strategy

- **Download jobs**: 100% Spot (`c6i.2xlarge` Spot typically ~70% discount). Downloads are idempotent and safely retryable.
- **Alignment jobs**: 80% Spot / 20% On-Demand fallback. STAR alignment takes 15–45 min per sample; Spot interruption means re-running from scratch. The fallback prevents starvation when Spot capacity is low.
- **Index build**: On-Demand (one-time, must complete reliably).
- **Normalization**: On-Demand (single job per tissue, relatively fast).

### 3.3 Storage Provisioning

| Storage Tier | Content | Estimated Size | Lifecycle |
|---|---|---|---|
| S3 Standard | SRA files (compressed) | ~17 TB | Delete after FASTQ conversion |
| S3 Standard | FASTQ files | ~50 TB (uncompressed) or ~17 TB (gzipped) | Delete after alignment |
| S3 Standard | STAR gene count files | ~2 GB (20 tissues × ~400 files × ~250 KB each) | Permanent |
| S3 Standard | STAR genome index | ~32 GB | Permanent (reusable) |
| S3 Standard | Normalized matrices | ~500 MB | Permanent (final output) |
| S3 Standard | Logs and metrics | ~5 GB | Permanent |
| EBS gp3 (per worker) | Local scratch space | 200–500 GB per instance | Terminated with instance |

**Critical decision: FASTQ compression.** `fasterq-dump` outputs uncompressed FASTQ (~3–4× the SRA size). At scale, storing uncompressed FASTQs on S3 would cost ~$1,150/month for 50 TB. Instead, pipe `fasterq-dump` output through `pigz` before uploading to S3, and use `--readFilesCommand zcat` in STAR. This reduces intermediate storage to ~17 TB (~$390/month) and cuts S3 transfer time.

---

## 4. Detailed Phase Design

### 4.0 Phase 0: STAR Genome Index Build (One-Time)

**Container**: `star-index-builder`

**Steps:**
1. Download `Homo_sapiens.GRCh38.dna.toplevel.fa` from Ensembl FTP (or S3 mirror)
2. Download Ensembl GTF annotation file (`Homo_sapiens.GRCh38.110.gtf` or latest)
3. Run STAR genome index generation:

```bash
STAR --runMode genomeGenerate \
     --runThreadN 30 \
     --genomeDir /scratch/star_index \
     --genomeFastaFiles /scratch/Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile /scratch/Homo_sapiens.GRCh38.110.gtf \
     --limitGenomeGenerateRAM 200000000000
```

4. Upload index to S3: `s3://atlas-pipeline/reference/star_index_grch38/`

**Note on the existing script:** The original `star_index.slurm` does not include `--sjdbGTFfile`, which means splice junctions were not incorporated at index time. For `--quantMode GeneCounts` to work properly, the GTF must be provided either at index time or at alignment time. Providing it at index time is more efficient (avoids re-parsing per sample). This is a correction from the original pipeline.

**Duration:** ~1–2 hours on `r6i.8xlarge`

### 4.1 Phase 1: Download and Convert

**Container**: `sra-downloader`

**Input:** SRA accession ID (e.g., `SRR13696760`)
**Output:** Gzipped paired-end FASTQ files on S3

**Steps per sample:**
1. Run `prefetch` to download the SRA file to local scratch:
   ```bash
   prefetch --max-size 35G $SRA_ID -O /scratch/sra/
   ```
2. Convert to FASTQ with `fasterq-dump` and compress:
   ```bash
   fasterq-dump --split-files --threads 6 \
       /scratch/sra/$SRA_ID/$SRA_ID.sra \
       -O /scratch/fastq/
   pigz -p 6 /scratch/fastq/${SRA_ID}_1.fastq /scratch/fastq/${SRA_ID}_2.fastq
   ```
3. Upload compressed FASTQs to S3:
   ```bash
   aws s3 cp /scratch/fastq/${SRA_ID}_1.fastq.gz s3://atlas-pipeline/fastq/${TISSUE}/${SRA_ID}_1.fastq.gz
   aws s3 cp /scratch/fastq/${SRA_ID}_2.fastq.gz s3://atlas-pipeline/fastq/${TISSUE}/${SRA_ID}_2.fastq.gz
   ```
4. Validate upload (checksum comparison) and clean local scratch
5. Update DynamoDB: `{sample_id, tissue, status: DOWNLOADED, fastq_s3_path, file_size, timestamp}`

**Difference from existing scripts:** The original `sra.slurm` uses `fastq-dump --split-files`, which is single-threaded and slow. `fasterq-dump` is its multi-threaded replacement with 5–10× better throughput, making it the correct choice for a large-scale pipeline.

**Error handling:**
- `prefetch` failure (network, NCBI throttling): Retry with exponential backoff (Step Functions retry policy: 3 attempts, backoff rate 2.0, initial interval 60s)
- `fasterq-dump` failure (corrupt SRA file): Mark as FAILED in DynamoDB, do not retry (corrupt input won't self-heal)
- Only 2 FASTQ files expected (paired-end); if `fasterq-dump` produces 1 or 3+ files, mark as FILTERED (likely single-end or mixed)

### 4.2 Phase 2: STAR Alignment

**Container**: `star-aligner`

**Input:** Paired-end gzipped FASTQ files on S3
**Output:** Gene count file (`ReadsPerGene.out.tab`) on S3, alignment metrics

**Steps per sample:**
1. Download STAR genome index from S3 to local scratch (see Section 5 for optimization)
2. Download paired FASTQ files from S3 to local scratch
3. Run STAR alignment with gene counting:
   ```bash
   STAR --runMode alignReads \
        --runThreadN 14 \
        --genomeDir /scratch/star_index \
        --readFilesIn /scratch/fastq/${SRA_ID}_1.fastq.gz /scratch/fastq/${SRA_ID}_2.fastq.gz \
        --readFilesCommand zcat \
        --outSAMtype BAM SortedByCoordinate \
        --quantMode GeneCounts \
        --outFileNamePrefix /scratch/output/STAR_${SRA_ID}_ \
        --outBAMsortingThreadN 4 \
        --limitBAMsortRAM 30000000000
   ```
4. Extract mapping rate from `STAR_${SRA_ID}_Log.final.out`
5. Upload gene counts to S3:
   ```bash
   aws s3 cp /scratch/output/STAR_${SRA_ID}_ReadsPerGene.out.tab \
       s3://atlas-pipeline/counts/${TISSUE}/${SRA_ID}_ReadsPerGene.out.tab
   aws s3 cp /scratch/output/STAR_${SRA_ID}_Log.final.out \
       s3://atlas-pipeline/logs/${TISSUE}/${SRA_ID}_Log.final.out
   ```
6. Update DynamoDB with alignment metrics:
   ```json
   {
     "sample_id": "SRR...",
     "status": "ALIGNED",
     "uniquely_mapped_pct": 85.2,
     "total_reads": 45000000,
     "mapping_rate": 91.3
   }
   ```

**Difference from existing scripts:** The original `star.slurm` uses `--soloCBwhitelist None --soloType CB_UMI_Simple`, which is a single-cell RNA-seq mode. For bulk RNA-seq paired-end data, we use `--quantMode GeneCounts` instead, which directly outputs per-gene read counts. The original also omits `--readFilesCommand zcat` (needed for gzipped input) and `--quantMode GeneCounts` (needed for count output).

**Error handling:**
- STAR crash (segfault, OOM): Retry once on a larger instance (promote to `r6i.8xlarge` with 256 GB RAM). If still fails, mark FAILED.
- Low mapping rate (< 60% uniquely mapped reads): Mark as FILTERED. This threshold catches non-human contamination, poor-quality libraries, and metadata misannotation.
- Unexpectedly high mapping rate to rRNA (> 40%): Mark as FILTERED (indicates failed rRNA depletion)
- BAM files are NOT uploaded to S3 (too large, not needed for the atlas). Only gene counts and logs are retained.

### 4.3 Phase 3: DESeq2 Normalization

**Container**: `deseq2-normalizer`

**Input:** All gene count files for one tissue type from S3
**Output:** Normalized expression matrix (TSV) per tissue

**Steps per tissue:**
1. Query DynamoDB for all samples with `status=ALIGNED` and `tissue=<target>` and `mapping_rate >= 60`
2. Download all `ReadsPerGene.out.tab` files for qualifying samples
3. Run DESeq2 normalization in R:

```r
library(DESeq2)

# Read STAR GeneCounts (column 2 = unstranded counts)
count_files <- list.files("/scratch/counts/", pattern = "_ReadsPerGene.out.tab", full.names = TRUE)
count_matrix <- build_count_matrix(count_files)  # parse column 2, skip first 4 header rows

# Create minimal colData (no experimental design needed for size-factor normalization)
col_data <- data.frame(
  sample = colnames(count_matrix),
  tissue = rep(tissue_name, ncol(count_matrix)),
  row.names = colnames(count_matrix)
)

dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = col_data,
                               design = ~ 1)  # intercept-only: no differential expression, just normalization
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts,
            file = paste0(tissue_name, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

4. Upload normalized matrix and size factors to S3:
   ```
   s3://atlas-pipeline/atlas/${TISSUE}_normalized_counts.tsv
   s3://atlas-pipeline/atlas/${TISSUE}_size_factors.tsv
   ```

**Difference from existing scripts:** The original R script uses `tximport` with Salmon quantification files. Since we use STAR `--quantMode GeneCounts`, we use `DESeqDataSetFromMatrix` instead of `DESeqDataSetFromTximport`. The original script also has a `design = ~ condition` for differential expression; we use `design = ~ 1` (intercept-only) because we are normalizing a baseline atlas, not comparing conditions.

---

## 5. STAR Genome Index Distribution

The STAR genome index for the human genome is ~32 GB. Every alignment job needs it. Downloading 32 GB from S3 per job (×7,250 jobs) is wasteful and slow.

### Strategy: Custom AMI with Pre-Loaded Index

1. Build a custom Amazon Machine Image (AMI) with the STAR index pre-loaded on an attached EBS volume snapshot at `/data/star_index/`
2. Configure the AWS Batch compute environment to use this AMI
3. The EBS snapshot is mounted read-only at instance launch — no download needed

**Advantages:**
- Zero startup delay for index loading (EBS snapshots load lazily but commonly-accessed blocks are fast)
- No S3 egress costs for index transfer
- All alignment workers share the same index version (consistency)

**Alternative considered: EFS (Elastic File System).** EFS would allow mounting the index as a shared network filesystem. However, EFS throughput for a 32 GB read on each of 50+ concurrent workers would be bottlenecked (~1–3 GB/s aggregate burst for general-purpose mode). EBS snapshots are local to each instance and scale linearly with the number of workers. EFS adds per-GB-month cost and network dependencies. For a read-only, unchanging file, the AMI/EBS snapshot approach is simpler and cheaper.

**Alternative considered: FSx for Lustre.** High throughput but expensive ($0.14/GB-month) and complex to manage. Overkill for a single read-only file that can be baked into an AMI.

### Index Versioning

Tag the AMI and S3 index with the Ensembl release version (e.g., `star-index-grch38-ensembl110`). If the reference is updated, build a new index, create a new AMI, and update the Batch compute environment. Old AMIs are retained for reproducibility.

---

## 6. Data Flow and Storage Lifecycle

```
Time ────────────────────────────────────────────────────────────────────────▶

Phase 1 (Download)         Phase 2 (Alignment)        Phase 3 (Normalize)
┌─────────────────┐        ┌─────────────────┐        ┌─────────────────┐
│ SRA → FASTQ.gz  │        │ FASTQ.gz → BAM  │        │ Counts → Matrix │
│ Upload to S3    │        │ → GeneCounts     │        │ Upload to S3    │
└────────┬────────┘        └────────┬────────┘        └────────┬────────┘
         │                          │                          │
    S3: fastq/                 S3: counts/                S3: atlas/
    (temporary)                (permanent)                (permanent)
         │                          │
         ▼                          │
    DELETE after              Kept for
    alignment completes       reproducibility
```

### S3 Bucket Structure

```
s3://atlas-pipeline/
├── reference/
│   └── star_index_grch38/           # 32 GB, permanent
├── fastq/{tissue}/{SRA_ID}_{1,2}.fastq.gz   # ~17 TB total, temporary
├── counts/{tissue}/{SRA_ID}_ReadsPerGene.out.tab  # ~2 GB total, permanent
├── logs/{tissue}/{SRA_ID}_Log.final.out      # ~5 GB total, permanent
├── atlas/{tissue}_normalized_counts.tsv      # ~500 MB total, permanent
└── manifests/{tissue}_samples.json           # sample lists per tissue
```

### Cleanup Policy

- **FASTQ files**: Deleted via S3 lifecycle rule (7-day expiration) OR explicitly deleted by the Step Functions cleanup state after all alignment jobs for a tissue complete. The lifecycle rule acts as a safety net.
- **BAM files**: Never uploaded to S3 (deleted on local scratch immediately after gene counting)
- **SRA files**: Deleted from local scratch immediately after FASTQ conversion succeeds

### Data integrity

- All S3 uploads use `--checksum-algorithm SHA256` to verify integrity
- FASTQ files are validated by checking line count (must be divisible by 4) and that `_1` and `_2` files have identical read counts
- Gene count files are validated by checking expected number of rows (matching GTF gene count)

---

## 7. Quality Filtering

Quality filtering occurs at multiple stages, creating a layered defense:

### 7.1 Pre-Download Filtering (Metadata-Based)

Query SRA metadata using the Entrez API or BigQuery (SRA metadata is available on Google BigQuery and can be exported):

- Organism: Homo sapiens (taxon ID 9606)
- Platform: Illumina
- Library strategy: RNA-Seq
- Library layout: paired
- File size: 200 MB – 30 GB
- Sample must have associated BioSample and BioProject IDs

Output: Per-tissue sample manifests stored as JSON in S3.

### 7.2 Post-Download Filtering

- Verify paired-end output (exactly 2 FASTQ files)
- Check minimum read count (> 5 million reads; samples below this threshold produce unreliable quantification)
- Reject files that fail `fasterq-dump` (corrupt SRA)

### 7.3 Post-Alignment Filtering

Parse `STAR_*_Log.final.out` for:

| Metric | Threshold | Rationale |
|---|---|---|
| Uniquely mapped reads % | ≥ 60% | Below this indicates contamination, wrong species, or degraded sample |
| % reads mapped to multiple loci | ≤ 30% | High multi-mapping suggests genomic DNA contamination or ribosomal RNA |
| % reads unmapped: too short | ≤ 30% | Excessive adapter contamination or very poor quality |
| Number of uniquely mapped reads | ≥ 3,000,000 | Minimum for reliable gene expression quantification |

### 7.4 Pre-Normalization Filtering (Outlier Detection)

Before DESeq2 normalization, apply:

- PCA on raw count matrix; remove samples > 3 standard deviations from tissue cluster centroid (likely mislabeled tissue)
- Remove samples where > 50% of genes have zero counts (degraded RNA or failed library)
- Require ≥ 100 samples per tissue after all filtering; if fewer, flag the tissue for manual review

### 7.5 Sample Tracking

All filtering decisions are recorded in the DynamoDB tracking table:

```
Table: atlas_sample_tracking
├── PK: sample_id (SRR accession)
├── tissue: string
├── status: QUEUED | DOWNLOADING | DOWNLOADED | ALIGNING | ALIGNED | FILTERED | FAILED | NORMALIZED
├── filter_reason: string (nullable)
├── download_timestamp: ISO8601
├── fastq_s3_path: string
├── mapping_rate: number
├── total_reads: number
├── uniquely_mapped_pct: number
├── error_message: string (nullable)
└── updated_at: ISO8601
```

This table serves both as operational state (driving retries) and as an audit log (answering "why was sample X excluded?").

---

## 8. Error Handling

### 8.1 Retry Policies

| Error Type | Retry Strategy | Max Attempts |
|---|---|---|
| `prefetch` network timeout | Exponential backoff: 60s, 120s, 240s | 3 |
| `fasterq-dump` crash | No retry (likely corrupt input) | 1 |
| STAR OOM kill | Retry on larger instance (`r6i.8xlarge`) | 2 |
| STAR non-zero exit | Retry once on same instance | 2 |
| S3 upload failure | Retry with backoff | 3 |
| Spot instance interruption | Automatic re-queue by AWS Batch | 3 |
| NCBI rate limiting (HTTP 429) | Backoff 5 min, then retry | 5 |

### 8.2 Dead Letter Queue

Samples that exhaust all retries are:
1. Recorded as FAILED in DynamoDB with the error message
2. Pushed to an SQS Dead Letter Queue for manual inspection
3. Included in a daily summary report (CloudWatch dashboard)

### 8.3 Circuit Breaker

If > 30% of samples for a tissue fail at any phase, the Step Functions state machine pauses and sends an SNS alert. This prevents wasting compute on a systemic issue (e.g., NCBI outage, bad reference index, container misconfiguration).

### 8.4 Idempotency

Every operation is designed to be safely re-runnable:
- Downloads check if FASTQ already exists on S3 (skip if present and checksum matches)
- Alignment checks if gene counts already exist on S3 (skip if present)
- DynamoDB updates use conditional writes to prevent race conditions
- Step Functions uses a unique execution name per tissue + timestamp

---

## 9. Container Design

### 9.1 Container Images

Three Docker images, stored in ECR:

**`sra-downloader`**
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y sra-toolkit pigz awscli python3
COPY scripts/download_and_convert.sh /opt/
COPY scripts/validate_fastq.py /opt/
ENTRYPOINT ["/opt/download_and_convert.sh"]
```

**`star-aligner`**
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y star awscli python3
COPY scripts/run_star_alignment.sh /opt/
COPY scripts/parse_star_log.py /opt/
ENTRYPOINT ["/opt/run_star_alignment.sh"]
```

**`deseq2-normalizer`**
```dockerfile
FROM rocker/r-ver:4.3
RUN R -e "BiocManager::install('DESeq2')"
RUN apt-get update && apt-get install -y awscli
COPY scripts/normalize_tissue.R /opt/
COPY scripts/outlier_detection.R /opt/
ENTRYPOINT ["Rscript", "/opt/normalize_tissue.R"]
```

### 9.2 Interface Contracts

Each container accepts its parameters via environment variables:

| Container | Required Env Vars |
|---|---|
| `sra-downloader` | `SRA_ID`, `TISSUE`, `S3_OUTPUT_PREFIX`, `DYNAMODB_TABLE` |
| `star-aligner` | `SRA_ID`, `TISSUE`, `S3_FASTQ_PREFIX`, `S3_OUTPUT_PREFIX`, `STAR_INDEX_PATH`, `DYNAMODB_TABLE`, `MIN_MAPPING_RATE` |
| `deseq2-normalizer` | `TISSUE`, `S3_COUNTS_PREFIX`, `S3_OUTPUT_PREFIX`, `DYNAMODB_TABLE`, `MIN_SAMPLES` |

This environment-variable interface means containers are testable locally with `docker run -e SRA_ID=SRR13696760 -e TISSUE=liver ...`.

---

## 10. Cost Estimation

### 10.1 Compute Costs

| Phase | Instance | Spot Price/hr | Time/Sample | Samples | Total Hours | Cost |
|---|---|---|---|---|---|---|
| Index Build | `r6i.8xlarge` | $0.60 (On-Demand: $2.02) | 2 hrs | 1 | 2 | $4 |
| Download | `c6i.2xlarge` | $0.10 | 0.5 hr | 7,250 | 3,625 | $363 |
| Alignment | `r6i.4xlarge` | $0.30 | 0.75 hr | 7,250 | 5,438 | $1,631 |
| Normalization | `r6i.2xlarge` | $0.30 (On-Demand) | 0.5 hr | 20 | 10 | $3 |
| **Total Compute** | | | | | **9,075** | **~$2,000** |

### 10.2 Storage Costs

| Item | Size | Duration | Monthly Cost | Total |
|---|---|---|---|---|
| FASTQ intermediates (S3) | 17 TB | ~2 weeks | $195 (prorated) | $100 |
| Gene counts (S3, permanent) | 2 GB | 12 months | $0.05/mo | $1 |
| STAR index (S3 + EBS snapshot) | 32 GB | 12 months | $1.50/mo | $18 |
| Atlas output (S3) | 500 MB | 12 months | $0.01/mo | <$1 |
| DynamoDB (on-demand, 7,250 items) | — | 12 months | ~$1/mo | $12 |
| **Total Storage** | | | | **~$130** |

### 10.3 Data Transfer Costs

- SRA data is hosted on AWS in us-east-1. Running the pipeline in us-east-1 means **no cross-region transfer fees** for downloads.
- S3 to EC2 in the same region: free
- No data egress to the internet during processing
- Final atlas download: negligible (~500 MB)

### 10.4 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute | ~$2,000 |
| Storage | ~$130 |
| Data Transfer | ~$0 |
| Step Functions, CloudWatch, DynamoDB, ECR | ~$50 |
| **Total** | **~$2,200** |

**With 100% On-Demand pricing** (no Spot): ~$5,500. Spot savings are substantial but require robust retry handling (included in this design).

### 10.5 Cost Controls

- Set AWS Batch `maxvCpus` to limit concurrent spend (e.g., 4,000 vCPUs ≈ $300/hr maximum burn rate)
- CloudWatch billing alarm at $3,000 (50% over estimate)
- Tag all resources with `Project: transcriptomics-atlas` for cost allocation
- Use S3 Intelligent-Tiering for any data kept beyond 30 days

---

## 11. Testing Approach

### 11.1 Unit Testing (Per Container)

Test each container in isolation with known inputs:

**Download container:**
- Test with 3 known-good SRA accessions of different sizes (small: ~200 MB, medium: ~2 GB, large: ~15 GB)
- Test with a known-bad accession (non-existent, corrupt)
- Verify FASTQ output has correct paired-end structure

**Alignment container:**
- Test with pre-prepared FASTQ files (bypass download)
- Test with a known-good human RNA-seq sample (expect > 80% mapping)
- Test with a synthetic non-human sample (expect < 20% mapping, should be filtered)
- Verify gene count output format matches DESeq2 expectations

**Normalization container:**
- Test with 5 pre-prepared gene count files
- Verify output matrix dimensions (genes × samples)
- Compare output against manual DESeq2 run in R

### 11.2 Integration Testing (Single Tissue, Small Scale)

Run the complete pipeline on a single tissue with 10 samples:

1. Pick a well-characterized tissue (e.g., liver) with known-good SRA accessions
2. Run end-to-end through Step Functions
3. Verify:
   - All 10 samples complete or are correctly filtered
   - DynamoDB records are consistent
   - Gene count files are present and parseable
   - Normalized matrix is produced
   - Intermediate FASTQs are cleaned up

**Estimated cost for integration test:** ~$5 (10 samples × ~$0.50/sample)

### 11.3 Scaling Test (Single Tissue, Full Scale)

Run one tissue at full scale (~400 samples) to validate:
- Batch auto-scaling behavior
- Spot interruption recovery
- Concurrent job throughput
- S3 request rate limits (> 3,500 PUT/s may require prefixing)
- DynamoDB capacity (on-demand should handle it)
- End-to-end wall-clock time

**Estimated cost:** ~$200

### 11.4 Validation Against Known Results

- Compare normalized expression profiles for liver samples against the GTEx portal (Genotype-Tissue Expression project) to verify that highly-expressed liver-specific genes (e.g., ALB, APOB, CYP3A4) appear at expected levels
- Correlation analysis between our atlas and GTEx median expression per tissue should yield Pearson r > 0.85 for matching tissues

### 11.5 Reproducibility Test

- Run the same 10 samples twice and verify bit-identical gene count outputs
- Verify that normalized matrices are identical (or within floating-point tolerance) across runs

---

## 12. Maintainability Assessment

### 12.1 Modularity Strengths

**Well-separated concerns:** The pipeline's three-phase design maps cleanly to three independent containers. Each container has a single responsibility and communicates via S3 paths and DynamoDB records. No container imports code from or has build-time dependencies on any other container.

**Replaceable components:** The alignment tool can be swapped (e.g., STAR → HISAT2) by changing only the `star-aligner` container and its output parsing. The normalization tool can be swapped (e.g., DESeq2 → edgeR) by changing only the `deseq2-normalizer` container. The orchestration layer (Step Functions) does not embed tool-specific logic.

**Testable in isolation:** Each container can be tested locally with `docker run` and mocked S3/DynamoDB (using LocalStack or MinIO). The Step Functions state machine can be tested with mocked Batch job submissions.

### 12.2 Coupling Risks

**Risk 1: Gene count file format coupling.** The `star-aligner` container produces `ReadsPerGene.out.tab` in STAR's specific format. The `deseq2-normalizer` container must parse this exact format (tab-separated, 4 columns, first 4 rows are summary statistics). If STAR changes its output format in a future version, both containers must be updated in lockstep.

*Mitigation:* Pin the STAR version in the Docker image. Add a schema validation step at the boundary (the normalizer validates input format before processing and fails with a descriptive error if the format is unexpected).

**Risk 2: DynamoDB schema coupling.** All three containers write to the same DynamoDB table with an implicit shared schema. Adding a new field or changing the status enum requires coordinating across all containers.

*Mitigation:* Define the DynamoDB schema and status enum in a shared configuration file (e.g., `schema.json`) that is copied into all containers at build time. Use a CI check to verify all containers agree on the schema.

**Risk 3: S3 path convention coupling.** The path structure (`s3://atlas-pipeline/fastq/{tissue}/{SRA_ID}_1.fastq.gz`) is an implicit contract between the download and alignment phases. Changing the convention requires updating both.

*Mitigation:* Pass explicit S3 paths via DynamoDB records or Step Functions output parameters rather than relying on path conventions. Each phase writes the output path to DynamoDB; the next phase reads it from there.

### 12.3 Decisions That Would Be Expensive to Change

**Decision 1: AWS Batch as the compute layer.** The Step Functions state machine, job definitions, compute environments, and IAM roles are all Batch-specific. Migrating to EKS or a workflow engine like Nextflow on AWS would require rewriting the orchestration layer entirely.

*Assessment:* This is acceptable. AWS Batch is a natural fit for embarrassingly parallel, heterogeneous batch workloads. The container images themselves are portable; only the orchestration wrapper would need rewriting.

**Decision 2: STAR as the aligner.** STAR's 32 GB RAM requirement drives the choice of `r6i.4xlarge` instances and the AMI-based index distribution strategy. Switching to a lightweight aligner (e.g., Salmon, Kallisto) would change the instance type, eliminate the AMI dependency, and alter the output format — but would also change the scientific characteristics of the results.

*Assessment:* This is a deliberate scientific choice, not an architectural accident. The cost and complexity are justified by STAR's alignment accuracy for this use case.

**Decision 3: Single DynamoDB table for tracking.** As the pipeline grows (more tissues, re-runs, versioned references), this table may become a bottleneck for queries. Filtering by status across 7,250+ items is efficient with a GSI, but complex multi-attribute queries may require additional indexes.

*Mitigation:* Create a Global Secondary Index on `tissue + status` for efficient per-tissue status queries. The on-demand capacity mode handles variable throughput without provisioning.

### 12.4 Analyzability

**Operational visibility:** Every sample's journey is traceable via the DynamoDB tracking table. CloudWatch logs are structured (JSON-formatted log lines) with consistent fields (`sample_id`, `phase`, `status`, `duration_seconds`). A CloudWatch dashboard provides real-time views of:
- Samples per status per tissue (bar chart)
- Failure rate over time (line chart)
- Cost accumulation (number widget)
- Active Batch jobs (gauge)

**Post-hoc analysis:** The DynamoDB table can be exported to S3 and queried with Athena for batch analysis (e.g., "which tissues had the highest failure rates?", "what is the distribution of mapping rates across all samples?").

### 12.5 Reusability

**For other organisms:** Replace the STAR index (Phase 0) and metadata query (tissue list, species filter). The pipeline structure, containers, and orchestration are organism-agnostic.

**For other aligners:** Replace the `star-aligner` container. The interface contract (input: FASTQ paths, output: gene count file path) remains the same.

**For updated references:** Rebuild the STAR index with a new Ensembl release, create a new AMI, and re-run. Previous results are preserved (S3 paths include no version info by default; consider adding a `version/` prefix for multi-version support).

### 12.6 Recommendations for Future Improvement

1. **Add a manifest versioning system**: Track which reference genome version, GTF annotation, and tool versions were used for each pipeline run. Store this as a `run_metadata.json` alongside the output matrices.

2. **Decouple the quality filtering thresholds from container code**: Move thresholds (60% mapping rate, 3M minimum reads, etc.) to a configuration file or SSM Parameter Store. This allows tuning without rebuilding containers.

3. **Add a "re-process" capability**: Support re-running a specific tissue or specific failed samples without re-processing the entire dataset. The DynamoDB status tracking already supports this; add a Step Functions entry point that accepts a list of sample IDs.

4. **Consider Nextflow or Snakemake on AWS Batch**: For teams already familiar with bioinformatics workflow managers, wrapping the pipeline in Nextflow (which has native AWS Batch integration) would improve portability and make the pipeline accessible to bioinformaticians who may not be comfortable with Step Functions JSON definitions. However, this adds a dependency and another layer of abstraction.

---

## 13. Deployment Checklist

### Infrastructure (Terraform/CloudFormation)

- [ ] S3 bucket with lifecycle rules and versioning
- [ ] ECR repositories for 3 container images
- [ ] DynamoDB table with GSI on `tissue-status`
- [ ] AWS Batch compute environments (Spot + On-Demand)
- [ ] AWS Batch job definitions (3 job types)
- [ ] AWS Batch job queues (high-priority On-Demand, low-priority Spot)
- [ ] Step Functions state machine definitions
- [ ] IAM roles (Batch execution role, container task role with S3/DynamoDB access)
- [ ] CloudWatch dashboard and alarms
- [ ] SNS topic for alerts
- [ ] SQS Dead Letter Queue
- [ ] Custom AMI with STAR index on EBS

### Pre-Flight Validation

- [ ] STAR genome index built and uploaded to S3 + baked into AMI
- [ ] All 3 containers built, tested locally, and pushed to ECR
- [ ] Sample manifests generated for all 20 tissues
- [ ] DynamoDB table seeded with all sample records (status: QUEUED)
- [ ] Integration test passed on 10 samples
- [ ] Scaling test passed on 1 tissue (~400 samples)
- [ ] Cost alarms configured
- [ ] Batch `maxvCpus` set appropriately

### Execution

- [ ] Start orchestrator Step Functions execution
- [ ] Monitor CloudWatch dashboard
- [ ] Review DLQ daily for stuck samples
- [ ] After all tissues complete: validate output matrices
- [ ] Run cross-tissue QC (PCA, correlation with GTEx)
- [ ] Trigger S3 cleanup of intermediate FASTQs
- [ ] Export DynamoDB tracking table to S3 for archival

---

## 14. Timeline Estimate

| Week | Activity |
|---|---|
| 1 | Infrastructure setup (Terraform), container scaffolding, STAR index build |
| 2 | Implement and unit-test download container, implement alignment container |
| 3 | Unit-test alignment container, implement normalization container, integration test (10 samples) |
| 4 | Scaling test (1 tissue, 400 samples), fix issues, tune Spot strategy |
| 5–6 | Full-scale run (all 20 tissues), monitoring, handling failures |
| 7 | QC validation, cross-tissue analysis, documentation |
| **Total** | **~7 weeks** |
