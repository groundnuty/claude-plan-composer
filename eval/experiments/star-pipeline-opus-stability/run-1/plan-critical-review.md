# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas: Implementation Plan with Critical Review

---

## 1. Architecture Overview

### Proposed Architecture

The pipeline uses **AWS Batch** as the orchestration layer, with **S3** for durable storage, **Docker containers** for tool packaging, and **Step Functions** for workflow coordination across the three stages: SRA download/conversion, STAR alignment, and DESeq2 normalization.

```
┌────────────────┐     ┌─────────────────┐     ┌──────────────────┐     ┌────────────────┐
│  SRA Metadata   │────>│  Step Functions  │────>│   AWS Batch      │────>│  S3 Results    │
│  (sample lists) │     │  (orchestrator)  │     │  (compute jobs)  │     │  (matrices)    │
└────────────────┘     └─────────────────┘     └──────────────────┘     └────────────────┘
                                                       │
                                               ┌───────┴───────┐
                                               │  EFS / FSx    │
                                               │ (STAR index)  │
                                               └───────────────┘
```

**Region**: `us-east-1` — mandatory, since NCBI SRA data is hosted there. Running in any other region would incur cross-region transfer fees (~$0.02/GB) on 17 TB of input data alone (~$340 wasted).

### Devil's Advocate: Why Not Nextflow/Snakemake?

AWS Batch + Step Functions gives full control but requires significant custom glue code. **Nextflow with AWS Batch** is the de facto standard for genomics on AWS: it handles retry logic, container orchestration, S3 staging, and DAG resolution out of the box. The nf-core/rnaseq pipeline already implements STAR alignment with best practices.

**Counter-argument**: nf-core/rnaseq is designed for individual experiments (10–100 samples), not atlas-scale ingestion of 7,250 samples from SRA. The SRA download step, tissue-level batching, quality filtering feedback loop, and DESeq2 normalization across tissue cohorts require custom orchestration that would fight nf-core conventions. A hybrid approach — Nextflow for per-sample processing, Step Functions for tissue-level orchestration — adds complexity without clear benefit.

**Recommendation**: Use **AWS Batch with Step Functions** for orchestration. Accept the upfront development cost in exchange for full control over retry policies, cost management, and tissue-level batching. However, keep Nextflow as a fallback if the Step Functions approach proves too brittle during testing.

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
  Quality gate: mapping rate ≥ 60%?

Per-tissue (×20):
  Stage 3: DESeq2 Normalization (all passing GeneCounts → TSV matrix)
```

### 2.2 Step Functions Workflow

A **parent state machine** iterates over the 20 tissue types. For each tissue, it:
1. Submits an array job (AWS Batch) of up to 400 Stage 1 jobs
2. On completion of each Stage 1 job, a **DynamoDB trigger** (via EventBridge) submits the corresponding Stage 2 job
3. A **Wait + Poll** state watches for all Stage 2 jobs in the tissue cohort to finish
4. Submits a single Stage 3 job per tissue

**Critical risk — Step Functions execution history limit**: Step Functions Standard Workflows have a 25,000 event history limit per execution. With 7,250 samples × multiple state transitions, a single execution will exceed this. **Mitigation**: Use one Step Functions execution per tissue (20 executions), not one for the entire pipeline. Each tissue has at most 400 samples, well within limits.

**Critical risk — AWS Batch API throttling**: Submitting 7,250 jobs simultaneously will hit Batch `SubmitJob` rate limits (typically ~50 TPS). **Mitigation**: Submit in batches of 200 with exponential backoff; use AWS Batch array jobs (one `SubmitJob` call submits up to 10,000 child jobs).

### 2.3 Dependency Management

- Stage 1 → Stage 2: AWS Batch job dependencies (`dependsOn` parameter). Each Stage 2 job depends on its corresponding Stage 1 job.
- Stage 2 → Stage 3: A **Lambda function** triggered by Batch job state changes tracks completion counts in DynamoDB. When all Stage 2 jobs for a tissue are complete (or failed), it submits the Stage 3 job.

### Devil's Advocate: Array Jobs vs. Individual Jobs

Array jobs are cheaper to submit but share a single job definition. If individual samples need different resource allocations (e.g., a 30 GB SRA file needs more disk than a 200 MB one), array jobs can't accommodate this heterogeneity.

**Counter-argument**: Resource allocation can be set conservatively for the worst case within each stage. The waste from over-provisioning small samples is less costly than the engineering complexity of per-sample job definitions. For Stage 1, the variance matters most (200 MB–30 GB), but even the largest files complete within the same time/resource envelope if we provision for the 95th percentile.

---

## 3. Resource Management

### 3.1 Instance Selection

| Stage | Task | Instance Type | vCPUs | RAM | Rationale |
|-------|------|---------------|-------|-----|-----------|
| 1 | SRA Download + FASTQ conversion | `c6i.2xlarge` | 8 | 16 GB | CPU-bound `fasterq-dump` (8 threads); network-bound download; low memory |
| 2 | STAR Alignment | `r6i.4xlarge` | 16 | 128 GB | STAR genome index requires ~32 GB RAM for primary assembly; 16 threads for alignment |
| 3 | DESeq2 Normalization | `r6i.xlarge` | 4 | 32 GB | R is single-threaded for DESeq2; 100–200 samples × ~60K genes fits in 32 GB |

**Critical challenge — STAR with GRCh38 toplevel**: The existing SLURM script uses `Homo_sapiens.GRCh38.dna.toplevel.fa` and requests 180 GB RAM. The toplevel file includes all unlocalized scaffolds, patches, and haplotype sequences, requiring ~160 GB for index generation and ~38 GB for the resulting index in RAM during alignment. This pushes alignment instances to `r6i.8xlarge` (256 GB, $2.016/hr on-demand) or requires switching to the **primary assembly** (~32 GB index).

**Recommendation**: Use the **primary assembly** (`Homo_sapiens.GRCh38.dna.primary_assembly.fa`) unless there's a documented scientific reason for using toplevel. The primary assembly covers all chromosomes and unlocalized/unplaced scaffolds but excludes patches and haplotypes. This reduces the STAR index RAM from ~38 GB (toplevel without GTF annotations) to ~32 GB, enabling use of `r6i.4xlarge` (128 GB, $1.008/hr).

**Devil's Advocate — Is 128 GB overkill for 32 GB index?** STAR loads the index into shared memory (~32 GB) plus needs working memory for alignment (~10–15 GB with 16 threads). Peak usage will be ~45–50 GB. A `r6i.2xlarge` (64 GB) would suffice for a single alignment.

**Counter-argument**: AWS Batch may schedule multiple containers on the same instance. Leaving headroom for the OS, Docker overhead, and potential co-scheduling is prudent. If we lock each alignment job to exclusive instance access, `r6i.2xlarge` (64 GB) is viable and saves 50% on compute cost. **Revised recommendation**: Use `r6i.2xlarge` with exclusive placement for Stage 2.

### 3.2 Spot vs. On-Demand

| Stage | Recommendation | Rationale |
|-------|---------------|-----------|
| 1 (Download) | **Spot** (with retry) | Idempotent — interrupted downloads can restart. Spot savings ~60–70% |
| 2 (Alignment) | **Spot** (with retry + checkpointing) | STAR alignment takes 15–45 min per sample; Spot interruption rate for r6i is ~5%. Acceptable with retry. |
| 3 (Normalization) | **On-Demand** | Runs once per tissue, quick (~5–10 min), not worth Spot complexity |

**Critical risk — Spot capacity**: Running 100+ `r6i.2xlarge` Spot instances simultaneously in `us-east-1` may exhaust capacity in a single AZ. **Mitigation**: Configure the Batch compute environment with multiple instance types (`r6i.2xlarge`, `r6a.2xlarge`, `r5.2xlarge`, `r7i.2xlarge`) and multiple AZs. Batch will select the cheapest available.

### 3.3 Concurrency Limits

Running all 7,250 samples simultaneously is theoretically possible but practically unwise:
- AWS account default limits: 256 vCPUs per Batch compute environment (must request increase)
- SRA download bandwidth: NCBI may throttle aggressive parallel downloads
- Cost spike: 500 simultaneous Spot instances at $0.30/hr each = $150/hr

**Recommendation**: Limit concurrent Stage 2 jobs to **100** (1,600 vCPUs), processing ~200 samples/hour. The full dataset completes in ~36 hours of alignment time. Stage 1 can run with higher concurrency (200) since it's cheaper and faster.

---

## 4. Storage Architecture

### 4.1 Storage Tiers

| Data | Storage | Lifecycle |
|------|---------|-----------|
| SRA files (downloaded) | S3 Standard | Delete after FASTQ conversion succeeds |
| FASTQ files | S3 Standard or EBS | Delete after alignment succeeds |
| STAR GeneCounts | S3 Standard | Permanent (small: ~1 MB per sample) |
| BAM files | Not generated | See note below |
| Normalized matrices | S3 Standard → S3-IA after 30 days | Permanent |
| STAR genome index | **EFS or FSx for Lustre** | Permanent during pipeline run, delete after |
| Processing logs | S3 Standard → Glacier after 90 days | Permanent |

**Critical design decision — BAM files**: The existing STAR script produces `--outSAMtype BAM SortedByCoordinate`, which generates coordinate-sorted BAM files. For a Transcriptomics Atlas, we only need GeneCounts (from `--quantMode GeneCounts`). BAM files for 7,250 samples at ~5 GB each = ~36 TB of storage. **Recommendation**: Use `--outSAMtype None` and rely solely on `--quantMode GeneCounts` to avoid generating BAMs. This eliminates ~36 TB of intermediate storage.

**Devil's Advocate**: Discarding BAMs means we can't go back for transcript-level analysis, variant calling, or quality inspection of individual alignments. If a systematic issue is discovered later (e.g., wrong GTF version), re-running alignment is required.

**Counter-argument**: At $0.023/GB/month, storing 36 TB of BAMs costs ~$830/month. For a one-time atlas build, this is wasteful. The raw SRA data remains available for re-download. Accept the re-computation risk.

### 4.2 STAR Index Distribution

The STAR genome index (~30 GB for primary assembly) must be available to every alignment worker. Options:

| Approach | Pros | Cons |
|----------|------|------|
| **S3 download per job** | Simple, no shared filesystem | ~30 GB download per job × 7,250 = 217 TB transferred; adds 2–5 min per job |
| **EFS (Elastic File System)** | Shared, persistent, POSIX-compatible | Throughput scales with size; at 30 GB, baseline throughput is only 1.5 MB/s (Bursting mode). Need Provisioned Throughput. |
| **FSx for Lustre linked to S3** | High throughput (hundreds of MB/s), POSIX | Minimum 1.2 TB capacity; $0.14/GB/month; overkill for 30 GB |
| **Pre-baked AMI** | Zero startup cost per job; index on EBS | Requires custom AMI management; AMI limit per region |
| **EBS snapshot** | Faster than S3 download; per-instance | Snapshot restore time; one EBS per instance |

**Recommendation**: **Amazon EFS with Provisioned Throughput** (100 MB/s provisioned). Cost: ~$6/month for 30 GB storage + ~$600/month for provisioned throughput. But we only need it for ~2 days, so ~$40 total. All Batch instances mount the EFS filesystem; the index is read once from shared storage.

**Alternative — Pre-baked AMI**: Build a custom AMI with the STAR index pre-loaded on a local EBS volume. Each Batch instance launches with the index already on disk. No network transfer at job start. **Trade-off**: AMI maintenance burden and potential staleness if index changes. For a one-time pipeline run, this is actually simpler than EFS.

**Revised recommendation**: For initial testing, use **S3 download to local EBS** (simple, no infrastructure). For production run, use **EFS with Provisioned Throughput** to avoid 7,250 redundant downloads.

### 4.3 Temporary Storage Sizing

| Stage | Input | Output | Temp Space Needed |
|-------|-------|--------|-------------------|
| 1 | SRA file (0.2–30 GB) | FASTQ pair (0.5–90 GB uncompressed) | ~100 GB per job (worst case) |
| 2 | FASTQ pair + index | GeneCounts (~1 MB) | ~120 GB per job (FASTQ + STAR temp) |
| 3 | GeneCounts × 200 samples | TSV matrix | ~2 GB per tissue |

**Critical risk — `fasterq-dump` temp space**: `fasterq-dump` uses temporary files during conversion that can be 3–6× the compressed SRA size. A 30 GB SRA file may need 90–180 GB of temp space. Default EBS root volumes are 30 GB.

**Mitigation**: Configure Batch launch templates with **200 GB gp3 EBS volumes** for Stage 1 and Stage 2 jobs. At $0.08/GB/month, a 200 GB volume costs ~$0.50/day. For 100 concurrent jobs over 2 days, total EBS cost: ~$100.

### 4.4 Data Flow Between Stages

```
Stage 1:                       Stage 2:                       Stage 3:
┌─────────────┐               ┌─────────────┐               ┌─────────────┐
│ Download SRA │               │ Download FASTQ│              │ Download     │
│ from NCBI    │               │ from S3       │              │ GeneCounts   │
│      ↓       │               │      ↓        │              │ from S3      │
│ fasterq-dump │               │ STAR align    │              │      ↓       │
│      ↓       │               │      ↓        │              │ DESeq2       │
│ Upload FASTQ │               │ Upload counts │              │ normalize    │
│ to S3        │               │ to S3         │              │      ↓       │
│ Delete SRA   │               │ Delete FASTQ  │              │ Upload TSV   │
└─────────────┘               │ from S3       │              │ to S3        │
                               └─────────────┘               └─────────────┘
```

**S3 bucket structure**:
```
s3://transcriptomics-atlas-pipeline/
  ├── fastq/{tissue}/{SRR_ID}/          # FASTQ pairs (temporary)
  ├── counts/{tissue}/{SRR_ID}/         # STAR GeneCounts (permanent)
  ├── logs/{tissue}/{SRR_ID}/           # Per-sample logs (permanent)
  ├── normalized/{tissue}/               # DESeq2 output matrices (permanent)
  ├── reference/                         # Genome index archive
  └── metadata/                          # Sample lists, QC summaries
```

---

## 5. Container Design

### 5.1 Docker Images

Three Docker images, one per stage:

**Stage 1: `sra-download`**
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget
RUN wget -O sratoolkit.tar.gz https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/current/sratoolkit.current-ubuntu64.tar.gz \
    && tar xzf sratoolkit.tar.gz && mv sratoolkit*/bin/* /usr/local/bin/
RUN apt-get install -y awscli pigz
COPY stage1_download.sh /opt/
ENTRYPOINT ["/opt/stage1_download.sh"]
```

**Stage 2: `star-align`**
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget build-essential
RUN wget https://github.com/alexdobin/STAR/archive/2.7.11b.tar.gz \
    && tar xzf 2.7.11b.tar.gz && cd STAR-2.7.11b/source && make STAR \
    && mv STAR /usr/local/bin/
RUN apt-get install -y awscli
COPY stage2_align.sh /opt/
ENTRYPOINT ["/opt/stage2_align.sh"]
```

**Stage 3: `deseq2-normalize`**
```dockerfile
FROM bioconductor/bioconductor_docker:RELEASE_3_18
RUN R -e "BiocManager::install(c('DESeq2', 'readr', 'dplyr'))"
RUN apt-get install -y awscli
COPY stage3_normalize.R /opt/
COPY stage3_run.sh /opt/
ENTRYPOINT ["/opt/stage3_run.sh"]
```

### 5.2 Stage Scripts

**Stage 1 (`stage1_download.sh`)** — Core logic:
```bash
#!/bin/bash
set -euo pipefail
SRR_ID=$1; TISSUE=$2; S3_BUCKET=$3

# Configure SRA toolkit for cloud access
mkdir -p ~/.ncbi
echo '/repository/user/main/public/root = "/tmp/sra"' > ~/.ncbi/user-settings.mkfg

# Download with retry (3 attempts)
for attempt in 1 2 3; do
  prefetch --max-size 35G -O /tmp/sra "$SRR_ID" && break
  echo "Attempt $attempt failed, retrying..." && sleep $((attempt * 30))
done

# Convert to FASTQ
fasterq-dump --split-files --threads 8 --temp /tmp --outdir /tmp/fastq "$SRR_ID"

# Compress FASTQs
pigz -p 8 /tmp/fastq/${SRR_ID}_1.fastq /tmp/fastq/${SRR_ID}_2.fastq

# Upload to S3
aws s3 cp /tmp/fastq/${SRR_ID}_1.fastq.gz s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/
aws s3 cp /tmp/fastq/${SRR_ID}_2.fastq.gz s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/

# Log success
echo "{\"srr_id\":\"$SRR_ID\",\"tissue\":\"$TISSUE\",\"status\":\"success\"}" | \
  aws s3 cp - s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/stage1.json
```

**Stage 2 (`stage2_align.sh`)** — Core logic:
```bash
#!/bin/bash
set -euo pipefail
SRR_ID=$1; TISSUE=$2; S3_BUCKET=$3; INDEX_DIR=$4  # INDEX_DIR = EFS mount or local path

# Download FASTQs from S3
aws s3 cp s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/ /tmp/fastq/ --recursive

# Run STAR alignment with GeneCounts
STAR \
  --runThreadN 16 \
  --genomeDir "$INDEX_DIR" \
  --readFilesIn /tmp/fastq/${SRR_ID}_1.fastq.gz /tmp/fastq/${SRR_ID}_2.fastq.gz \
  --readFilesCommand zcat \
  --outSAMtype None \
  --quantMode GeneCounts \
  --outFileNamePrefix /tmp/star/${SRR_ID}_ \
  --outTmpDir /tmp/star_tmp

# Extract mapping rate from Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" /tmp/star/${SRR_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')

# Upload results
aws s3 cp /tmp/star/${SRR_ID}_ReadsPerGene.out.tab s3://${S3_BUCKET}/counts/${TISSUE}/${SRR_ID}/
aws s3 cp /tmp/star/${SRR_ID}_Log.final.out s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/

# Log with mapping rate
echo "{\"srr_id\":\"$SRR_ID\",\"tissue\":\"$TISSUE\",\"mapping_rate\":${MAPPING_RATE},\"status\":\"success\"}" | \
  aws s3 cp - s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/stage2.json

# Quality gate — signal failure if mapping rate too low
if (( $(echo "$MAPPING_RATE < 60" | bc -l) )); then
  echo "LOW_MAPPING_RATE: $MAPPING_RATE%" >&2
  # Don't exit 1 — we still uploaded the counts for review
fi
```

**Critical note on the existing STAR script**: The original SLURM script uses `--soloCBwhitelist None --soloType CB_UMI_Simple`, which are **single-cell RNA-seq parameters**. For bulk RNA-seq (which this atlas targets), these parameters must be removed. This appears to be a copy-paste error in the original scripts — applying single-cell parameters to bulk data will produce incorrect or empty output.

**Recommendation**: Remove all `--solo*` parameters. The correct STAR invocation for bulk paired-end RNA-seq is as shown in the Stage 2 script above.

---

## 6. Error Handling

### 6.1 Failure Taxonomy

| Failure Mode | Frequency | Detection | Response |
|--------------|-----------|-----------|----------|
| SRA download timeout/network error | ~5% of samples | Non-zero exit from `prefetch` | Retry 3× with backoff; if still failing, skip and log |
| SRA file corrupt/incomplete | ~1% | `fasterq-dump` fails | Re-download; if persistent, flag for manual review |
| Non-human data (despite SRA metadata filter) | ~2–5% | Very low mapping rate (<20%) | Discard sample, log as metadata false positive |
| STAR out-of-memory kill | <1% (if sized correctly) | OOM killer / exit code 137 | Retry on larger instance; investigate if recurring |
| Spot instance interruption | ~5% per 2-hour job | AWS 2-minute warning signal | Job auto-retried by Batch (up to 3 attempts) |
| Single-end reads mislabeled as paired-end | ~1–3% | `fasterq-dump` produces only `_1.fastq` | Detect in Stage 1; skip or run single-end alignment |
| STAR GTF/FASTA mismatch | 100% if misconfigured | STAR exits with error | Validate index build once during setup |
| S3 upload failure | <0.1% | Non-zero exit from `aws s3 cp` | Retry with exponential backoff |

### 6.2 Retry Strategy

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

- **Exit code 137** (OOM): Retry — may succeed on a different instance with less memory pressure
- **Exit code 1** (application error): Do not retry — likely bad data, log for review
- **Host EC2 terminated** (Spot interruption): Always retry

### 6.3 Dead Letter Queue

Failed jobs after all retries are logged to a DynamoDB table:
```
Table: pipeline-failures
  PK: tissue#SRR_ID
  SK: stage
  Attributes: error_message, exit_code, attempt_count, timestamp
```

A post-pipeline Lambda generates a failure report per tissue, enabling manual triage.

### Devil's Advocate: Is 60% Mapping Rate the Right Threshold?

The 60% uniquely mapped reads threshold is commonly used but arbitrary. GTEx uses 80% for their atlas. A too-lenient threshold lets low-quality or contaminated samples through; too-strict wastes good data.

**Counter-argument**: Since we over-sample (400 per tissue, need 100–200), we can afford a stricter threshold. **Revised recommendation**: Use a **two-tier threshold**: hard filter at 50% (definitely discard), soft filter at 70% (flag for review). After alignment, rank samples by mapping rate and select the top 100–200 per tissue.

---

## 7. Quality Filtering

### 7.1 Pre-alignment Filters (SRA Metadata Level)

Applied during sample selection (before pipeline runs):
- **Organism**: Homo sapiens (taxonomy ID 9606)
- **Platform**: Illumina
- **Layout**: Paired-end
- **File size**: 200 MB – 30 GB compressed
- **Library strategy**: RNA-Seq
- **Library source**: TRANSCRIPTOMIC

**Critical gap**: SRA metadata is user-submitted and unreliable. "Homo sapiens" in metadata doesn't guarantee human data. Some entries are mislabeled (e.g., xenograft samples containing mixed human/mouse reads, cell line contamination, or outright errors).

### 7.2 Post-alignment Filters

Applied after Stage 2:
1. **Uniquely mapped reads %** ≥ 50% (hard cutoff) — below this likely indicates non-human data, adapter contamination, or severe quality issues
2. **Total reads mapped** ≥ 5 million — samples with too few reads produce unreliable expression estimates
3. **% reads mapped to too many loci** < 10% — excessive multi-mapping suggests contamination
4. **Detected genes** (count > 0) ≥ 10,000 — too few detected genes indicates degraded RNA or wrong library type

### 7.3 Tissue-Level Quality Control

Before Stage 3 normalization:
- **PCA outlier detection**: Compute PCA on raw counts; samples >3 SD from tissue centroid are flagged
- **Sample-sample correlation**: Flag samples with median Pearson correlation < 0.7 to other samples in the same tissue
- **Minimum surviving samples**: Require ≥ 50 samples per tissue after filtering; if fewer, expand SRA query

**Devil's Advocate**: PCA outlier detection in Stage 3 means we've already spent compute on alignment for samples that get thrown out. Can we detect outliers earlier?

**Counter-argument**: No — there's no reliable way to predict expression profile outliers before alignment. The SRA metadata doesn't capture the information needed. Alignment is the cheapest way to generate the signal needed for QC. The cost of aligning a sample that gets filtered (~$0.20) is negligible.

---

## 8. DESeq2 Normalization Design

### 8.1 Adaptation from Original Script

The original R script uses Salmon/tximport with a two-condition design (`~ condition`). For the atlas, we need:

1. **Input**: STAR GeneCounts (column 2 for unstranded, column 3 for sense-strand) — not Salmon quant.sf
2. **Design formula**: `~ 1` (intercept only) — no differential expression, just normalization
3. **Per-tissue normalization**: Run DESeq2 separately for each tissue type

```r
library(DESeq2)

# Read all GeneCounts for a tissue
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab", recursive = TRUE)
count_matrix <- do.call(cbind, lapply(count_files, function(f) {
  read.table(f, skip = 4, row.names = 1)[, 1]  # Column 1 = unstranded counts
}))

# Create DESeq2 dataset (no design)
col_data <- data.frame(sample = colnames(count_matrix), row.names = colnames(count_matrix))
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = col_data, design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)
write.table(normalized_counts, file = output_tsv, sep = "\t", quote = FALSE, col.names = NA)
```

### 8.2 Strandedness Detection

**Critical issue**: STAR's `ReadsPerGene.out.tab` has 4 columns: gene ID, unstranded count, sense-strand count, antisense-strand count. The correct column depends on the library preparation protocol, which varies across SRA samples. Using the wrong column will produce near-zero counts for most genes.

**Mitigation**: In Stage 2, check all three count columns. If column 3 (sense) has >10× the total of column 4 (antisense), the library is sense-stranded. If column 4 >> column 3, it's antisense-stranded. If roughly equal, it's unstranded. Record the strandedness in the Stage 2 log and use the appropriate column in Stage 3.

**Devil's Advocate**: Mixing stranded and unstranded samples in the same normalization could introduce systematic bias.

**Counter-argument**: This is a real problem. **Recommendation**: Detect strandedness per sample, normalize stranded and unstranded samples separately, then combine only if the distributions are compatible (check with PCA). Alternatively, always use the unstranded column (column 2), which sums across strands and is comparable regardless of protocol.

---

## 9. STAR Genome Index

### 9.1 Index Generation

One-time job before the main pipeline:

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
- **Upload to**: EFS mount point or S3 (for AMI baking)

**Critical note**: The `--sjdbOverhang` parameter should ideally be `read_length - 1`. Since SRA samples have varying read lengths (50–150 bp), the default value of 100 is a reasonable compromise. Using 100 when reads are 75 bp has minimal impact on accuracy.

### 9.2 Index Distribution Strategy

**Selected approach**: Amazon EFS

1. Create EFS filesystem in `us-east-1` with Provisioned Throughput (100 MB/s)
2. Mount EFS in the index generation instance; run STAR genomeGenerate
3. Configure AWS Batch compute environment to mount the same EFS
4. All Stage 2 containers read the index from the shared EFS mount

**Cost**: ~$7 for storage + ~$40 for provisioned throughput over 2 days = ~$47

**Fallback**: If EFS performance is insufficient (too many concurrent readers), switch to FSx for Lustre with S3 data repository association. FSx provides much higher throughput but higher minimum cost (~$170/day for 1.2 TB minimum).

---

## 10. Cost Estimation

### 10.1 Compute Costs

| Stage | Instance | Spot Price/hr | Jobs | Time/Job | Total Instance-Hours | Cost |
|-------|----------|---------------|------|----------|---------------------|------|
| Index | r6i.4xlarge | $0.30 | 1 | 1 hr | 1 | $0.30 |
| 1 (Download) | c6i.2xlarge | $0.10 | 7,250 | 0.5 hr | 3,625 | $363 |
| 2 (Alignment) | r6i.2xlarge | $0.19 | 7,250 | 0.5 hr | 3,625 | $689 |
| 3 (Normalize) | r6i.xlarge | $0.06 | 20 | 0.25 hr | 5 | $0.30 |
| **Total compute** | | | | | **7,256** | **$1,052** |

### 10.2 Storage Costs

| Storage | Size | Duration | Monthly Rate | Cost |
|---------|------|----------|-------------|------|
| S3 — FASTQ (temporary) | ~50 TB peak | 3 days | $0.023/GB | $115 |
| S3 — GeneCounts (permanent) | ~7.5 GB | 1 month | $0.023/GB | $0.17 |
| S3 — Normalized matrices | ~500 MB | 1 month | $0.023/GB | $0.01 |
| S3 — Logs | ~1 GB | 1 month | $0.023/GB | $0.02 |
| EBS — Job scratch (100 concurrent × 200 GB) | 20 TB peak | 3 days | $0.08/GB/mo | $160 |
| EFS — STAR index | 30 GB + throughput | 3 days | see above | $47 |
| **Total storage** | | | | **$322** |

### 10.3 Data Transfer Costs

| Transfer | Size | Rate | Cost |
|----------|------|------|------|
| SRA download (within us-east-1, from NCBI S3) | 17 TB | Free (same region) | $0 |
| S3 to EC2 (same region) | ~67 TB | Free | $0 |
| EC2 to S3 (same region) | ~50 TB | Free | $0 |
| **Total transfer** | | | **$0** |

### 10.4 Other Costs

| Service | Estimated Cost |
|---------|---------------|
| Step Functions (Standard) | ~$5 (7,250 × 20 transitions × $0.000025) |
| DynamoDB | ~$5 (tracking table) |
| Lambda | ~$2 |
| CloudWatch Logs | ~$10 |
| **Total other** | **$22** |

### 10.5 Total Estimated Cost

| Category | Cost |
|----------|------|
| Compute (Spot) | $1,052 |
| Storage | $322 |
| Data transfer | $0 |
| Other services | $22 |
| **Subtotal** | **$1,396** |
| Contingency (30%) | $419 |
| **Grand total** | **$1,815** |

### Devil's Advocate: Cost Risks

1. **FASTQ storage peak**: If Stage 1 runs faster than Stage 2 (likely), FASTQs accumulate. At 50 TB peak, S3 costs are manageable, but if we're unlucky with Spot availability and Stage 2 stalls, FASTQs could sit in S3 for days. **Mitigation**: Throttle Stage 1 to stay at most 500 samples ahead of Stage 2.

2. **Spot price spikes**: Spot prices can rise to on-demand during peak periods. The estimate assumes 70% discount. If Spot savings are only 50%, compute costs increase to ~$1,500. **Mitigation**: Set max Spot price at 60% of on-demand; fall back to on-demand for stragglers.

3. **Re-runs**: If a systematic error is found (wrong GTF, wrong STAR parameters), the entire alignment step must be re-run. Budget for at least one full re-run: **add $700 contingency** (already included in the 30% contingency).

---

## 11. Testing Approach

### 11.1 Phase 1: Unit Testing (Day 1)

**Scope**: Single sample, single tissue, all three stages end-to-end.

1. Select 1 known-good SRR accession (e.g., SRR8206145 from the original scripts)
2. Run Stage 1 on a local Docker container or single EC2 instance
3. Verify FASTQ output (check `fastqc` metrics, read count, file size)
4. Run Stage 2 with STAR, verify GeneCounts file has non-zero counts for ~20,000+ genes
5. Run Stage 3 with 1 sample (DESeq2 normalization requires ≥2 samples — use 2–3 test samples)

**Validation criteria**:
- `fasterq-dump` produces two FASTQ files (paired-end)
- STAR mapping rate > 70% for a known human sample
- GeneCounts file has expected format (4 columns, ~60,000 rows)
- DESeq2 produces normalized matrix without errors

### 11.2 Phase 2: Integration Testing (Day 2–3)

**Scope**: 10 samples per tissue × 3 tissues = 30 samples through the full pipeline.

1. Deploy all infrastructure (Batch compute environments, EFS, Step Functions)
2. Run the complete workflow for 3 tissues (e.g., liver, heart muscle, lymphocytes)
3. Verify:
   - Job dependency chains work correctly
   - Failed samples are properly logged and don't block the pipeline
   - Quality filtering correctly identifies low-mapping-rate samples
   - DESeq2 normalization produces reasonable size factors (0.5–2.0 range)
   - S3 bucket structure matches expected layout
   - Cleanup of temporary FASTQ files works

**Include adversarial tests**:
- Submit a non-human SRR accession — verify it's caught by the mapping rate filter
- Kill a Stage 2 job mid-execution — verify Batch retries it
- Simulate Spot interruption — verify job recovery

### 11.3 Phase 3: Scale Testing (Day 4–5)

**Scope**: 100 samples per tissue × 2 tissues = 200 samples.

1. Validate Batch auto-scaling behavior (ramp from 0 to target concurrency)
2. Monitor EFS throughput under concurrent load (50+ simultaneous readers)
3. Validate cost tracking against estimates
4. Check for SRA download throttling at higher concurrency
5. Time end-to-end: estimate full-run duration

### 11.4 Phase 4: Production Run (Day 6–10)

**Scope**: All 7,250 samples across 20 tissues.

1. Submit all tissues in parallel (20 Step Functions executions)
2. Monitor via CloudWatch dashboard:
   - Jobs running/succeeded/failed per tissue
   - Spot interruption rate
   - EFS throughput
   - S3 storage accumulation
3. Daily review of failure logs; triage persistent failures
4. After Stage 2 completes for all tissues, review quality metrics before triggering Stage 3

### 11.5 Validation of Final Output

- Compare normalized expression values for well-characterized genes (e.g., ALB in liver, MYH7 in heart) against GTEx or ENCODE reference values
- Verify tissue-specific gene expression patterns (PCA should cluster by tissue type)
- Check that the number of detected genes per tissue is reasonable (~15,000–20,000)
- Verify matrix dimensions: rows = genes (~60,000 Ensembl IDs), columns = samples (100–200 per tissue)

---

## 12. Timeline and Milestones

| Day | Activity | Milestone |
|-----|----------|-----------|
| 1 | Build Docker images, create STAR index, deploy infrastructure (Batch, EFS, Step Functions) | Infrastructure ready |
| 2 | Unit test: 3 samples end-to-end | Single-sample pipeline validated |
| 3 | Integration test: 30 samples, 3 tissues | Multi-tissue pipeline validated |
| 4–5 | Scale test: 200 samples, 2 tissues | Scalability confirmed, cost model validated |
| 6 | Fix issues from scale test; prepare monitoring dashboard | Production-ready |
| 7–10 | Production run: 7,250 samples, 20 tissues | Raw counts for all tissues |
| 11 | Quality review, outlier removal, Stage 3 normalization | Normalized matrices |
| 12 | Final validation, output packaging, cleanup | Atlas complete |

---

## 13. Risk Register

| # | Risk | Likelihood | Impact | Mitigation |
|---|------|-----------|--------|------------|
| 1 | NCBI SRA download throttling at scale | Medium | High — pipeline stalls | Rate-limit downloads to 50 concurrent; use `prefetch` which accesses S3 directly |
| 2 | STAR index too large for chosen instance type | Low (if using primary assembly) | High — all alignments fail | Validate index generation in Phase 1; have r6i.4xlarge as fallback |
| 3 | Strandedness mismatch corrupts count data | Medium | High — wrong counts for affected samples | Auto-detect strandedness per sample; use unstranded column as default |
| 4 | >50% of samples for a tissue fail QC | Low | High — tissue excluded from atlas | Over-sample (400 per tissue); expand SRA query if needed |
| 5 | Spot capacity insufficient in us-east-1 | Medium | Medium — delays | Multi-instance-type, multi-AZ configuration; on-demand fallback |
| 6 | AWS account vCPU limits | High (if new account) | High — can't launch enough instances | Request limit increase to 2,000 vCPUs before starting |
| 7 | Wrong GTF version used for index | Low | Critical — all counts wrong | Pin exact Ensembl release (e.g., 110); validate gene ID format in Phase 1 |
| 8 | `fasterq-dump` temp space exhaustion | Medium | Medium — job fails, retried | 200 GB scratch volumes; monitor disk usage |
| 9 | Cost overrun from stalled pipeline | Low | Medium | Set AWS Budget alerts at $500, $1000, $1500; auto-pause at $2000 |
| 10 | Single-cell samples mislabeled as bulk in SRA | Medium | Medium — inflated zero counts | Check gene detection rate; single-cell samples have many zeros |

---

## 14. Monitoring and Observability

### CloudWatch Dashboard

- **Batch Job Metrics**: Running, Succeeded, Failed counts per job queue
- **Custom Metrics** (via embedded metric format in container logs):
  - Mapping rate distribution per tissue
  - Download time per sample
  - Alignment time per sample
  - Genes detected per sample
- **EFS Throughput**: Read IOPS and throughput
- **Cost Explorer**: Daily spend tracking

### Alerts

| Alert | Threshold | Action |
|-------|-----------|--------|
| Failure rate > 20% for any tissue | 20% of submitted jobs | Pause tissue, investigate |
| Spot interruption rate > 15% | 15% in 1 hour | Switch to on-demand for remaining jobs |
| EFS throughput saturation | >90% of provisioned throughput | Increase provisioned throughput |
| Daily spend > $500 | Budget alert | Review for runaway jobs |

---

## 15. Post-Pipeline Cleanup

After successful completion:
1. Delete all FASTQ files from S3 (save ~50 TB × $0.023/GB = $1,150/month)
2. Delete EFS filesystem
3. Terminate Batch compute environments
4. Archive logs to S3 Glacier
5. Tag final output files with pipeline version, STAR version, GTF version, and run date for reproducibility

---

## 16. Assumptions and Open Questions

### Assumptions Made

1. **Primary assembly is acceptable** — Switching from toplevel to primary assembly saves significant cost but changes the mapping target. Verify with the scientific team.
2. **No BAM files needed** — If downstream analysis requires BAMs, storage costs increase by ~$830/month.
3. **Unstranded counting is acceptable** — Using STAR's unstranded column for all samples simplifies the pipeline but may reduce sensitivity for stranded libraries.
4. **60K+ gene IDs include non-coding** — Ensembl GTF includes protein-coding, lncRNA, miRNA, etc. The atlas may want to filter to protein-coding genes only (~20,000) in the final output.
5. **100 MB/s EFS throughput is sufficient** — With 100 concurrent STAR jobs each reading 27 GB sequentially, peak demand is ~200 MB/s. May need to increase provisioned throughput. However, after the first read per instance, the Linux page cache handles most reads from shared memory.

### Open Questions

1. Should the atlas include both raw and normalized counts? (Raw counts enable alternative normalization methods.)
2. Is there a preference for Ensembl gene IDs vs. HGNC symbols in the output?
3. Should cross-tissue normalization be performed (single DESeq2 run across all 7,250 samples)?
4. Are there specific SRA BioProject IDs to exclude (known problematic datasets)?
5. Should the pipeline produce any visualization outputs (PCA plots, correlation heatmaps)?
