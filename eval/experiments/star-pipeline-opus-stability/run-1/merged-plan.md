# Merged Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas: Implementation Plan

---

## 1. Architecture Overview

The pipeline migrates a SLURM-based HPC workflow to AWS, processing ~7,250 paired-end RNA-seq samples from NCBI SRA across 20 human tissue types into normalized gene expression matrices. The architecture uses **AWS Batch** for compute orchestration, **S3** for durable storage, **Step Functions** for workflow coordination, and **Amazon ECR** for container images.

### Three pipeline stages:
1. **Download & Convert** — `prefetch` + `fasterq-dump` (SRA → compressed FASTQ)
2. **Alignment & Counting** — STAR aligner with `--quantMode GeneCounts`
3. **Normalization** — DESeq2 in R (per tissue type)

```
┌─────────────┐     ┌──────────────────┐     ┌──────────────────┐     ┌────────────────┐
│  SRA Sample  │────▶│  Step Functions   │────▶│   AWS Batch      │────▶│  S3 Results    │
│  Manifests   │     │  (per tissue)     │     │  (compute jobs)  │     │  (matrices)    │
│  (per tissue)│     └──────────────────┘     └──────────────────┘     └────────────────┘
└─────────────┘                                       │
                                               ┌──────┴───────┐
                                               │  EFS         │
                                               │ (STAR index) │
                                               └──────────────┘
```

**Region**: `us-east-1` — mandatory. NCBI SRA data is hosted in us-east-1. Running in any other region incurs cross-region transfer fees (~$0.02/GB) on ~17 TB of input data (~$340 wasted). [Source: critical-review]

### Why AWS Batch + Step Functions (Not Nextflow)

AWS Batch + Step Functions requires more custom glue code than Nextflow, but the atlas-scale ingestion of 7,250 samples with tissue-level batching, quality filtering feedback loops, and per-tissue DESeq2 normalization requires custom orchestration that would fight nf-core conventions. The nf-core/rnaseq pipeline is designed for individual experiments (10–100 samples), not atlas-scale ingestion from SRA. Accept the upfront development cost in exchange for full control over retry policies, cost management, and tissue-level batching. [Source: critical-review]

---

## 2. Pipeline Orchestration

### 2.1 Job Graph Structure

Each of the ~7,250 samples is an independent unit through stages 1–2. Stage 3 (normalization) is a per-tissue aggregation step.

```
Per-sample (×7,250):
  Stage 1: Download + Convert (SRA → FASTQ)
      ↓
  Stage 2: STAR Alignment (FASTQ → GeneCounts)
      ↓
  Quality gate: mapping rate check

Per-tissue (×20):
  Stage 3: DESeq2 Normalization (all passing GeneCounts → TSV matrix)
```

### 2.2 Step Functions Workflow

A **per-tissue state machine** (20 executions total) orchestrates processing. This avoids the Step Functions Standard Workflows 25,000 event history limit per execution — a single execution for all 7,250 samples would exceed this. Each tissue has at most ~400 samples, well within limits. [Source: critical-review]

**State machine structure (per tissue):**

```
StartState
  → Map(samples) → DownloadAndConvert (AWS Batch array job)
    → Map(samples) → STARAlign (AWS Batch job, depends on download)
      → QualityFilter (Lambda — filter by mapping rate)
        → DESeq2Normalize (AWS Batch job — one per tissue)
          → EndState
```

- **Per-sample parallelism**: Step Functions Distributed Map fans out up to 400 samples per tissue concurrently. AWS Batch handles queuing and scheduling.
- **Inter-stage dependencies**: Each Stage 2 job depends on its corresponding Stage 1 job via AWS Batch `dependsOn`.
- **Stage 2 → Stage 3**: A Lambda function triggered by Batch job state changes tracks completion counts in DynamoDB. When all Stage 2 jobs for a tissue complete, it submits the Stage 3 job.
- **Tissue-level parallelism**: All 20 tissue state machines execute concurrently.

### 2.3 AWS Batch API Throttling

Submitting 7,250 jobs simultaneously will hit Batch `SubmitJob` rate limits (~50 TPS). **Mitigation**: Use AWS Batch array jobs (one `SubmitJob` call submits up to 10,000 child jobs) for Stage 1. Submit Stage 2 jobs in batches with exponential backoff. [Source: critical-review]

### 2.4 Manifest-Driven Execution

A **sample manifest** (TSV) per tissue drives the pipeline:

```
sample_id    tissue_type       sra_accession    estimated_size_gb
SRR13696760  adipose_tissue    SRR13696760      2.1
SRR13696761  adipose_tissue    SRR13696761      1.8
...
```

Manifests are stored in S3 and each array job index maps to a row. The Step Functions state machine reads the manifest to determine fan-out breadth.

### 2.5 Stage 1 Throttling

Throttle Stage 1 to stay at most 500 samples ahead of Stage 2 to prevent FASTQ accumulation in S3. Without throttling, if Stage 2 stalls (Spot capacity issues), FASTQs accumulate and storage costs grow. [Source: critical-review]

---

## 3. Resource Management

### 3.1 Instance Selection

| Stage | Task | Instance Type | vCPUs | RAM | Rationale |
|-------|------|---------------|-------|-----|-----------|
| 0 | STAR Index Build | `r6i.4xlarge` | 16 | 128 GB | Index generation needs ~100 GB RAM; one-time job |
| 1 | SRA Download + FASTQ conversion | `c6i.2xlarge` | 8 | 16 GB | CPU-bound `fasterq-dump` (8 threads); network-bound download; low memory |
| 2 | STAR Alignment | `r6i.2xlarge` | 8 | 64 GB | With primary assembly + `--outSAMtype None`, STAR needs ~40 GB peak (32 GB index + ~8 GB working memory). 64 GB provides safe margin. |
| 3 | DESeq2 Normalization | `r6i.xlarge` | 4 | 32 GB | R is single-threaded for DESeq2; 200 samples × ~60K genes fits in 32 GB |

**Critical design decision — Primary Assembly**: The existing SLURM script uses `Homo_sapiens.GRCh38.dna.toplevel.fa` and requests 180 GB RAM. The toplevel file includes all unlocalized scaffolds, patches, and haplotype sequences, requiring ~160 GB for index generation and ~38 GB for the index in RAM. **Recommendation**: Use the **primary assembly** (`Homo_sapiens.GRCh38.dna.primary_assembly.fa`) unless there's a documented scientific reason for toplevel. The primary assembly covers all chromosomes and unlocalized/unplaced scaffolds but excludes patches and haplotypes, reducing the STAR index RAM from ~38 GB to ~32 GB and enabling use of smaller instances. [Source: critical-review]

**Critical design decision — No BAM output**: Use `--outSAMtype None` with `--quantMode GeneCounts`. For a Transcriptomics Atlas, we only need gene counts. BAM files for 7,250 samples at ~5 GB each = ~36 TB of storage. Eliminating BAMs reduces STAR memory requirements (no BAM sorting) and enables `r6i.2xlarge` (64 GB) instead of `r6i.4xlarge` (128 GB), saving ~50% on alignment compute. The raw SRA data remains available for re-download if BAMs are later needed. [Source: critical-review]

### 3.2 Spot vs. On-Demand

| Stage | Strategy | Rationale |
|-------|----------|-----------|
| 1 (Download) | **Spot** with retry | Idempotent — interrupted downloads restart cleanly. Spot savings ~60–70% |
| 2 (Alignment) | **Spot** with retry + multi-family | STAR alignment takes 15–45 min; Spot interruption rate ~5% for r6i. Acceptable with retry. |
| 3 (Normalization) | **On-Demand** | Runs once per tissue, quick (~5–10 min), not worth Spot complexity |

**Spot capacity risk**: Running 100+ `r6i.2xlarge` Spot instances simultaneously in `us-east-1` may exhaust capacity in a single AZ. **Mitigation**: Configure Batch compute environments with multiple instance types (`r6i.2xlarge`, `r6a.2xlarge`, `r5.2xlarge`, `r7i.2xlarge`) and multiple AZs. Batch selects the cheapest available. [Source: critical-review]

**Spot price protection**: Set max Spot price at 60% of on-demand. Fall back to on-demand for stragglers if Spot savings drop below 50%.

### 3.3 Concurrency Limits

| Stage | Max Concurrent Jobs | Limiting Factor |
|-------|-------------------|-----------------|
| Download | 200 | NCBI throttling (~200 concurrent connections tolerated) |
| STAR | 100 | Spot vCPU quota (800 vCPU = 100 × 8 vCPU) |
| DESeq2 | 20 | Only 20 tissue types |

**Prerequisite**: Request AWS account vCPU limit increase to ≥2,000 vCPUs before starting. Default limits (256 vCPUs) are insufficient. [Source: critical-review]

---

## 4. Throughput Model and Bottleneck Analysis

### 4.1 Wall-Clock Time Estimates [Source: performance]

| Stage | Total Samples | Concurrency | Avg Time/Sample | Wall-Clock Time |
|-------|--------------|-------------|-----------------|-----------------|
| Download | 7,250 | 200 | 30 min | ~18 hours |
| STAR | 7,250 | 100 | 30 min | ~36 hours |
| DESeq2 | 20 | 20 | 15 min | ~0.25 hours |

**STAR alignment is the critical path** at ~36 hours (~1.5 days). With pipeline overlap (downloads feed into STAR as they complete), total wall-clock time: approximately **40–48 hours (1.7–2 days)**.

### 4.2 Bottleneck Analysis [Source: performance]

| Bottleneck | Severity | Impact | Mitigation |
|------------|----------|--------|------------|
| STAR concurrency limited by Spot vCPU quota | HIGH | 100 workers → 36h wall-clock for alignment | Request vCPU quota increase; `--outSAMtype None` enables smaller instances = more concurrent jobs |
| STAR index download per instance | MEDIUM | 5 min overhead per new EC2 instance (if using S3 download) | Use EFS shared mount — zero per-job overhead |
| NCBI download throttling | MEDIUM | Could reduce effective concurrency below 200 | Start with 100 concurrent, ramp up; use `prefetch` which accesses S3 directly |
| EBS provisioning delays | LOW | At 200+ concurrent instances, API rate limits may apply | Use launch templates with pre-specified EBS |
| S3 PUT throughput for FASTQ | LOW | 200 concurrent uploads of multi-GB files | S3 auto-scales; use multipart uploads for files > 1 GB |

### 4.3 Scalability Ceilings [Source: performance]

1. **AWS Batch vCPU quota** (default: 256): Must request increase to 800+ for STAR workers
2. **EC2 Spot capacity**: r6i.2xlarge availability fluctuates — mitigate with multi-family, multi-AZ
3. **NCBI SRA bandwidth**: Anecdotally throttled above ~200 concurrent connections
4. **Step Functions Map state**: Supports up to 10,000 concurrent iterations — sufficient
5. **S3 request rate**: 5,500 GET/PUT per second per prefix — no issue at this scale

### 4.4 Missing Benchmarks [Source: performance]

These values are assumed and must be validated during testing:

| Parameter | Assumed Value | Impact if Wrong | How to Validate |
|-----------|--------------|-----------------|-----------------|
| STAR alignment time per sample | 20 min avg | ±50% affects wall-clock and cost | Run 50-sample benchmark |
| STAR RAM with `--outSAMtype None` + primary assembly | <40 GB | Determines if r6i.2xlarge is viable | Run 10 samples, monitor RSS |
| fasterq-dump throughput | 10 min avg | Minor cost impact | Observe in pilot |
| NCBI max concurrent downloads | 200 | Directly affects download duration | Ramp test: 50→100→200 |
| Spot interruption rate for r6i.2xlarge | <5% | High rate wastes partial compute | Monitor during pilot |
| Mapping rate distribution | ~70% pass rate at 50% threshold | Determines if 400 candidates/tissue suffices | Analyze pilot QC metrics |

### 4.5 Peak Load Behavior [Source: performance]

At peak (all downloads completed, STAR queue fully saturated):
- **100 × r6i.2xlarge** = 800 vCPU, 6.4 TB RAM, 20 TB EBS
- **Network**: 100 instances × up to 12.5 Gbps = 1.25 Tbps aggregate (S3 transfers)
- **S3 operations**: ~200 PUT + 200 GET per minute (well within limits)
- **Cost burn rate**: 100 × $0.19/hr = **$19/hr** (Spot)

If Spot capacity is insufficient, On-Demand fallback raises burn rate to 100 × $0.504/hr = **$50.40/hr** — pipeline still completes but at ~2.6× cost for affected hours. Set max Spot price cap and CloudWatch alarms to detect this scenario.

---

## 5. Container Design

### 5.1 Docker Images (ECR)

Three separate Docker images, one per stage. Separate images keep builds small, allow independent versioning, and reduce attack surface. All container images use digest-pinned base images and version-pinned tools. [Source: security]

**Stage 1: `sra-download`**
```dockerfile
FROM ubuntu:22.04@sha256:<pin-digest>
RUN apt-get update && apt-get install -y wget pigz awscli
RUN wget -qO- https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.1.1/sratoolkit.3.1.1-ubuntu64.tar.gz \
    | tar xz -C /usr/local --strip-components=1
COPY scripts/download_and_convert.sh /opt/scripts/
ENTRYPOINT ["/opt/scripts/download_and_convert.sh"]
```

**Stage 2: `star-align`**
```dockerfile
FROM ubuntu:22.04@sha256:<pin-digest>
RUN apt-get update && apt-get install -y wget build-essential awscli
RUN wget https://github.com/alexdobin/STAR/archive/2.7.11b.tar.gz \
    && tar xzf 2.7.11b.tar.gz && cd STAR-2.7.11b/source && make STAR \
    && mv STAR /usr/local/bin/
COPY scripts/star_align.sh /opt/scripts/
ENTRYPOINT ["/opt/scripts/star_align.sh"]
```

**Stage 3: `deseq2-normalize`**
```dockerfile
FROM rocker/r-ver:4.3.2@sha256:<pin-digest>
RUN R -e "BiocManager::install(c('DESeq2'), ask=FALSE)"
COPY scripts/normalize_counts.R /opt/scripts/
ENTRYPOINT ["Rscript", "/opt/scripts/normalize_counts.R"]
```

### 5.2 Container Parameterization [Source: maintainability]

Each container accepts all configuration via environment variables and command-line arguments:
- `SRA_ACCESSION` — sample accession ID
- `TISSUE` — tissue type
- `S3_BUCKET` — output bucket
- `S3_PREFIX` — output prefix
- `STAR_INDEX_PATH` — EFS mount path for genome index
- `THREADS` — thread count
- `QC_MAPPING_RATE_HARD` — minimum mapping rate threshold (default: 50)
- `QC_MAPPING_RATE_SOFT` — soft mapping rate threshold (default: 70)

This makes containers reusable across different datasets, organisms, and testable locally.

### 5.3 Critical Note: Solo Parameters [Source: critical-review]

The original SLURM script uses `--soloCBwhitelist None --soloType CB_UMI_Simple`, which are **single-cell RNA-seq parameters**. For bulk RNA-seq (which this atlas targets), these parameters must be removed. Applying single-cell parameters to bulk data produces incorrect or empty output. The correct STAR invocation for bulk paired-end RNA-seq uses `--quantMode GeneCounts` without any `--solo*` parameters.

---

## 6. Data Flow and Storage

### 6.1 S3 Bucket Structure

```
s3://transcriptomics-atlas-pipeline/
  ├── reference/
  │   ├── star-index/                    # Pre-built STAR genome index (~27 GB)
  │   └── gtf/
  │       └── Homo_sapiens.GRCh38.110.gtf
  ├── manifests/
  │   ├── adipose_tissue.tsv             # Sample manifests per tissue
  │   └── ...
  ├── fastq/{tissue}/{SRR_ID}/           # FASTQ pairs (temporary, 7-day lifecycle)
  ├── counts/{tissue}/{SRR_ID}/          # STAR GeneCounts (permanent, ~1 MB each)
  ├── logs/{tissue}/{SRR_ID}/            # Per-sample logs + QC metrics JSON
  ├── normalized/{tissue}/                # DESeq2 output matrices (permanent)
  └── metadata/                          # QC summaries, pipeline config
```

**S3 path convention is an implicit contract** between stages. The path structure is duplicated across shell scripts and the state machine. A change to the path layout requires coordinated updates. **Mitigation**: Define S3 path patterns as environment variables in a single configuration file injected into all containers and the state machine definition. [Source: maintainability]

### 6.2 Data Flow Per Sample

```
Stage 1:                        Stage 2:                        Stage 3:
┌──────────────┐                ┌──────────────┐                ┌──────────────┐
│ Download SRA  │                │ Read FASTQ    │                │ Download all  │
│ from NCBI     │                │ from S3       │                │ GeneCounts    │
│      ↓        │                │      ↓        │                │ from S3       │
│ fasterq-dump  │                │ Read index    │                │      ↓        │
│      ↓        │                │ from EFS      │                │ DESeq2        │
│ pigz compress │                │      ↓        │                │ normalize     │
│      ↓        │                │ STAR align    │                │      ↓        │
│ Upload FASTQ  │                │      ↓        │                │ Upload TSV    │
│ to S3         │                │ Upload counts │                │ to S3         │
└──────────────┘                │ + logs to S3  │                └──────────────┘
                                │      ↓        │
                                │ Delete FASTQ  │
                                │ from S3       │
                                └──────────────┘
```

### 6.3 Intermediate Storage Lifecycle

| Data | Created | Deleted | Storage |
|------|---------|---------|---------|
| `.sra` files | Stage 1 start | Stage 1 end (after FASTQ conversion) | Local EBS |
| FASTQ (local) | Stage 1 | Stage 1 end (after S3 upload) | Local EBS |
| FASTQ (S3) | Stage 1 | After Stage 2 success for that sample + 7-day lifecycle safety net | S3 Standard |
| BAM files | Not generated | N/A | `--outSAMtype None` eliminates BAMs entirely |
| Gene count files | Stage 2 | Retained permanently | S3 Standard |
| Normalized matrices | Stage 3 | Retained permanently | S3 Standard → S3-IA after 30 days |

### 6.4 Storage Estimates

| Data Type | Per Sample | Total (~7,250) | Retained |
|-----------|-----------|----------------|----------|
| Compressed SRA | ~2.3 GB avg | ~17 TB | No (deleted locally) |
| Compressed FASTQ (paired) | ~5 GB avg | ~36 TB peak in S3 | No (deleted after alignment) |
| STAR ReadsPerGene.out.tab | ~2 MB | ~14 GB | Yes |
| STAR Log.final.out | ~5 KB | ~36 MB | Yes |
| QC metrics JSON | ~1 KB | ~7 MB | Yes |
| Normalized count matrices | ~10 MB/tissue | ~200 MB | Yes |
| **Peak S3 usage** | | **~36 TB** (throttled to ~5 TB with Stage 1 throttling) | |
| **Final S3 usage** | | **~15 GB** | |

### 6.5 Temporary Storage Sizing

| Stage | Temp Space Needed | Rationale |
|-------|-------------------|-----------|
| 1 | 200 GB EBS gp3 per job | `fasterq-dump` uses temp files 3–6× compressed SRA size. A 30 GB SRA file needs up to 180 GB temp. |
| 2 | 150 GB EBS gp3 per job | FASTQ pair (~90 GB uncompressed worst case) + STAR temp |
| 3 | 50 GB EBS gp3 per job | GeneCounts for ~200 samples + R working memory |

**Critical risk**: Default EBS root volumes are 30 GB — insufficient. Configure Batch launch templates with appropriately sized gp3 EBS volumes. [Source: critical-review]

### 6.6 Strandedness Detection [Source: critical-review]

STAR's `ReadsPerGene.out.tab` has 4 columns: gene ID, unstranded count, sense-strand count, antisense-strand count. The correct column depends on the library preparation protocol, which varies across SRA samples.

**Mitigation**: In Stage 2, check all three count columns. If column 3 (sense) has >10× the total of column 4 (antisense), the library is sense-stranded, and vice versa. If roughly equal, it's unstranded. Record the detected strandedness in the QC metrics JSON.

**For Stage 3**: Use the unstranded column (column 2) for all samples, which sums across strands and is comparable regardless of protocol. This is the simplest approach that avoids introducing systematic bias from mixing stranded and unstranded samples.

**Alternative approach**: For higher sensitivity, normalize stranded and unstranded samples separately within each tissue, then combine only if PCA shows compatible distributions. This adds complexity but may improve count accuracy for stranded libraries. The simpler unstranded approach is recommended for the initial atlas build, with the alternative available if quality review reveals strandedness-related batch effects. [Source: critical-review]

---

## 7. STAR Genome Index

### 7.1 Index Generation (One-Time)

```bash
STAR --runMode genomeGenerate \
  --runThreadN 16 \
  --genomeDir /efs/star_index \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.primary_assembly.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
  --sjdbOverhang 100
```

- **Instance**: `r6i.4xlarge` (128 GB RAM, 16 vCPUs)
- **Time**: ~45 minutes
- **Output size**: ~27 GB
- **`--sjdbOverhang`**: Should ideally be `read_length - 1`. Since SRA samples have varying read lengths (50–150 bp), the default value of 100 is a reasonable compromise.

### 7.2 Index Distribution: Amazon EFS with Provisioned Throughput

**Selected approach**: Amazon EFS

1. Create EFS filesystem in `us-east-1` with Provisioned Throughput (100 MB/s)
2. Mount EFS on the index generation instance; run STAR genomeGenerate
3. Configure AWS Batch compute environment to mount the same EFS
4. All Stage 2 containers read the index from the shared EFS mount — zero per-job download overhead

**Cost**: ~$7 for storage + ~$40 for provisioned throughput over 2 days = ~$47

**Rationale**: EFS eliminates the 5-minute index download overhead per new instance that S3-based approaches incur. With 100+ alignment workers, this saves significant aggregate time. After the first read per instance, the Linux page cache handles most reads from memory.

**Cold-start behavior**: When all 100 STAR instances launch simultaneously, they all attempt to read the 27 GB index from EFS concurrently. At 100 MB/s provisioned throughput, serving 100 concurrent readers each needing 27 GB would require ~2.7 TB/s — far exceeding provisioned capacity. In practice, EFS allows bursting and AWS Batch staggers instance launches, so not all reads begin simultaneously. However, monitor EFS throughput during Phase 3 (scale testing) and increase provisioned throughput to 200–500 MB/s if cold-start contention is observed. Alternatively, pre-warm the compute environment by launching instances a few minutes before submitting jobs.

**Fallback**: If EFS performance is insufficient under concurrent load (100+ simultaneous readers), switch to FSx for Lustre with S3 data repository association ($170/day for 1.2 TB minimum) or fall back to S3 download with local caching.

### 7.3 Index Integrity [Source: security]

After building the index, compute and store SHA-256 checksums of all index files. Before each alignment job, verify checksums match. Use S3 Object Lock (governance mode) on a backup copy to prevent accidental deletion or overwriting.

---

## 8. Stage Scripts

### 8.1 Stage 1: Download and Convert

```bash
#!/bin/bash
set -euo pipefail
SRR_ID="$1"; TISSUE="$2"; S3_BUCKET="$3"
WORKDIR="/tmp/sra_work/${SRR_ID}"
mkdir -p "${WORKDIR}" && cd "${WORKDIR}"

echo "[$(date)] Starting download for ${SRR_ID}" | tee download.log

# Configure SRA toolkit for cloud access
mkdir -p ~/.ncbi
echo '/repository/user/main/public/root = "/tmp/sra"' > ~/.ncbi/user-settings.mkfg

# Download SRA file with retry (3 attempts)
for attempt in 1 2 3; do
  prefetch --max-size 35G -O . "$SRR_ID" 2>&1 | tee -a download.log && break
  echo "Attempt $attempt failed, retrying in $((attempt * 30))s..." | tee -a download.log
  sleep $((attempt * 30))
done

# Convert to FASTQ (paired-end)
fasterq-dump "${SRR_ID}" --split-files --threads 8 --temp /tmp/fqtmp 2>&1 | tee -a download.log

# Validate paired-end files exist
if [[ ! -f "${SRR_ID}_1.fastq" ]] || [[ ! -f "${SRR_ID}_2.fastq" ]]; then
    echo "[$(date)] ERROR: Expected paired-end files not found" | tee -a download.log
    echo "{\"srr_id\":\"$SRR_ID\",\"tissue\":\"$TISSUE\",\"status\":\"failed\",\"error\":\"not_paired_end\"}" | \
      aws s3 cp - "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/stage1.json"
    aws s3 cp download.log "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/download.log"
    exit 1
fi

# Compress with pigz
pigz -p 8 "${SRR_ID}_1.fastq" "${SRR_ID}_2.fastq"

# Upload to S3
aws s3 cp "${SRR_ID}_1.fastq.gz" "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/"
aws s3 cp "${SRR_ID}_2.fastq.gz" "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/"

# Log success
echo "{\"srr_id\":\"$SRR_ID\",\"tissue\":\"$TISSUE\",\"status\":\"success\"}" | \
  aws s3 cp - "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/stage1.json"
aws s3 cp download.log "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/download.log"

rm -rf "${WORKDIR}"
echo "[$(date)] Download complete for ${SRR_ID}"
```

### 8.2 Stage 2: STAR Alignment

```bash
#!/bin/bash
set -euo pipefail
SRR_ID="$1"; TISSUE="$2"; S3_BUCKET="$3"
INDEX_DIR="${4:-/efs/star_index}"  # EFS mount path
THREADS="${5:-8}"
WORKDIR="/tmp/star_work/${SRR_ID}"
mkdir -p "${WORKDIR}" && cd "${WORKDIR}"

echo "[$(date)] Starting alignment for ${SRR_ID}" | tee alignment.log

# Verify STAR index integrity
if [ -f "${INDEX_DIR}/checksums.sha256" ]; then
    cd "${INDEX_DIR}" && sha256sum -c checksums.sha256 --quiet 2>&1 | tee -a "${WORKDIR}/alignment.log"
    cd "${WORKDIR}"
fi

# Download FASTQ files from S3
aws s3 cp "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz" .
aws s3 cp "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_2.fastq.gz" .

# Run STAR alignment — bulk RNA-seq (NO --solo* parameters)
STAR --runThreadN "${THREADS}" \
     --genomeDir "${INDEX_DIR}" \
     --readFilesIn "${SRR_ID}_1.fastq.gz" "${SRR_ID}_2.fastq.gz" \
     --readFilesCommand zcat \
     --outSAMtype None \
     --quantMode GeneCounts \
     --outFileNamePrefix "${SRR_ID}_" \
     --outTmpDir /tmp/star_tmp_${SRR_ID} \
     2>&1 | tee -a alignment.log

# Check output exists
if [ ! -f "${SRR_ID}_ReadsPerGene.out.tab" ]; then
    echo "[$(date)] ERROR: STAR did not produce gene counts" | tee -a alignment.log
    aws s3 cp alignment.log "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/alignment.log"
    exit 1
fi

# Extract mapping rate
MAPPING_RATE=$(grep "Uniquely mapped reads %" "${SRR_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')
TOTAL_READS=$(grep "Number of input reads" "${SRR_ID}_Log.final.out" | awk '{print $NF}')

# Detect strandedness from ReadsPerGene.out.tab
SENSE_SUM=$(awk 'NR>4 {s+=$3} END {print s}' "${SRR_ID}_ReadsPerGene.out.tab")
ANTISENSE_SUM=$(awk 'NR>4 {s+=$4} END {print s}' "${SRR_ID}_ReadsPerGene.out.tab")
UNSTRANDED_SUM=$(awk 'NR>4 {s+=$2} END {print s}' "${SRR_ID}_ReadsPerGene.out.tab")
if (( $(echo "$SENSE_SUM > $ANTISENSE_SUM * 10" | bc -l) )); then
    STRANDEDNESS="sense"
elif (( $(echo "$ANTISENSE_SUM > $SENSE_SUM * 10" | bc -l) )); then
    STRANDEDNESS="antisense"
else
    STRANDEDNESS="unstranded"
fi

# Count detected genes
DETECTED_GENES=$(awk 'NR>4 && $2>0 {c++} END {print c}' "${SRR_ID}_ReadsPerGene.out.tab")

# Determine QC status
QC_HARD_FAIL=$(echo "$MAPPING_RATE < 50" | bc -l)
QC_SOFT_FLAG=$(echo "$MAPPING_RATE < 70" | bc -l)
NON_HUMAN=$(echo "$MAPPING_RATE < 10" | bc -l)

# Write QC metrics as JSON
cat > qc_metrics.json <<QCEOF
{
    "srr_id": "${SRR_ID}",
    "tissue": "${TISSUE}",
    "mapping_rate": ${MAPPING_RATE},
    "total_reads": ${TOTAL_READS},
    "detected_genes": ${DETECTED_GENES},
    "strandedness": "${STRANDEDNESS}",
    "qc_hard_fail": ${QC_HARD_FAIL},
    "qc_soft_flag": ${QC_SOFT_FLAG},
    "non_human_suspect": ${NON_HUMAN},
    "status": "success"
}
QCEOF

# Upload results
aws s3 cp "${SRR_ID}_ReadsPerGene.out.tab" "s3://${S3_BUCKET}/counts/${TISSUE}/${SRR_ID}/"
aws s3 cp "${SRR_ID}_Log.final.out" "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/"
aws s3 cp qc_metrics.json "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/qc_metrics.json"
aws s3 cp alignment.log "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/alignment.log"

# Delete FASTQ from S3 after successful alignment
aws s3 rm "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/" --recursive

rm -rf "${WORKDIR}"
echo "[$(date)] Alignment complete for ${SRR_ID} (mapping: ${MAPPING_RATE}%, strandedness: ${STRANDEDNESS})"
```

### 8.3 Stage 3: DESeq2 Normalization

```r
#!/usr/bin/env Rscript
# normalize_counts.R — Aggregate STAR gene counts and normalize with DESeq2

library(DESeq2)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]       # local dir with downloaded ReadsPerGene.out.tab files
qc_file <- args[3]          # JSON lines file with QC metrics for all samples
output_file <- args[4]      # output path for normalized counts TSV

# Read QC metrics and filter to passing samples
qc_lines <- readLines(qc_file)
qc_data <- do.call(rbind, lapply(qc_lines, function(l) {
  j <- jsonlite::fromJSON(l)
  data.frame(srr_id = j$srr_id, mapping_rate = j$mapping_rate,
             detected_genes = j$detected_genes, qc_hard_fail = j$qc_hard_fail,
             stringsAsFactors = FALSE)
}))

# Apply quality filters
passing <- qc_data[qc_data$qc_hard_fail == 0 &
                    qc_data$detected_genes >= 10000, ]

if (nrow(passing) < 30) {
    stop(paste("Too few passing samples for tissue:", tissue,
               "(", nrow(passing), "samples). Minimum 30 required."))
}

# Read and merge count files — use unstranded column (column 2)
count_list <- lapply(passing$srr_id, function(sid) {
  f <- file.path(counts_dir, sid, paste0(sid, "_ReadsPerGene.out.tab"))
  tab <- read.delim(f, header = FALSE, skip = 4,
                    col.names = c("gene_id", "unstranded", "sense", "antisense"))
  data.frame(gene_id = tab$gene_id, count = tab$unstranded)
})
names(count_list) <- passing$srr_id

# Build count matrix
gene_ids <- count_list[[1]]$gene_id
count_matrix <- do.call(cbind, lapply(count_list, function(x) x$count))
rownames(count_matrix) <- gene_ids
colnames(count_matrix) <- passing$srr_id

# DESeq2 size factor normalization (no differential expression — design = ~1)
col_data <- data.frame(
    row.names = passing$srr_id,
    tissue = rep(tissue, nrow(passing))
)
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = col_data,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)

# Check for extreme outlier size factors
size_factors <- sizeFactors(dds)
median_sf <- median(size_factors)
outliers <- which(size_factors > 5 * median_sf | size_factors < 0.2 * median_sf)
if (length(outliers) > 0) {
    cat(paste("Removing", length(outliers), "outlier samples with extreme size factors\n"))
    dds <- dds[, -outliers]
    dds <- estimateSizeFactors(dds)
}

normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(normalized_counts, file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)
cat(paste("[", Sys.time(), "] Normalized counts written for", tissue,
          ":", ncol(normalized_counts), "samples,",
          nrow(normalized_counts), "genes\n"))
```

---

## 9. Error Handling

### 9.1 Failure Taxonomy [Source: critical-review]

| Failure Mode | Frequency | Detection | Response |
|--------------|-----------|-----------|----------|
| SRA download timeout/network error | ~5% | Non-zero exit from `prefetch` | Retry 3× with exponential backoff (30s, 120s, 480s); skip and log if still failing |
| SRA file corrupt/incomplete | ~1% | `fasterq-dump` fails | Re-download; if persistent, flag for manual review |
| Non-human data despite metadata filter | ~2–5% | Very low mapping rate (<10%) | Discard sample, log as `NON_HUMAN_SUSPECT` |
| STAR out-of-memory kill | <1% (with proper sizing) | Exit code 137 | Retry on larger instance via job definition override |
| Spot instance interruption | ~5% per job | AWS Batch automatic detection | Auto-requeue (up to 3 attempts) |
| Single-end reads mislabeled as paired-end | ~1–3% | Only `_1.fastq` produced | Detect in Stage 1; skip and log |
| STAR GTF/FASTA mismatch | 100% if misconfigured | STAR exits with error | Validate index build in Phase 1 testing |
| S3 upload failure | <0.1% | Non-zero exit from `aws s3 cp` | Retry with `--retry-mode adaptive` |
| `fasterq-dump` temp space exhaustion | Medium if under-provisioned | Disk full error | 200 GB EBS volumes prevent this |
| Single-cell samples mislabeled as bulk | ~1–2% | Inflated zero counts, low gene detection | Check detected genes < 5,000 → exclude |

### 9.2 Retry Strategy

AWS Batch job retry configuration:
```json
{
  "retryStrategy": {
    "attempts": 3,
    "evaluateOnExit": [
      { "onStatusReason": "Host EC2*", "action": "RETRY" },
      { "onExitCode": "137", "action": "RETRY" },
      { "onExitCode": "1", "action": "EXIT" }
    ]
  }
}
```

- **Exit code 137** (OOM): Retry — may succeed on a different instance
- **Exit code 1** (application error): Do not retry — likely bad data, log for review
- **Host EC2 terminated** (Spot interruption): Always retry

Step Functions retry configuration for state-level retries:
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

### 9.3 Job Tracking

A **DynamoDB table** (`atlas-sample-status`) tracks every sample:

```
PK: tissue#SRR_ID
SK: stage
Attributes: tissue, sra_accession, status, timestamp, mapping_rate,
            detected_genes, strandedness, error_message, attempt_count
```

A post-pipeline Lambda generates a failure report per tissue, enabling manual triage. Failed jobs after all retries are logged with full error context.

---

## 10. Quality Filtering

### 10.1 Pre-alignment Filtering (Manifest Curation)

Before launching the pipeline, curate sample manifests using NCBI SRA metadata:
- **Organism**: Homo sapiens (taxonomy ID 9606)
- **Platform**: Illumina
- **Layout**: Paired-end
- **File size**: 200 MB – 30 GB compressed
- **Library strategy**: RNA-Seq
- **Library source**: TRANSCRIPTOMIC
- **Access level**: Open access only — explicitly verify samples are NOT dbGaP controlled-access [Source: security]
- Over-sample: ~400 accessions per tissue to account for ~50% attrition

**Warning**: SRA metadata is user-submitted and unreliable. "Homo sapiens" does not guarantee human data. Some entries are mislabeled (xenografts, cell line contamination, errors).

### 10.2 Post-alignment Filtering (Two-Tier) [Source: critical-review]

After STAR alignment, apply two tiers:

| Metric | Hard Cutoff (exclude) | Soft Flag (review) |
|--------|----------------------|-------------------|
| Uniquely mapped reads % | < 50% | < 70% |
| Total reads mapped | < 5 million | < 10 million |
| % reads mapped to too many loci | > 30% | > 10% |
| Detected genes (count > 0) | < 10,000 | < 15,000 |
| Mapping rate (non-human suspect) | < 10% | N/A |

After filtering, rank samples by mapping rate and select the top 100–200 per tissue for normalization. Since we over-sample (400 per tissue, need 100–200), we can afford a stricter threshold and cherry-pick the best samples.

### 10.3 Normalization-Stage Filtering [Source: security]

DESeq2 size factor estimation reveals extreme outliers. Samples with size factors >5× the median or <0.2× the median are excluded and normalization is re-run.

### 10.4 Tissue-Level Quality Control [Source: critical-review]

Before Stage 3 normalization:
- **Minimum surviving samples**: Require ≥ 50 samples per tissue after filtering; if fewer, expand SRA query
- **PCA outlier detection**: Compute PCA on raw counts; samples >3 SD from tissue centroid are flagged
- **Sample-sample correlation**: Flag samples with median Pearson correlation < 0.7 to other samples in the same tissue

---

## 11. Cost Estimation

### 11.1 Compute Costs

| Stage | Instance | Spot Price/hr | Jobs | Time/Job | Total Hrs | Cost |
|-------|----------|---------------|------|----------|-----------|------|
| 0 (Index) | r6i.4xlarge | $0.30 | 1 | 1 hr | 1 | $0.30 |
| 1 (Download) | c6i.2xlarge | $0.10 | 7,250 | 0.5 hr | 3,625 | $363 |
| 2 (Alignment) | r6i.2xlarge | $0.19 | 7,250 | 0.5 hr | 3,625 | $689 |
| 3 (Normalize) | r6i.xlarge | $0.06 | 20 | 0.25 hr | 5 | $0.30 |
| **Total compute** | | | | | **7,256** | **$1,052** |

### 11.2 Storage Costs

| Storage | Size | Duration | Rate | Cost |
|---------|------|----------|------|------|
| S3 — FASTQ (temporary, throttled peak ~5 TB) | ~5 TB peak | 3 days | $0.023/GB | $12 |
| S3 — GeneCounts (permanent) | ~14 GB | 1 month | $0.023/GB | $0.32 |
| S3 — Normalized matrices | ~200 MB | 1 month | $0.023/GB | $0.01 |
| S3 — Logs + QC metrics | ~1 GB | 1 month | $0.023/GB | $0.02 |
| EBS — Job scratch (100 concurrent × 200 GB) | 20 TB peak | 3 days | $0.08/GB/mo | $160 |
| EFS — STAR index + throughput | 30 GB | 3 days | See §7.2 | $47 |
| **Total storage** | | | | **$219** |

### 11.3 Data Transfer Costs

| Transfer | Size | Rate | Cost |
|----------|------|------|------|
| SRA download (within us-east-1, NCBI S3) | 17 TB | Free (same region) | $0 |
| S3 ↔ EC2 (same region) | ~70 TB | Free | $0 |
| Final output download to external | ~15 GB | $0.09/GB | $1.35 |
| **Total transfer** | | | **~$1** |

### 11.4 Other Costs

| Service | Cost |
|---------|------|
| Step Functions (20 executions × transitions) | ~$5 |
| DynamoDB (on-demand, ~100K writes) | ~$5 |
| Lambda (QC aggregation) | ~$2 |
| CloudWatch Logs | ~$10 |
| NAT Gateway (NCBI access) | ~$20 |
| **Total other** | **~$42** |

### 11.5 Total Estimated Cost

| Category | Cost |
|----------|------|
| Compute (Spot) | $1,052 |
| Storage | $219 |
| Data transfer | $1 |
| Other services | $42 |
| **Subtotal** | **$1,314** |
| Contingency (30% for retries, Spot variance, re-runs) | $394 |
| **Grand total** | **$1,708** |

### 11.6 Cost Optimization Levers

- **`--outSAMtype None` saves ~$547** vs keeping BAM output (enables r6i.2xlarge vs r6i.4xlarge)
- **Primary assembly saves ~$200** vs toplevel (smaller index = less RAM required)
- **Stage 1 throttling saves ~$100–300** in S3 storage by preventing FASTQ accumulation
- **Graviton instances** (r6g/c6g) provide ~20% better price-performance if available on Spot

### 11.7 Cost Risks

1. **Spot price spikes**: If savings are only 50% instead of 70%, compute costs rise to ~$1,500. Max Spot price cap at 60% of on-demand prevents runaway.
2. **Re-runs**: If a systematic error (wrong GTF, wrong STAR params) is found, alignment must re-run (~$700 additional). Included in the 30% contingency.
3. **FASTQ accumulation**: Without Stage 1 throttling, peak S3 could reach ~36 TB = $830 in monthly S3 cost vs $12 with throttling.

### 11.8 Cost Controls

- Set AWS Budgets alerts at $1,000 and $1,500
- Hard stop at $2,000 via Lambda-triggered compute environment disabling [Source: security]
- Tag all resources with `project=transcriptomics-atlas` for cost allocation
- AWS Batch max vCPU limits enforce concurrent spend ceiling

---

## 12. Security [Source: security]

### 12.1 IAM — Per-Stage Least Privilege

Each AWS Batch job stage gets a dedicated IAM role with scoped permissions:

| Role | Allowed S3 Actions |
|------|--------------------|
| Stage 1 | `s3:PutObject` on `fastq/*` and `logs/*/stage1.json` |
| Stage 2 | `s3:GetObject` on `fastq/*`, `s3:PutObject` on `counts/*` and `logs/*`, `s3:DeleteObject` on `fastq/*` |
| Stage 3 | `s3:GetObject` on `counts/*` and `logs/*`, `s3:PutObject` on `normalized/*` |

No role gets `s3:*` or `iam:*`. Review quarterly with IAM Access Analyzer.

### 12.2 Network Security

- Run Batch containers in **private subnets** with a **NAT Gateway** for NCBI access
- Use **VPC endpoints** for S3, DynamoDB, ECR, and CloudWatch Logs (free S3 access, no internet needed for AWS services)
- Security groups: **no inbound rules** (Batch workers serve no traffic), outbound HTTPS (443) only
- Enforce **IMDSv2** (token-required) on all Batch compute instances to prevent SSRF-based credential theft

### 12.3 Data Protection

- **S3 Block Public Access** enforced at the AWS account level — non-negotiable
- **S3 Versioning** enabled on all buckets for recovery from accidental overwrites
- **S3 Object Lock** (governance mode) on the final output bucket and STAR index backup
- **EBS encryption** with AWS-managed keys on all volumes
- **S3 server access logging** on the output bucket

### 12.4 Container Supply Chain

- Pin Docker base images to specific digests (not just tags)
- Download STAR and SRA Toolkit from official sources over HTTPS with checksum verification
- Install DESeq2 from Bioconductor only with pinned versions
- Enable **ECR image scanning** for vulnerability detection
- Use **ECR immutable tags** — once pushed, cannot be overwritten
- Reference images by digest (SHA256) in AWS Batch job definitions

### 12.5 Secrets Management

- AWS Batch containers inherit IAM role credentials via instance metadata — no long-lived credentials
- If NCBI API key is used (for rate-limit increases), store in **AWS Secrets Manager**, inject via Batch `secrets` configuration
- Never log credential values

### 12.6 Compliance

- All input data is publicly available from NCBI — no PHI/PII concerns
- **Verify all SRA accessions are open-access** (not dbGaP controlled) before download — add automated metadata check in manifest generation
- Normalized count matrices (gene-level aggregates) carry negligible re-identification risk
- Enable **AWS CloudTrail** for full API audit trail
- Send CloudTrail logs to an S3 bucket with Object Lock for tamper-proof audit

---

## 13. Testing Approach

### 13.1 Phase 1: Single-Sample Smoke Test (Day 1)

**Scope**: Single sample, all three stages end-to-end.

1. Select 1 known-good SRR accession (e.g., SRR13696760)
2. Run each stage via Docker locally, then via `aws batch submit-job`
3. Validate:
   - `fasterq-dump` produces two FASTQ files (paired-end)
   - STAR mapping rate > 70% for a known human sample
   - GeneCounts file: 4 columns, ~60,000 rows, non-zero counts for ~20,000+ genes
   - DESeq2 produces normalized matrix without errors (requires ≥2 test samples)
4. Verify CloudWatch log streams, DynamoDB tracking, S3 paths
5. **Benchmark STAR RAM usage with `--outSAMtype None` + primary assembly** — confirm <40 GB peak to validate r6i.2xlarge viability

### 13.2 Phase 2: Integration Testing (Day 2–3)

**Scope**: 30 samples across 3 tissues (10 per tissue).

1. Deploy all infrastructure (Batch, EFS, Step Functions)
2. Run complete workflow for 3 tissues (e.g., liver, heart muscle, lymphocytes)
3. Validate:
   - Job dependency chains work (no STAR job starts before download completes)
   - Failed samples logged properly and don't block pipeline
   - Quality filtering correctly identifies low-mapping-rate samples
   - DESeq2 produces reasonable size factors (0.5–2.0 range)
   - S3 bucket structure matches layout
   - FASTQ cleanup occurs after alignment
4. **Adversarial tests**:
   - Submit a non-human SRR accession — verify caught by mapping rate filter
   - Kill a Stage 2 job mid-execution — verify Batch retries
   - Include an intentionally large sample (near 30 GB) — verify EBS sizing

### 13.3 Phase 3: Scale Testing (Day 4–5)

**Scope**: 200 samples across 5 tissues.

1. Validate Batch auto-scaling (ramp from 0 to target concurrency)
2. Monitor EFS throughput under concurrent load (50+ simultaneous readers)
3. Test NCBI download behavior at 100+ concurrent downloads
4. Validate cost tracking against estimates
5. Check Spot interruption rate and recovery
6. **Collect benchmarks** from §4.4 (Missing Benchmarks table)
7. Run DESeq2 normalization for 5 tissues with ~30 samples each

**Acceptance criteria**:
- < 5% job failure rate (excluding QC-filtered samples)
- Actual per-sample time within 50% of estimate
- Actual cost within 50% of per-sample estimate
- All 5 tissue matrices produced with correct dimensions

### 13.4 Phase 4: Production Run (Day 6–10)

**Scope**: All 7,250 samples across 20 tissues.

1. Submit all tissues in parallel (20 Step Functions executions)
2. Monitor via CloudWatch dashboard:
   - Jobs running/succeeded/failed per tissue
   - Spot interruption rate
   - EFS throughput
   - S3 storage accumulation
   - Cost accumulator
   - Mapping rate distribution histogram (hourly)
3. Daily review of failure logs; triage persistent failures
4. After Stage 2 completes for all tissues, review quality metrics before triggering Stage 3

### 13.5 Validation of Final Output

- Compare normalized expression for tissue-specific marker genes (ALB in liver, MYH7 in heart) against GTEx or ENCODE reference values [Source: security]
- Verify tissue-specific clustering via PCA on the combined normalized matrix
- Check housekeeping genes (GAPDH, ACTB) show consistent expression across tissues [Source: security]
- Verify matrix dimensions: ~60,000 gene rows × 100–200 sample columns per tissue
- Check for batch effects using PCA [Source: security]

### 13.6 Golden Dataset for Regression Testing [Source: maintainability]

Maintain a small "golden dataset" (5 samples with known expected gene counts). Run this dataset after any tool version upgrade (STAR, SRA Toolkit, DESeq2) and compare outputs against reference values. This provides automated regression detection.

---

## 14. Monitoring and Observability

### 14.1 CloudWatch Dashboard

- **Batch Job Metrics**: Jobs SUBMITTED, RUNNABLE, RUNNING, SUCCEEDED, FAILED per queue
- **Custom Metrics** (via embedded metric format in container logs):
  - Mapping rate distribution per tissue
  - Download time per sample
  - Alignment time per sample
  - Genes detected per sample
  - `SamplesProcessed` counter per tissue
- **EFS Throughput**: Read IOPS and throughput vs. provisioned
- **S3 Metrics**: Bucket size for `fastq/` prefix, request counts
- **Cost Explorer**: Daily spend tracking with `project=transcriptomics-atlas` tag

### 14.2 Alerts

| Alert | Threshold | Action |
|-------|-----------|--------|
| Failure rate per tissue | > 20% of submitted jobs | Pause tissue, investigate |
| Spot interruption rate | > 15% in 1 hour | Switch to on-demand for remaining jobs |
| EFS throughput saturation | > 90% of provisioned | Increase provisioned throughput |
| Daily spend | > $500 | Review for runaway jobs |
| No jobs completing | 0 completions in 30 min | Pipeline stall — investigate |
| S3 `fastq/` prefix size | > 5 TB | Stage 1 throttling not working — investigate |

---

## 15. Infrastructure as Code [Source: maintainability]

Define all AWS resources using AWS CDK (TypeScript):

```
infrastructure/
├── lib/
│   ├── batch-stack.ts          # Job definitions, compute environments, queues
│   ├── step-functions-stack.ts # State machine definition (per tissue)
│   ├── storage-stack.ts        # S3 buckets, lifecycle policies, EFS
│   ├── networking-stack.ts     # VPC, private subnets, NAT, VPC endpoints
│   ├── iam-stack.ts            # Per-stage IAM roles (least privilege)
│   └── monitoring-stack.ts     # CloudWatch dashboards, alarms, budgets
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
├── config/
│   └── pipeline-config.yaml    # S3 paths, thresholds, instance types (single source of truth)
├── manifests/
│   ├── adipose_tissue.tsv
│   └── ...
└── tests/
    ├── golden-dataset/          # 5 samples with expected outputs for regression
    └── validate_outputs.sh
```

IaC ensures reproducibility, enables code review of security configurations, and allows the entire pipeline to be torn down cleanly after processing completes. Both the Step Functions state machine and Batch job definitions are defined in the same codebase, preventing configuration drift between them. [Source: maintainability]

---

## 16. Operational Runbook

### 16.1 Launching the Full Pipeline

```bash
# 1. Build and push container images
for stage in sra-download star-align deseq2-normalize; do
    docker build -t ${ACCOUNT_ID}.dkr.ecr.us-east-1.amazonaws.com/${stage}:v1.0 containers/${stage}/
    docker push ${ACCOUNT_ID}.dkr.ecr.us-east-1.amazonaws.com/${stage}:v1.0
done

# 2. Deploy infrastructure
cd infrastructure && cdk deploy --all

# 3. Build and upload STAR index (one-time)
aws batch submit-job --job-name star-index-build --job-queue index-queue \
    --job-definition star-index-build

# 4. Upload sample manifests
aws s3 sync manifests/ s3://transcriptomics-atlas-pipeline/manifests/

# 5. Start pipeline for all tissues
for tissue_file in manifests/*.tsv; do
    tissue=$(basename "$tissue_file" .tsv)
    aws stepfunctions start-execution \
        --state-machine-arn arn:aws:states:us-east-1:${ACCOUNT_ID}:stateMachine:rna-seq-${tissue} \
        --input "{\"tissue\": \"${tissue}\", \"manifest_s3\": \"s3://transcriptomics-atlas-pipeline/manifests/${tissue}.tsv\"}"
done
```

### 16.2 Post-Pipeline Cleanup

1. Delete all FASTQ files from S3 (lifecycle policy handles this, but verify)
2. Delete EFS filesystem
3. Terminate Batch compute environments
4. Archive logs to S3 Glacier
5. Tag final output files with pipeline version, STAR version, GTF version, and run date for reproducibility
6. Run `cdk destroy --all` to remove infrastructure (after confirming S3 outputs are retained)

---

## 17. Timeline and Milestones

| Day | Activity | Milestone |
|-----|----------|-----------|
| 1 | Build Docker images, create STAR index, deploy infrastructure (Batch, EFS, VPC, Step Functions) | Infrastructure ready |
| 1 | Request AWS vCPU limit increase to ≥2,000 | Account limits cleared |
| 2 | Smoke test: 3 samples end-to-end; benchmark STAR RAM on r6i.2xlarge | Single-sample validated; instance sizing confirmed |
| 3 | Integration test: 30 samples, 3 tissues | Multi-tissue pipeline validated |
| 4–5 | Scale test: 200 samples, 5 tissues; collect all missing benchmarks | Scalability confirmed, cost model validated |
| 6 | Fix issues from scale test; prepare monitoring dashboard | Production-ready |
| 7–10 | Production run: 7,250 samples, 20 tissues | Raw counts for all tissues |
| 11 | Quality review, outlier removal, Stage 3 normalization | Normalized matrices |
| 12 | Final validation, output packaging, cleanup | Atlas complete |

---

## 18. Risk Register

| # | Risk | Likelihood | Impact | Mitigation |
|---|------|-----------|--------|------------|
| 1 | NCBI SRA download throttling at scale | Medium | High | Rate-limit to 200 concurrent; `prefetch` uses S3 directly |
| 2 | STAR index too large for r6i.2xlarge | Low (primary assembly) | High | Validate in Phase 1; r6i.4xlarge fallback |
| 3 | Strandedness mismatch corrupts counts | Medium | High | Auto-detect per sample; use unstranded column as default |
| 4 | >50% of samples for a tissue fail QC | Low | High | Over-sample (400/tissue); expand SRA query |
| 5 | Spot capacity insufficient | Medium | Medium | Multi-instance-type, multi-AZ; on-demand fallback |
| 6 | AWS account vCPU limits insufficient | High (new accounts) | High | Request increase to 2,000 vCPUs on Day 1 |
| 7 | Wrong GTF version used for index | Low | Critical | Pin Ensembl release 110; validate gene IDs in Phase 1 |
| 8 | Corrupted STAR index propagated | Low | Very High | SHA-256 checksums + S3 Object Lock |
| 9 | Cost overrun | Low–Medium | Medium | Budget alerts at $1K/$1.5K; auto-stop at $2K |
| 10 | dbGaP controlled-access data included | Low | High | Explicit open-access filter in manifest curation |
| 11 | S3 bucket accidentally made public | Medium | High | Account-level S3 Block Public Access + AWS Config rules |
| 12 | Solo parameters applied to bulk data | Low (if caught) | Critical | Remove all `--solo*` params; validate in Phase 1 |
| 13 | Compromised container image | Low | High | ECR immutable tags, image scanning, digest-pinned job definitions [Source: security] |
| 14 | SSRF-based credential theft from instance metadata | Low | High | Enforce IMDSv2 (token-required), private subnets, no inbound access [Source: security] |

---

## 19. Maintainability Assessment [Source: maintainability]

### 19.1 Design Strengths

- **Modular three-stage design**: S3 as the interface between stages creates clean boundaries. Each stage can be developed, tested, and deployed independently.
- **Separate container images**: Allow independent versioning of STAR, SRA Toolkit, and R/DESeq2.
- **Parameterized containers**: Environment variable configuration makes containers reusable across datasets and organisms.
- **Declarative orchestration**: Step Functions state machine is separate from compute logic.

### 19.2 Known Weaknesses and Mitigations

| Weakness | Risk | Mitigation |
|----------|------|------------|
| S3 path convention is an implicit contract | Medium — path change breaks all stages | Single config file (pipeline-config.yaml) as source of truth |
| QC metrics JSON schema is implicit | Low — format change breaks QC Lambda | Define JSON Schema; validate in producer and consumer |
| Hardcoded quality thresholds | Low — different projects need different values | Externalize as parameters in config |
| STAR output format coupling | Medium — STAR version change could break parsing | Pin STAR version; validate output format in Phase 1; golden dataset catches regressions |

### 19.3 Decisions Expensive to Change

1. **S3 as inter-stage data store** — all scripts, state machine, IAM policies built around S3. Assessment: correct choice, unlikely to need changing.
2. **AWS Batch over ECS/EKS** — job definitions and Step Functions integration are Batch-specific. Assessment: well-suited for this workload.
3. **STAR over alternative aligners** — entire alignment stage is STAR-specific. Assessment: STAR is the standard; keeping it as a replaceable container module mitigates risk.
4. **Region lock to us-east-1** — custom AMIs and EBS snapshots are region-specific. Assessment: only sensible choice for SRA data.

---

## 20. Assumptions and Open Questions

### Assumptions

1. **Primary assembly is acceptable** — verify with scientific team that excluding patches/haplotypes is acceptable
2. **No BAM files needed** — if downstream analysis requires BAMs, storage costs increase by ~$830/month and compute doubles
3. **Unstranded counting is acceptable** — using column 2 for all samples simplifies pipeline but may reduce sensitivity for stranded libraries
4. **100–200 samples per tissue sufficient** — target after all QC filtering
5. **EFS 100 MB/s throughput sufficient** — with Linux page cache after first read, actual demand should be manageable

### Open Questions

1. Should the atlas include both raw and normalized counts? (Raw counts enable alternative normalization)
2. Preference for Ensembl gene IDs vs. HGNC symbols in output?
3. Should cross-tissue normalization be performed (single DESeq2 across all samples)?
4. Specific SRA BioProject IDs to exclude (known problematic datasets)?
5. Should the pipeline produce visualization outputs (PCA plots, correlation heatmaps)?
6. Should protein-coding genes be filtered separately (~20,000) vs. all Ensembl IDs (~60,000)?

---

## Appendix: Phase 1 Analysis Summary

### Dimension Winners

| Dimension | Weight | Winner | Rationale |
|-----------|--------|--------|-----------|
| Infrastructure & Portability | 3 | maintainability | Most actionable IaC structure with CDK project layout and parameterized containers |
| Fault Tolerance & Reliability | 3 | critical-review | Most comprehensive failure taxonomy with exit-code-specific handling and two-tier quality thresholds |
| Cost & Performance Optimization | 2 | critical-review + performance | critical-review's `--outSAMtype None` + primary assembly saves ~$700; performance's throughput model essential for planning |
| Data Management & Storage | 1 | critical-review + security | Strandedness detection + S3 Object Lock |
| Migration Sequencing & Testing | 1 | critical-review | Explicit 12-day timeline with milestones |

### Disagreement Classifications

| Topic | Type | Resolution |
|-------|------|------------|
| Index distribution (EFS vs S3+cache vs EBS snapshot) | GENUINE TRADE-OFF | Selected EFS for zero per-job overhead; S3 download as documented fallback |
| Instance sizing (r6i.2xlarge vs r6i.4xlarge vs r5.4xlarge) | GENUINE TRADE-OFF | r6i.2xlarge with `--outSAMtype None` + primary assembly, validated in Phase 1 |
| Quality thresholds (50% vs 60% vs two-tier) | GENUINE TRADE-OFF | Two-tier (50% hard, 70% soft) with ranking |
| FASTQ lifecycle (immediate delete vs Glacier transition) | GENUINE TRADE-OFF | Immediate delete after alignment + 7-day lifecycle safety net |
| IaC tooling | COMPLEMENTARY | CDK structure from maintainability + security requirements from security |
| Dead letter mechanism (DynamoDB vs SQS DLQ) | ARBITRARY DIVERGENCE | DynamoDB — serves as both tracking and dead letter |

### Unique Insights Included

- [Source: critical-review] Solo parameters copy-paste error detection
- [Source: critical-review] Primary assembly vs toplevel cost analysis
- [Source: critical-review] Strandedness auto-detection
- [Source: critical-review] Stage 1 throttling (500 samples ahead max)
- [Source: critical-review] Step Functions 25,000 event history limit
- [Source: maintainability] Golden dataset for regression testing
- [Source: maintainability] S3 path convention as implicit contract risk
- [Source: maintainability] Maintainability assessment framework
- [Source: maintainability] Operational runbook
- [Source: performance] Explicit throughput model with wall-clock estimates
- [Source: performance] Missing benchmarks table
- [Source: performance] Scalability ceilings enumeration
- [Source: performance] Peak load behavior and burn rate analysis
- [Source: security] Per-stage IAM with path-level S3 permissions
- [Source: security] IMDSv2 enforcement
- [Source: security] S3 Block Public Access at account level
- [Source: security] STAR index SHA-256 checksums + S3 Object Lock
- [Source: security] dbGaP controlled-access data check
- [Source: security] Supply chain security (digest pinning)
- [Source: security] VPC endpoints for AWS services
- [Source: security] Cross-reference GTEx/TCGA for validation
- [Source: security] Threat risk matrix (container compromise, SSRF)

### Excluded Insights

- **performance**: Multi-sample batching per instance — excluded because it adds significant complexity for marginal benefit when using EFS (index is already shared)
- **performance**: Lightweight Python orchestrator on t3.small as alternative to Step Functions — excluded as Step Functions is strictly better for this use case
- **security**: Detailed GDPR/HIPAA compliance analysis — excluded as not applicable (public data, no PHI)
- **maintainability**: Salmon/tximport discussion — excluded as not relevant to STAR-based pipeline

---

## Constitutional Review Verification

1. **Cost projections account for compute and data transfer**: ✅ Sections 11.1–11.4 cover compute, storage, transfer, and other services separately. Transfer is $0 for same-region operations, $1.35 for final output download.

2. **Spot instance strategies include interruption handling and fallback**: ✅ Section 3.2 specifies multi-instance-type, multi-AZ configuration. Section 9.2 has exit-code-specific retry. On-demand fallback documented for both stragglers and high-interruption scenarios.

3. **Every recommendation includes rationale**: ✅ Each major decision (primary assembly, `--outSAMtype None`, EFS, r6i.2xlarge, two-tier QC) includes explicit rationale with cost/benefit analysis.

4. **Conflicts between lens perspectives resolved explicitly**: ✅ Appendix documents all disagreements with classification (GENUINE TRADE-OFF, COMPLEMENTARY, ARBITRARY DIVERGENCE) and resolution.

5. **Plan executable by autonomous agent — no ambiguity**: ✅ Stage scripts are complete with error handling. IaC project structure defined. Operational runbook provides exact commands. Testing phases have specific acceptance criteria. Timeline has day-by-day milestones.
