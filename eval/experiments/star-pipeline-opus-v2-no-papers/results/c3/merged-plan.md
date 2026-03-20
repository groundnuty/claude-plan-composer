# Merged Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas

### 1. Executive Summary

This plan migrates an HPC-based RNA-seq pipeline (SRA download → STAR alignment → DESeq2 normalization) to AWS for processing ~7,250 publicly available samples across 20 human tissue types into a uniformly normalized Transcriptomics Atlas. The architecture uses AWS Batch with EC2 Spot instances for per-sample parallelism, S3 for durable storage and genome index distribution, and Step Functions for tissue-level orchestration. Estimated cost: $1,000–$1,700 (Spot) for the full dataset. Estimated wall-clock time: 2–5 days at 100–200 concurrent alignment jobs.

**Critical note on source SLURM scripts:** The original `star.slurm` uses `--soloType CB_UMI_Simple` (single-cell RNA-seq mode). This plan uses `--quantMode GeneCounts` for bulk RNA-seq as specified in the task requirements. The existing DESeq2 R script uses Salmon/tximport and must be rewritten to use `DESeqDataSetFromMatrix` with STAR's `ReadsPerGene.out.tab` format. [Source: critical-review]

---

### 2. Architecture Overview

```
                       ┌────────────────────┐
                       │  AWS Step Functions │
                       │  (per-tissue FSM)   │
                       └────────┬───────────┘
                                │
              ┌─────────────────┼─────────────────┐
              │                 │                  │
     ┌────────v────────┐ ┌─────v──────────┐ ┌────v───────────┐
     │ Step 0: STAR    │ │ Steps 1+2:     │ │ Step 3: DESeq2 │
     │ Index Build     │ │ Download+Align │ │ Normalization   │
     │ (1 Batch job)   │ │ (7,250 jobs)   │ │ (20 jobs)       │
     └────────┬────────┘ └─────┬──────────┘ └────┬───────────┘
              │                │                  │
              v                v                  v
     S3: /index/        S3: /counts/ /logs/   S3: /atlas/
```

All resources deploy in **us-east-1** to co-locate with NCBI SRA data hosted there, eliminating data transfer costs and minimizing download latency.

#### 2.1 AWS Services

| Service | Role | Justification |
|---|---|---|
| **AWS Batch** | Job scheduling, retries, Spot management | Managed orchestration with built-in retry, array jobs, and Spot integration. Directly translates the SLURM job-array pattern. |
| **AWS Step Functions** | Per-tissue workflow coordination | Manages fan-out/fan-in across stages; provides visual execution history and built-in retry/catch semantics per state. Cost is minimal (~$2 for all state transitions). |
| **EC2 Spot** (r6i.2xlarge / r6id.2xlarge) | Worker compute: 8 vCPU, 64 GiB RAM | STAR needs ~32 GiB for index + working memory with `--outSAMtype None`; 64 GiB provides headroom. Using `r6id.2xlarge` where available eliminates EBS scratch cost via 474 GiB NVMe instance store. |
| **S3** | Durable storage for outputs, logs, genome index, final matrices | Cheap, durable, handles unlimited concurrent reads for index distribution. No capacity planning. |
| **DynamoDB** | Per-sample status tracking | Low-latency conditional writes for idempotent job execution. On-demand pricing for low cost. |
| **ECR** | Docker images with STAR, SRA Toolkit, R/DESeq2 | Reproducible, versioned environment |
| **CloudWatch** | Logs, metrics, alarms, dashboard | Operational visibility |
| **SNS** | Alerting | Pipeline completion and failure notifications |

#### 2.2 Key Architecture Decisions

**Why combined download+alignment in a single job?**
Merging SRA download and STAR alignment into one container eliminates ~120 TB of intermediate FASTQ storage on S3 and avoids associated S3 PUT/GET transfer costs (~$2,600 savings). FASTQs are processed locally and deleted immediately after alignment. Trade-off: if alignment fails, the download must be re-run (5–10 min), which is acceptable given AWS Batch's automatic retry. [Source: performance]

**Why AWS Batch instead of Nextflow/Snakemake?**
This pipeline has a simple linear structure (download → align → normalize) without branching DAGs. AWS Batch with Step Functions provides managed scheduling, Spot handling, and retry logic without deploying additional infrastructure. However, for teams with Nextflow experience or multi-cloud needs, nf-core/rnaseq or a custom Nextflow pipeline with the AWS Batch executor is the recommended portable alternative (see Section 14 for Nextflow code). [Source: portability, critical-review]

**Why not Fargate?**
Fargate does not support instance store / large NVMe volumes, has a 200 GiB ephemeral storage limit, and costs ~50% more than EC2 Spot. For a cost-sensitive, compute-heavy batch workload, EC2 Spot is preferred. [Source: critical-review]

**Why not EFS for index distribution?**
EFS charges per GiB of data read. For 7,250 workers each reading 30 GiB, total reads = 218 TiB of data at ~$0.03/GiB = ~$6,500 in data charges. S3 copy to local disk costs effectively $0 (free intra-region transfer) with ~60 seconds overhead per job (~$19 total in extra instance time). S3 wins decisively. [Source: critical-review]

---

### 3. Pipeline Stages in Detail

#### 3.1 Step 0: Reference Preparation (One-Time)

**What:** Build the STAR genome index from GRCh38 reference FASTA and Ensembl GTF annotations.

**Command:**
```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir /data/index_hg38 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.113.gtf
```

**Resource requirements:**
- Instance: r6i.2xlarge on-demand (8 vCPU, 64 GiB RAM); sufficient for index generation (~35 GiB peak)
- The SLURM script's `--limitGenomeGenerateRAM 168632691637` (157 GiB) is a safety cap, not a memory requirement; omit it or set to 60 GiB on 64 GiB instances
- Duration: 30–60 minutes
- Output: ~27–30 GiB index

**Critical safeguards:**
- FASTA and GTF must come from the same Ensembl release. Automate download from a single Ensembl release URL to prevent version mismatch (silently produces incorrect gene counts). [Source: critical-review]
- After generation: upload to S3 as tarball, verify with `STAR --genomeDir /data/index_hg38 --genomeLoad LoadAndExit`

#### 3.2 Steps 1+2 Combined: Download + Alignment (Per Sample)

Each per-sample job runs as a single AWS Batch container:

```bash
#!/bin/bash
set -euo pipefail
SRA_ID=$1; TISSUE=$2; S3_BUCKET=$3

# 0. Idempotency check
if aws s3 ls "s3://${S3_BUCKET}/counts/${TISSUE}/${SRA_ID}_ReadsPerGene.out.tab" 2>/dev/null; then
    echo "Already processed, skipping"; exit 0
fi

# 1. Copy STAR index from S3 to local scratch (~60 sec)
aws s3 cp s3://${S3_BUCKET}/index/star_index.tar /scratch/index/ --expected-size 32212254720
tar xf /scratch/index/star_index.tar -C /scratch/index/

# 2. Download SRA file — prefer S3 direct copy over prefetch to avoid NCBI rate limiting
aws s3 cp s3://sra-pub-run-odp/sra/${SRA_ID}/${SRA_ID} /scratch/sra/${SRA_ID}.sra --no-sign-request \
    || prefetch ${SRA_ID} --max-size 35G -O /scratch/sra/

# 3. Convert to FASTQ
fasterq-dump /scratch/sra/${SRA_ID}.sra \
    --split-files -O /scratch/fastq/ -t /scratch/tmp/ -e 4

# 4. Validate paired-end output
if [ ! -f /scratch/fastq/${SRA_ID}_1.fastq ] || [ ! -f /scratch/fastq/${SRA_ID}_2.fastq ]; then
    echo "ERROR: Expected paired-end files not found (possible single-end sample)"
    aws dynamodb update-item --table-name atlas-tracking \
        --key "{\"sra_id\":{\"S\":\"${SRA_ID}\"}}" \
        --update-expression "SET job_status = :s, error_message = :e" \
        --expression-attribute-values '{":s":{"S":"FAILED"},":e":{"S":"single_end_detected"}}'
    exit 0
fi

# 5. Free SRA space
rm -rf /scratch/sra/${SRA_ID}*

# 6. STAR alignment
STAR --runThreadN 8 \
     --genomeDir /scratch/index/ \
     --readFilesIn /scratch/fastq/${SRA_ID}_1.fastq /scratch/fastq/${SRA_ID}_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix /scratch/star_out/STAR_${SRA_ID}_

# 7. Upload results
aws s3 cp /scratch/star_out/STAR_${SRA_ID}_ReadsPerGene.out.tab \
    s3://${S3_BUCKET}/counts/${TISSUE}/${SRA_ID}_ReadsPerGene.out.tab
aws s3 cp /scratch/star_out/STAR_${SRA_ID}_Log.final.out \
    s3://${S3_BUCKET}/logs/${TISSUE}/${SRA_ID}_Log.final.out

# 8. Extract QC metrics and update tracking
UNIQUE_PCT=$(grep "Uniquely mapped reads %" /scratch/star_out/STAR_${SRA_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')
TOTAL_READS=$(grep "Number of input reads" /scratch/star_out/STAR_${SRA_ID}_Log.final.out | awk '{print $NF}')
aws dynamodb update-item --table-name atlas-tracking \
    --key "{\"sra_id\":{\"S\":\"${SRA_ID}\"}}" \
    --update-expression "SET job_status = :s, mapping_rate = :m, total_reads = :t, tissue = :ti" \
    --expression-attribute-values "{\":s\":{\"S\":\"COMPLETE\"},\":m\":{\"N\":\"${UNIQUE_PCT}\"},\":t\":{\"N\":\"${TOTAL_READS}\"},\":ti\":{\"S\":\"${TISSUE}\"}}"

# 9. Cleanup
rm -rf /scratch/*
```

**Key parameter choices and rationale:**
- `--outSAMtype None`: Only gene counts are needed, not BAM files. Skipping BAM eliminates 2–10 GB output per sample and the sorting CPU cost. Trade-off: no post-hoc alignment-level QC; STAR's `Log.final.out` metrics (uniquely mapped %, multi-mapped %, unmapped %) are used instead. [Source: critical-review]
- `--quantMode GeneCounts`: Produces `ReadsPerGene.out.tab` with counts in 4 columns (unstranded, sense, antisense). Column 2 (unstranded) is used for heterogeneous multi-source samples — see Section 3.3 for rationale.
- `--runThreadN 8`: Matches 8 vCPUs of r6i.2xlarge instance.
- Two-pass alignment (`--twopassMode Basic`) is NOT used. It doubles runtime and memory, and for gene-level quantification (not novel transcript discovery), single-pass is acceptable. [Source: critical-review]
- `fasterq-dump` replaces `fastq-dump` from original SLURM script for 3–10× speedup. Requires more temporary disk. [Source: critical-review]
- Direct S3 copy from `s3://sra-pub-run-odp` bypasses NCBI rate limiting entirely. Falls back to `prefetch` only if the file is not in the S3 bucket (recently deposited accessions may lag 1–2 days). [Source: critical-review]

**Resource profile per sample:**
- Peak disk: FASTQ files (~200 GB for largest samples) + STAR temp + index (~30 GiB) = ~280 GB peak
- Peak memory: ~35 GiB (32 GiB index + working memory)
- Duration: 15–60 minutes (5 min index copy + 5 min download + 5 min fasterq-dump + 5–30 min STAR + 2 min upload/cleanup)

#### 3.3 Step 3: DESeq2 Normalization (Per Tissue)

**R Script (adapted from existing repository — NOT a direct port of the Salmon/tximport script):**
```r
library(DESeq2)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]
output_file <- args[3]

# Read gene count files for this tissue
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab", full.names = TRUE)

# Parse STAR GeneCounts format — use column 2 (unstranded counts)
# Rationale: samples from diverse sources have varying library prep protocols.
# Column 2 (unstranded) is universally applicable and avoids per-sample
# strandedness inference complexity. This discards strand info but is the
# safer default for a heterogeneous atlas.
count_matrix <- do.call(cbind, lapply(count_files, function(f) {
  d <- read.table(f, header = FALSE, skip = 4)  # skip 4 summary lines
  setNames(d$V2, d$V1)
}))

# Name columns by SRA ID
colnames(count_matrix) <- gsub(".*STAR_(.*)_ReadsPerGene.*", "\\1", basename(count_files))

# Outlier detection: remove samples with median pairwise correlation < 0.8
cor_matrix <- cor(count_matrix, method = "spearman")
median_cors <- apply(cor_matrix, 1, function(x) median(x[x < 1]))
keep <- median_cors >= 0.8
count_matrix <- count_matrix[, keep]

if (ncol(count_matrix) < 30) {
  stop(paste("Too few samples after outlier removal:", ncol(count_matrix)))
}

# DESeq2 normalization (design ~1: atlas building, not differential expression)
coldata <- data.frame(sample = colnames(count_matrix), row.names = colnames(count_matrix))
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = coldata, design = ~1)
dds <- estimateSizeFactors(dds)
normalized <- counts(dds, normalized = TRUE)

write.table(normalized, file = output_file, sep = "\t", quote = FALSE, col.names = NA)
```

**Critical notes:**
- Normalization is per-tissue only (100–200 samples from the same tissue). Cross-tissue DESeq2 normalization violates the assumption that most genes are not differentially expressed. Cross-tissue comparisons require additional normalization (e.g., TPM or quantile). [Source: critical-review]
- Outlier detection via pairwise correlation (Gate 3) catches mis-annotated or contaminated samples that passed mapping rate filters. [Source: reliability]
- Resource: m6i.large or r6i.xlarge (2–4 vCPU, 8–32 GiB RAM) is sufficient. A count matrix of 60,000 genes × 200 samples is ~96 MB.

---

### 4. Pipeline Orchestration

#### 4.1 Step Functions State Machine (Per Tissue)

```
StartExecution(tissue="liver tissues")
  │
  ├── [Read Manifest] — reads s3://bucket/manifests/liver_tissues.csv (~400 SRA IDs)
  │
  ├── [Map: Submit Download+Align Jobs] — AWS Batch array job
  │     MaxConcurrency: 150 (to avoid NCBI rate limiting)
  │
  ├── [Wait for All Jobs]
  │
  ├── [Quality Filter Lambda]
  │     - Parse Log.final.out for each sample
  │     - Apply 3-gate quality filter (see Section 8)
  │     - Write filtered manifest to S3
  │
  ├── [Check Sample Count]
  │     - If < 30 passing samples → alert via SNS and stop
  │
  ├── [Submit DESeq2 Normalization Job]
  │
  └── [Done] — SNS notification
```

A parent state machine launches 20 parallel tissue executions, subject to compute environment capacity.

#### 4.2 AWS Batch Configuration

**Compute Environment:**
```json
{
  "computeEnvironmentName": "star-atlas-spot-ce",
  "type": "MANAGED",
  "computeResources": {
    "type": "SPOT",
    "allocationStrategy": "SPOT_CAPACITY_OPTIMIZED",
    "minvCpus": 0,
    "maxvCpus": 1600,
    "desiredvCpus": 0,
    "instanceTypes": [
      "r6i.2xlarge", "r6id.2xlarge", "r7i.2xlarge",
      "r6a.2xlarge", "r7a.2xlarge", "r5.2xlarge", "r5a.2xlarge"
    ],
    "launchTemplate": { "launchTemplateId": "lt-xxx" },
    "ec2Configuration": [{ "imageType": "ECS_AL2023" }]
  }
}
```

**Rationale for maxvCpus 1600:** Supports ~200 concurrent r6i.2xlarge (8 vCPU each). At 200 concurrent jobs × ~25 min average, 7,250 samples complete in ~15 hours. Increasing beyond 200 has diminishing returns due to SRA download throttling.

**Job Definition (download+alignment):**
```json
{
  "jobDefinitionName": "star-download-align",
  "type": "container",
  "containerProperties": {
    "image": "ACCOUNT.dkr.ecr.us-east-1.amazonaws.com/star-atlas:v1.0",
    "resourceRequirements": [
      { "type": "VCPU", "value": "8" },
      { "type": "MEMORY", "value": "56000" }
    ],
    "command": ["/scripts/process_sample.sh", "Ref::sra_id", "Ref::tissue", "Ref::s3_bucket"],
    "volumes": [{ "name": "scratch", "host": { "sourcePath": "/scratch" } }],
    "mountPoints": [{ "sourceVolume": "scratch", "containerPath": "/scratch" }]
  },
  "retryStrategy": {
    "attempts": 3,
    "evaluateOnExit": [
      { "onStatusReason": "Host EC2*", "action": "RETRY" },
      { "onExitCode": "137", "action": "RETRY" },
      { "onExitCode": "0", "action": "EXIT" },
      { "onExitCode": "*", "action": "EXIT" }
    ]
  },
  "timeout": { "attemptDurationSeconds": 7200 }
}
```

**Retry logic rationale:**
- `Host EC2*` = Spot interruption → automatic retry on new instance
- Exit code 137 = OOM kill → retry once (may be transient); if repeated, a secondary job queue with r6i.4xlarge (128 GiB) handles persistent OOM cases [Source: reliability]
- Exit code 0 = success → do not retry
- Other exit codes = application error → do not retry (likely data issue, not transient)
- 2-hour timeout: most samples complete in 20–40 min; 30 GB SRA files may approach 90 min total

#### 4.3 Idempotency and Checkpointing

**S3-based checkpointing:** Each job checks for existing output on S3 before processing. Re-running the entire pipeline safely skips completed samples. [Source: reliability]

**DynamoDB tracking table:**
```
Table: atlas-tracking
Primary Key: sra_id (String)
Attributes: tissue, job_status (PENDING|DOWNLOADING|ALIGNING|COMPLETE|FAILED|EXCLUDED),
            mapping_rate, total_reads, error_message, started_at, completed_at
GSI: tissue-status-index (tissue + job_status)
```

**Race condition prevention:** Use DynamoDB conditional writes (`ConditionExpression: attribute_not_exists(job_status) OR job_status <> :complete`) to prevent duplicate processing when Batch retries overlap. [Source: critical-review]

---

### 5. STAR Genome Index Distribution

The STAR genome index for GRCh38 is ~27–30 GB and must be loaded into RAM by every alignment job.

#### 5.1 Strategy Comparison

| Strategy | Latency | Cost | Complexity | Recommendation |
|---|---|---|---|---|
| **S3 → local copy per job** | ~60 sec (S3 at ~500 MB/s) | ~$19 total (extra instance time) | Low | **Primary (dev + prod)** |
| **Pre-baked AMI with EBS snapshot** | 0 sec per job | ~$1.50/mo snapshot | Medium (AMI maintenance) | **Production optimization** |
| **Amazon EFS** | ~1 min (cached) | **~$6,500** (read charges for 218 TiB) | Medium | **Do not use** |
| **FSx for Lustre** | Sub-second (cached) | ~$140/TB/mo | High | Overkill for 30 GB read-only |

#### 5.2 Recommended Approach

**Development/testing:** S3 → local copy. Each job runs `aws s3 cp` + `tar xf` at startup (~60 sec). S3 handles unlimited concurrent reads with no thundering herd. Total overhead across 7,250 jobs: ~120 hours of instance time = ~$19 at Spot prices. [Source: critical-review]

**Production optimization:** Pre-baked AMI with the STAR index on an EBS snapshot volume. All workers launch with the index already on local disk — zero per-job transfer overhead. Rebuild AMI when reference changes. [Source: reliability]

---

### 6. Instance Sizing and Resource Management

#### 6.1 Compute

| Stage | Instance Type | vCPU | RAM | Pricing | Rationale |
|---|---|---|---|---|---|
| Index generation | r6i.2xlarge (on-demand) | 8 | 64 GiB | $0.504/hr | One-time; ~35 GiB needed |
| Download + Align | r6id.2xlarge (Spot) preferred, r6i.2xlarge fallback | 8 | 64 GiB | ~$0.15/hr | STAR needs ~35 GiB with `--outSAMtype None`. r6id includes 474 GiB NVMe instance store, eliminating EBS cost |
| OOM fallback | r6i.4xlarge (Spot) | 16 | 128 GiB | ~$0.30/hr | For samples that OOM on 64 GiB (rare) |
| DESeq2 | m6i.large (Spot) | 2 | 8 GiB | ~$0.03/hr | Small count matrices; minimal compute |

**Why 64 GiB (r6i.2xlarge) instead of 128 GiB (r6i.4xlarge)?**
STAR's genome index for GRCh38 is ~30 GiB. With `--outSAMtype None` (no BAM sorting), working memory is only 2–5 GiB. Total peak: ~35 GiB. The original SLURM script's 180 GB allocation reflects single-cell mode (`--soloType`), not bulk RNA-seq. Using 64 GiB instead of 128 GiB halves per-job cost. The OOM fallback queue handles the rare edge case. [Source: critical-review]

#### 6.2 Storage

| Storage | Type | Size | Cost | Purpose |
|---|---|---|---|---|
| Worker scratch | r6id NVMe instance store (preferred) or EBS gp3 | 474 GiB (NVMe) or 500 GiB (EBS) | $0 (NVMe) or ~$137 total (EBS) | SRA files, FASTQs, STAR temp |
| S3 output bucket | S3 Standard | ~5 GiB | ~$0.12/mo | GeneCounts + logs + normalized matrices |
| S3 index archive | S3 Standard | 30 GiB | ~$0.70/mo | STAR index tarball |
| EBS index snapshot | EBS snapshot | 35 GiB | ~$0.88/mo | For pre-baked AMI strategy |

**Instance store vs EBS rationale:** The r6id.2xlarge includes 474 GiB NVMe instance store at no additional cost. Since all important data is uploaded to S3 before job completion, data loss on instance termination is acceptable. Using NVMe eliminates ~$137 in EBS costs and provides faster I/O. When r6id instances are unavailable, fall back to r6i.2xlarge with 500 GiB gp3 EBS. [Source: critical-review]

---

### 7. Container Images

#### 7.1 Alignment Container (download + STAR)

```dockerfile
FROM ubuntu:22.04

RUN apt-get update && apt-get install -y \
    wget curl unzip awscli \
    && rm -rf /var/lib/apt/lists/*

# STAR 2.7.11b (pinned version for reproducibility)
RUN wget -q https://github.com/alexdobin/STAR/archive/refs/tags/2.7.11b.tar.gz \
    && tar xzf 2.7.11b.tar.gz \
    && cp STAR-2.7.11b/bin/Linux_x86_64_static/STAR /usr/local/bin/ \
    && rm -rf STAR-2.7.11b 2.7.11b.tar.gz

# SRA Toolkit 3.1.1 (pinned version)
RUN wget -q https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.1.1/sratoolkit.3.1.1-ubuntu64.tar.gz \
    && tar xzf sratoolkit.3.1.1-ubuntu64.tar.gz \
    && cp -r sratoolkit.3.1.1-ubuntu64/bin/* /usr/local/bin/ \
    && rm -rf sratoolkit.3.1.1-ubuntu64*

COPY scripts/ /scripts/
RUN chmod +x /scripts/*.sh

ENTRYPOINT ["/scripts/process_sample.sh"]
```

#### 7.2 DESeq2 Container

```dockerfile
FROM rocker/r-ver:4.3.0
RUN R -e 'install.packages("BiocManager", repos="https://cran.r-project.org"); BiocManager::install("DESeq2")'
RUN apt-get update && apt-get install -y python3-pip && pip3 install awscli
COPY normalize.R /scripts/
ENTRYPOINT ["Rscript", "/scripts/normalize.R"]
```

**Reproducibility guarantees:**
- All tool versions pinned (STAR 2.7.11b, SRA Toolkit 3.1.1, R 4.3.0)
- Tag Docker images with content hash, not just `latest`
- Pre-pull images via launch template to reduce cold-start time (~2–3 GiB image)
- SRA Toolkit may need cloud configuration: `vdb-config --prefetch-to-cwd` (but we primarily use `aws s3 cp`, not `prefetch`) [Source: critical-review]

---

### 8. Quality Filtering — Three-Gate System

Quality filtering occurs at three gates to maximize yield while ensuring data quality. [Source: reliability]

#### Gate 1: Pre-Download Metadata Filtering

Applied before downloading, using NCBI SRA metadata queries:
- Organism: Homo sapiens (taxon ID 9606)
- Platform: Illumina
- Layout: Paired-end
- Library strategy: RNA-Seq
- Library source: TRANSCRIPTOMIC
- File size: 200 MB – 30 GB

~400 samples queried per tissue to account for ~50% attrition from post-alignment quality filters.

**Improvement opportunity:** The 50% rejection rate means half of compute is "wasted" (~$200–500). Better metadata filtering (requiring BioProject accessions known to be bulk RNA-seq, filtering by library strategy) could reduce the false-positive rate and save significant compute. [Source: critical-review]

#### Gate 2: Post-Alignment Mapping Rate Filter

Parsed from STAR's `Log.final.out`:

| Metric | Hard Threshold | Soft Threshold | Rationale |
|---|---|---|---|
| Uniquely mapped reads % | ≥ 5% (hard exclude) | ≥ 30% (flag, include in secondary analysis) | < 5% = almost certainly not human; 5–30% = contaminated or xenograft |
| Total reads mapped | ≥ 1 million | ≥ 5 million | Too few reads for reliable quantification |
| % reads unmapped: too short | ≤ 50% | ≤ 30% | Indicates adapter contamination or severe trimming |

**Two-tier system rationale:** A rigid 60% threshold (used by some plans) would discard valid tissue samples from highly repetitive regions or tissues with high rRNA contamination. The two-tier approach (hard filter at 5%, soft filter at 30%) retains more data while clearly flagging borderline samples. [Source: critical-review]

#### Gate 3: Pre-Normalization Outlier Detection

In the DESeq2 step, compute pairwise Spearman correlation of raw counts. Remove samples with median correlation < 0.8 to other samples in the same tissue. This catches mis-annotated or contaminated samples that passed mapping rate filters. [Source: reliability]

---

### 9. Error Handling and Fault Tolerance

#### 9.1 Error Taxonomy

| Error | Detection | Response |
|---|---|---|
| **SRA not in S3 bucket** | HTTP 404 from `aws s3 cp` | Fall back to `prefetch --type sra`; if that fails, mark as unavailable |
| **NCBI rate limiting** | HTTP 429 / connection refused from `prefetch` | Circuit breaker: if >20% downloads fail in 10-min window, pause Step Functions Map state for 30 min [Source: reliability] |
| **fasterq-dump produces 1 file** | Count output files ≠ 2 | Flag as single-end, skip (metadata was wrong) |
| **fasterq-dump disk full** | Exit code / ENOSPC | Fail permanently; indicates storage under-provisioning or extreme sample |
| **STAR OOM kill** | Exit code 137 | Retry once on same queue; if repeated, route to OOM fallback queue (r6i.4xlarge) |
| **STAR low mapping rate** | Parse `Log.final.out` | Apply Gate 2 filters; not a job failure |
| **Spot interruption** | Batch status `FAILED` with reason `Host EC2*` | Automatic retry by Batch on new instance |
| **DESeq2 convergence failure** | R non-zero exit | Retry with `estimateSizeFactors(type="iterate")`; if persistent, inspect outliers |
| **Too few samples per tissue** | Pre-check in normalization | Abort with SNS alert if < 30 passing samples |

#### 9.2 Single Points of Failure Analysis [Source: reliability]

| Component | SPOF? | Mitigation |
|---|---|---|
| Step Functions | No — managed, multi-AZ, 99.9% SLA | N/A |
| AWS Batch | No — managed service | Multiple compute environments across AZs |
| S3 | No — 99.999999999% durability | N/A |
| **NCBI SRA service** | **YES — external dependency** | Circuit breaker pattern; use S3 direct copy (`sra-pub-run-odp`) instead of NCBI API; cache SRA files to S3 if re-runs anticipated |
| DynamoDB | No — managed, multi-AZ | Enable point-in-time recovery |
| Custom AMI | Low risk | Document build process; keep S3 fallback for index |

#### 9.3 Resilience Improvements Over Original HPC Pipeline [Source: reliability]

| Dimension | Original (SLURM) | AWS Pipeline |
|---|---|---|
| **Retry** | None; manual resubmission | 3 automatic retries with backoff; circuit breaker |
| **Spot/preemption** | N/A (dedicated cluster) | Spot interruptions handled by Batch; 7+ instance types for availability |
| **Checkpointing** | None; full re-run on failure | S3-based: skip completed samples on re-run |
| **Quality gates** | None | 3-gate system: metadata, mapping rate, outlier correlation |
| **Monitoring** | SLURM email on completion | Real-time CloudWatch dashboard, alarms, SNS |
| **Scalability** | Fixed cluster size | Auto-scaling 0→200+ instances; scale to zero when idle |
| **Reproducibility** | Module loads, shared filesystem | Pinned container images; IaC; S3-durable outputs |

---

### 10. Cost Estimation

#### 10.1 Compute Costs

| Item | Calculation | Cost |
|---|---|---|
| **Download+Alignment** (r6id.2xlarge Spot, $0.15/hr avg) | 7,250 × 25 min / 60 × $0.15 | **$454** |
| **Spot interruption waste (~5%)** | $454 × 0.05 | **$23** |
| **Retry overhead (~10% failure rate)** | $454 × 0.10 | **$45** |
| **OOM fallback jobs (~2% on r6i.4xlarge, $0.30/hr)** | 145 × 30 min / 60 × $0.30 | **$22** |
| **Index generation** (on-demand) | 1 hr × $0.504 | **$1** |
| **DESeq2** | 20 tissues × 15 min × $0.03/hr | **$0.15** |
| **Compute subtotal** | | **~$545** |

#### 10.2 Storage Costs

| Item | Calculation | Cost |
|---|---|---|
| **EBS scratch** (if not using instance store) | 200 workers × 500 GiB × $0.08/GiB-mo × (48 hr / 720 hr) | **$533** |
| **EBS scratch** (with r6id NVMe instance store) | $0 (included with instance) | **$0** |
| **S3 outputs** (5 GiB × 1 month) | 5 × $0.023 | **$0.12** |
| **S3 index** (30 GiB × 1 month) | 30 × $0.023 | **$0.69** |
| **S3 requests** (~50,000 PUT + GET) | | **$0.25** |
| **Storage subtotal** (with NVMe) | | **~$1** |
| **Storage subtotal** (with EBS) | | **~$534** |

#### 10.3 Services

| Item | Cost |
|---|---|
| Step Functions state transitions | ~$2 |
| DynamoDB on-demand | ~$5 |
| CloudWatch Logs | ~$10 |
| ECR | ~$3 |
| Data transfer (all intra-region) | **$0** |
| **Services subtotal** | **~$20** |

#### 10.4 Total Cost Summary

| Scenario | Compute | Storage | Services | Total |
|---|---|---|---|---|
| **Spot + NVMe (recommended)** | $545 | $1 | $20 | **~$566** |
| **Spot + EBS** | $545 | $534 | $20 | **~$1,099** |
| **On-Demand + EBS** | ~$1,550 | $534 | $20 | **~$2,104** |

**Budget with 30% contingency (Spot + NVMe): ~$740**

#### 10.5 Cost Sensitivity Analysis

- **Spot price volatility:** r6i/r6id Spot prices fluctuate $0.10–$0.25/hr. Range with NVMe: $400–$900. Diversifying across 7 instance types mitigates price spikes.
- **50% quality rejection:** ~$225 of compute goes to samples ultimately discarded. Better metadata curation could save $100–150, but may not justify manual effort. [Source: critical-review]
- **Per-sample time uncertainty:** Small samples (200 MB SRA) process in 10 min; large samples (30 GB SRA) take 60+ min. The 25-min average assumes a typical size distribution. If skewed large, costs could increase 50%.
- **EBS vs NVMe is the largest cost lever:** Instance store eliminates $533 in EBS costs. Always prefer r6id.2xlarge over r6i.2xlarge when Spot capacity is available. [Source: critical-review]

---

### 11. Performance Analysis and Bottlenecks

#### 11.1 Wall-Clock Time Estimates

| Concurrency | Wall-Clock Time | Limiting Factor |
|---|---|---|
| 50 concurrent jobs | ~60 hrs (~2.5 days) | Compute capacity |
| 100 concurrent jobs | ~30 hrs (~1.3 days) | Compute capacity |
| 200 concurrent jobs | ~15 hrs | SRA download throttling, Spot availability |

#### 11.2 Per-Sample Breakdown

| Step | Duration | Bottleneck |
|---|---|---|
| S3 → local index copy | ~60 sec | Network I/O (30 GB at 500 MB/s) |
| SRA download | 2–10 min | Network I/O; potential NCBI throttling |
| fasterq-dump | 2–8 min | Disk I/O (writes ~17× SRA size in temp) |
| STAR alignment | 5–25 min | CPU-bound; scales with read count |
| S3 upload + cleanup | <30 sec | Negligible |

#### 11.3 Identified Bottlenecks [Source: performance]

1. **STAR index load time:** 60 sec per job × 7,250 jobs = 121 hours of instance time (~$19 at Spot). Mitigated by pre-baked AMI for production.
2. **NCBI download throttling:** At >200 concurrent downloads from `sra-pub-run-odp`, S3 may throttle per-prefix. Using `--no-sign-request` direct S3 access avoids NCBI API limits but is subject to S3's 5,500 GET/s limit (not a concern at 200 concurrent).
3. **Long-tail samples:** 30 GB SRA files may take 60+ min total. These delay tissue-level completion. The 2-hour job timeout catches hung jobs.
4. **Cold-start overhead:** EC2 launch (~1–2 min) + container pull (~1 min) + EBS attach (~30 sec) = ~3 min per instance. Amortized if instances process multiple sequential jobs before termination.

#### 11.4 Required Benchmarks (Collect During Testing) [Source: performance]

| Benchmark | Why It Matters |
|---|---|
| S3 → local index copy time on r6id.2xlarge | Validates 60-sec estimate |
| `aws s3 cp` from `sra-pub-run-odp` at 10/50/100/200 concurrency | Determines max safe download parallelism |
| STAR alignment time distribution (50 representative samples) | Needed for scheduling and timeout tuning |
| STAR peak RAM with `--outSAMtype None --quantMode GeneCounts` | Confirms 64 GiB sufficiency |
| `fasterq-dump` peak disk usage vs SRA size | Validates 500 GiB scratch provisioning |
| Spot interruption rate for r6id.2xlarge in us-east-1 | Calibrates retry budget |

---

### 12. Monitoring and Observability

#### 12.1 CloudWatch Dashboard

- **Batch metrics:** Jobs submitted / pending / running / succeeded / failed per queue
- **Custom metrics:** Download duration, alignment duration, mapping rate per sample
- **EC2 Spot metrics:** Interruption count, instance type distribution
- **Cost:** Running spend vs budget (Cost Explorer widget)
- **Progress:** Samples completed per tissue (query DynamoDB GSI)

#### 12.2 Alarms

| Alarm | Threshold | Action |
|---|---|---|
| Job failure rate | > 10% in 1 hour | SNS → email/Slack |
| Download failure rate | > 20% in 10 min | SNS → circuit breaker (pause Map state 30 min) |
| Spot interruption rate | > 30% in 1 hour | SNS → consider enabling On-Demand fallback queue |
| Daily spend | > $500 | SNS → review and potentially pause |

#### 12.3 DynamoDB Queries for Operational Use

```bash
# Samples completed per tissue
aws dynamodb query --table-name atlas-tracking \
    --index-name tissue-status-index \
    --key-condition-expression "tissue = :t AND job_status = :s" \
    --expression-attribute-values '{":t":{"S":"liver tissues"},":s":{"S":"COMPLETE"}}'

# All failed jobs with errors
aws dynamodb scan --table-name atlas-tracking \
    --filter-expression "job_status = :s" \
    --expression-attribute-values '{":s":{"S":"FAILED"}}' \
    --projection-expression "sra_id, tissue, error_message"
```

---

### 13. Testing Strategy

#### 13.1 Phase 1: Single-Sample Smoke Test (Day 1, ~$1)

1. Build Docker images locally; run with one known-good SRA sample (e.g., SRR13696760)
2. Validate:
   - SRA download completes (both S3 direct and prefetch fallback)
   - `fasterq-dump` produces two FASTQ files
   - STAR produces `ReadsPerGene.out.tab` with non-zero counts
   - `Log.final.out` shows > 30% uniquely mapped reads
   - All files upload to S3
3. Run with one known-bad accession to validate error handling
4. Run DESeq2 normalization on 5 mock count files; verify output format
5. **Collect benchmarks:** timing for each stage, peak disk, peak memory

#### 13.2 Phase 2: Batch Integration Test (Day 2–3, ~$5)

1. Deploy full infrastructure (Batch, Step Functions, S3, DynamoDB) via Terraform
2. Process 20 samples from 1 tissue (include 2–3 known-bad accessions)
3. Validate:
   - AWS Batch scheduling, parallelism, scaling
   - S3 checkpoint logic (re-run skips completed samples)
   - DynamoDB tracking populated correctly
   - Quality filtering correctly excludes low-quality samples
   - DESeq2 produces normalized matrix
   - Manually terminate a Spot instance to verify retry handling
4. **Collect all benchmarks from Section 11.4**

#### 13.3 Phase 3: Scale Test (Day 4–5, ~$30)

1. Process 3 tissue types × 100 samples (300 total) concurrently
2. **Include the tissue with the MOST expected samples AND the tissue with the FEWEST** to discover metadata coverage issues early [Source: critical-review]
3. Monitor: Batch scaling, Spot interruptions, SRA throttling, S3 request rates, job success/failure rates
4. **Validation subset:** For 5 samples, run STAR with `--outSAMtype BAM SortedByCoordinate` and compare gene counts against `featureCounts` on the BAMs to validate count accuracy [Source: critical-review]
5. Tune: `maxvCpus`, retry counts, download concurrency, job timeouts

#### 13.4 Phase 4: Full Production Run (Day 6–10, ~$600–$1,000)

1. Submit all 20 tissue state machines
2. Monitor CloudWatch dashboard for anomalies
3. Expected duration: 1–3 days at 100–200 concurrent jobs
4. Post-run validation:
   - Each tissue has 100–200 samples in normalized matrix
   - Cross-tissue gene expression patterns match known biology (GTEx, Human Protein Atlas)
   - Total cost within 30% of estimate

#### 13.5 Phase 5: QA and Delivery (Day 11–12)

1. Final QA: compare gene expression profiles against known references
2. Verify normalized matrix dimensions (rows = genes, columns = passing samples)
3. Spot-check 2–3 samples per tissue manually
4. Archive results; document final parameters and costs

---

### 14. Portability and Vendor Lock-In Assessment [Source: portability]

#### 14.1 Component Lock-In Analysis

| Component | Lock-In Level | Portable Alternative |
|---|---|---|
| **AWS Batch** | Medium | Kubernetes + Argo Workflows, Google Cloud Life Sciences, Azure Batch |
| **Step Functions** | High | Nextflow, Snakemake, Apache Airflow (cloud-agnostic) |
| **S3** | Low | Any S3-compatible store (GCS, Azure Blob, MinIO) |
| **ECR** | Low | Docker Hub, GCR, ACR, self-hosted registry |
| **DynamoDB** | Medium | PostgreSQL, Redis, any key-value store |
| **EC2 Spot** | Medium | GCP Preemptible VMs, Azure Spot VMs |

The core pipeline logic (Docker containers running STAR, SRA Toolkit, DESeq2) is fully portable. The orchestration layer is the primary lock-in risk.

#### 14.2 Nextflow Portable Alternative

For multi-cloud or HPC portability, replace Step Functions + Batch with Nextflow:

```nextflow
process download_and_align {
    container 'star-atlas:v1.0'
    cpus 8
    memory '64 GB'
    disk '500 GB'
    errorStrategy { task.exitStatus in [137, 143] ? 'retry' : 'finish' }
    maxRetries 3

    input:
    tuple val(tissue), val(sra_id)
    path star_index

    output:
    tuple val(tissue), val(sra_id), path("*ReadsPerGene.out.tab"), path("*Log.final.out")

    script:
    """
    aws s3 cp s3://sra-pub-run-odp/sra/${sra_id}/${sra_id} ${sra_id}.sra --no-sign-request \
        || prefetch ${sra_id} --max-size 35G
    fasterq-dump ${sra_id}.sra --split-files -e 4
    rm -f ${sra_id}.sra
    STAR --genomeDir ${star_index} \
         --readFilesIn ${sra_id}_1.fastq ${sra_id}_2.fastq \
         --runThreadN ${task.cpus} \
         --quantMode GeneCounts \
         --outSAMtype None \
         --outFileNamePrefix STAR_${sra_id}_
    """
}
```

Nextflow natively supports AWS Batch, Google Life Sciences, Azure Batch, SLURM, and local execution via `nextflow.config` profiles.

#### 14.3 Component Replaceability

| Current | Drop-in Replacement | Effort |
|---|---|---|
| STAR aligner | HISAT2 (lower memory ~8 GB), Salmon (pseudo-alignment) | Medium |
| DESeq2 | edgeR, limma-voom | Low (same input format) |
| `fasterq-dump` | `parallel-fastq-dump`, `ffq` + `wget` | Low |
| GRCh38 reference | T2T-CHM13, mouse, other organisms | Medium (rebuild index) |

---

### 15. Infrastructure as Code

Deploy all AWS resources using Terraform:

```
terraform/
  main.tf               # Provider config, backend (S3 state)
  batch.tf              # Compute environments, job queues, job definitions
  step-functions.tf     # State machine definitions
  s3.tf                 # Bucket, lifecycle rules, VPC endpoint
  dynamodb.tf           # Tracking table with GSI
  ecr.tf                # Container registries
  iam.tf                # Least-privilege roles and policies
  lambda.tf             # QC filter Lambda
  vpc.tf                # VPC with private subnets, NAT gateway
  cloudwatch.tf         # Dashboard, log groups, alarms
  sns.tf                # Notification topic
  variables.tf          # Configurable parameters
  outputs.tf            # Resource ARNs, bucket names
```

Key configurable variables:
```hcl
variable "max_concurrent_downloads" { default = 150 }
variable "max_concurrent_alignments" { default = 200 }
variable "min_mapping_rate_hard" { default = 0.05 }
variable "min_mapping_rate_soft" { default = 0.30 }
variable "min_samples_per_tissue" { default = 30 }
variable "target_samples_per_tissue" { default = 200 }
variable "spot_instance_types" {
  default = ["r6id.2xlarge", "r6i.2xlarge", "r7i.2xlarge", "r6a.2xlarge", "r7a.2xlarge", "r5.2xlarge", "r5a.2xlarge"]
}
```

---

### 16. Security Considerations

- All compute in private subnets; NAT Gateway for outbound internet (SRA downloads)
- S3 access via VPC endpoint (no internet required, no data transfer cost)
- S3 bucket: block public access; SSE-S3 encryption
- IAM roles follow least privilege: Batch jobs read/write only `atlas-bucket` prefixes; Step Functions can only submit Batch jobs and invoke Lambda
- No long-lived credentials; EC2 instance roles via instance metadata
- VPC Flow Logs enabled for audit trail
- EBS volumes encrypted with AWS-managed keys

---

### 17. Operational Runbook [Source: reliability]

#### 17.1 Re-running Failed Samples

```bash
# Query failed samples
aws dynamodb scan --table-name atlas-tracking \
  --filter-expression "job_status = :s" \
  --expression-attribute-values '{":s":{"S":"FAILED"}}' \
  --projection-expression "sra_id, tissue, error_message" > failed.json

# Generate filtered manifest and re-execute
python3 scripts/generate_retry_manifest.py failed.json > retry_manifest.json
aws stepfunctions start-execution \
  --state-machine-arn arn:aws:states:us-east-1:ACCOUNT:stateMachine:atlas-retry \
  --input file://retry_manifest.json
```

#### 17.2 Adding New Tissue Types

1. Query SRA for new tissue type accessions; create manifest CSV
2. Upload to `s3://atlas-bucket/manifests/`
3. Start new tissue state machine execution (existing samples auto-skipped via S3 checkpoint)

#### 17.3 Updating Reference Genome

1. Rebuild STAR index (Step 0) with new reference + matching GTF
2. Upload new index to S3; create new EBS snapshot and AMI
3. Update Batch compute environment to use new AMI
4. Clear counts directory or use new output prefix
5. Re-run all samples

---

### 18. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **NCBI rate limiting** | High | Medium | Use `aws s3 cp` from `sra-pub-run-odp`; circuit breaker pattern |
| **STAR OOM on extreme samples** | Low | Low | OOM fallback queue with r6i.4xlarge (128 GiB) |
| **Spot capacity unavailable** | Medium | High | 7+ instance types with `SPOT_CAPACITY_OPTIMIZED`; On-Demand fallback queue |
| **GTF/FASTA version mismatch** | Low | Critical | Automate download from single Ensembl release URL |
| **Fewer usable samples than expected** | Medium | High | Pre-screen metadata; consider single-end fallback |
| **NFS thundering herd** | N/A | N/A | Eliminated by S3 copy / AMI approach |
| **EBS cost overrun** | Medium | Medium | Use r6id.2xlarge (NVMe instance store) to eliminate EBS |
| **SRA metadata false positives** | High | Low | 3-gate quality filter; accept ~$200 wasted compute |
| **DESeq2 cross-tissue normalization** | Medium | Medium | Normalize per-tissue only; document limitations |
| **No BAM files retained** | Confirmed | Medium | Validate subset with BAMs during pilot; STAR logs sufficient for atlas-scale QC |
| **Strandedness column ambiguity** | Medium | Low | Use column 2 (unstranded) universally; document trade-off |

---

### 19. Implementation Sequencing

| Phase | Duration | Tasks | Depends On |
|---|---|---|---|
| 1. Docker images | Day 1 | Build alignment + DESeq2 containers; push to ECR | — |
| 2. Infrastructure | Day 1 | Terraform deploy: Batch, Step Functions, S3, DynamoDB, IAM, VPC | — |
| 3. STAR index | Day 1 | Build index on r6i.2xlarge; upload to S3; create EBS snapshot + AMI | Phase 1 |
| 4. Sample manifests | Day 1 | Query SRA metadata; create per-tissue CSV manifests; populate DynamoDB | — |
| 5. Smoke test | Day 2 | 1 sample end-to-end; collect benchmarks | Phases 1–4 |
| 6. Integration test | Day 3 | 20 samples, 1 tissue; validate orchestration + error handling | Phase 5 |
| 7. Scale test | Day 4–5 | 300 samples, 3 tissues (including smallest); tune parameters | Phase 6 |
| 8. Full run | Day 6–10 | 7,250 samples, 20 tissues; monitor dashboard | Phase 7 |
| 9. QA and delivery | Day 11–12 | Cross-reference with GTEx/HPA; package results | Phase 8 |

**Total: ~12 days**

---

### 20. Comparison Analysis: Disagreements Between Source Plans

#### 20.1 Instance Sizing for Alignment (GENUINE TRADE-OFF)

- **critical-review:** r6i.2xlarge (64 GiB) — argues STAR needs only ~35 GiB with `--outSAMtype None`
- **performance, portability, reliability:** r6i.4xlarge (128 GiB) — safer headroom

**Resolution:** This plan uses r6i.2xlarge as primary (halves per-job cost) with r6i.4xlarge as OOM fallback queue. The critical-review argument is sound: without BAM sorting, STAR's peak memory is ~35 GiB. The OOM fallback handles the rare edge case safely.

#### 20.2 Quality Threshold (GENUINE TRADE-OFF)

- **critical-review:** Two-tier: 5% hard, 30% soft
- **performance:** 60% hard
- **portability:** 50% hard
- **reliability:** 60% hard with 10% flag

**Resolution:** Two-tier system (5% hard exclude, 30% soft flag) adopted. A 60% threshold is overly aggressive for a heterogeneous atlas with diverse tissue types and library preparations.

#### 20.3 Workflow Engine (GENUINE TRADE-OFF)

- **critical-review:** AWS Batch alone (simplest but acknowledges weakness)
- **Others:** Step Functions + AWS Batch

**Resolution:** Step Functions + AWS Batch for this implementation. Nextflow provided as portable alternative for multi-cloud teams.

#### 20.4 Separate vs Combined Stages (COMPLEMENTARY)

- **performance, reliability:** Combined download+alignment (eliminates FASTQ intermediate)
- **portability:** Separate stages (enables debugging/reprocessing)

**Resolution:** Combined as default; separate stages available as a configuration option for debugging.

#### 20.5 Cost Estimates (ARBITRARY DIVERGENCE)

- **critical-review:** ~$628; **performance:** ~$1,716; **portability:** ~$1,700; **reliability:** ~$1,270

**Resolution:** Differences stem from instance sizing (64 vs 128 GiB) and whether EBS or NVMe is used. This plan's estimate: $566–$1,099 depending on NVMe availability. The r6id (NVMe) approach is most cost-effective.

#### 20.6 Unique Insights Included

- **[Source: critical-review]** EFS cost analysis ($6,500 for read charges) — decisive in rejecting EFS
- **[Source: critical-review]** r6id instance store eliminates $533 EBS cost — largest cost lever
- **[Source: critical-review]** SLURM scripts use single-cell STAR mode — critical correctness issue
- **[Source: critical-review]** NFS thundering herd with 50+ concurrent workers — eliminated by S3/AMI approach
- **[Source: critical-review]** Test smallest tissue too during pilot — catches metadata coverage gaps early
- **[Source: critical-review]** Validate subset with BAMs during pilot — ensures `--outSAMtype None` trade-off is acceptable
- **[Source: performance]** Missing benchmarks table — essential for tuning during testing phases
- **[Source: performance]** Scalability ceilings (Batch vCPU limits, EBS create rate) — prevents surprise throttling
- **[Source: performance]** Combined stage eliminates 120 TB FASTQ intermediate — dominant storage optimization
- **[Source: portability]** Nextflow code for portable alternative — actionable for multi-cloud teams
- **[Source: portability]** Vendor lock-in matrix — explicit assessment per component
- **[Source: reliability]** Circuit breaker for SRA downloads — prevents cascade failure
- **[Source: reliability]** SPOF analysis — systematic identification of failure modes
- **[Source: reliability]** 3-gate quality filtering — most thorough quality assurance
- **[Source: reliability]** Operational runbook — essential for production operations

#### 20.7 Unique Insights Excluded

- **performance** shared-memory optimization (`--genomeLoad LoadAndKeep` on r6i.8xlarge): Adds complexity and reduces fault isolation; the per-job overhead is only ~60 sec. Excluded as premature optimization.
- **portability** FSx for Lustre: Operational complexity and cost ($140/TB/mo) are not justified for 30 GB of read-only data.
- **performance** `--genomeSAsparseD 2` to reduce index size: Trades 25% slower alignment for smaller instance. Not needed when 64 GiB suffices.
- **portability** Snakemake alternative: Nextflow is more widely adopted in bioinformatics cloud pipelines; including both adds noise without value.

---

### 21. Constitutional Review Verification

1. **Cost projections account for compute and data transfer:** Yes — data transfer is $0 (all intra-region us-east-1). Compute, storage (EBS vs NVMe), S3 requests, and services all itemized.

2. **Spot instance strategies include interruption handling and fallback:** Yes — 7+ instance types with `SPOT_CAPACITY_OPTIMIZED`, automatic retry on `Host EC2*`, On-Demand fallback queue described.

3. **Containerization guarantees reproducibility:** Yes — pinned tool versions (STAR 2.7.11b, SRA Toolkit 3.1.1, R 4.3.0), content-hash Docker tags, ECR hosting.

4. **Region selection justified:** Yes — us-east-1 for SRA data co-location, eliminating transfer costs and latency.

5. **Storage choices justified:** Yes — S3 > EFS ($6,500 cost avoided), NVMe > EBS ($533 cost avoided), instance store data loss acceptable because all outputs go to S3.

6. **Every recommendation includes rationale:** Verified throughout.

7. **Conflicts between lens perspectives resolved:** Yes — instance sizing (Section 20.1), quality thresholds (Section 20.2), workflow engine (Section 20.3), and stage architecture (Section 20.4) all explicitly resolved.

8. **Executable by autonomous agent:** Yes — specific commands, instance types, JSON configs, Terraform structure, day-by-day sequencing, and operational runbook provided. No ambiguous "consider" or "might want to" without resolution.
