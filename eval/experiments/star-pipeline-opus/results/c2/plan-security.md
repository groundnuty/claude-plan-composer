# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### Implementation Plan with Security Analysis

---

## 1. Architecture Overview

The pipeline migrates the existing SLURM-based Transcriptomics Atlas workflow to AWS, processing ~7,250 SRA files (~17 TB compressed) across 20 human tissue types into uniformly normalized gene expression matrices.

### High-Level Architecture

```
┌─────────────┐    ┌─────────┐    ┌──────────────────────────────────────────────┐
│ NCBI SRA    │    │ Metadata│    │              AWS (us-east-1)                 │
│ (S3 bucket  │───▶│ Query   │───▶│                                              │
│  us-east-1) │    │ System  │    │  ┌─────┐   ┌──────────────┐   ┌───────────┐ │
└─────────────┘    └─────────┘    │  │ SQS │──▶│ EC2 Auto-    │──▶│ S3 Output │ │
                                  │  │Queue│   │ Scaling Group │   │ Bucket    │ │
                                  │  └─────┘   │ (r7a.2xlarge │   └───────────┘ │
                                  │            │  spot workers)│                 │
                                  │            └──────┬───────┘                 │
                                  │                   │                          │
                                  │  ┌────────┐  ┌────┴─────┐  ┌────────────┐  │
                                  │  │ EFS /  │  │ DynamoDB │  │ CloudWatch │  │
                                  │  │ NFS    │  │ Metadata │  │ Metrics    │  │
                                  │  │(index) │  └──────────┘  └────────────┘  │
                                  │  └────────┘                                 │
                                  └──────────────────────────────────────────────┘
```

### Pipeline Steps Per Sample

1. **Download**: `prefetch` retrieves compressed SRA file from NCBI S3 bucket
2. **Convert**: `fasterq-dump` converts SRA → paired-end FASTQ files
3. **Align**: STAR aligns FASTQs to GRCh38 reference with `--quantMode GeneCounts`, producing per-gene read counts
4. **Normalize** (batch, per tissue): DESeq2 imports gene counts across all passing samples for a tissue and exports normalized expression matrices

---

## 2. Pipeline Orchestration

### 2.1 Job Queue Design

**SQS-based work queue** (proven in Kica et al. large-scale experiments):

- A **metadata query system** (Python script or Lambda function) queries the NCBI SRA database for each of the 20 tissue types, filters by: human origin, Illumina platform, paired-end reads, compressed size 200 MB–30 GB
- Up to 400 SRA IDs per tissue are enqueued into an **SQS standard queue** (total ~8,000 messages)
- Each SQS message contains: `{sra_id, tissue_type, sra_file_size_bytes}`
- **Visibility timeout**: 90 minutes (accommodates the largest files; the SLURM scripts allow 1 hour per step)
- **Dead-letter queue (DLQ)**: after 3 failed receives, messages move to a DLQ for manual inspection

**Double-queue optimization** (from Kica et al. future work): Use two queues split by SRA file size threshold (e.g., 10 GB) to better match instance resources and reduce spot interruption risk for long-running large-file jobs.

### 2.2 Worker Lifecycle

Each EC2 worker instance executes a polling loop:

```
1. Boot from custom AMI (STAR 2.7.10b, SRA Toolkit 3.x, R + DESeq2 pre-installed)
2. Mount EFS volume containing STAR genome index
3. Load STAR genome index into shared memory (genomeLoad LoadAndKeep) — ~5-10 min
4. LOOP:
   a. Poll SQS for next SRA ID (long-poll, 20s)
   b. If no message for 5 min → self-terminate
   c. prefetch <SRA_ID> → local EBS
   d. fasterq-dump --split-files --threads 8 <SRA_ID> → paired FASTQ files
   e. STAR alignment with early stopping monitor
   f. Parse Log.final.out → extract mapping rate, read counts
   g. Upload ReadsPerGene.out.tab + Log.final.out to S3
   h. Record metadata to DynamoDB (sra_id, tissue, mapping_rate, status, timing)
   i. Delete SQS message (acknowledge success)
   j. Clean up all local intermediate files (SRA, FASTQ, BAM)
   k. GOTO 4a
```

### 2.3 Dependencies Between Stages

| Stage | Dependency | Parallelism |
|---|---|---|
| Download + Convert | None (per-sample independent) | All 7,250 samples in parallel across workers |
| Alignment | Requires FASTQ from convert; requires genome index in RAM | Per-sample parallel; sequential within a sample |
| Normalization (DESeq2) | Requires all passing gene count files for a tissue | One batch job per tissue, after all samples complete |

**DESeq2 normalization** is triggered after all samples for a tissue type have been processed. A Lambda function monitors DynamoDB for completion counts per tissue and launches a lightweight EC2 instance (or Fargate task) to run the R normalization script.

### 2.4 STAR Command (Adapted from SLURM Scripts)

```bash
STAR \
  --runThreadN 8 \
  --genomeDir /mnt/efs/star_index_grch38_r111 \
  --genomeLoad LoadAndKeep \
  --readFilesIn ${SRA_ID}_1.fastq ${SRA_ID}_2.fastq \
  --quantMode GeneCounts \
  --outSAMtype BAM SortedByCoordinate \
  --outFileNamePrefix STAR_${SRA_ID}_ \
  --limitBAMsortRAM 20000000000
```

Key differences from the original SLURM scripts:
- `--genomeLoad LoadAndKeep`: keeps the index in shared memory across multiple samples on the same worker, avoiding repeated ~10 min load times
- `--quantMode GeneCounts`: produces `ReadsPerGene.out.tab` directly (the SLURM scripts used single-cell solo mode; the atlas pipeline needs bulk RNA-seq gene counts)
- Removed `--soloCBwhitelist` and `--soloType` (those are for single-cell, not bulk RNA-seq)
- 8 threads: optimal cost-efficiency per Kica et al. scalability analysis

---

## 3. Resource Management

### 3.1 Compute — EC2 Worker Instances

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | **r7a.2xlarge** | 8 vCPU, 64 GiB RAM; fastest and cheapest for STAR per Kica et al. benchmarks |
| Purchasing model | **Spot** (50–60% discount) | Pipeline is fault-tolerant; mean per-sample time ~8 min; <1% time lost to interruptions in experiments |
| Fleet size | **50 instances** (initial) | Proven at scale in Kica et al. large experiment |
| AMI | Custom Amazon Linux 2023 with STAR 2.7.10b, SRA Toolkit 3.x, R 4.x + DESeq2, awscli | Eliminates install time at boot |
| Auto Scaling Group | Min: 0, Desired: 50, Max: 60 | Scale based on SQS queue depth; terminate when queue is empty |

**Scaling policy**: Target-tracking on `ApproximateNumberOfMessagesVisible` in SQS. When messages > 0, maintain 50 instances. Scale in to 0 when queue is empty for 10 minutes.

### 3.2 Storage

| Storage | Type | Size | Purpose |
|---|---|---|---|
| Worker local disk | **GP3 EBS** | 550 GiB per instance | Intermediate SRA, FASTQ, BAM files. FASTQ can be up to 17× the SRA file size; 550 GiB accommodates the largest 30 GB SRA file |
| GP3 throughput | 500 MiB/s, 3000 IOPS | Per-volume | Sufficient for STAR I/O per benchmarks |
| STAR genome index | **EFS (One Zone)** | ~30 GiB | Shared read-only index mounted by all workers |
| Output bucket | **S3** | ~50 GiB | Gene count files (~5 KB each), logs, normalized matrices |
| NFS server alternative | EC2 c6in.xlarge + NFS | 30 GiB | Alternative to EFS; distributes index to 50 workers in ~14 min per Kica et al. |

### 3.3 Memory Budget Per Worker (64 GiB)

| Component | Memory |
|---|---|
| STAR genome index (release 111) | ~29.5 GiB |
| STAR alignment working memory | ~15–20 GiB (including BAM sort buffer) |
| OS + SRA Toolkit + overhead | ~5 GiB |
| **Headroom** | **~10 GiB** |

The 64 GiB of r7a.2xlarge is sufficient. The Kica et al. experiments confirm 93% of samples stay under 55% RAM utilization. Only ~1.7% exceed 60%, and ~1% fail with OOM during BAM sorting (acceptable loss rate).

---

## 4. Error Handling

### 4.1 Download Failures

- **Network errors / incomplete downloads**: `prefetch` retries automatically (built-in). Wrapper script retries up to 3 times with exponential backoff.
- **SRA file not found**: Log error to DynamoDB with status `DOWNLOAD_FAILED`, delete SQS message, move on.
- **Disk full**: Should not occur with 550 GiB EBS. If it does, log error and terminate the sample.

### 4.2 Alignment Failures

- **STAR crashes / OOM**: Occurs for ~1% of samples during BAM sorting. Catch non-zero exit code, log to DynamoDB with status `ALIGNMENT_FAILED`, clean up, continue to next sample.
- **Low mapping rate — early stopping**: Monitor `Log.progress.out` during alignment. If mapping rate drops below 30% after 10% of reads have been processed, kill the STAR process. This saves ~23% of total STAR compute time (validated at scale). Record status `LOW_MAPPING_RATE` in DynamoDB.
- **Post-alignment quality filter**: After STAR completes, parse `Log.final.out`. If final uniquely-mapped rate < 30%, mark sample as `FILTERED_LOW_QUALITY` and do not include in DESeq2 normalization.

### 4.3 Spot Interruptions

- **2-minute warning**: EC2 spot interruptions provide a 2-minute warning via instance metadata.
- **Handler**: A background process polls the instance metadata endpoint every 5 seconds. On interruption notice:
  1. Kill running STAR process
  2. Return current SQS message to the queue (change visibility to 0)
  3. Log interruption to DynamoDB
- **No checkpointing needed**: Mean per-sample time is ~8 min. It is cheaper to reprocess from scratch (~$0.07/sample) than to implement STAR checkpointing. Kica et al. confirmed <3% total runtime lost to interruptions with r7a.2xlarge spot.

### 4.4 DESeq2 Normalization Errors

- If a tissue has fewer than 30 passing samples, flag for manual review (likely metadata quality issue)
- DESeq2 `estimateSizeFactors` can fail if count matrices contain all-zero genes. Pre-filter genes with zero counts across all samples before normalization.

### 4.5 Idempotency and Deduplication

- Before processing, check DynamoDB for existing record with `status=SUCCESS` for the SRA ID. Skip if already processed.
- SQS messages may be delivered more than once. The DynamoDB check ensures no duplicate processing.

---

## 5. Data Flow and Storage Lifecycle

### 5.1 Per-Sample Data Flow

```
NCBI S3 ──prefetch──▶ Local EBS: ${SRA_ID}.sra (0.2–30 GB)
                          │
                    fasterq-dump
                          │
                          ▼
              Local EBS: ${SRA_ID}_1.fastq (1.5–510 GB)
                         ${SRA_ID}_2.fastq
                          │
              ┌───── DELETE .sra file ─────┐
              │                            │
              │         STAR               │
              │           │                │
              │           ▼                │
              │   Local EBS:               │
              │     ReadsPerGene.out.tab   │
              │     Log.final.out          │
              │     Aligned.sortedByCoord  │
              │       .out.bam             │
              │           │                │
              │    UPLOAD to S3:           │
              │     s3://atlas-output/     │
              │       {tissue}/{sra_id}/   │
              │       ReadsPerGene.out.tab │
              │       Log.final.out        │
              │           │                │
              └───── DELETE all local ─────┘
                    intermediates
```

### 5.2 Cleanup Policy

- **Immediately after fasterq-dump**: Delete the `.sra` file (FASTQ is derived, SRA can be re-downloaded from NCBI)
- **Immediately after STAR + S3 upload**: Delete all local files (FASTQ, BAM, logs)
- **BAM files are NOT retained**: The pipeline only needs `ReadsPerGene.out.tab` for DESeq2. BAM files are large (often >10 GB) and expensive to store. If BAMs are needed later, samples can be reprocessed.
- **S3 lifecycle rule**: Move gene count files to S3 Infrequent Access after 90 days

### 5.3 S3 Output Structure

```
s3://transcriptomics-atlas-output/
├── gene_counts/
│   ├── adipose_tissue/
│   │   ├── SRR12345678/
│   │   │   ├── ReadsPerGene.out.tab
│   │   │   └── Log.final.out
│   │   └── ...
│   └── {tissue_type}/...
├── normalized/
│   ├── adipose_tissue_normalized_counts.tsv
│   └── {tissue_type}_normalized_counts.tsv
└── pipeline_logs/
    └── run_20260318/
        └── summary.json
```

---

## 6. STAR Genome Index Distribution

### 6.1 Recommended Approach: Amazon EFS (One Zone)

**Setup (one-time)**:
1. Launch a temporary r7a.2xlarge instance
2. Download reference genome: `Homo_sapiens.GRCh38.dna.toplevel.fa` (Ensembl release 111)
3. Download GTF annotations: `Homo_sapiens.GRCh38.111.gtf`
4. Build STAR index:
   ```bash
   STAR --runMode genomeGenerate \
        --runThreadN 8 \
        --genomeDir /mnt/efs/star_index_grch38_r111 \
        --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
        --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
        --limitGenomeGenerateRAM 60000000000
   ```
5. Index size: ~29.5 GiB (release 111; much smaller than 85 GiB for release 108)

**Distribution**:
- All worker instances mount the same EFS file system (read-only)
- Workers use `--genomeLoad LoadAndKeep` to load index into shared memory once, reuse across samples
- First-time load takes ~5-10 minutes per worker
- EFS One Zone avoids cross-AZ data transfer costs ($0.01/GB per Kica et al.)
- All workers must be in the same AZ as the EFS mount target

**Alternative — NFS on EC2**: A single `c6in.xlarge` instance serving the 29.5 GiB index via NFS can distribute to 50 workers in ~14 minutes. This is cheaper than EFS for burst workloads but requires managing the NFS server lifecycle.

### 6.2 Why Not S3 Direct?

Each worker would need to download 29.5 GiB from S3 at startup. With 50 workers, that is 1.5 TB of S3 egress. EFS/NFS provides a shared filesystem that avoids redundant copies and allows `mmap`-based loading.

---

## 7. Quality Filtering

### 7.1 Pre-Processing Filters (Metadata Stage)

| Filter | Criterion | Rationale |
|---|---|---|
| Organism | Homo sapiens | NCBI metadata may return false positives |
| Platform | Illumina | Consistent read quality characteristics |
| Layout | Paired-end | Pipeline designed for paired reads |
| Compressed size | 200 MB – 30 GB | Typical bulk RNA-seq library size range |
| Library strategy | RNA-Seq | Exclude WGS, ChIP-seq, etc. |
| Library source | TRANSCRIPTOMIC | Exclude genomic DNA |

### 7.2 Runtime Filters (During Alignment)

| Filter | Threshold | Action |
|---|---|---|
| Early stopping | Mapping rate < 30% after 10% of reads | Kill STAR, mark as filtered |
| Final mapping rate | < 30% uniquely mapped | Exclude from DESeq2 |
| Single-cell detection | Very low mapping rate pattern (Kica et al.) | Mark and exclude |
| Gene count completeness | < 1000 genes with non-zero counts | Exclude (likely degraded or wrong library type) |

### 7.3 Post-Processing Filters (DESeq2 Stage)

- Remove outlier samples within a tissue using PCA or Cook's distance from DESeq2
- Require at least 100 passing samples per tissue (target: 100–200)
- If a tissue has > 200 passing samples, all are included (more statistical power)

---

## 8. Cost Estimation

### 8.1 Compute Costs

Based on Kica et al. large-scale experiment results (7,216 SRA files, 17.9 TB, 50 r7a.2xlarge instances, 1,102.5 node-hours):

| Item | Calculation | Cost |
|---|---|---|
| r7a.2xlarge on-demand price | $0.6086/hr | — |
| Spot price (~50% discount) | ~$0.30/hr | — |
| Total node-hours | ~1,100 hrs (validated) | — |
| **Compute (spot)** | 1,100 × $0.30 | **~$330** |
| Spot interruption overhead (~3%) | 33 hrs × $0.30 | ~$10 |

### 8.2 Storage Costs

| Item | Calculation | Cost |
|---|---|---|
| EBS GP3 (550 GiB × 50 instances × ~22 hrs) | 550 × 50 × (22/730) × $0.08/GiB-mo | **~$66** |
| EFS One Zone (29.5 GiB × ~22 hrs) | Negligible | ~$1 |
| S3 output (~50 GiB gene counts + logs) | 50 GiB × $0.023/GiB-mo | < $2 |

### 8.3 Data Transfer

| Item | Calculation | Cost |
|---|---|---|
| SRA download (NCBI S3 → EC2, same region) | Free (same region) | **$0** |
| EFS cross-AZ (avoided with One Zone) | $0 | **$0** |
| S3 uploads (gene counts) | Free (EC2 → S3 same region) | $0 |

### 8.4 Other Services

| Item | Cost |
|---|---|
| SQS (~8,000 messages × 3 polls each) | < $0.01 |
| DynamoDB (8,000 writes + reads) | < $1 |
| CloudWatch (metrics + logs) | ~$5 |

### 8.5 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (spot) | ~$340 |
| Storage (EBS + EFS + S3) | ~$69 |
| Data transfer | ~$0 |
| Other (SQS, DynamoDB, CloudWatch) | ~$6 |
| **Total** | **~$415** |
| Per-sample cost | ~$0.057 |

This aligns with Kica et al.'s reported ~$477 (which included on-demand NFS costs and cross-AZ transfers that EFS One Zone eliminates). The cost could be further reduced by ~20% with EBS size optimization (smaller volumes for the 97% of files under 10 GB, via the double-queue approach).

### 8.6 DESeq2 Normalization Cost

A single `r7a.xlarge` (4 vCPU, 32 GiB) running for ~2 hours across 20 tissue batches: ~$1.20 on-demand. Negligible.

---

## 9. Testing Approach

### 9.1 Phase 1 — Single-Sample Smoke Test

**Goal**: Validate tool installation, command parameters, and data flow on one sample.

- Launch 1 r7a.2xlarge on-demand instance
- Process 1 known-good SRA ID (e.g., `SRR13696760` from the original SLURM scripts) end-to-end
- Verify: FASTQ file count and pairing, STAR mapping rate > 30%, ReadsPerGene.out.tab has expected gene count rows, S3 upload succeeds, DynamoDB record is correct
- Estimated time: ~30 minutes
- Estimated cost: ~$0.50

### 9.2 Phase 2 — Small-Scale Integration Test (50 samples)

**Goal**: Validate SQS-based orchestration, parallel processing, auto-scaling, and error handling.

- Select 50 SRA IDs spanning 5 tissue types (10 per tissue), including 5 known-bad IDs to test error paths
- Deploy full infrastructure via Terraform (2–3 spot instances)
- Verify: SQS message flow, DynamoDB tracking, early stopping triggers, spot interruption handling (simulate via `aws ec2 cancel-spot-instance-requests`), cleanup of intermediate files
- Run DESeq2 normalization on the 5 tissue subsets
- Estimated time: ~2 hours
- Estimated cost: ~$5

### 9.3 Phase 3 — Medium-Scale Validation (500 samples)

**Goal**: Validate performance characteristics and cost model at moderate scale.

- Select 500 SRA IDs across all 20 tissues (25 per tissue)
- Deploy 10 spot instances
- Measure: per-sample timing distribution, mapping rate distribution per tissue, failure rates, spot interruption frequency, EBS/memory utilization
- Compare metrics with Kica et al. benchmarks
- Estimated time: ~4 hours
- Estimated cost: ~$30

### 9.4 Phase 4 — Full-Scale Execution (7,250 samples)

- Deploy 50 spot instances, full infrastructure
- Monitor via CloudWatch dashboard: queue depth, active instances, failure rate, cost accumulation
- Expected runtime: ~22 hours wall-clock
- Expected cost: ~$415

### 9.5 Validation Criteria

| Metric | Expected | Action if Failed |
|---|---|---|
| Overall success rate | ≥ 95% | Investigate failure modes |
| Mapping rate per tissue | 57–87% average | Review metadata filters |
| Passing samples per tissue | ≥ 100 | Expand SRA ID selection |
| Per-sample cost | ≤ $0.07 | Review instance sizing |
| DESeq2 normalized matrix | 20 tissue TSV files | Verify gene count dimensions |

---

## 10. Infrastructure as Code

### 10.1 Terraform Resources

All infrastructure is defined in Terraform for reproducibility:

```
├── terraform/
│   ├── main.tf              # Provider, backend config
│   ├── vpc.tf               # VPC, single-AZ subnet (co-located with EFS)
│   ├── efs.tf               # EFS One Zone filesystem + mount target
│   ├── sqs.tf               # Main queue + dead-letter queue
│   ├── dynamodb.tf          # Processing metadata table
│   ├── s3.tf                # Output bucket + lifecycle rules
│   ├── iam.tf               # Worker instance role + policies
│   ├── ami.tf               # AMI build (Packer) or data source
│   ├── asg.tf               # Auto Scaling Group + launch template
│   ├── cloudwatch.tf        # Dashboard, alarms
│   ├── lambda.tf            # DESeq2 trigger function
│   └── variables.tf         # Parameterized (instance count, queue name, etc.)
```

### 10.2 AMI Build (Packer)

Pre-bake an AMI with:
- Amazon Linux 2023
- STAR 2.7.10b (compiled from source)
- SRA Toolkit 3.x
- R 4.x with DESeq2, tximport, dplyr, readr
- AWS CLI v2
- Worker polling script (`/opt/pipeline/worker.sh`)
- CloudWatch agent

---

## 11. Security Analysis

### 11.1 Confidentiality

| Attack Surface | Risk | Mitigation |
|---|---|---|
| **SRA data is public** | Low confidentiality risk — all input data is publicly available from NCBI | No encryption-at-rest needed for input data. However, pipeline metadata (DynamoDB) and output data should be encrypted. |
| **S3 output bucket exposure** | Gene expression matrices could be publicly accessible if bucket policy is misconfigured | **Enforce S3 Block Public Access** at the account level. Use bucket policy with explicit deny for public access. Enable S3 default encryption (SSE-S3 or SSE-KMS). |
| **EBS volumes contain intermediate genomic data** | Intermediate FASTQ/BAM files on EBS could be accessed if volumes are snapshotted or instances are compromised | Enable **EBS encryption by default** using AWS-managed KMS keys. Volumes are deleted on instance termination (`DeleteOnTermination: true`). |
| **DynamoDB metadata** | Contains SRA IDs, tissue types, processing status — not sensitive per se, but could reveal research intent | Enable DynamoDB encryption at rest (default). Restrict access to pipeline IAM role only. |
| **STAR genome index on EFS** | Reference genome is public data | Low risk, but enable EFS encryption in transit and at rest for defense in depth. |
| **CloudWatch logs** | May contain file paths, SRA IDs, error messages | Restrict log group access to pipeline admin IAM role. Set log retention to 90 days. |

**SECURITY FLAG**: The original SLURM scripts contain a **hardcoded email address** (`sabina.licholai@gmail.com` in `#SBATCH --mail-user`). This must NOT be carried into any AWS configuration, CloudFormation templates, or committed code. Use SNS topics or parameterized notification endpoints instead.

### 11.2 Integrity

| Attack Surface | Risk | Mitigation |
|---|---|---|
| **SRA file tampering** | NCBI-hosted files could theoretically be tampered with (supply chain) | Validate file checksums against NCBI-provided MD5 metadata after `prefetch`. The SRA Toolkit performs integrity checks by default. |
| **STAR index poisoning** | A corrupted or malicious genome index would produce incorrect results for all samples | Build index from verified Ensembl sources (checksummed downloads). Store index on EFS as **read-only** (no worker has write access). Version-tag the index with genome release number. |
| **S3 output tampering** | Results could be modified after upload | Enable **S3 Object Lock** (governance mode) or S3 Versioning on the output bucket. Use S3 bucket policy to restrict `s3:DeleteObject` and `s3:PutObject` to the pipeline IAM role only. |
| **DynamoDB record manipulation** | Processing metadata could be altered to mark failed samples as successful or vice versa | Restrict DynamoDB write access to the worker IAM role. Enable DynamoDB Streams for audit trail. Use conditional writes to prevent overwriting `SUCCESS` records. |
| **Pipeline code integrity** | Worker scripts on AMI could be modified | Use signed AMIs. Store worker scripts in version-controlled S3 with checksums. Use **EC2 Instance Connect** (no permanent SSH keys on instances). |
| **SQS message injection** | Attacker could inject malicious SRA IDs into the queue | Restrict `sqs:SendMessage` permission to the metadata query Lambda/role. SRA IDs are validated against NCBI metadata before processing. |

**SECURITY FLAG**: The `fasterq-dump` and `prefetch` tools process untrusted data from a public repository. SRA files flagged as human may actually contain non-human sequences, but more critically, malformed SRA files could exploit parsing vulnerabilities. **Mitigations**: run tools in containers or with reduced privileges (no root), keep SRA Toolkit updated, monitor for abnormal process behavior (e.g., excessive memory/CPU use beyond expected bounds).

### 11.3 Authentication and Authorization

| Component | Risk | Mitigation |
|---|---|---|
| **Worker EC2 instances** | Over-privileged IAM role could be exploited if an instance is compromised | Apply **least-privilege IAM policy**. Worker role should ONLY have: `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility` on the pipeline queue; `s3:PutObject` on the output bucket prefix; `dynamodb:PutItem`, `dynamodb:GetItem` on the metadata table; `elasticfilesystem:ClientMount` (read-only) on the EFS; `cloudwatch:PutMetricData` for monitoring. **NO** `s3:GetObject` on arbitrary buckets, **NO** admin permissions. |
| **No SSH access to workers** | SSH keys on spot instances are an unnecessary attack surface | Use **EC2 Instance Connect** or **SSM Session Manager** for debugging. Do not open port 22 in security groups. No SSH key pair in launch template. |
| **SRA data access** | NCBI SRA on S3 is accessed via public bucket (no auth needed) | `prefetch` uses HTTPS to access NCBI servers. No AWS credentials are used for SRA download (it's public data). Ensure SRA Toolkit config does NOT store any credentials in `~/.ncbi/`. |
| **Terraform state** | Contains all resource ARNs, potentially IAM role details | Store Terraform state in a **private S3 backend with encryption** and DynamoDB state locking. Restrict access to pipeline administrators only. |
| **AWS account security** | Pipeline runs in a shared or dedicated account | Use a **dedicated AWS account** (or at minimum a dedicated VPC) for the pipeline. Enable AWS CloudTrail for API audit logging. Enable GuardDuty for anomaly detection. |

**IAM Policy for Worker Role (Least Privilege)**:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "SQSAccess",
      "Effect": "Allow",
      "Action": [
        "sqs:ReceiveMessage",
        "sqs:DeleteMessage",
        "sqs:ChangeMessageVisibility"
      ],
      "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:transcriptomics-atlas-queue"
    },
    {
      "Sid": "S3OutputWrite",
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": "arn:aws:s3:::transcriptomics-atlas-output/*"
    },
    {
      "Sid": "DynamoDBAccess",
      "Effect": "Allow",
      "Action": ["dynamodb:PutItem", "dynamodb:GetItem", "dynamodb:UpdateItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:ACCOUNT:table/transcriptomics-atlas-metadata"
    },
    {
      "Sid": "CloudWatchMetrics",
      "Effect": "Allow",
      "Action": ["cloudwatch:PutMetricData"],
      "Resource": "*",
      "Condition": {
        "StringEquals": {"cloudwatch:namespace": "TranscriptomicsAtlas"}
      }
    },
    {
      "Sid": "CloudWatchLogs",
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:us-east-1:ACCOUNT:log-group:/transcriptomics-atlas/*"
    }
  ]
}
```

### 11.4 Accountability and Auditing

| Requirement | Implementation |
|---|---|
| **Who processed what, when** | DynamoDB table records: `sra_id`, `tissue_type`, `instance_id`, `timestamp_start`, `timestamp_end`, `status`, `mapping_rate`, `star_version`, `index_version` |
| **Infrastructure changes** | AWS CloudTrail enabled for all API calls. Terraform state versioned in S3. |
| **Cost tracking** | AWS Cost Explorer tags: `Project=TranscriptomicsAtlas`, `Environment=Production`. Tag all resources. |
| **Data provenance** | Record Ensembl release version, STAR version, SRA Toolkit version, R/DESeq2 version in pipeline metadata. Store these as S3 object metadata on output files. |
| **Reproducibility** | Terraform code + AMI ID + SRA ID list + genome index version = fully reproducible run. Pin all software versions in AMI. |

### 11.5 Network Security

| Control | Implementation |
|---|---|
| **VPC isolation** | Deploy all resources in a dedicated VPC with private subnets |
| **No public IPs on workers** | Workers access NCBI SRA and S3 via **NAT Gateway** or **VPC endpoints** |
| **VPC endpoints** | S3 Gateway endpoint (free), SQS Interface endpoint, DynamoDB Gateway endpoint, CloudWatch Logs Interface endpoint — minimizes traffic leaving VPC |
| **Security groups** | Workers: egress to HTTPS (443) only. No inbound rules. EFS: inbound NFS (2049) from worker security group only. |
| **NFS server (if used)** | Restrict NFS port (2049) to worker security group. No public access. |

**SECURITY FLAG**: The `prefetch` tool contacts NCBI servers over the internet (HTTPS). This requires either a NAT Gateway or a public IP. A NAT Gateway is preferred (no public IPs on workers). Cost: ~$0.045/hr + $0.045/GB for the ~17 TB downloaded = ~$765 for NAT data processing. **Optimization**: Since NCBI SRA data is hosted on S3 in us-east-1, configure the SRA Toolkit to use the S3 path directly (`/sra/sra-instant/reads/...`), which routes through the free S3 VPC Gateway endpoint, avoiding NAT Gateway costs entirely. Verify this with `vdb-config` settings for `remote/main/SDL.2/resolver-cgi`.

### 11.6 Data Protection and Compliance

| Concern | Assessment |
|---|---|
| **HIPAA / PHI** | SRA data used here is publicly available and de-identified. No PHI is processed. HIPAA is not directly applicable, but if the pipeline is later extended to private clinical RNA-seq data, a full HIPAA compliance assessment would be required. |
| **GDPR** | SRA data is contributed by researchers worldwide. Some donors may be EU citizens. Since data is already public and de-identified in SRA, GDPR risk is low. However, derived expression matrices should not be combined with re-identification datasets. |
| **Data residency** | All processing occurs in us-east-1 (same region as NCBI SRA). No cross-region data transfer. |
| **Data retention** | Define retention policy: raw intermediates deleted immediately; gene counts retained indefinitely on S3; DynamoDB metadata retained for 1 year; CloudWatch logs retained for 90 days. |

### 11.7 Summary of Security Recommendations

1. **Enable encryption everywhere**: S3 (SSE-S3), EBS (default encryption), EFS (in transit + at rest), DynamoDB (default)
2. **Least-privilege IAM**: Scoped to specific resources, no wildcard permissions
3. **No SSH**: Use SSM Session Manager for debugging
4. **Network isolation**: Private subnets, VPC endpoints, no public IPs on workers
5. **Audit trail**: CloudTrail, DynamoDB metadata, CloudWatch logs
6. **Input validation**: SRA checksums, mapping rate thresholds, early stopping
7. **Immutable outputs**: S3 Versioning or Object Lock on result bucket
8. **Resource tagging**: All resources tagged for cost tracking and access control
9. **Secrets management**: No hardcoded credentials or email addresses; use IAM roles exclusively
10. **Software supply chain**: Pin all tool versions in AMI; verify Ensembl downloads with checksums

---

## 12. Monitoring and Observability

### 12.1 CloudWatch Dashboard

Real-time dashboard showing:
- SQS queue depth (messages visible + in-flight)
- Active EC2 instances in ASG
- Processing rate (samples completed per minute, from custom metric)
- Failure rate (from custom metric)
- Per-instance CPU and memory utilization
- Estimated cost accumulation

### 12.2 Alarms

| Alarm | Threshold | Action |
|---|---|---|
| Queue depth stalled | No change in 30 min while instances active | SNS notification |
| Failure rate spike | > 10% of samples in last hour failed | SNS notification, review DLQ |
| Spot capacity | ASG desired count > running count for > 15 min | Consider fallback to on-demand or different instance type |
| Cost budget | Accumulated cost > $500 | SNS notification, review pipeline |

### 12.3 Post-Run Report

Lambda function generates a summary report after all queues are empty:
- Total samples processed, passed, failed (by failure category)
- Per-tissue: sample count, mean/median mapping rate, pass rate
- Total cost (from Cost Explorer API)
- Execution timeline (wall-clock start/end, total node-hours)
- List of tissues with < 100 passing samples (requires action)

---

## 13. DESeq2 Normalization (Batch Stage)

### 13.1 Trigger

A CloudWatch Events rule or Lambda function monitors DynamoDB. When all SRA IDs for a tissue type have status `SUCCESS` or a terminal failure status, it triggers normalization.

### 13.2 Execution

Launch a Fargate task (or small EC2 instance) per tissue type:

```r
library(DESeq2)

# Collect all ReadsPerGene.out.tab files for this tissue from S3
# STAR's ReadsPerGene.out.tab has 4 columns: gene_id, unstranded, sense, antisense
# Select the appropriate strand column based on library prep (typically column 2 for unstranded)

count_matrix <- build_count_matrix_from_star_outputs(tissue_files)

# Create minimal DESeq2 dataset (no experimental design — just normalization)
coldata <- data.frame(row.names = sample_ids, condition = rep("baseline", length(sample_ids)))
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = coldata, design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts,
            file = paste0(tissue_type, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

### 13.3 Resource Requirements

- Instance: r7a.xlarge (4 vCPU, 32 GiB RAM) — sufficient for ~200 samples × ~60,000 genes
- Runtime: ~5–15 minutes per tissue
- Total: ~20 tissues × 10 min = ~3.5 hours → < $3 on-demand

---

## 14. Summary

| Aspect | Decision |
|---|---|
| **Orchestration** | SQS queue + EC2 Auto Scaling Group (worker-pull model) |
| **Compute** | 50× r7a.2xlarge spot instances (8 vCPU, 64 GiB RAM) |
| **Index distribution** | EFS One Zone (29.5 GiB shared mount, read-only) |
| **Storage** | 550 GiB GP3 EBS per worker; S3 for outputs |
| **Early stopping** | Kill STAR if mapping rate < 30% after 10% of reads |
| **Quality threshold** | Final mapping rate ≥ 30% to include in DESeq2 |
| **Error handling** | 3 retries via SQS, DLQ for persistent failures, spot interruption handler |
| **Normalization** | DESeq2 on Fargate, triggered per-tissue after all samples complete |
| **Total cost** | ~$415 (spot pricing, all optimizations applied) |
| **Wall-clock time** | ~22 hours with 50 workers |
| **Security posture** | Encryption at rest/transit, least-privilege IAM, VPC isolation, no SSH, full audit trail |
| **IaC** | Terraform for all resources, Packer for AMI |
