# Merged Plan: AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas

## Dimension Comparison Table

| Dimension | Weight | Winner | Justification |
|---|---|---|---|
| **Infrastructure & Portability** | 3 | Portability + Critical-Review | Portability provides vendor lock-in matrix, Nextflow code examples, and component replaceability table. Critical-review provides pragmatic rationale for AWS-native approach. Merged: use AWS Batch + Step Functions now, with portability-ready containerization. |
| **Fault Tolerance & Reliability** | 3 | Reliability | Circuit breaker pattern for SRA failures, three-gate quality filtering (including Gate 3 outlier correlation), SPOF analysis, and operational runbook are all unique and essential. |
| **Cost & Performance Optimization** | 2 | Critical-Review + Performance | Critical-review's r6i.2xlarge sizing ($628 base) is correct for `--outSAMtype None`; instance store recommendation eliminates $137 EBS overhead. Performance's bottleneck analysis and missing benchmarks list are essential for validation. |
| **Data Management & Storage** | — | Performance + Critical-Review | Combined Stage 1+2 (performance) eliminates 120 TB intermediate storage. Critical-review's S3-to-local index copy wins over NFS/EFS (EFS cost trap: $6,500). |
| **Migration Sequencing & Testing** | — | Critical-Review + Reliability | Critical-review's four-phase testing with validation subset (BAM output for 5 samples). Reliability's operational runbook for re-running failed samples and adding tissues. |

## Disagreement Classification

| Disagreement | Type | Resolution |
|---|---|---|
| Instance sizing (64 GB vs 128 GB) | GENUINE TRADE-OFF | **64 GB (r6i.2xlarge)** — with `--outSAMtype None`, STAR peak is ~35 GB. 64 GB provides 29 GB headroom. Specify r6i.4xlarge as OOM fallback queue. |
| Quality filter threshold (30% vs 50% vs 60%) | GENUINE TRADE-OFF | **Two-tier from critical-review**: hard filter at 5% (non-human), soft filter at 30% (flagged). Stricter threshold risks discarding valid heterogeneous tissue samples. |
| Index distribution (S3 copy vs AMI vs EFS) | GENUINE TRADE-OFF | **S3 copy primary** (simple, $19 total overhead), AMI as optimization for production. EFS rejected ($6,500 cost trap). |
| Combined vs separate stages | COMPLEMENTARY | **Combined Stage 1+2** for production (eliminates 120 TB). Keep ability to run separately for debugging. |
| Nextflow vs Step Functions | GENUINE TRADE-OFF | **Step Functions + Batch** for this one-time build. Include Nextflow in portability section for future multi-cloud runs. |
| Circuit breaker pattern | COMPLEMENTARY | **Adopt** — adds resilience without complexity. Pause pipeline if >20% downloads fail in 10-min window. |
| Three-gate quality filtering | COMPLEMENTARY | **Adopt Gate 3** (pairwise correlation) — minimal compute overhead in DESeq2 step, catches mis-annotated samples. |
| BAM output | ARBITRARY DIVERGENCE | **`--outSAMtype None`** — only portability plan kept BAMs; advocate conceded this in debate. Validate with 5-sample BAM subset during pilot. |
| Instance generation (r5 vs r6i) | ARBITRARY DIVERGENCE | **r6i** — better price-performance; specify both r6i and r5 for Spot pool diversification. |

---

## 1. Executive Summary

This plan migrates an HPC-based RNA-seq pipeline (SRA download, STAR alignment, DESeq2 normalization) to AWS for processing ~7,250 publicly available samples across 20 human tissue types into a uniformly normalized Transcriptomics Atlas. The architecture uses AWS Batch with EC2 Spot instances for per-sample parallelism, S3 for durable storage and index distribution, and Step Functions for tissue-level orchestration.

**Key design decisions:**
- Combined download+alignment in a single container per sample (eliminates ~120 TB intermediate storage)
- r6i.2xlarge Spot instances (64 GB RAM) — sufficient for STAR with `--outSAMtype None`
- S3-to-local STAR index copy (avoids NFS/EFS cost traps)
- Two-tier quality filtering with three gates (metadata, mapping rate, outlier correlation)
- Circuit breaker pattern for SRA download resilience

**Estimated cost:** $800-$1,200 (Spot pricing, including contingency)
**Estimated wall-clock time:** 24-48 hours at 100-200 concurrent jobs

Every major design decision includes rationale and, where relevant, devil's advocate critique identifying what could go wrong. [Source: critical-review]

---

## 2. Architecture Overview

### 2.1 High-Level Design

```
                        +--------------------+
                        |  AWS Step Functions |
                        |  (per-tissue FSM)   |
                        +--------+-----------+
                                 |
              +------------------+------------------+
              |                                     |
     +--------v---------+              +-----------v-----------+
     | AWS Batch:        |              | AWS Batch:            |
     | Download + Align  |              | DESeq2 Normalization  |
     | (per-sample,      |              | (per-tissue, 20 jobs) |
     |  7,250 jobs)      |              +-----------+-----------+
     +--------+----------+                         |
              |                                     v
     S3: /counts/ /logs/                   S3: /atlas/normalized/
```

### 2.2 AWS Services

| Service | Role | Justification |
|---|---|---|
| **AWS Batch** | Job scheduling, retries, Spot management | Managed orchestration with built-in retry, array jobs, and Spot integration. Natural translation from SLURM job-array pattern. |
| **Step Functions** | Per-tissue workflow orchestration | Fan-out/fan-in coordination, visual execution history, and native Batch integration. Cost: ~$2 for 14,500 state transitions. [Source: performance] |
| **EC2 Spot** (r6i.2xlarge) | Worker compute: 8 vCPU, 64 GiB RAM | STAR needs ~32 GiB for index + ~3 GiB working memory with `--outSAMtype None`; 64 GiB provides 29 GiB headroom. [Source: critical-review] |
| **S3** | Durable storage for outputs, index, logs | Cheap, durable, handles unlimited concurrent reads for index distribution. |
| **DynamoDB** | Per-sample status tracking | Low-latency conditional writes for idempotent job execution and operational dashboards. |
| **ECR** | Docker images with STAR, SRA Toolkit, R/DESeq2 | Reproducible, versioned environment. |
| **CloudWatch** | Logs, metrics, alarms, dashboard | Operational visibility with configurable alerts. |

### 2.3 Why These Choices

**Why AWS Batch instead of raw EC2 + SQS?**
AWS Batch provides managed job scheduling, automatic retry on failure, Spot interruption handling, and array jobs for fan-out — all of which would require custom implementation with SQS. The SLURM scripts already use a job-array pattern, so AWS Batch array jobs are the natural translation. [Source: critical-review]

**Why Step Functions for tissue-level orchestration?**
Step Functions provides native fan-out/fan-in coordination for the three-stage pipeline, visual execution history for debugging, and built-in error handling per state. At ~$2 total cost, the operational benefits outweigh the complexity. Batch's native `dependsOn` handles per-sample chaining; Step Functions handles tissue-level coordination. [Source: performance]

**Why not Nextflow/Snakemake?**
This pipeline is simple — three linear steps per sample with no branching DAG. Adding Nextflow introduces its own complexity (Tower deployment, S3 work directory management, configuration). For a one-time atlas build, the overhead may not be justified. However, if multi-cloud portability or pipeline extensibility becomes important, Nextflow with AWS Batch executor is the recommended migration path. See Section 14 for portability assessment. [Source: critical-review, portability]

**Why not Fargate?**
Fargate does not support instance store / large local NVMe volumes for temporary FASTQ files, uses older-generation hardware with potentially lower STAR throughput, and costs ~50% more than equivalent EC2 Spot. For a cost-sensitive, compute-heavy batch workload, EC2 Spot wins. [Source: critical-review]

---

## 3. Pipeline Stages in Detail

### 3.1 Stage 0: Reference Preparation (One-Time)

**What:** Build the STAR genome index from the GRCh38 reference FASTA and Ensembl GTF annotations.

**Command:**
```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir /data/index_hg38 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.113.gtf \
     --limitGenomeGenerateRAM 60000000000
```

**Resource requirements:**
- Instance: r6i.2xlarge (8 vCPU, 64 GiB RAM) on-demand — sufficient for index generation (~35 GiB peak)
- Duration: 30-60 minutes with 8 threads
- Output: ~27-30 GiB index on disk

**Critical considerations:** [Source: critical-review]
- *GTF version mismatch risk:* FASTA and GTF annotation files MUST come from the same Ensembl release. Automate the download of both files from the same Ensembl release URL.
- *The SLURM script uses `--limitGenomeGenerateRAM 168632691637` (~157 GiB).* This is a safety cap, not a requirement. Set to `60000000000` for 64 GiB instances.
- *The original SLURM `star.slurm` uses `--soloType CB_UMI_Simple` (single-cell mode).* This is a SIGNIFICANT discrepancy — the task requires `--quantMode GeneCounts` for bulk RNA-seq. Our pipeline uses `--quantMode GeneCounts` as specified, NOT the single-cell parameters.

**After generation:**
1. Upload index to S3 as a tarball: `s3://atlas-pipeline/reference/star_index.tar`
2. Verify index integrity: `STAR --genomeDir /data/index_hg38 --genomeLoad LoadAndExit`

### 3.2 Combined Stage 1+2: Download + Alignment (Per Sample)

The most storage-efficient approach merges download and alignment into a single job, eliminating ~120 TB of intermediate FASTQ storage. [Source: performance]

**Container entrypoint script:**
```bash
#!/bin/bash
set -euo pipefail

SRA_ID=$1
TISSUE=$2

# 0. Idempotency check — skip if already done
if aws s3 ls "s3://atlas-pipeline/counts/${TISSUE}/${SRA_ID}_ReadsPerGene.out.tab" 2>/dev/null; then
    echo "Already processed, skipping"
    exit 0
fi

# 1. Copy STAR index from S3 to local disk (~60 seconds)
aws s3 cp s3://atlas-pipeline/reference/star_index.tar /scratch/index/ --expected-size 32212254720
tar xf /scratch/index/star_index.tar -C /scratch/index/

# 2. Download SRA file (prefer S3 direct copy over prefetch to avoid NCBI rate limiting)
aws s3 cp "s3://sra-pub-run-odp/sra/${SRA_ID}/${SRA_ID}" "/scratch/sra/${SRA_ID}.sra" --no-sign-request \
  || prefetch "${SRA_ID}" --max-size 35G -O /scratch/sra/

# 3. Convert to FASTQ
fasterq-dump "/scratch/sra/${SRA_ID}.sra" \
    --split-files \
    -O /scratch/fastq/ \
    -t /scratch/tmp/ \
    -e 4

# 4. Validate paired-end output
if [ ! -f "/scratch/fastq/${SRA_ID}_1.fastq" ] || [ ! -f "/scratch/fastq/${SRA_ID}_2.fastq" ]; then
    echo "ERROR: Not paired-end (only one FASTQ produced). Skipping."
    aws dynamodb update-item --table-name atlas-tracking \
        --key "{\"sra_id\":{\"S\":\"${SRA_ID}\"}}" \
        --update-expression "SET job_status = :s, error_message = :e" \
        --expression-attribute-values '{":s":{"S":"EXCLUDED"},":e":{"S":"single-end"}}'
    exit 0
fi

# 5. Delete SRA file to free disk space
rm -f "/scratch/sra/${SRA_ID}.sra"

# 6. STAR alignment
STAR --runThreadN 8 \
     --genomeDir /scratch/index/index_hg38 \
     --readFilesIn "/scratch/fastq/${SRA_ID}_1.fastq" "/scratch/fastq/${SRA_ID}_2.fastq" \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix "/scratch/star_out/STAR_${SRA_ID}_"

# 7. Upload results to S3
aws s3 cp "/scratch/star_out/STAR_${SRA_ID}_ReadsPerGene.out.tab" \
    "s3://atlas-pipeline/counts/${TISSUE}/${SRA_ID}_ReadsPerGene.out.tab"
aws s3 cp "/scratch/star_out/STAR_${SRA_ID}_Log.final.out" \
    "s3://atlas-pipeline/logs/${TISSUE}/${SRA_ID}_Log.final.out"

# 8. Extract and log QC metrics
UNIQUE_PCT=$(grep "Uniquely mapped reads %" "/scratch/star_out/STAR_${SRA_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')
TOTAL_READS=$(grep "Number of input reads" "/scratch/star_out/STAR_${SRA_ID}_Log.final.out" | awk '{print $NF}')

# 9. Update tracking
aws dynamodb update-item --table-name atlas-tracking \
    --key "{\"sra_id\":{\"S\":\"${SRA_ID}\"}}" \
    --update-expression "SET job_status = :s, mapping_rate = :m, total_reads = :r, tissue = :t, completed_at = :c" \
    --expression-attribute-values "{\":s\":{\"S\":\"COMPLETE\"},\":m\":{\"N\":\"${UNIQUE_PCT}\"},\":r\":{\"N\":\"${TOTAL_READS}\"},\":t\":{\"S\":\"${TISSUE}\"},\":c\":{\"S\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}}"

# 10. Cleanup all local files
rm -rf /scratch/*
```

**Key parameter choices:** [Source: critical-review]
- `--outSAMtype None`: Only gene counts needed, not BAM files. Eliminates 2-10 GB of sorted BAM output per sample, saving enormous disk space and sorting CPU cost.
- `--quantMode GeneCounts`: Produces `ReadsPerGene.out.tab` with counts per gene in 4 columns (unstranded, sense, antisense).
- `--runThreadN 8`: Matches the 8 vCPUs of r6i.2xlarge.
- `aws s3 cp` from `sra-pub-run-odp` instead of `prefetch`: Bypasses NCBI rate limiting entirely since it's a standard S3 GET from a public bucket in us-east-1. [Source: critical-review]

**Resource profile:**
- CPU: 8 threads for STAR alignment, 4 threads for fasterq-dump
- Memory: ~35 GiB peak (32 GiB index + ~3 GiB working memory with `--outSAMtype None`)
- Disk: Index (~30 GiB) + SRA file + FASTQs + STAR temp. Peak ~350 GiB for largest samples.
- Duration: 15-60 minutes per sample (download: 2-15 min, index copy: 1 min, fasterq-dump: 2-10 min, STAR: 5-30 min)

**Critical considerations:**
- *No BAM output means no post-hoc QC.* Mitigated by extracting QC metrics from STAR's `Log.final.out` (uniquely mapped %, multi-mapped %, unmapped %), which is always produced. During the pilot phase, run 5 samples with `--outSAMtype BAM SortedByCoordinate` as a validation subset. [Source: critical-review]
- *Two-pass alignment not used.* STAR's `--twopassMode Basic` improves junction detection but doubles runtime and memory. For an atlas focused on gene-level quantification, single-pass is acceptable. [Source: critical-review]
- *Disk explosion risk:* A 30 GB SRA file can expand to 200+ GB of FASTQ. With fasterq-dump temp files, a single sample could need 400+ GB of scratch. Process one sample at a time per worker, clean up between steps, provision 500 GiB scratch. [Source: critical-review]

### 3.3 Stage 3: DESeq2 Normalization (Per Tissue)

**What:** After all samples for a tissue type are aligned, import gene counts and normalize.

**R Script:**
```r
library(DESeq2)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]
output_file <- args[3]

# Read gene count files for this tissue
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab", full.names = TRUE)

# Parse STAR GeneCounts format (column 2 = unstranded counts)
count_matrix <- do.call(cbind, lapply(count_files, function(f) {
  d <- read.table(f, header = FALSE, skip = 4)  # skip first 4 summary lines
  setNames(d$V2, d$V1)
}))
colnames(count_matrix) <- gsub("_ReadsPerGene.out.tab", "", basename(count_files))

# Gate 3: Outlier detection via pairwise correlation [Source: reliability]
cor_matrix <- cor(count_matrix, method = "spearman")
median_cors <- apply(cor_matrix, 1, function(x) median(x[x != 1]))
outliers <- names(which(median_cors < 0.8))
if (length(outliers) > 0) {
  message(paste("Removing outlier samples:", paste(outliers, collapse = ", ")))
  count_matrix <- count_matrix[, !colnames(count_matrix) %in% outliers]
}

# Create DESeq2 dataset (minimal design for normalization only)
coldata <- data.frame(sample = colnames(count_matrix), row.names = colnames(count_matrix))
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = coldata, design = ~1)

# Handle potential convergence issues [Source: performance]
tryCatch({
  dds <- estimateSizeFactors(dds)
}, error = function(e) {
  message("Standard size factor estimation failed, trying iterative method")
  dds <<- estimateSizeFactors(dds, type = "iterate")
})

normalized <- counts(dds, normalized = TRUE)
write.table(normalized, file = output_file, sep = "\t", quote = FALSE, col.names = NA)
```

**Critical considerations:** [Source: critical-review]
- *The existing R script uses Salmon/tximport, not STAR GeneCounts.* The normalization script uses `DESeqDataSetFromMatrix` instead of `DESeqDataSetFromTximport`. This is a functional change, not just a port.
- *Strandedness column selection:* Column 2 (unstranded) is used for all samples. This loses strand information but is universally applicable for a heterogeneous atlas with diverse library preparations.
- *Normalization per tissue:* DESeq2's size factor estimation assumes most genes are not differentially expressed between samples. Normalizing per tissue (100-200 samples of the same type) satisfies this assumption. Cross-tissue comparisons require additional normalization.
- *Memory requirements:* A count matrix of 60,000 genes x 200 samples is small (~96 MB). An m6i.large (2 vCPU, 8 GiB) suffices.

---

## 4. Resource Management

### 4.1 Instance Sizing

| Stage | Instance Type | vCPU | RAM | Rationale |
|---|---|---|---|---|
| Index generation | r6i.2xlarge (on-demand) | 8 | 64 GiB | One-time; needs ~35 GiB for STAR genomeGenerate |
| Download + Align | r6i.2xlarge (spot) | 8 | 64 GiB | STAR needs ~35 GiB with `--outSAMtype None`; 8 vCPU matches `--runThreadN 8` |
| Download + Align (OOM fallback) | r6i.4xlarge (spot) | 16 | 128 GiB | For samples that OOM on 64 GiB instances |
| DESeq2 | m6i.large (spot) | 2 | 8 GiB | Small count matrices; minimal compute |

**Instance selection rationale:** [Source: critical-review]
- r6i.2xlarge provides 64 GiB, which is sufficient for STAR's ~32 GiB index + ~3 GiB working memory when BAM output is disabled. The 29 GiB headroom accommodates OS overhead and occasional memory spikes.
- Specifying both r6i and r5 families (r6i.2xlarge, r7i.2xlarge, r6a.2xlarge, r5.2xlarge) in the Batch compute environment maximizes Spot availability via `SPOT_CAPACITY_OPTIMIZED` allocation strategy.
- r6i.4xlarge serves as an OOM fallback queue. Jobs that exit with code 137 are retried once on 64 GiB, then escalated to the 128 GiB fallback queue. [Source: performance]

### 4.2 Storage Provisioning

| Storage | Type | Size | Purpose | Justification |
|---|---|---|---|---|
| Worker scratch | Instance store (NVMe) or EBS gp3 | 500 GiB per worker | SRA files, FASTQs, STAR temp | Instance store preferred — eliminates EBS cost ($137 savings). Use r6id.2xlarge (474 GiB NVMe) when available; fall back to EBS gp3. [Source: critical-review] |
| S3 output bucket | S3 Standard | ~5 GiB | GeneCounts, logs, normalized matrices | Cheap, durable, no capacity planning |
| S3 reference | S3 Standard | ~30 GiB | STAR index tarball | Handles unlimited concurrent reads for index distribution |
| S3 archive | S3 IA | ~30 GiB | Reference files for archival | Low-cost long-term storage |

**Why NOT EFS for index distribution:** [Source: critical-review]
EFS charges per GiB of data read ($0.03/GiB). For 7,250 workers each reading 30 GiB: 217.5 TiB of reads = ~$6,500. S3 copy is vastly cheaper (~$19 total overhead from 60s per job at Spot prices).

**Why NOT NFS on EC2:** [Source: critical-review]
A single NFS server faces thundering herd problems with 50+ workers simultaneously reading 30 GiB. S3 handles unlimited concurrent reads without capacity planning.

### 4.3 STAR Index Distribution Strategy

**Primary: S3 to local copy per worker** [Source: critical-review, performance]
```bash
aws s3 cp s3://atlas-pipeline/reference/star_index.tar /scratch/index/ --expected-size 32212254720
tar xf /scratch/index/star_index.tar -C /scratch/index/
```
- Each worker copies ~30 GiB from S3 at ~500 MiB/s (~60 seconds)
- S3 handles unlimited concurrent reads (no thundering herd)
- Total overhead: 7,250 jobs x 60s = 120 hours of instance time = ~$19 at Spot prices
- Trade-off: 60 seconds overhead per job vs. NFS/EFS complexity and cost

**Production optimization: Pre-baked AMI** [Source: reliability]
For the full production run, create an EBS snapshot containing the STAR index and bake it into a custom AMI. This eliminates per-job download overhead entirely. Steps:
1. Build STAR index on r6i.2xlarge
2. Copy index to an EBS volume, create snapshot
3. Create custom AMI mounting this snapshot at `/data/star_index/`
4. Configure Batch Compute Environment to use this AMI

**Recommendation:** Start with S3 copy for testing/pilot phases (simplest). Switch to pre-baked AMI for the full production run if benchmarks show index copy is a bottleneck.

---

## 5. Pipeline Orchestration

### 5.1 Step Functions State Machine (Per Tissue)

A Step Functions state machine per tissue type coordinates the pipeline: [Source: performance, reliability]

```
StartExecution(tissue="liver tissues")
  |
  v
[Read Manifest] -- reads s3://atlas-pipeline/manifests/liver_tissues.csv
  |                 (list of ~400 SRA IDs)
  v
[Map: Submit Download+Align Jobs] -- AWS Batch array job
  |                                   (MaxConcurrency=150 to avoid SRA throttling)
  v
[Wait for All Jobs] -- polls Batch job statuses
  |
  v
[Quality Filter] -- Lambda: reads logs from S3, applies Gates 2+3
  |                 writes filtered manifest
  v
[Check Sample Count] -- if <50 passing samples, alert and stop
  |
  v
[Submit DESeq2 Normalization Job] -- single Batch job per tissue
  |
  v
[Done] -- SNS notification
```

A parent state machine launches 20 parallel tissue executions.

### 5.2 AWS Batch Configuration

**Compute Environment:**
```json
{
  "computeEnvironmentName": "star-atlas-spot-ce",
  "type": "MANAGED",
  "computeResources": {
    "type": "SPOT",
    "allocationStrategy": "SPOT_CAPACITY_OPTIMIZED",
    "minvCpus": 0,
    "maxvCpus": 800,
    "desiredvCpus": 0,
    "instanceTypes": [
      "r6i.2xlarge", "r7i.2xlarge", "r6a.2xlarge",
      "r5.2xlarge", "r5a.2xlarge", "r6id.2xlarge"
    ],
    "spotIamFleetRole": "arn:aws:iam::role/AmazonEC2SpotFleetRole",
    "launchTemplate": { "launchTemplateId": "lt-xxx" },
    "ec2Configuration": [{ "imageType": "ECS_AL2023" }]
  }
}
```

**On-Demand Fallback Compute Environment:** [Source: portability]
```json
{
  "computeEnvironmentName": "star-atlas-ondemand-ce",
  "type": "MANAGED",
  "computeResources": {
    "type": "EC2",
    "minvCpus": 0,
    "maxvCpus": 160,
    "instanceTypes": ["r6i.2xlarge"],
    "ec2Configuration": [{ "imageType": "ECS_AL2023" }]
  }
}
```

Configure both compute environments on the job queue, with Spot as primary (higher priority) and On-Demand as fallback.

**OOM Fallback Compute Environment:** [Source: performance]
```json
{
  "computeEnvironmentName": "star-atlas-oom-fallback-ce",
  "type": "MANAGED",
  "computeResources": {
    "type": "SPOT",
    "allocationStrategy": "SPOT_CAPACITY_OPTIMIZED",
    "minvCpus": 0,
    "maxvCpus": 128,
    "instanceTypes": ["r6i.4xlarge", "r5.4xlarge"],
    "ec2Configuration": [{ "imageType": "ECS_AL2023" }]
  }
}
```

**Job Definition:**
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
    "command": ["/scripts/process_sample.sh", "Ref::sra_id", "Ref::tissue"],
    "volumes": [{ "name": "scratch", "host": { "sourcePath": "/scratch" } }],
    "mountPoints": [{ "sourceVolume": "scratch", "containerPath": "/scratch" }]
  },
  "retryStrategy": {
    "attempts": 3,
    "evaluateOnExit": [
      { "onStatusReason": "Host EC2*", "action": "RETRY" },
      { "onExitCode": "137", "action": "RETRY" },
      { "onExitCode": "0", "action": "EXIT" },
      { "onExitCode": "1", "action": "EXIT" }
    ]
  },
  "timeout": { "attemptDurationSeconds": 7200 }
}
```

**Critical configuration notes:** [Source: critical-review]
- `maxvCpus: 800` allows up to 100 concurrent r6i.2xlarge instances. At ~25 min average per sample: 7,250 x 25 / 100 = 1,812 min = ~30 hours.
- Spot interruption handling is automatic via the `Host EC2*` retry rule. STAR does not checkpoint, so interruption means restarting from scratch. At 5% interruption rate: 0.05 x 7,250 x 25 min = ~$30 waste. Acceptable.
- Exit code 137 (OOM kill) retries once on the same instance type. If it fails again, the OOM fallback queue with r6i.4xlarge handles it.
- Job timeout of 7,200 seconds (2 hours) catches hung jobs. Even extreme samples (30 GB SRA) should complete within 90 minutes.
- Docker image tagged with version hash, not `latest`, for reproducibility. [Source: critical-review]

### 5.3 Concurrency Control and Circuit Breaker

**SRA Download Rate Limiting:** [Source: critical-review, reliability]
- Use `aws s3 cp` from `sra-pub-run-odp` bucket instead of `prefetch` to bypass NCBI rate limiting entirely.
- Step Functions Map state `MaxConcurrency` set to 150 per tissue to prevent overwhelming the SRA S3 bucket.
- Total concurrent downloads across all tissues limited by Batch `maxvCpus`.

**Circuit Breaker Pattern:** [Source: reliability]
Implement a circuit breaker for SRA download failures:
- CloudWatch Alarm: If >20% of download jobs fail in a 10-minute window, trigger an SNS notification.
- Step Functions can be paused manually (or via Lambda) to investigate.
- This prevents wasting compute when SRA is experiencing widespread outages.
- The circuit breaker operates at the monitoring layer, complementing Batch's per-job retry logic.

### 5.4 Idempotency and Restartability

Each job checks S3 before processing: [Source: reliability]
```bash
if aws s3 ls "s3://atlas-pipeline/counts/${TISSUE}/${SRA_ID}_ReadsPerGene.out.tab" 2>/dev/null; then
    echo "Already processed, skipping"
    exit 0
fi
```

Additionally, use DynamoDB conditional writes to prevent race conditions: [Source: critical-review]
```bash
aws dynamodb update-item --table-name atlas-tracking \
    --key '{"sra_id":{"S":"'$SRA_ID'"}}' \
    --update-expression "SET job_status = :s" \
    --condition-expression "job_status <> :done" \
    --expression-attribute-values '{":s":{"S":"RUNNING"},":done":{"S":"COMPLETE"}}'
```

This ensures:
- Re-running the entire pipeline is safe (completed jobs are skipped)
- Partially failed batches can be resubmitted without reprocessing successes
- Race conditions between concurrent retries are prevented

---

## 6. Error Handling

### 6.1 Error Taxonomy

| Error | Detection | Response |
|---|---|---|
| **SRA download failure** | Non-zero exit from `aws s3 cp` | Fall back to `prefetch` with HTTPS; retry 3x with exponential backoff |
| **SRA file not in S3 bucket** | HTTP 404 | Fall back to `prefetch --type sra`; if that fails, mark as unavailable |
| **fasterq-dump produces 1 file** | Count of output FASTQ files != 2 | Flag as single-end, skip (metadata was wrong) |
| **fasterq-dump disk full** | Exit code or "No space left" | Fail permanently; indicates storage under-provisioning |
| **STAR OOM kill** | Exit code 137 | Retry once on same instance; then escalate to OOM fallback queue (128 GiB) |
| **STAR low mapping rate** | Parse `Log.final.out` | Handled by quality filtering (Gate 2), not a job failure |
| **Spot interruption** | Batch status `FAILED` with reason `Host EC2*` | Automatic retry by Batch on new instance |
| **Corrupt SRA file** | `fasterq-dump` fails with checksum error | Retry from scratch (re-download); if fails 3x, skip [Source: reliability] |
| **NCBI rate limiting** | HTTP 429 from `prefetch` | Already mitigated by using `aws s3 cp`; circuit breaker if widespread |
| **DESeq2 convergence failure** | R error | Retry with `estimateSizeFactors(type="iterate")`; if persistent, investigate outliers [Source: performance] |
| **DESeq2 too few samples** | Pre-check: <50 samples | Alert via SNS; tissue flagged for expanded SRA querying [Source: reliability] |

### 6.2 Single Points of Failure Analysis [Source: reliability]

| Component | SPOF? | Mitigation |
|---|---|---|
| Step Functions | No | Managed service, multi-AZ, 99.9% SLA |
| AWS Batch | No | Managed service; use multiple compute environments across AZs |
| S3 | No | 99.999999999% durability |
| NCBI SRA service | **YES** | Circuit breaker (pause if >20% fail in 10 min); use S3 direct copy to avoid NCBI servers; cache downloaded SRA files if re-runs anticipated |
| DynamoDB | No | Managed, multi-AZ; enable point-in-time recovery |
| ECR container images | Low risk | Tag images with pipeline version; keep 2+ recent versions |

---

## 7. Quality Filtering

### 7.1 Gate 1: Pre-Submission Metadata Filtering

Applied before downloading, using NCBI Entrez/SRA metadata queries: [Source: reliability, portability]
- **Organism**: Homo sapiens (taxon ID 9606)
- **Platform**: Illumina
- **Layout**: Paired-end
- **File size**: 200 MB - 30 GB (compressed)
- **Library strategy**: RNA-Seq
- **Library source**: TRANSCRIPTOMIC

Sample ~400 SRA IDs per tissue to account for ~50% attrition from downstream quality filters.

**Optimization:** Better metadata filtering (requiring specific BioProject accessions known to be bulk RNA-seq, filtering by library strategy) could reduce the false-positive rate and save compute. [Source: critical-review]

### 7.2 Gate 2: Post-Alignment Mapping Rate Filter

Parsed from STAR's `Log.final.out` after alignment: [Source: critical-review]

**Two-tier threshold system:**
| Tier | Criterion | Action |
|---|---|---|
| Hard exclude | Uniquely mapped reads < 5% | Flag as non-human; exclude permanently |
| Soft exclude | Uniquely mapped reads < 30% | Flag as low quality; exclude from normalization but retain logs for review |
| Flag for review | Uniquely mapped reads 30-50% | Include in normalization but flag for manual review |
| Pass | Uniquely mapped reads >= 50% | Include in normalization |

Additional criteria:
- **Total mapped reads >= 1 million** — Below this, gene count estimates are unreliable
- **% reads unmapped: too short <= 30%** — Indicates adapter contamination [Source: performance]

**Rationale for two-tier approach:** [Source: critical-review]
A rigid 60% threshold discards valid tissue samples (e.g., tissues with high rRNA contamination may have 25-40% unique mapping). The two-tier system preserves scientifically valid data while filtering obvious contaminants. The 50% "flag" tier allows manual review of borderline cases.

### 7.3 Gate 3: Pre-Normalization Outlier Detection [Source: reliability]

In the DESeq2 step, compute pairwise Spearman correlation of raw counts. Remove samples with median correlation < 0.8 to other samples in the same tissue (likely mis-annotated or contaminated).

This gate catches issues invisible to mapping rate alone:
- Mouse xenograft samples that map partially to human
- Tissue-misannotated samples (e.g., a liver sample in the brain tissue cohort)
- Severely degraded samples with unusual gene expression profiles

**Computational cost:** Negligible — correlation matrix for 200 samples x 60,000 genes computes in seconds in R.

---

## 8. Docker Container

### 8.1 Stage 1+2 Container (Download + Alignment)

```dockerfile
FROM ubuntu:22.04

RUN apt-get update && apt-get install -y \
    wget curl unzip \
    build-essential \
    awscli \
    && rm -rf /var/lib/apt/lists/*

# STAR 2.7.11b (pinned version for reproducibility)
RUN wget https://github.com/alexdobin/STAR/archive/refs/tags/2.7.11b.tar.gz \
    && tar xzf 2.7.11b.tar.gz \
    && cp STAR-2.7.11b/bin/Linux_x86_64_static/STAR /usr/local/bin/ \
    && rm -rf STAR-2.7.11b 2.7.11b.tar.gz

# SRA Toolkit 3.1.1 (pinned version)
RUN wget https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.1.1/sratoolkit.3.1.1-ubuntu64.tar.gz \
    && tar xzf sratoolkit.3.1.1-ubuntu64.tar.gz \
    && cp -r sratoolkit.3.1.1-ubuntu64/bin/* /usr/local/bin/ \
    && rm -rf sratoolkit.3.1.1-ubuntu64*

# Configure SRA Toolkit for cloud access
RUN mkdir -p /root/.ncbi && \
    echo '/LIBS/GUID = "auto-generated"' > /root/.ncbi/user-settings.mkfg && \
    echo '/libs/cloud/report_instance_identity = "true"' >> /root/.ncbi/user-settings.mkfg

COPY scripts/ /scripts/
RUN chmod +x /scripts/*.sh

ENTRYPOINT ["/scripts/process_sample.sh"]
```

### 8.2 Stage 3 Container (DESeq2 Normalization)

```dockerfile
FROM rocker/r-ver:4.3

RUN R -e 'install.packages("BiocManager", repos="https://cran.r-project.org"); BiocManager::install("DESeq2")'
RUN apt-get update && apt-get install -y python3-pip && pip3 install awscli

COPY scripts/normalize_tissue.R /scripts/
ENTRYPOINT ["Rscript", "/scripts/normalize_tissue.R"]
```

**Container notes:** [Source: critical-review]
- Image size will be ~2-3 GiB due to STAR binary. Use a launch template that pre-pulls the image onto an AMI, or use ECR with regional caching.
- Pinning exact tool versions (STAR 2.7.11b, SRA Toolkit 3.1.1) is critical for reproducibility. Any version change could alter alignment results.
- Tag the Docker image with a content-addressable hash (e.g., `star-atlas:v1.0-sha256abcd`), not just `latest`.

---

## 9. Data Flow and Storage Lifecycle

### 9.1 Per-Sample Data Flow

```
Time ->

S3 (sra-pub-run-odp)          Worker local disk              S3 (atlas bucket)
---                            ---                            ---

SRA file ----------------->  /scratch/sra/SRR*.sra
                             (0.2-30 GB)
                                   |
                             fasterq-dump
                                   |
                                   v
                             /scratch/fastq/SRR*_1.fastq
                             /scratch/fastq/SRR*_2.fastq
                             (1-200 GB total)
                                   |
                             Delete SRA file <-- cleanup
                                   |
                             STAR alignment
                                   |
                                   v
                             ReadsPerGene.out.tab ---------> s3://atlas/counts/
                             Log.final.out -----------------> s3://atlas/logs/
                                   |
                             Delete FASTQs + STAR temp <-- cleanup
```

### 9.2 Temporary Storage Lifecycle

| Data | Created | Deleted | Peak Size |
|---|---|---|---|
| STAR index (local copy) | Job start | Job end | 30 GiB |
| SRA file | After S3 download | After fasterq-dump | 0.2-30 GiB |
| FASTQ files | After fasterq-dump | After STAR alignment | 1-200 GiB |
| STAR temp files | During alignment | After upload | ~50 GiB |

Peak disk usage per sample = index (30 GiB) + FASTQs + STAR temp. For the largest samples: ~30 + 200 + 50 = ~280 GiB. The 500 GiB scratch provision (via instance store or EBS) provides safe headroom.

### 9.3 S3 Bucket Layout and Lifecycle

```
s3://atlas-pipeline/
  reference/
    star_index.tar              # STAR genome index (~30 GB)
    Homo_sapiens.GRCh38.dna.toplevel.fa
    Homo_sapiens.GRCh38.113.gtf
  manifests/
    liver_tissues.csv           # Per-tissue sample lists
    brain_tissues.csv
    ...
  counts/{tissue}/{SRA_ID}_ReadsPerGene.out.tab
  logs/{tissue}/{SRA_ID}_Log.final.out
  atlas/
    {tissue}_normalized_counts.tsv
    {tissue}_qc_report.json
  quality/
    {tissue}_passing_samples.csv
    {tissue}_outlier_report.csv
```

Lifecycle policies:
- `counts/` prefix: Transition to S3 Infrequent Access after 30 days
- `logs/` prefix: Retain indefinitely (small files, valuable for debugging)
- `reference/` prefix: Retain indefinitely

---

## 10. Cost Estimation

### 10.1 Compute Costs

**Assumptions:**
- r6i.2xlarge Spot price: ~$0.15/hr (70% discount from $0.504 on-demand)
- r6id.2xlarge Spot price: ~$0.17/hr (includes NVMe instance store)
- Average per-sample processing time: 25 minutes (download: 5 min, index copy: 1 min, fasterq-dump: 5 min, STAR: 12 min, upload+cleanup: 2 min)
- 7,250 samples (including ~50% that will be filtered for quality)
- 100 concurrent workers

| Item | Calculation | Cost |
|---|---|---|
| **Alignment compute** | 7,250 samples x 25 min / 60 x $0.15/hr | **$454** |
| **Spot interruption waste (~5%)** | $454 x 0.05 | **$23** |
| **Index generation** | 1 hr x $0.504 (on-demand) | **$1** |
| **DESeq2 normalization** | 20 tissues x 10 min x $0.085/hr | **$0.30** |
| **Compute subtotal** | | **~$478** |

### 10.2 Storage Costs

| Item | Calculation | Cost |
|---|---|---|
| **S3 storage** (35 GiB x 1 month) | 35 x $0.023 | **$0.80** |
| **S3 requests** (~50,000 PUT + GET) | | **$0.25** |
| **EBS scratch** (if using EBS instead of instance store) | 100 workers x 500 GiB gp3 x prorated | **$137** |
| **EBS scratch** (if using r6id instance store) | Included in instance price | **$0** |
| **Storage subtotal (with instance store)** | | **~$1** |
| **Storage subtotal (with EBS)** | | **~$138** |

### 10.3 Service Costs

| Item | Cost |
|---|---|
| DynamoDB (on-demand, ~15,000 writes + reads) | **$0.50** |
| Step Functions (~14,500 transitions) | **$2** |
| ECR (~3 GiB image) | **$0.30** |
| CloudWatch Logs | **$10** |
| Data transfer (all within us-east-1) | **$0** |
| **Services subtotal** | **~$13** |

### 10.4 Total Estimated Cost

| Scenario | Cost |
|---|---|
| **Optimistic (instance store, Spot $0.12/hr)** | **~$400** |
| **Expected (instance store, Spot $0.15/hr)** | **~$492** |
| **Conservative (EBS, Spot $0.20/hr)** | **~$850** |
| **With 30% contingency** | **~$640-$1,100** |
| **On-Demand fallback** | **~$2,500** |

### 10.5 Cost Analysis Notes [Source: critical-review]

- *The Spot price ($0.15/hr) is the median estimate.* r6i.2xlarge Spot in us-east-1 fluctuates between $0.10-$0.25. Diversifying across 6 instance types via SPOT_CAPACITY_OPTIMIZED reduces exposure to price spikes.
- *Instance store eliminates $137 in EBS costs (22% of total for EBS scenario).* r6id.2xlarge includes 474 GiB NVMe — more than sufficient. Instance store data is lost on termination, but our pipeline uploads everything to S3 before cleanup. [Source: critical-review]
- *50% quality rejection rate means ~$230 of compute goes to samples ultimately discarded.* Better metadata curation could reduce this by $100-150, but the manual effort may not justify the savings at this scale.
- *The 25-minute average processing time is uncertain.* Size distribution of SRA files determines actual cost. The pilot phase (Section 11.3) will calibrate this estimate.

---

## 11. Testing Strategy

### 11.1 Phase 1: Single-Sample Smoke Test (1 hour, ~$1)

**Objective:** Verify end-to-end data flow for one sample.

```bash
# Pick a known-good small sample from the original scripts
SRA_ID=SRR11858779
./process_sample.sh $SRA_ID "test_tissue"
```

**Validate:**
- SRA download completes (verify S3 direct copy and prefetch fallback)
- fasterq-dump produces two FASTQ files with correct read pairing
- STAR produces ReadsPerGene.out.tab with non-zero counts
- Log.final.out shows > 50% uniquely mapped reads
- All files upload to S3
- DynamoDB status updated correctly

### 11.2 Phase 2: Batch Test (10 samples, 2 hours, ~$5)

**Objective:** Verify AWS Batch orchestration, parallelism, and error handling.

- Submit array job with 10 samples (include 1-2 known-bad accessions to test error handling)
- Verify concurrent execution on multiple workers
- Verify retries work when a job is manually killed (simulate Spot interruption)
- Verify DynamoDB tracking and idempotent re-submission
- Verify STAR index is correctly loaded from S3 on each worker
- **Collect benchmarks:** [Source: performance]
  - S3 to local index copy time
  - fasterq-dump disk space usage vs SRA file size
  - STAR alignment time distribution
  - STAR RAM usage with `--outSAMtype None --quantMode GeneCounts`
  - Container pull time from ECR

### 11.3 Phase 3: Single-Tissue Pilot (200-400 samples, 4-8 hours, ~$30)

**Objective:** Validate quality filtering and DESeq2 normalization at realistic scale.

- Pick one tissue type (e.g., "liver tissues" - well-represented in SRA)
- Process all 200-400 samples for that tissue
- Verify quality filtering: how many pass the two-tier mapping threshold?
- Run DESeq2 normalization with Gate 3 outlier detection on passing samples
- Inspect normalized matrix for sanity (gene expression ranges, known housekeeping genes)
- Calculate actual cost-per-sample and extrapolate to full dataset
- **Validation subset:** Run 5 samples with `--outSAMtype BAM SortedByCoordinate` to validate gene counts against an independent quantification tool (e.g., featureCounts). [Source: critical-review]

**Critical:** The pilot should include the tissue with the MOST samples AND the tissue with the FEWEST. If a rare tissue has only 50 usable samples in SRA, this must be discovered early. [Source: critical-review]

### 11.4 Phase 4: Multi-Tissue Stress Test (3 tissues, 100 samples each, 1-2 days, ~$50)

**Objective:** Validate scaling behavior and identify bottlenecks. [Source: performance]

- Run 3 tissue pipelines concurrently
- Monitor: AWS Batch scaling behavior, Spot interruption frequency, download throughput, S3 request rates
- Tune: maxvCpus, retry counts, download concurrency limits, job timeouts
- Verify concurrent Step Functions executions don't interfere

### 11.5 Phase 5: Full Production Run (7,250 samples, 24-48 hours, ~$500-800)

- Submit all 20 tissue state machines
- Monitor CloudWatch dashboard for: failed jobs, Spot interruptions, queue depth, processing rate
- After all tissues complete: run DESeq2 with Gate 3 outlier detection for each tissue
- **Final QA:** Compare gene expression profiles against known references (GTEx, Human Protein Atlas) for overlapping tissues [Source: performance]
- Verify total cost within 30% of estimate

---

## 12. Monitoring and Observability

### 12.1 CloudWatch Dashboard

- **Queue depth:** Number of pending Batch jobs (should decrease linearly)
- **Running workers:** Number of active EC2 instances
- **Failure rate:** Jobs failed / jobs completed (alert if > 10%)
- **Average processing time:** Per-sample duration (detect slowdowns)
- **Spot interruption count:** Track interruption frequency and type
- **Per-tissue progress:** Jobs completed / total jobs per tissue
- **Cost Explorer widget:** Running spend vs. budget [Source: portability]

### 12.2 Alarms [Source: reliability]

| Alarm | Threshold | Action |
|---|---|---|
| Job failure rate | >10% in 1-hour window | SNS notification to operator |
| Download failure rate (circuit breaker) | >20% in 10-minute window | SNS alert; consider pausing pipeline |
| Spot interruption rate | >30% in 1-hour window | Switch to On-Demand fallback queue |
| Daily spend | >$500 | SNS alert; review and potentially pause |
| Step Functions execution failure | Any | SNS alert; immediate investigation |

### 12.3 DynamoDB Status Table

```
Table: atlas-tracking
Primary key: sra_id (String)
GSI: tissue-status-index (tissue + job_status)
Attributes:
  - tissue (String)
  - job_status (String): PENDING | RUNNING | COMPLETE | FAILED | EXCLUDED
  - attempt_count (Number)
  - mapping_rate (Number)
  - total_reads (Number)
  - error_message (String, optional)
  - started_at (String, ISO 8601)
  - completed_at (String, ISO 8601)
  - worker_instance_id (String)
```

---

## 13. Infrastructure as Code [Source: portability]

All infrastructure defined in Terraform:

```
terraform/
  main.tf               # Provider config, backend
  batch.tf              # Compute environments (Spot + On-Demand + OOM fallback),
                        # job queues, job definitions
  step-functions.tf     # State machine definitions
  s3.tf                 # Bucket, lifecycle rules
  dynamodb.tf           # Tracking table with GSI
  ecr.tf                # Container registries
  iam.tf                # Roles and policies (least privilege)
  lambda.tf             # Quality filter Lambda, circuit breaker
  cloudwatch.tf         # Dashboard, alarms, log groups
  vpc.tf                # VPC with private subnets, NAT gateway, S3 VPC endpoint
  variables.tf          # Configurable parameters
  outputs.tf            # Resource ARNs, dashboard URL
```

Key configurable variables:
- `max_concurrent_jobs` (default: 150)
- `min_mapping_rate_hard` (default: 0.05)
- `min_mapping_rate_soft` (default: 0.30)
- `min_samples_per_tissue` (default: 50)
- `target_samples_per_tissue` (default: 200)
- `spot_instance_types` (default: ["r6i.2xlarge", "r7i.2xlarge", "r6a.2xlarge", "r5.2xlarge"])
- `circuit_breaker_threshold` (default: 0.20)

---

## 14. Portability Assessment [Source: portability]

### 14.1 Vendor Lock-In Analysis

| Component | AWS Lock-In Level | Replacement |
|---|---|---|
| **Core pipeline (Docker containers)** | None | Fully portable — STAR, SRA Toolkit, DESeq2 run anywhere |
| **AWS Batch** | Medium | Kubernetes + Argo, Google Cloud Life Sciences, Azure Batch |
| **Step Functions** | High | Nextflow, Snakemake, Apache Airflow, Argo Workflows |
| **S3** | Low | Any S3-compatible store (GCS, Azure Blob, MinIO) |
| **ECR** | Low | Docker Hub, GCR, ACR, or self-hosted registry |
| **DynamoDB** | Medium | PostgreSQL, Redis, or any key-value store |

### 14.2 Migration Path to Multi-Cloud

If multi-cloud or HPC portability becomes needed, replace Step Functions + Batch with Nextflow: [Source: portability]

```nextflow
process download_and_align {
    container 'atlas-star:latest'
    cpus 8
    memory '64 GB'
    errorStrategy { task.exitStatus in [137,143] ? 'retry' : 'finish' }
    maxRetries 3

    input:
    tuple val(tissue), val(sra_id)
    path star_index

    output:
    tuple val(tissue), val(sra_id), path("*ReadsPerGene.out.tab"), path("*Log.final.out")

    script:
    """
    aws s3 cp s3://sra-pub-run-odp/sra/${sra_id}/${sra_id} ${sra_id}.sra --no-sign-request
    fasterq-dump ${sra_id}.sra --split-files -e ${task.cpus}
    rm ${sra_id}.sra
    STAR --genomeDir ${star_index} \
         --readFilesIn ${sra_id}_1.fastq ${sra_id}_2.fastq \
         --runThreadN ${task.cpus} \
         --quantMode GeneCounts \
         --outSAMtype None \
         --outFileNamePrefix STAR_${sra_id}_
    """
}
```

This Nextflow process runs on AWS Batch, Google Life Sciences, Azure Batch, SLURM, PBS, or local execution with zero changes to pipeline logic.

### 14.3 Component Replaceability [Source: portability]

| Current Component | Drop-in Replacement | Effort |
|---|---|---|
| SRA Toolkit `fasterq-dump` | `parallel-fastq-dump`, `ffq` + `wget` | Low |
| STAR aligner | HISAT2 (lower memory, ~8 GB), Salmon (pseudo-alignment) | Medium |
| DESeq2 | edgeR, limma-voom | Low |
| GRCh38 reference | T2T-CHM13, mouse, other organisms | Medium (rebuild index) |

---

## 15. Security Considerations [Source: portability, reliability]

- **VPC:** All compute in private subnets; NAT Gateway for outbound internet (SRA downloads). S3 access via VPC endpoint (no internet required, no data transfer cost).
- **IAM:** Least-privilege roles for Batch jobs (S3 read/write to specific prefixes only, DynamoDB write to tracking table only).
- **Encryption:** S3 bucket with SSE-S3 default encryption. EBS volumes encrypted with AWS-managed keys.
- **Network:** No inbound internet access to compute nodes. Security groups allow outbound HTTPS only.
- **Credentials:** No long-lived credentials; all access via IAM instance roles.
- **VPC Flow Logs:** Enabled for network audit trail. [Source: reliability]

---

## 16. Operational Runbook [Source: reliability]

### 16.1 Re-running Failed Samples

```bash
# Query DynamoDB for failed samples
aws dynamodb scan --table-name atlas-tracking \
  --filter-expression "job_status = :s" \
  --expression-attribute-values '{":s":{"S":"FAILED"}}' \
  --projection-expression "sra_id, tissue, error_message"

# Generate new manifest with only failed samples
# Re-execute Step Functions with the filtered manifest
aws stepfunctions start-execution \
  --state-machine-arn arn:aws:states:us-east-1:ACCOUNT:stateMachine:atlas-pipeline \
  --input file://failed_samples_manifest.json
```

### 16.2 Adding New Tissue Types

1. Query SRA for new tissue type accessions; create manifest CSV.
2. Upload manifest to `s3://atlas-pipeline/manifests/`.
3. Update DynamoDB with new sample entries.
4. Re-run pipeline with new manifest (existing completed samples auto-skipped via S3 checkpoint).

### 16.3 Updating Reference Genome / Annotations

1. Rebuild STAR index (Step 0) with new reference.
2. Upload new index to S3.
3. If using pre-baked AMI: create new EBS snapshot and AMI; update Batch compute environment.
4. Re-run all samples using a new S3 output prefix (or clear existing counts directory).

---

## 17. Implementation Sequencing

| Step | Duration | Depends On | Description |
|---|---|---|---|
| 1. Docker images | 2 hours | - | Build and push containers with STAR, SRA Toolkit, R/DESeq2 |
| 2. Infrastructure (Terraform) | 4 hours | - | Batch compute envs, job definitions, S3 buckets, DynamoDB, IAM, VPC |
| 3. STAR index generation | 1 hour | Docker image | Build index on r6i.2xlarge, upload to S3 |
| 4. Sample manifests | 2 hours | - | Query SRA metadata, create per-tissue CSVs, populate DynamoDB |
| 5. Smoke test (1 sample) | 1 hour | Steps 1-4 | Validate end-to-end on single sample |
| 6. Batch test (10 samples) | 2 hours | Step 5 | Validate orchestration, collect benchmarks |
| 7. Pilot (1-2 tissues) | 4-8 hours | Step 6 | Full tissue processing + DESeq2 + QA + validation subset |
| 8. Stress test (3 tissues) | 1-2 days | Step 7 | Scaling behavior, Spot availability, tuning |
| 9. Full run (20 tissues) | 24-48 hours | Step 8 | Complete atlas generation |
| 10. QA and delivery | 4 hours | Step 9 | Cross-reference with GTEx/HPA, package results |

**Total calendar time:** 5-8 days (steps 1-4 in parallel, then sequential testing).

---

## 18. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **SLURM scripts use single-cell mode** | Confirmed | Critical | Use `--quantMode GeneCounts`, NOT `--soloType` from SLURM scripts. [Source: critical-review] |
| **NCBI rate limiting on prefetch** | High | Medium | Use `aws s3 cp` from `sra-pub-run-odp` bucket instead; circuit breaker pattern. |
| **NFS/EFS cost trap** | High if chosen | High | Use S3-to-local copy. EFS would cost $6,500 for reads alone. [Source: critical-review] |
| **Spot capacity unavailable** | Medium | High | Specify 6+ instance types; SPOT_CAPACITY_OPTIMIZED; On-Demand fallback queue. |
| **STAR OOM on extreme samples** | Low | Low | OOM fallback queue with r6i.4xlarge (128 GiB). |
| **GTF/FASTA version mismatch** | Low | Critical | Automate download from same Ensembl release URL; validate in index build. |
| **Fewer usable samples than expected** | Medium | High | Pre-screen metadata; pilot with smallest tissue first; consider single-end as fallback. |
| **DESeq2 normalization inappropriate** | Medium | Medium | Normalize per-tissue only; Gate 3 outlier detection; document limitations. |
| **EBS cost overrun** | Medium | Medium | Use instance store (r6id.2xlarge) to eliminate EBS costs entirely. |
| **50% quality rejection rate** | High | Medium | Accept as cost of public data; better metadata queries can reduce by $100-150. |

---

## 19. Summary of Improvements Over Original HPC Pipeline [Source: reliability]

| Dimension | Original (SLURM) | AWS Pipeline |
|---|---|---|
| **Retry** | None; manual resubmission | Automatic: 3 retries + OOM fallback queue + circuit breaker |
| **Spot/preemption** | N/A (dedicated cluster) | Spot with 6+ instance types, On-Demand fallback |
| **Checkpointing** | None; full re-run | S3-based + DynamoDB; skip completed samples |
| **Quality gates** | None | Three gates: metadata, mapping rate (two-tier), outlier correlation |
| **Monitoring** | Email on completion | Real-time CloudWatch dashboard, alarms, SNS |
| **Scalability** | Fixed cluster size | Auto-scaling 0-100+ instances; scale to zero when idle |
| **Cost** | Fixed allocation | Pay-per-use; Spot pricing; ~$500-800 total |
| **Reproducibility** | Module loads, shared filesystem | Versioned container images; IaC; S3-durable outputs |
| **Portability** | SLURM-specific | Containerized; Nextflow migration path documented |
