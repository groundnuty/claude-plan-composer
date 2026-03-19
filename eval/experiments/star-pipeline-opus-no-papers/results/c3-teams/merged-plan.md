# Merged Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

> **This plan merges the best elements from four independently generated variants** — Critical Review, Maintainability, Performance, and Security — after structured adversarial debate across five dimensions. Each section credits its source where a single variant contributed a unique insight.

---

## Dimension Comparison and Resolution

| Dimension | Winner | Justification | Resolution Type |
|---|---|---|---|
| **Infrastructure Design** | Critical Review + Security | Research-grounded instance selection (r7a.2xlarge from Kica et al.), SQS pull model proven at scale; Security adds VPC endpoints, IMDSv2, encryption | COMPLEMENTARY |
| **Cost Analysis** | Critical Review + Security | Only variants with costs grounded in published experimental data ($338 compute from 1,102.5 measured node-hours); Security adds EBS provisioned throughput costs others missed | COMPLEMENTARY |
| **Data Management** | Maintainability + Performance | Maintainability's S3 lifecycle + DynamoDB tracking + data integrity checks; Performance's `--outSAMtype None` eliminates BAM waste; Critical Review adds FASTQ compression | COMPLEMENTARY |
| **Containerization & Reproducibility** | Maintainability + Security | Maintainability's three-container design with env-var interface contracts; Security's SHA-256 integrity chain and pinned tool versions | COMPLEMENTARY |
| **Migration Sequencing** | Performance + Maintainability | Performance's 5-phase testing ramp (smoke → right-sizing → pilot → concurrency → production) with Maintainability's deployment checklist and validation against GTEx | COMPLEMENTARY |

---

## 1. Executive Summary

The pipeline processes ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three stages: download/FASTQ conversion (SRA Toolkit), splice-aware alignment with gene counting (STAR `--quantMode GeneCounts`), and per-tissue count normalization (DESeq2). The architecture uses EC2 Spot instances (r7a.2xlarge) pulling work items from an SQS queue, the ~29.5 GiB STAR genome index served via NFS from a dedicated instance, job state tracked in DynamoDB, and final results stored in S3.

**This architecture is grounded in published experimental data** from Kica et al. (IEEE CLUSTER 2024, ICCS 2025, CCGrid 2025), who ran exactly this pipeline at full scale on AWS and documented costs, instance types, failure modes, and optimizations.

**Key design choices:**

- **r7a.2xlarge Spot instances** (8 vCPU / 64 GB RAM) — optimal cost/performance per published benchmarks
- **Ensembl GRCh38 Release 111** reference genome with ~29.5 GB STAR index, served read-only via NFS
- **`--outSAMtype None`** — gene counts only, no BAM output (eliminates OOM from BAM sorting, saves disk and time) [Source: performance]
- **Early stopping** terminates STAR when mapping rate < 30% after 10% of reads processed, saving ~20-25% compute [Source: critical-review, security]
- **SQS + DynamoDB** for queue-based orchestration with idempotent retry and Spot interruption recovery
- **All data encrypted** at rest (EBS, S3, DynamoDB, SQS via KMS) and in transit (TLS, VPC endpoints) [Source: security]
- **IMDSv2 required**, private subnets only, least-privilege IAM, CloudTrail audit logging [Source: security]
- **FASTQ compression** with `pigz` before STAR (`--readFilesCommand zcat`) to reduce intermediate storage [Source: critical-review, maintainability]
- **Estimated total cost**: ~$500-$650 for the full dataset

### Top-5 Risks Requiring Resolution Before Provisioning [Source: critical-review]

1. **The HPC reference scripts do not implement the specified pipeline.** The `star.slurm` script uses `--soloType CB_UMI_Simple` (STARsolo single-cell mode), not `--quantMode GeneCounts`. The DESeq2 R script reads Salmon `quant.sf` via tximport, not STAR's `ReadsPerGene.out.tab`. New wrapper scripts must be written.

2. **NFS is a single point of failure.** If the NFS server fails, new STAR invocations stall (though currently-running ones continue from shared memory). Mitigation: on-demand instance, CloudWatch monitoring, automated recovery.

3. **SRA metadata quality is unreliable.** Some entries labeled "paired" are single-end; some labeled "Homo sapiens" contain non-human data. Mitigation: 2x oversampling, early stopping, multi-stage filtering.

4. **Disk overflow for large files.** The 550 GB EBS handles 97% of files, but the 3% of files >10 GB SRA can overflow during FASTQ expansion. Mitigation: double-queue architecture for large files.

5. **EC2 Spot vCPU service limits.** Default limits may block scaling. Must request increase days in advance.

---

## 2. Target Dataset and Tissue Types

**20 tissue types**, each targeting 100-200 high-quality samples after quality filtering. Up to 400 SRA IDs queued per tissue to account for ~50% quality attrition.

**Selection criteria** (applied during NCBI Entrez metadata query):
- Organism: Homo sapiens (taxon ID 9606)
- Platform: Illumina
- Library strategy: RNA-Seq (exclude WGS, WXS, AMPLICON)
- Library layout: PAIRED
- File size: 200 MB - 30 GB
- Source: TRANSCRIPTOMIC
- **Maximum N samples per BioProject per tissue** (e.g., 10-20) to avoid batch effects from lab-protocol dominance [Source: critical-review]

---

## 3. AWS Architecture

### 3.1 Services Used

| AWS Service | Role | Security Control |
|---|---|---|
| **EC2 Spot** (r7a.2xlarge) | Worker nodes: download, convert, align | IMDSv2 required, private subnet, encrypted EBS, least-privilege IAM |
| **EC2 AutoScaling Group** | Scale workers 0-100 based on queue depth | Launch template enforces security settings |
| **SQS Standard Queue** | Distributes SRA IDs to workers | SSE-KMS encryption, VPC endpoint, restricted IAM |
| **SQS Dead-Letter Queue** | Captures messages after 3 failed attempts | Same encryption; CloudWatch alarm on depth > 0 |
| **S3** | Reference data, results, logs | Block Public Access, SSE-KMS, bucket policies, versioning |
| **EBS GP3** | Worker local scratch (550 GB, 500 MiB/s) | Encrypted with AWS-managed KMS key |
| **EC2 NFS Server** (c6in.xlarge) | Serves STAR index read-only | Private subnet, SG port 2049 restricted to worker SG |
| **DynamoDB** | Per-sample processing state + completion tracking | Encryption at rest, PITR enabled, VPC endpoint |
| **CloudWatch** | Metrics, logs, alarms, dashboard | Log group encryption, retention policies |
| **CloudTrail** | API-level audit trail [Source: security] | Integrity validation, S3 log bucket with object lock |
| **AWS Secrets Manager** | NCBI API key (if used) [Source: security] | VPC endpoint, IAM-restricted access |
| **IAM** | Role-based access control | Least-privilege per component |
| **VPC** | Network isolation | Private subnets, VPC endpoints for S3/DynamoDB/SQS, no public IPs on workers |
| **Terraform** | Infrastructure-as-code | Remote state in encrypted S3 with state locking |

### 3.2 Architecture Diagram

```
NCBI SRA (public S3, us-east-1)
         |  (no egress cost -- same region, via S3 VPC Endpoint)
         v
+------------------------------------------------------------------+
|                      us-east-1 VPC (Private)                      |
|                                                                   |
|  +----------+    SRA IDs    +-----------------------------+       |
|  | SRA ID   |------------->|  SQS Standard Queue          |       |
|  | Loader   |              |  (SSE-KMS, VPC endpoint)     |       |
|  |(t3.micro)|              +-------------+----------------+       |
|  +----------+                            | poll                   |
|                                          v                        |
|  +------------------------------------------------------------+  |
|  |    EC2 AutoScaling Group (Spot r7a.2xlarge, private subnet) |  |
|  |  +----------+  +----------+  ...   +----------+            |  |
|  |  | Worker 1 |  | Worker 2 |        | Worker N |            |  |
|  |  | 550GB EBS|  | 550GB EBS|        | 550GB EBS|            |  |
|  |  | IMDSv2   |  | IMDSv2   |        | IMDSv2   |            |  |
|  |  +----+-----+  +----+-----+        +----+-----+            |  |
|  +-------+-------------+-----------------------+---------------+  |
|          |   NFS (port 2049, SG-restricted)     |                 |
|          +-------------v------------------------+                 |
|                 +-------------+                                   |
|                 | NFS Server  | (c6in.xlarge, on-demand)          |
|                 | STAR index  | (29.5 GB, read-only, checksummed) |
|                 +-------------+                                   |
|                                                                   |
|  +-------------+  +-----------+  +--------------+                |
|  |     S3      |  | DynamoDB  |  | CloudWatch   |                |
|  | (encrypted, |  |(encrypted,|  | + CloudTrail |                |
|  |  VPC endpt) |  | VPC endpt)|  |              |                |
|  +-------------+  +-----------+  +--------------+                |
+------------------------------------------------------------------+
         |  NAT Gateway (outbound only -- NCBI API metadata calls)
         v
    Internet
```

### 3.3 Why This Architecture

| Decision | Chosen | Rejected Alternative | Rationale |
|---|---|---|---|
| Compute | EC2 Spot (r7a.2xlarge) | AWS Batch, ECS Fargate | EC2 + ASG gives direct control over instance type, EBS, NFS mounts. Fargate is 30-50% more expensive (Kica CCGrid 2025: $127 Fargate vs $96 EC2). AWS Batch adds scheduling layer but SQS pull model is simpler and proven at scale. |
| Queue | SQS | Step Functions, Airflow | SQS is stateless, scales to millions of messages, costs effectively nothing. Simpler than Step Functions for embarrassingly parallel workloads. |
| Index distribution | NFS (c6in.xlarge) | EFS, S3 per-job, AMI-baked | NFS serves 29.5 GiB to 50 workers in ~14 min. EFS costs more and has variable latency. AMI-baked bloats launch time. S3 per-job wastes ~600 instance-hours of download overhead. |
| State tracking | DynamoDB | RDS, S3 markers | Serverless, high write throughput, no provisioning. GSI on (tissue, status) for efficient queries. |
| Storage | EBS gp3 (550 GiB, 500 MiB/s) | Instance store, io2 | gp3 sufficient; instance store loses data on Spot termination indistinguishably from normal termination. |
| IaC | Terraform | CloudFormation, CDK | Widely adopted, multi-cloud portable, mature state management. |

---

## 4. Pipeline Stages -- Detailed Design

### 4.0 Stage 0: Metadata Query and Sample Manifest (Offline, Pre-Pipeline)

**Steps:**
1. Query NCBI SRA via Entrez API for each of 20 tissues
2. Filter by selection criteria (Section 2)
3. **Cap at N samples per BioProject per tissue** (e.g., 10-20) to avoid batch effects [Source: critical-review]
4. Randomly sample up to 400 SRA IDs per tissue
5. Enqueue SRA IDs into SQS with tissue type as message attribute
6. Record SRA ID -> tissue mapping in DynamoDB (`status=queued`)

**SQS message format:**
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "file_size_bytes": 2400000000
}
```

**Security**: NCBI API key (if used for higher rate limits) stored in AWS Secrets Manager, fetched at runtime -- never embedded in scripts or AMIs. [Source: security]

### 4.1 Stage 1: Download and FASTQ Conversion (Per Sample)

Each worker pulls an SRA ID from SQS and processes locally:

```bash
#!/bin/bash
set -euo pipefail
SRA_ID="$1"
SCRATCH="/mnt/scratch/${SRA_ID}"
mkdir -p "${SCRATCH}"

# Validate SRA ID format [Source: security]
if ! [[ "$SRA_ID" =~ ^[A-Z]{3}[0-9]{6,10}$ ]]; then
    echo "Invalid SRA ID format: $SRA_ID" >&2
    exit 1
fi

# Download SRA file (NCBI's AWS-hosted mirror in us-east-1)
prefetch --max-size 35G "$SRA_ID" -O "${SCRATCH}/"

# Convert to paired-end FASTQ (NOT the deprecated fastq-dump)
fasterq-dump --split-files --threads 8 --temp "${SCRATCH}/tmp" \
  "${SCRATCH}/${SRA_ID}/${SRA_ID}.sra" -O "${SCRATCH}/"

# Delete SRA file immediately to free disk
rm -rf "${SCRATCH}/${SRA_ID}/"

# Compress FASTQ files (reduces storage ~4x, STAR reads gzipped input)
pigz -p 4 "${SCRATCH}/${SRA_ID}_1.fastq" "${SCRATCH}/${SRA_ID}_2.fastq"

# Validate FASTQ output [Source: critical-review, maintainability]
R1_LINES=$(zcat "${SCRATCH}/${SRA_ID}_1.fastq.gz" | wc -l)
R2_LINES=$(zcat "${SCRATCH}/${SRA_ID}_2.fastq.gz" | wc -l)
if (( R1_LINES % 4 != 0 )) || (( R1_LINES != R2_LINES )); then
    echo "FASTQ validation failed: R1=${R1_LINES} R2=${R2_LINES}"
    exit 1
fi
```

**Resource requirements:**
- **Instance**: r7a.2xlarge (shared with Stage 2 -- same instance processes both stages sequentially)
- **Disk**: Peak ~540 GB for worst-case 30 GB SRA (tight on 550 GB; see large-file handling below)
- **Network**: `prefetch` downloads from NCBI's S3 bucket in us-east-1 (zero egress cost)

**Large-file handling** (double-queue architecture) [Source: critical-review]:
Files >10 GB SRA are routed to a separate SQS queue whose workers have 1.5 TB EBS volumes. This handles the 3% of files that would overflow the standard 550 GB volume during FASTQ expansion.

**Error handling:**
- `prefetch` timeout/failure: retry via SQS visibility timeout (up to 3 attempts), then DLQ
- `fasterq-dump` crash on corrupt SRA: mark `status=conversion_error`, no retry (corrupt input won't self-heal)
- Disk full: CloudWatch alarm; worker self-terminates; SQS message reappears
- Set 30-minute timeout on `fasterq-dump` to catch hangs on corrupt files [Source: critical-review]

### 4.2 Stage 2: STAR Alignment with Early Stopping (Per Sample)

Runs immediately after Stage 1 on the same instance (no S3 round-trip for FASTQ):

```bash
#!/bin/bash
set -euo pipefail
SRA_ID="$1"
TISSUE="$2"
SCRATCH="/mnt/scratch/${SRA_ID}"
OUT_DIR="${SCRATCH}/star_out"
mkdir -p "${OUT_DIR}"

# STAR alignment with gene counting (NO BAM output)
STAR \
    --runThreadN 8 \
    --genomeDir /mnt/star-index \
    --genomeLoad LoadAndKeep \
    --readFilesIn "${SCRATCH}/${SRA_ID}_1.fastq.gz" "${SCRATCH}/${SRA_ID}_2.fastq.gz" \
    --readFilesCommand zcat \
    --quantMode GeneCounts \
    --outSAMtype None \
    --outFileNamePrefix "${OUT_DIR}/${SRA_ID}_" &

STAR_PID=$!

# Early stopping monitor [Source: critical-review, security]
EARLY_STOP=false
while kill -0 "$STAR_PID" 2>/dev/null; do
    sleep 30
    if [ -f "${OUT_DIR}/${SRA_ID}_Log.progress.out" ]; then
        PCTS_DONE=$(tail -1 "${OUT_DIR}/${SRA_ID}_Log.progress.out" | awk '{print $1}' | tr -d '%' || echo "")
        MAP_RATE=$(tail -1 "${OUT_DIR}/${SRA_ID}_Log.progress.out" | awk '{print $NF}' | tr -d '%' || echo "")
        if [ -n "$PCTS_DONE" ] && [ -n "$MAP_RATE" ]; then
            if (( $(echo "$PCTS_DONE >= 10" | bc -l) )) && (( $(echo "$MAP_RATE < 30" | bc -l) )); then
                echo "Early stopping: ${SRA_ID} at ${MAP_RATE}% mapping rate"
                kill "$STAR_PID" || true
                EARLY_STOP=true
                break
            fi
        fi
    fi
done
wait "$STAR_PID" || true

# Upload results
if [ "$EARLY_STOP" = "false" ]; then
    FINAL_MAP=$(grep "Uniquely mapped reads %" "${OUT_DIR}/${SRA_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')
    if (( $(echo "$FINAL_MAP >= 30" | bc -l) )); then
        aws s3 cp "${OUT_DIR}/${SRA_ID}_ReadsPerGene.out.tab" \
            "s3://atlas-pipeline/counts/${TISSUE}/${SRA_ID}_ReadsPerGene.out.tab" --sse aws:kms
    fi
fi
aws s3 cp "${OUT_DIR}/${SRA_ID}_Log.final.out" \
    "s3://atlas-pipeline/logs/${TISSUE}/${SRA_ID}_Log.final.out" --sse aws:kms

# Mandatory cleanup
rm -rf "${SCRATCH}/"
```

**Key design decisions:**

1. **`--outSAMtype None`** [Source: performance, critical-review]: The pipeline only needs gene counts. Skipping BAM output eliminates the BAM sorting RAM spike (source of 1% OOM failures in published experiments), reduces disk usage by gigabytes per sample, and speeds up alignment. BAMs can be generated for a small QC subset if needed.

2. **`--genomeLoad LoadAndKeep`** [Source: critical-review]: Keeps the STAR index in POSIX shared memory after first load. Subsequent invocations on the same instance reuse it without re-reading from NFS. Critical for the worker-loop model.

3. **`--readFilesCommand zcat`**: Reads compressed FASTQ directly, saving disk from uncompressed intermediates.

4. **Early stopping** [Source: critical-review, security]: Saved 23% of STAR alignment time in the large-scale experiment (Kica et al. ICCS 2025). Files terminated early were primarily single-cell data that passed metadata filtering.

**Strandedness detection heuristic** [Source: critical-review]:
STAR's `ReadsPerGene.out.tab` has 4 columns: gene_id, unstranded, sense, antisense. For each sample, compare the three count columns. If column 3 (sense) or column 4 (antisense) has >80% of reads, the library is strand-specific -- use that column. This should be automated in the DESeq2 normalization stage.

### 4.3 Stage 3: DESeq2 Normalization (Per Tissue)

Triggered when a tissue reaches >=100 `status=success` samples in DynamoDB (monitored via CloudWatch Event Rule or Lambda on DynamoDB GSI). [Source: critical-review, security]

```r
library(DESeq2)

tissue <- Sys.getenv("TISSUE_NAME")
counts_dir <- Sys.getenv("COUNTS_DIR")

# Read all STAR GeneCounts for this tissue
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab$",
                          full.names = TRUE)
sample_ids <- sub("_ReadsPerGene.out.tab", "", basename(count_files))

# STAR column 2 = unstranded counts (skip first 4 summary rows)
read_star_counts <- function(f) {
    d <- read.table(f, header = FALSE, sep = "\t", skip = 4)
    setNames(d[, c(1, 2)], c("gene_id", "count"))
}

count_list <- lapply(count_files, read_star_counts)
names(count_list) <- sample_ids
count_matrix <- Reduce(function(a, b) merge(a, b, by = "gene_id", all = TRUE),
                       count_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix <- count_matrix[, -1]
count_matrix[is.na(count_matrix)] <- 0

# Pre-normalization outlier detection [Source: maintainability]
# PCA on raw count matrix; flag samples > 3 SD from tissue centroid
# Remove samples where > 50% of genes have zero counts

col_data <- data.frame(sample = sample_ids, row.names = sample_ids)
dds <- DESeqDataSetFromMatrix(countData = as.matrix(count_matrix),
                               colData = col_data,
                               design = ~ 1)  # intercept-only: normalization, not DE
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

out_file <- paste0("normalized_counts_", tissue, ".tsv")
write.table(normalized_counts, file = out_file, sep = "\t",
            quote = FALSE, col.names = NA)
```

**Upload** to `s3://atlas-pipeline/atlas/${TISSUE}_normalized_counts.tsv` with `--sse aws:kms`.

**Resource requirements**: r7a.2xlarge or r6i.xlarge (4 vCPU, 32 GB RAM), on-demand. 400 samples x 60K genes matrix fits easily in memory.

**Scientific validity note** [Source: critical-review]: The `design = ~ 1` intercept-only model is correct for atlas normalization (size-factor correction without differential expression). However, DESeq2's size-factor estimation assumes most genes are not differentially expressed across samples. Post-normalization PCA and correlation analysis should verify this assumption.

---

## 5. STAR Genome Index: Build and Distribution

### 5.1 Index Generation (One-Time)

```bash
# Run on r6i.8xlarge (256 GB RAM) for index generation
STAR \
    --runMode genomeGenerate \
    --runThreadN 16 \
    --genomeDir /data/star-index-grch38-r111 \
    --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
    --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
    --limitGenomeGenerateRAM 168000000000

# Compute checksums for integrity verification [Source: security]
sha256sum /data/star-index-grch38-r111/* > /data/star-index-grch38-r111/SHA256SUMS

# Upload to S3 with encryption
aws s3 sync /data/star-index-grch38-r111/ s3://atlas-pipeline/reference/star-index-grch38-r111/ \
    --sse aws:kms
```

**Note**: The original `star_index.slurm` does not include `--sjdbGTFfile`, meaning splice junctions were not incorporated at index time. For `--quantMode GeneCounts` to work properly, the GTF must be provided at index time (more efficient than per-sample). [Source: maintainability, critical-review]

**Integrity chain** [Source: security]: Ensembl FASTA verified via published HTTPS checksums -> STAR index built -> SHA-256 checksums computed -> stored in S3 with versioning -> served via NFS -> workers verify checksums after mount.

### 5.2 Index Distribution via NFS

**NFS server setup** (c6in.xlarge, on-demand, private subnet):

```bash
aws s3 sync s3://atlas-pipeline/reference/star-index-grch38-r111/ /data/star-index/
cd /data/star-index && sha256sum -c SHA256SUMS

# Export read-only, restricted to worker subnet CIDR
echo "/data/star-index 10.0.1.0/24(ro,sync,no_subtree_check,no_root_squash)" \
    >> /etc/exports
exportfs -a
systemctl enable --now nfs-server
```

**Worker mount** (in user-data):
```bash
mount -t nfs -o ro,nosuid,nodev,noexec ${NFS_HOST}:/data/star-index /mnt/star-index
cd /mnt/star-index && sha256sum -c SHA256SUMS || { echo "Index checksum failure"; exit 1; }
```

**NFS mount security options** [Source: security]: `ro,nosuid,nodev,noexec` prevents execution of files from NFS share and blocks device/setuid attacks.

**Performance**: 50 workers load the 29.5 GB index concurrently in ~8-14 minutes. After initial load via `--genomeLoad LoadAndKeep`, the index stays in POSIX shared memory -- no further NFS reads needed.

**Single point of failure mitigation**: On-demand instance (not Spot). CloudWatch monitoring on NFS server health. If it fails, currently-running STAR processes continue (index in shared memory). New NFS server provisioned from S3 in minutes.

**Cost**: c6in.xlarge on-demand ~$0.23/h x 24h = ~$5.50. Cross-AZ transfer avoided by pinning workers and NFS to same AZ.

### 5.3 Alternative Approaches Considered

| Approach | Pros | Cons | Verdict |
|---|---|---|---|
| **NFS** (chosen) | Proven at scale, $5.50 total, `LoadAndKeep` eliminates repeated reads | SPOF, same-AZ constraint | Best for one-time run |
| **Custom AMI** | Zero download latency, scales linearly | 30 GB AMI bloats launch time, AMI rebuild per index update | Viable for repeated runs |
| **EFS** | Managed, multi-AZ, no SPOF | Expensive ($3/h provisioned throughput for 500 MiB/s), variable latency | Overkill |
| **FSx for Lustre** | Highest throughput | $0.14/GB-month, complex | Overkill for single read-only file |
| **S3 per-job** | Simplest setup | 7,250 x 30 GB = 218 TB redundant transfer; ~600 wasted instance-hours | Unacceptable |

---

## 6. Pipeline Orchestration

### 6.1 Worker Lifecycle

```bash
#!/bin/bash
# worker_init.sh -- runs on EC2 instance launch via user-data

# 1. Mount NFS and verify integrity
mount -t nfs -o ro,nosuid,nodev,noexec ${NFS_IP}:/data/star-index /mnt/star-index
cd /mnt/star-index && sha256sum -c SHA256SUMS || exit 1

# 2. Pre-load STAR index into shared memory
STAR --genomeLoad LoadAndKeep --genomeDir /mnt/star-index --runMode alignReads \
     --readFilesIn /dev/null --outSAMtype None 2>/dev/null || true

# 3. Processing loop
while true; do
    MSG=$(aws sqs receive-message --queue-url "$QUEUE_URL" \
        --max-number-of-messages 1 --wait-time-seconds 20 \
        --message-attribute-names tissue)

    if [ -z "$MSG" ]; then
        # Two-phase empty check [Source: critical-review]
        APPROX=$(aws sqs get-queue-attributes --queue-url "$QUEUE_URL" \
            --attribute-names ApproximateNumberOfMessages,ApproximateNumberOfMessagesNotVisible \
            | jq -r '.Attributes | to_entries | map(.value|tonumber) | add')
        if [ "$APPROX" -eq 0 ]; then
            sleep 300  # Wait 5 minutes before confirming empty
            APPROX2=$(aws sqs get-queue-attributes --queue-url "$QUEUE_URL" \
                --attribute-names ApproximateNumberOfMessages,ApproximateNumberOfMessagesNotVisible \
                | jq -r '.Attributes | to_entries | map(.value|tonumber) | add')
            if [ "$APPROX2" -eq 0 ]; then
                # Self-terminate
                INSTANCE_ID=$(TOKEN=$(curl -s -X PUT "http://169.254.169.254/latest/api/token" \
                    -H "X-aws-ec2-metadata-token-ttl-seconds: 21600") && \
                    curl -s -H "X-aws-ec2-metadata-token: $TOKEN" \
                    http://169.254.169.254/latest/meta-data/instance-id)
                aws ec2 terminate-instances --instance-ids "$INSTANCE_ID"
                exit 0
            fi
        fi
        continue
    fi

    SRA_ID=$(echo "$MSG" | jq -r '.Messages[0].Body' | jq -r '.sra_id')
    RECEIPT=$(echo "$MSG" | jq -r '.Messages[0].ReceiptHandle')
    TISSUE=$(echo "$MSG" | jq -r '.Messages[0].Body' | jq -r '.tissue')

    # Validate SRA ID format [Source: security]
    if ! [[ "$SRA_ID" =~ ^[A-Z]{3}[0-9]{6,10}$ ]]; then
        aws sqs delete-message --queue-url "$QUEUE_URL" --receipt-handle "$RECEIPT"
        continue
    fi

    # Idempotency check [Source: critical-review]
    STATUS=$(aws dynamodb get-item --table-name atlas_tracking \
        --key "{\"sra_id\":{\"S\":\"$SRA_ID\"}}" \
        --projection-expression "#s" \
        --expression-attribute-names '{"#s":"status"}' \
        | jq -r '.Item.status.S // "none"')
    if [ "$STATUS" = "success" ]; then
        aws sqs delete-message --queue-url "$QUEUE_URL" --receipt-handle "$RECEIPT"
        continue
    fi

    # Per-tissue saturation check [Source: security]
    # Skip if tissue already has 200 successful samples
    TISSUE_COUNT=$(aws dynamodb query --table-name atlas_tracking \
        --index-name tissue-status-index \
        --key-condition-expression "tissue = :t AND #s = :s" \
        --expression-attribute-names '{"#s":"status"}' \
        --expression-attribute-values '{":t":{"S":"'"$TISSUE"'"},":s":{"S":"success"}}' \
        --select COUNT | jq -r '.Count')
    if [ "$TISSUE_COUNT" -ge 200 ]; then
        aws sqs delete-message --queue-url "$QUEUE_URL" --receipt-handle "$RECEIPT"
        continue
    fi

    # Update DynamoDB status
    record_dynamo_status "$SRA_ID" "processing"

    # Process: Stage 1 (download+convert) then Stage 2 (align)
    process_sample "$SRA_ID" "$TISSUE"

    # Delete SQS message on success
    aws sqs delete-message --queue-url "$QUEUE_URL" --receipt-handle "$RECEIPT"
done
```

### 6.2 SQS Configuration

| Parameter | Value | Rationale |
|---|---|---|
| Visibility timeout | 45 minutes (default) | Workers extend periodically via `ChangeMessageVisibility` [Source: critical-review] |
| Message retention | 14 days | Maximum; allows reprocessing if pipeline stalls |
| Receive wait time | 20 seconds | Long polling to reduce empty receives |
| Dead-letter queue | After 3 receives | Permanently failed samples for investigation |
| Encryption | SSE-KMS | [Source: security] |

**Visibility timeout extension** [Source: critical-review]: Workers call `ChangeMessageVisibility` every 30 minutes while processing. This allows a shorter default timeout (45 min vs 120 min) while preventing premature re-delivery for large files. If a worker dies, the message becomes visible in 45 minutes instead of 2 hours.

### 6.3 AutoScaling Policy

- **Scale-out**: Target 50 instances when `ApproximateNumberOfMessagesVisible` > 50; ASG max=100
- **Scale-in**: Workers self-terminate after 5-minute empty queue confirmation
- **Mixed instances**: Priority ordering r7a.2xlarge > r7i.2xlarge > r6a.2xlarge for Spot diversity [Source: critical-review]
- **Spot allocation**: `SPOT_CAPACITY_OPTIMIZED` to select from deepest capacity pools [Source: performance]
- **On-demand fallback**: 20% on-demand baseline for reliability [Source: performance]

### 6.4 Spot Interruption Handling

Workers poll EC2 metadata endpoint every 5 seconds (using IMDSv2 session token) [Source: security]:

1. On 2-minute warning: stop accepting new SQS messages
2. If current job can complete within 90 seconds (based on STAR progress), let it finish
3. Otherwise: mark DynamoDB `status=interrupted`; let SQS visibility timeout expire for retry
4. SQS message becomes visible again; another worker retries from scratch

### 6.5 DESeq2 Normalization Trigger

A CloudWatch Event Rule or Lambda monitors the DynamoDB GSI on `(tissue, status)`. When a tissue reaches >=100 `status=success` records:

1. Download all `ReadsPerGene.out.tab` files for that tissue from S3
2. Run pre-normalization outlier detection (PCA, zero-count check) [Source: maintainability]
3. Run DESeq2 normalization
4. Upload normalized matrix to S3 with SSE-KMS encryption
5. Record normalization status in DynamoDB

Normalization runs incrementally per tissue -- does not wait for all tissues to complete. [Source: security]

---

## 7. Quality Filtering

### 7.1 Multi-Stage Filtering Strategy

```
Stage 0: Metadata filtering (before pipeline)
  +-- Organism = Homo sapiens
  +-- Platform = Illumina
  +-- Layout = paired-end
  +-- Strategy = RNA-Seq
  +-- Size: 200 MB - 30 GB
  +-- Max N samples per BioProject per tissue [Source: critical-review]
  +-- Reject known problematic accessions (if blocklist exists)

Stage 1: Post-download validation
  +-- Verify paired-end output (exactly 2 FASTQ files)
  +-- Line count divisible by 4, R1/R2 equal read counts
  +-- Minimum read count > 5 million reads [Source: maintainability]

Stage 2: Early stopping during STAR alignment [Source: critical-review, security]
  +-- Monitor Log.progress.out every 30 seconds
  +-- After 10% of reads processed:
  |   +-- If mapping rate < 30%, terminate STAR
  +-- Record mapping rate in DynamoDB regardless
  +-- Saved 23% of STAR compute in published experiments

Stage 3: Post-alignment filtering
  +-- Minimum final mapping rate >= 50% [Source: maintainability]
  +-- Minimum uniquely mapped reads >= 3,000,000 [Source: maintainability]
  +-- % reads mapped to multiple loci <= 30% [Source: maintainability]
  +-- % reads unmapped (too short) <= 30% [Source: maintainability]
  +-- Minimum genes with > 10 counts >= 10,000 [Source: critical-review]
  +-- Strandedness consistency check [Source: critical-review]

Stage 4: Pre-normalization outlier detection [Source: maintainability]
  +-- PCA on raw count matrix
  +-- Flag samples > 3 SD from tissue centroid
  +-- Remove samples where > 50% of genes have zero counts
  +-- Require >= 100 samples per tissue after all filtering
```

### 7.2 Per-Tissue Target Management [Source: security]

- Goal: 100-200 high-quality samples per tissue
- Up to 400 SRA IDs queued per tissue
- Once 200 successful samples reached, workers skip remaining messages for that tissue (DynamoDB GSI check)
- Prevents unnecessary processing while ensuring sufficient sample depth

### 7.3 Sample Tracking (DynamoDB)

```
Table: atlas_tracking
  PK: sra_id (SRR accession)
  Attributes:
    tissue: string
    status: queued | processing | success | low_quality | download_failed |
            conversion_error | alignment_error | oom_error | interrupted | not_found
    mapping_rate: number
    total_reads: number
    uniquely_mapped_pct: number
    filter_reason: string (nullable)
    instance_id: string
    start_time: ISO8601
    end_time: ISO8601
    spot_interrupted: boolean
    error_message: string (nullable)

  GSI: tissue-status-index (tissue + status)
```

This table serves as operational state (driving retries), audit log (why was sample X excluded?), and monitoring data source. [Source: maintainability]

---

## 8. Error Handling

### 8.1 Failure Taxonomy

| Failure Mode | Detection | Response | Max Retries |
|---|---|---|---|
| `prefetch` network timeout | Non-zero exit | SQS visibility timeout -> retry | 3 (then DLQ) |
| SRA file not found | `prefetch` specific error | Mark `not_found` in DynamoDB; delete message | 0 |
| `fasterq-dump` disk overflow | `ENOSPC` | Route to large-file queue; or self-terminate | 1 |
| `fasterq-dump` truncated output | FASTQ validation (line count, R1/R2 match) | Mark `conversion_error` | 0 (corrupt input) |
| `fasterq-dump` hang | 30-minute timeout | Kill and retry | 1 |
| STAR low mapping rate | Early stopping monitor | Mark `low_quality`; delete message | 0 (data property) |
| STAR crash/OOM | Non-zero exit or OOM signal | Mark `alignment_error` | 2 |
| STAR hang | 2-hour timeout | Kill and move on | 1 |
| Spot interruption | 2-minute metadata warning | Mark `interrupted`; let SQS redeliver | 3 |
| NFS server failure | Mount failure / timeout | Retry mount 3x with 30s backoff; self-terminate | 3 |
| S3 upload failure | Non-zero exit from `aws s3 cp` | Retry with backoff | 3 |
| NCBI rate limiting (HTTP 429) | Response code | Backoff 5 min, retry | 5 |

### 8.2 Dead Letter Queue

Samples exhausting all retries:
1. Moved to SQS DLQ
2. CloudWatch alarm fires immediately on DLQ depth > 0
3. Recorded as FAILED in DynamoDB with error details
4. Daily summary in CloudWatch dashboard

### 8.3 Circuit Breaker [Source: maintainability]

If >30% of samples for a tissue fail at any phase, send SNS alert. Prevents wasting compute on systemic issues (NCBI outage, bad reference, container misconfiguration).

### 8.4 Idempotency

Every operation is safely re-runnable:
- Workers check DynamoDB before processing; skip if `status=success`
- DynamoDB uses conditional writes to prevent race conditions
- S3 uploads are overwrite-safe (same content, same key)

---

## 9. Data Flow and Storage Lifecycle

### 9.1 Per-Sample Flow

```
Per-sample on worker instance (550 GB EBS):

t=0     prefetch downloads SRA file          +2.5 GB (median)
t+2m    fasterq-dump starts                  +2.5 GB (temp) + 18.75 GB (FASTQ)
t+5m    fasterq-dump completes               ~21.25 GB (SRA + FASTQ)
t+5m    Delete SRA file                      ~18.75 GB (FASTQ only)
t+6m    pigz compresses FASTQ                ~3.75 GB (compressed FASTQ)
t+7m    STAR starts (index in shared memory)  ~3.75 GB + 0.01 GB (GeneCounts)
t+15m   STAR completes                       ~3.75 GB + 0.01 GB
t+15m   Upload ReadsPerGene to S3            ~3.75 GB
t+16m   Delete all local files               0 GB
```

### 9.2 S3 Bucket Structure

```
s3://atlas-pipeline/
+-- reference/
|   +-- star-index-grch38-r111/           # 29.5 GB, permanent, versioned
+-- counts/{tissue}/{SRA_ID}_ReadsPerGene.out.tab  # ~7 GB total, permanent
+-- logs/{tissue}/{SRA_ID}_Log.final.out           # ~5 GB total, permanent
+-- atlas/{tissue}_normalized_counts.tsv           # ~500 MB total, permanent
+-- manifests/{tissue}_samples.json                # sample lists per tissue
```

**Key difference from other architectures**: No FASTQ files stored in S3. Stages 1 and 2 run on the same instance, eliminating the ~40 TB S3 round-trip that separated architectures require. [Source: performance analysis]

### 9.3 Cleanup Policy

- **FASTQ files**: Never uploaded to S3 (processed locally, deleted after STAR completes)
- **BAM files**: Never generated (`--outSAMtype None`)
- **SRA files**: Deleted from local disk immediately after FASTQ conversion
- **Local scratch**: `rm -rf` after each sample completes

### 9.4 Data Integrity [Source: maintainability, security]

- All S3 uploads use `--sse aws:kms` for server-side encryption
- FASTQ files validated (line count divisible by 4, R1/R2 equal read counts)
- Gene count files validated (expected number of rows matching GTF gene count)
- STAR index verified via SHA-256 checksums on every worker mount

---

## 10. Security [Source: security]

### 10.1 Network Security

- **VPC**: All resources in private subnets; no public IPs on workers
- **VPC Endpoints**: S3 (Gateway), DynamoDB (Gateway), SQS (Interface), CloudWatch (Interface)
- **NAT Gateway**: Outbound only, for NCBI API metadata calls
- **Security Groups**: NFS server allows TCP/UDP 2049 from worker SG only; workers allow no inbound

### 10.2 Identity and Access

- **IMDSv2 required** (`http_tokens = "required"`, `http_put_response_hop_limit = 1`): Prevents SSRF-based credential theft
- **Least-privilege IAM roles**: Separate roles for workers (SQS receive/delete, S3 put to specific prefixes, DynamoDB read/write), NFS server (S3 read for index), coordinator (SQS send, DynamoDB write)
- **No long-lived credentials**: All access via IAM instance roles

### 10.3 Encryption

- **At rest**: EBS (AES-256 AWS-managed CMK), S3 (SSE-KMS), DynamoDB (encryption at rest), SQS (SSE-KMS)
- **In transit**: TLS via VPC endpoints; NFS within private subnet

### 10.4 Audit and Compliance

- **CloudTrail**: API-level audit trail with integrity validation, logs to S3 bucket with object lock
- **CloudWatch Logs**: Structured JSON logging with consistent fields (sra_id, phase, status, duration_seconds)
- **DynamoDB**: Full processing history per sample (operational state + audit log)

### 10.5 Supply Chain Integrity

- **Custom AMI** (Amazon Linux 2023): Pinned tool versions with SHA-256 verification
- **STAR index integrity chain**: Ensembl checksums -> index build -> SHA-256 -> S3 versioning -> NFS -> worker verification
- **SRA ID validation**: Regex `^[A-Z]{3}[0-9]{6,10}$` rejects malformed IDs before any processing

---

## 11. Cost Estimation

### 11.1 Compute Costs

Based on published experimental data (Kica et al. ICCS 2025): processing 7,216 SRA files on 50 r7a.2xlarge Spot instances took 1,102.5 node-hours.

| Component | Calculation | Cost |
|---|---|---|
| EC2 Spot workers | 1,102.5 h x $0.30/h (Spot ~50% of $0.61 on-demand) | **$331** |
| NFS server (on-demand) | 24h x $0.23/h | **$6** |
| DESeq2 runner (on-demand) | 4h x $0.61/h | **$2** |
| **Compute subtotal** | | **$339** |

### 11.2 Storage Costs

| Component | Calculation | Cost |
|---|---|---|
| EBS gp3 (50 workers x 550 GiB, ~24h) | Prorated monthly rate | **$73** |
| EBS provisioned throughput (500 MiB/s) | 50 workers x 375 MiB/s extra x prorated | **$25** |
| S3 (final results ~50 GiB, permanent) | $0.023/GiB-month | **$1** |
| S3 (STAR index, 30 GB) | Permanent | **<$1** |
| **Storage subtotal** | | **$100** |

### 11.3 Data Transfer Costs

| Component | Cost |
|---|---|
| SRA download (NCBI S3 same-region) | **$0** (free in us-east-1) |
| S3 <-> EC2 (same region) | **$0** |
| NFS -> workers (same AZ, pinned) | **$0** |
| **Transfer subtotal** | **$0** |

### 11.4 Other Costs

| Component | Cost |
|---|---|
| SQS (~50K requests) | **<$1** |
| DynamoDB (on-demand, ~7,250 items) | **<$1** |
| CloudWatch Logs | **~$10** |
| CloudTrail | **~$5** |
| NAT Gateway (metadata calls only) | **~$5** |
| **Other subtotal** | **~$22** |

### 11.5 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (Spot) | ~$339 |
| Storage | ~$100 |
| Data Transfer | $0 |
| Other services | ~$22 |
| **Total** | **~$461** |
| **With 100% On-Demand** | **~$830** |

**Note on cost estimate confidence**: The compute estimate is grounded in published measurements (1,102.5 node-hours for 7,216 files). Other plans estimated $1,000-$2,200 using theoretical calculations with different instance types and separated architectures. The combined download+alignment on a single instance avoids the ~40 TB S3 FASTQ round-trip and its associated transfer time costs. [Source: critical-review, performance]

### 11.6 Cost Controls

- ASG `max_size=100` caps concurrent Spot spend at ~$30/h maximum burn rate
- CloudWatch billing alarm at $750 (50% over estimate)
- Tag all resources with `Project: transcriptomics-atlas` for cost allocation
- Per-tissue saturation check prevents processing beyond 200 successful samples [Source: security]

---

## 12. Monitoring and Observability

### 12.1 CloudWatch Dashboard

| Widget | Metric |
|---|---|
| Active workers | ASG instance count |
| Samples per status | DynamoDB query (bar chart per tissue) |
| SQS queue depth | Approximate messages visible + not visible |
| Failure rate | Failed samples / total over time |
| Early stopping rate | Low-quality / total over time |
| Spot interruption count | Custom metric from worker logs |
| Cost accumulation | Cost Explorer API |
| NFS server health | CPU, network, disk |

### 12.2 Alerts

| Alert | Condition | Action |
|---|---|---|
| High failure rate | >30% failures for any tissue | SNS notification; investigate |
| DLQ non-empty | DLQ depth > 0 | SNS notification; manual review |
| NFS server down | Health check fails | SNS notification; auto-recovery |
| Budget threshold | 80% of estimated budget | SNS notification; review |
| SRA throttling | Avg download throughput < 20 MB/s for >10 min | Reduce download concurrency [Source: performance] |
| Spot interruption spike | >20% rate in 1-hour window | Increase on-demand percentage [Source: performance] |

---

## 13. Containerization and Reproducibility

### 13.1 Custom AMI (Amazon Linux 2023) [Source: security]

Pre-baked with all tools at pinned versions:
- SRA Toolkit 3.0.x (`prefetch`, `fasterq-dump`)
- STAR 2.7.11b
- pigz, samtools, AWS CLI v2
- R 4.3 + DESeq2 (for normalization node)

All binaries verified via SHA-256 checksums at build time.

### 13.2 Reproducibility Guarantees

| Aspect | Guarantee | Mechanism |
|---|---|---|
| Reference genome | Exact version | Ensembl GRCh38 Release 111, checksummed |
| STAR index | Bit-identical | SHA-256 verification on every worker |
| Tool versions | Pinned | AMI with specific versions, no auto-updates |
| STAR parameters | Deterministic | `--outSAMtype None --quantMode GeneCounts` |
| Results | Reproducible | Same SRA ID + same tools = same gene counts |

### 13.3 HPC Baseline Validation [Source: critical-review]

The pipeline MUST be validated against HPC results before production:
- Select 10 samples previously processed on HPC
- Run through AWS pipeline
- Compare gene count files (must be bit-identical for same STAR version and parameters)
- If different: investigate parameter differences (the HPC scripts use different STAR modes -- see Risk #1)

### 13.4 Run Metadata Tracking [Source: maintainability]

Each pipeline run records a `run_metadata.json`:
```json
{
  "reference_genome": "GRCh38",
  "ensembl_release": "111",
  "star_version": "2.7.11b",
  "sra_toolkit_version": "3.0.x",
  "deseq2_version": "1.40.x",
  "r_version": "4.3.x",
  "early_stopping_threshold": 0.30,
  "mapping_rate_threshold": 0.50,
  "pipeline_start": "2026-03-19T...",
  "pipeline_end": "2026-03-20T..."
}
```

---

## 14. Testing and Migration Sequencing

### Phase 1: Single-Sample Smoke Test [Source: performance]

**Goal**: Validate each stage works end-to-end on AWS.
1. Pick one known-good SRA accession
2. Run Stage 1 (download + convert) manually on EC2
3. Run Stage 2 (STAR alignment) manually; verify gene count output
4. Record timing, peak memory, disk usage
5. **Compare gene counts against HPC baseline** if available

**Duration**: 1-2 hours. **Cost**: ~$1.

### Phase 2: Instance Right-Sizing (10 Samples) [Source: performance]

**Goal**: Confirm r7a.2xlarge is optimal; measure resource utilization.
1. Run 10 diverse samples (spanning 200 MB to 30 GB SRA files)
2. Monitor peak RSS, CPU utilization, disk usage
3. Verify FASTQ compression + `--readFilesCommand zcat` workflow
4. Test early stopping on known low-quality samples

**Duration**: ~4 hours. **Cost**: ~$10.

### Phase 3: Single-Tissue Pilot (50 Samples) [Source: performance, maintainability]

**Goal**: Validate orchestration, concurrency, error handling, quality filtering.
1. Select one well-characterized tissue (e.g., liver) with 50 accessions
2. Deploy full SQS + ASG + DynamoDB infrastructure
3. Run with 5-10 concurrent workers
4. Verify: all stages complete or fail gracefully, DynamoDB records consistent, quality filtering works, NFS stable
5. **Validate against GTEx** [Source: maintainability]: Check that highly-expressed liver-specific genes (ALB, APOB, CYP3A4) appear at expected levels

**Duration**: ~4 hours. **Cost**: ~$15.

### Phase 4: Concurrency Ramp Test (3 Tissues, 300 Samples) [Source: performance]

**Goal**: Validate at moderate scale; test Spot behavior; measure SRA throttling.
1. Select 3 tissue types with 100 accessions each
2. Ramp concurrency from 10 -> 25 -> 50 workers
3. Measure:
   - Per-job download throughput vs concurrency (SRA throttling inflection point)
   - Spot interruption rate
   - End-to-end per-sample time at each concurrency level
4. Cost tracking alignment with estimates

**Duration**: ~6 hours. **Cost**: ~$100.

### Phase 5: Full Production Run (20 Tissues, ~7,250 Samples)

1. Run with 50 workers (optimal from Phase 4)
2. Monitor via CloudWatch dashboard
3. Expected wall-clock time: ~22-24 hours
4. Review DLQ daily for stuck samples
5. After all tissues complete: validate normalized matrices
6. Run cross-tissue QC (PCA, correlation with GTEx for matching tissues; Pearson r > 0.85 expected) [Source: maintainability]
7. Export DynamoDB tracking table to S3 for archival

### Reproducibility Test [Source: maintainability]

- Run same 10 samples twice; verify bit-identical gene count outputs
- Verify normalized matrices identical within floating-point tolerance

---

## 15. Maintainability Assessment

### 15.1 Modularity Strengths [Source: maintainability]

- **Well-separated concerns**: Three pipeline stages with clear input/output boundaries
- **Replaceable components**: Alignment tool swappable (STAR -> HISAT2) by changing worker script; normalization tool swappable (DESeq2 -> edgeR)
- **Testable in isolation**: Each stage runnable independently with mock inputs

### 15.2 Coupling Risks [Source: maintainability]

| Risk | Description | Mitigation |
|---|---|---|
| Gene count format coupling | `ReadsPerGene.out.tab` format is STAR-specific; DESeq2 must parse exact format | Pin STAR version; add schema validation at boundary |
| DynamoDB schema coupling | All stages share implicit schema | Define schema in shared config; CI check for consistency |
| S3 path convention coupling | Path structure is implicit contract | Pass explicit paths via DynamoDB; each stage reads output path from previous stage's record |

### 15.3 Decisions Expensive to Change [Source: maintainability]

1. **SQS + EC2 ASG as orchestration**: Migration to Step Functions, Nextflow, or Kubernetes would require rewriting orchestration layer. The worker scripts are portable.
2. **STAR as aligner**: 64 GB RAM requirement drives instance selection. Switching to Salmon/Kallisto would change instance types, costs, and scientific characteristics.
3. **Single DynamoDB table**: May need additional GSIs as complexity grows. On-demand capacity handles variable throughput.

### 15.4 Reusability [Source: maintainability]

- **Other organisms**: Replace STAR index and metadata query. Pipeline structure is organism-agnostic.
- **Other aligners**: Replace STAR invocation. Interface contract (FASTQ in, counts out) unchanged.
- **Updated references**: Rebuild index, update NFS server. Previous results preserved.
- **Re-process capability**: DynamoDB status tracking supports re-running specific samples or tissues without full reprocessing.

---

## 16. Infrastructure as Code (Terraform)

### 16.1 Resources to Provision

- [ ] VPC with private subnets, NAT Gateway, VPC endpoints (S3, DynamoDB, SQS, CloudWatch)
- [ ] S3 bucket with SSE-KMS, Block Public Access, versioning
- [ ] DynamoDB table with GSI on `tissue-status`, encryption, PITR
- [ ] SQS queue with SSE-KMS, DLQ, VPC endpoint
- [ ] EC2 Launch Template (r7a.2xlarge, IMDSv2 required, encrypted EBS, user-data)
- [ ] AutoScaling Group with mixed instances policy (r7a > r7i > r6a)
- [ ] NFS server (c6in.xlarge, on-demand, private subnet)
- [ ] IAM roles (worker, NFS server, coordinator, DESeq2 runner) with least-privilege
- [ ] Custom AMI build pipeline (Packer or EC2 Image Builder)
- [ ] CloudWatch dashboard and alarms
- [ ] CloudTrail with integrity validation
- [ ] SNS topic for alerts
- [ ] Terraform remote state in encrypted S3 with DynamoDB state locking

### 16.2 Pre-Flight Checklist

- [ ] STAR genome index built, checksummed, uploaded to S3
- [ ] NFS server provisioned and serving index
- [ ] Custom AMI built and tested
- [ ] Sample manifests generated for all 20 tissues
- [ ] EC2 Spot vCPU limit increase approved (request days in advance) [Source: performance]
- [ ] DynamoDB table seeded with all sample records (status: queued)
- [ ] Smoke test passed (Phase 1)
- [ ] Right-sizing test passed (Phase 2)
- [ ] Pilot test passed (Phase 3)
- [ ] Cost alarms configured
- [ ] ASG max_size set appropriately

---

## 17. Timeline Estimate

| Week | Activity |
|---|---|
| 1 | Infrastructure provisioning (Terraform), custom AMI build, STAR index build, Spot limit increase request |
| 2 | Worker script implementation, NFS setup, Phase 1 + Phase 2 testing |
| 3 | Orchestration integration (SQS + ASG + DynamoDB), Phase 3 pilot test (50 samples) |
| 4 | Phase 4 concurrency ramp test (300 samples), fix issues, tune Spot strategy |
| 5-6 | Phase 5 full production run (7,250 samples), monitoring, failure handling |
| 7 | QC validation, cross-tissue analysis, GTEx correlation, documentation |
| **Total** | **~7 weeks** |

---

## 18. Summary of Key Decisions

| Decision | Choice | Source Plan | Rationale |
|---|---|---|---|
| Compute orchestration | SQS + EC2 ASG | Critical Review, Security | Proven at scale in published experiments; simpler than Step Functions for embarrassingly parallel work |
| Instance type | r7a.2xlarge (Spot) | Critical Review, Security | Optimal cost/performance per published benchmarks (Kica et al.) |
| Index distribution | NFS (c6in.xlarge) | Critical Review, Security | Serves 50 workers in 14 min; $5.50 total; `LoadAndKeep` eliminates repeated reads |
| STAR output mode | `--outSAMtype None` | Performance | Eliminates BAM sorting OOM, saves disk and time; only gene counts needed |
| Early stopping | 30% threshold at 10% reads | Critical Review, Security | Saved 23% STAR compute in published experiments |
| FASTQ handling | Compress with pigz, process locally | Critical Review | Reduces disk usage; avoids 40 TB S3 FASTQ round-trip |
| Quality filtering | 5-stage cascade | All plans | Metadata -> FASTQ validation -> early stopping -> post-alignment -> PCA outlier detection |
| Security posture | IMDSv2, KMS, VPC endpoints, CloudTrail | Security | Defense-in-depth for cloud-native pipeline |
| Container strategy | Custom AMI with pinned tools | Security, Maintainability | Reproducible, checksummed, CIS-hardened |
| Testing approach | 5-phase ramp to production | Performance | Smoke -> right-sizing -> pilot -> concurrency -> production |
| Cost control | ASG max, billing alarms, tissue saturation | All plans | Multiple layers of spend protection |
| Monitoring | CloudWatch dashboard + structured DynamoDB | All plans | Full observability from sample-level to system-level |
