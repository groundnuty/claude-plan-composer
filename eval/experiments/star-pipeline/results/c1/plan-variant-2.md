# Plan

## AWS-Based RNA-seq Pipeline for Human Transcriptomics Atlas

**Version**: 1.0 (Variant 2 — Scalable Batch Architecture)
**Date**: 2026-03-18
**Scale**: ~7,250 SRA files · ~17 TB compressed · 20 tissue types

---

## Table of Contents

1. [Executive Summary](#executive-summary)
2. [Architecture Overview](#architecture-overview)
3. [Pipeline Orchestration](#pipeline-orchestration)
4. [Resource Management & Instance Sizing](#resource-management--instance-sizing)
5. [Data Flow & Storage Lifecycle](#data-flow--storage-lifecycle)
6. [STAR Genome Index Distribution](#star-genome-index-distribution)
7. [Error Handling](#error-handling)
8. [Quality Filtering](#quality-filtering)
9. [Cost Estimation](#cost-estimation)
10. [Testing Approach](#testing-approach)
11. [Implementation Phases](#implementation-phases)

---

## Executive Summary

This plan describes a fully managed, horizontally scalable AWS pipeline that processes ~7,250 SRA RNA-seq files (17 TB compressed, 20 human tissue types) into a uniformly normalized gene expression atlas. The pipeline maps each SRA file through three sequential stages — download/convert, STAR alignment, and DESeq2 normalization — running up to 200 parallel workers in AWS Batch, orchestrated by AWS Step Functions, with all intermediate data on ephemeral EBS volumes and all durable outputs in S3.

Key design principles:
- **Near-zero egress cost**: NCBI SRA Registry of Open Data is in us-east-1; all compute runs in us-east-1. Data transfer between SRA S3 and compute is free.
- **Spot-first compute**: EC2 Spot reduces alignment costs by ~70% vs. on-demand; Spot interruption is handled by Batch retries.
- **STAR index loaded once per worker**: Each worker instance downloads the 30-GB genome index from S3 at startup and processes many samples before termination — amortizing the index-loading cost to negligible.
- **Late quality filtering**: Mapping rate is not knowable before alignment; samples below threshold are marked failed after STAR and excluded from normalization rather than skipped beforehand.
- **Per-tissue normalization**: DESeq2 runs once per tissue type after all samples for that tissue pass quality checks, keeping normalization groups scientifically meaningful.

Estimated total cost for the full 7,250-sample run: **$3,500–$5,500** (compute + storage, spot pricing, ~5 days wall-clock time).

---

## Architecture Overview

```
┌────────────────────────────────────────────────────────────────────┐
│                        AWS (us-east-1)                             │
│                                                                    │
│  ┌──────────────┐    ┌──────────────────────────────────────────┐  │
│  │  Input       │    │  Orchestration Layer                     │  │
│  │  DynamoDB    │◄───│  AWS Step Functions state machine        │  │
│  │  (SRA list)  │    │  (per-tissue fan-out / fan-in)           │  │
│  └──────────────┘    └──────────┬───────────────────────────────┘  │
│                                 │                                  │
│              ┌──────────────────┼──────────────────┐              │
│              ▼                  ▼                   ▼              │
│  ┌───────────────────┐  ┌──────────────┐  ┌──────────────────┐    │
│  │  AWS Batch        │  │  AWS Batch   │  │  AWS Batch       │    │
│  │  Job Queue        │  │  Job Queue   │  │  Job Queue       │    │
│  │  (Download/       │  │  (STAR       │  │  (DESeq2         │    │
│  │   Convert)        │  │  Alignment)  │  │  Normalization)  │    │
│  └────────┬──────────┘  └──────┬───────┘  └────────┬─────────┘    │
│           │                    │                    │              │
│  ┌────────▼──────────┐  ┌──────▼───────┐  ┌────────▼─────────┐    │
│  │  EC2 Spot         │  │  EC2 Spot    │  │  EC2 On-Demand   │    │
│  │  m6a.2xlarge      │  │  r6a.2xlarge │  │  m6a.xlarge      │    │
│  │  (8 vCPU, 32 GB)  │  │  (8 vCPU,   │  │  (4 vCPU, 16 GB) │    │
│  │  + 200 GB EBS     │  │  64 GB RAM)  │  │                  │    │
│  └────────┬──────────┘  │  + EBS index │  └────────┬─────────┘    │
│           │             └──────┬───────┘           │              │
│           │                    │                    │              │
│  ┌────────▼────────────────────▼────────────────────▼─────────┐    │
│  │                    Amazon S3                               │    │
│  │  s3://atlas-data/                                          │    │
│  │    star-index/        (30 GB, permanent)                   │    │
│  │    fastq/srr_id/      (ephemeral, deleted after align)     │    │
│  │    counts/srr_id/     (STAR gene counts, permanent)        │    │
│  │    logs/srr_id/       (STAR logs, alignment metrics)       │    │
│  │    deseq2/tissue/     (normalized TSV outputs, permanent)  │    │
│  └────────────────────────────────────────────────────────────┘    │
│                                                                    │
│  ┌──────────────────┐  ┌─────────────────┐  ┌──────────────────┐   │
│  │  DynamoDB        │  │  SQS Dead-Letter │  │  CloudWatch      │   │
│  │  (sample state   │  │  Queue (failed   │  │  (metrics,       │   │
│  │  tracking)       │  │  samples)        │  │  alarms, logs)   │   │
│  └──────────────────┘  └─────────────────┘  └──────────────────┘   │
└────────────────────────────────────────────────────────────────────┘
```

### AWS Services Used

| Service | Role |
|---|---|
| **AWS Batch** | Managed compute for all three pipeline stages |
| **AWS Step Functions** | Per-tissue workflow orchestration; fan-out / fan-in across samples |
| **Amazon S3** | Durable storage for index, counts, logs, normalized outputs |
| **Amazon DynamoDB** | Sample-level state tracking (status, mapping rate, retry count) |
| **Amazon SQS** | Dead-letter queue for failed samples; async decoupling |
| **Amazon ECR** | Container image registry for all pipeline containers |
| **AWS CloudWatch** | Logs, metrics, alarms, dashboard |
| **AWS IAM** | Least-privilege roles for Batch jobs, Step Functions |
| **Amazon EC2 (Spot)** | Compute fleet managed by AWS Batch |

---

## Pipeline Orchestration

### Overall Workflow

The pipeline executes in three phases at the tissue level. A single Step Functions state machine (the **atlas state machine**) is launched for each of the 20 tissues and manages:

1. Fan-out: Submit Batch download jobs for all SRA accessions in the tissue (up to 400 samples).
2. Fan-in: Wait for all downloads + alignments to complete.
3. Quality gate: Count passing samples (≥ 60% unique mapping rate); abort tissue run if < 80 samples pass.
4. Normalization: Submit a single Batch DESeq2 job for the tissue.

```
Atlas State Machine (per tissue)
│
├── MAP state: SubmitDownloadJob (per SRA accession, max concurrency 50)
│     └── WaitForDownloadJob → CheckDownloadStatus → [retry or mark failed]
│
├── MAP state: SubmitAlignmentJob (per downloaded sample, max concurrency 150)
│     └── WaitForAlignmentJob → CheckMappingRate → [mark pass/fail in DynamoDB]
│
├── CountPassingSamples (Lambda → DynamoDB scan)
│     └── [< 80 passing] → FAIL tissue run → notify SNS
│     └── [≥ 80 passing] → continue
│
└── SubmitNormalizationJob (single Batch job per tissue)
      └── WaitForNormalizationJob → UploadResults → SUCCESS
```

A top-level **launch script** (a simple Python/boto3 script or an outer Step Functions execution) starts one atlas state machine per tissue, up to 20 concurrently.

### AWS Batch Job Definitions

#### Job 1: download-convert

```bash
# Entrypoint logic (containerized)
prefetch --max-size 30G --output-directory /scratch/sra $SRR_ID
fasterq-dump --threads 8 --split-files --outdir /scratch/fastq /scratch/sra/$SRR_ID
# Upload raw FASTQ to S3 (temporary prefix with lifecycle rule)
aws s3 cp /scratch/fastq/ s3://atlas-data/fastq/$SRR_ID/ --recursive
# Cleanup local
rm -rf /scratch/sra/$SRR_ID /scratch/fastq/$SRR_ID
```

Job definition parameters:
- vCPU: 8, Memory: 28 GB
- Timeout: 4 hours (accommodates up to 30 GB SRA files)
- Retry: 2 attempts on non-zero exit
- Platform: EC2 Spot (m6a.2xlarge)

#### Job 2: star-align

```bash
# Entrypoint logic (containerized)

# Download STAR index if not cached (idempotent S3 sync)
if [ ! -d /ebs/star-index/GenomeDir ]; then
    aws s3 sync s3://atlas-data/star-index/ /ebs/star-index/ --no-progress
fi

# Download FASTQ from S3
aws s3 cp s3://atlas-data/fastq/$SRR_ID/ /scratch/fastq/ --recursive

# Run STAR
STAR \
  --runThreadN 8 \
  --genomeDir /ebs/star-index/GenomeDir \
  --readFilesIn /scratch/fastq/${SRR_ID}_1.fastq /scratch/fastq/${SRR_ID}_2.fastq \
  --outSAMtype BAM SortedByCoordinate \
  --outSAMattributes NH HI AS NM \
  --quantMode GeneCounts \
  --outFileNamePrefix /scratch/star_out/$SRR_ID/ \
  --outSAMunmapped Within \
  --twopassMode Basic \
  --outFilterMultimapNmax 20 \
  --alignSJoverhangMin 8 \
  --alignSJDBoverhangMin 1 \
  --outFilterMismatchNmax 999 \
  --outFilterMismatchNoverReadLmax 0.04 \
  --alignIntronMin 20 \
  --alignIntronMax 1000000 \
  --alignMatesGapMax 1000000 2>&1 | tee /scratch/star_out/$SRR_ID/STAR.log

# Extract mapping rate and write to DynamoDB
MAPPING_RATE=$(grep "Uniquely mapped reads %" \
  /scratch/star_out/$SRR_ID/Log.final.out | awk '{print $NF}' | tr -d '%')
aws dynamodb update-item \
  --table-name atlas-sample-state \
  --key '{"srr_id": {"S": "'"$SRR_ID"'"}}' \
  --update-expression "SET mapping_rate = :r, #st = :s" \
  --expression-attribute-names '{"#st": "status"}' \
  --expression-attribute-values '{":r": {"N": "'"$MAPPING_RATE"'"}, ":s": {"S": "aligned"}}'

# Upload count file and log; skip BAM (too large, not needed)
aws s3 cp /scratch/star_out/$SRR_ID/${SRR_ID}ReadsPerGene.out.tab \
  s3://atlas-data/counts/$SRR_ID/
aws s3 cp /scratch/star_out/$SRR_ID/Log.final.out \
  s3://atlas-data/logs/$SRR_ID/

# Cleanup local and S3 FASTQ
rm -rf /scratch/fastq/$SRR_ID /scratch/star_out/$SRR_ID
aws s3 rm s3://atlas-data/fastq/$SRR_ID/ --recursive
```

Job definition parameters:
- vCPU: 8, Memory: 55 GB (leaves headroom on 64-GB instance)
- Timeout: 6 hours
- Retry: 1 attempt (alignment failures are usually data-quality issues, not transient)
- Platform: EC2 Spot (r6a.2xlarge, 64 GB RAM)
- Mount: `/ebs` → a dedicated 50-GB EBS gp3 volume (attached at instance launch, persists across jobs on same instance via Batch managed compute environment)

#### Job 3: deseq2-normalize

```bash
# Entrypoint logic (R container, per tissue)
# Collect all passing count files for this tissue from DynamoDB query
Rscript /opt/deseq2/run_deseq2.R \
  --tissue $TISSUE \
  --srr-list /tmp/passing_srrs.txt \
  --counts-s3-prefix s3://atlas-data/counts/ \
  --output-s3-prefix s3://atlas-data/deseq2/$TISSUE/ \
  --min-count 10 \
  --min-samples 4
```

Job definition parameters:
- vCPU: 4, Memory: 28 GB
- Timeout: 2 hours
- Platform: EC2 On-Demand (m6a.xlarge; normalization is critical path, no Spot risk)

### Step Functions Parallelism and Fan-Out

The Step Functions **Map** state supports up to 40 concurrent iterations natively. For 400 samples per tissue, the Map state runs with `MaxConcurrency: 50` for downloads and `MaxConcurrency: 150` for alignments. Across all 20 tissues running simultaneously, this drives up to:
- 20 × 50 = 1,000 concurrent download jobs (limited to Batch queue concurrency)
- 20 × 150 = 3,000 concurrent alignment jobs (limited by Batch compute environment vCPU limit)

In practice, Batch compute environment limits are set conservatively:
- Download environment: max 2,000 vCPU (250 × m6a.2xlarge instances)
- Alignment environment: max 3,200 vCPU (400 × r6a.2xlarge instances)

These limits prevent runaway cost while still completing the full run in ~5 days.

---

## Resource Management & Instance Sizing

### Stage-by-Stage Sizing

| Stage | Instance Type | vCPU | RAM | Storage | Pricing | Reason |
|---|---|---|---|---|---|---|
| Download/Convert | m6a.2xlarge Spot | 8 | 32 GB | 200 GB EBS gp3 | ~$0.10/hr | fasterq-dump is I/O + CPU bound; 200 GB for SRA + FASTQ expansion (3–5×) |
| STAR Alignment | r6a.2xlarge Spot | 8 | 64 GB | 50 GB EBS (index) + 150 GB scratch | ~$0.15/hr | STAR genome index for GRCh38 (Ensembl Release 111): ~30 GB RAM; 64 GB provides comfortable headroom |
| DESeq2 Normalize | m6a.xlarge On-Demand | 4 | 16 GB | 20 GB EBS | ~$0.18/hr | Per-tissue: ≤200 samples × ~60,000 genes; fits in 16 GB |

### STAR Memory Requirements

STAR requires the entire genome index to be resident in RAM during alignment. For the human genome GRCh38:
- **Ensembl Release 108 toplevel FASTA**: genome index ~85 GB → requires r6a.4xlarge (128 GB, $0.30/hr spot)
- **Ensembl Release 111 with `--genomeSAindexNbases 14`** (recommended): index ~29.5 GB → r6a.2xlarge (64 GB, $0.15/hr spot) — **use this**

The ~2.6× cost saving by using the optimized index is significant at scale. The `Homo_sapiens.GRCh38.dna.toplevel.fa` specified in the task generates a larger index than the primary assembly. Mitigation options:
1. Use the Ensembl primary assembly FASTA instead (excludes alt/patch contigs, reduces index to ~27 GB) — preferred for RNA-seq where alt contigs add noise
2. Use `--genomeSAindexNbases 14` and `--genomeChrBinNbits 18` to reduce in-memory index size

### Compute Environment Configuration

#### AWS Batch Compute Environments

```
alignment-spot-env:
  type: MANAGED
  computeResources:
    type: SPOT
    allocationStrategy: SPOT_CAPACITY_OPTIMIZED
    instanceTypes: [r6a.2xlarge, r6i.2xlarge, r5.2xlarge]
    minvCpus: 0
    maxvCpus: 3200        # 400 concurrent instances × 8 vCPU
    spotIamFleetRole: arn:aws:iam::ACCOUNT:role/AmazonEC2SpotFleetRole
    subnets: [subnet-*]   # all AZs in us-east-1 for Spot capacity diversity
    securityGroupIds: [sg-*]
    instanceRole: arn:aws:iam::ACCOUNT:instance-profile/ecsInstanceRole
    ec2Configuration:
      - imageType: ECS_AL2023

download-spot-env:
  type: MANAGED
  computeResources:
    type: SPOT
    allocationStrategy: SPOT_CAPACITY_OPTIMIZED
    instanceTypes: [m6a.2xlarge, m6i.2xlarge, m5.2xlarge]
    minvCpus: 0
    maxvCpus: 2000
```

**Spot interruption strategy**: `SPOT_CAPACITY_OPTIMIZED` selects the Spot pool with the most available capacity, minimizing interruption probability. The instance type list includes three equivalent instance families to maximize capacity diversity across pools.

### EBS Volume Strategy

Each alignment worker has two EBS volumes:
1. **OS volume**: 30 GB gp3 (default)
2. **Index volume**: 50 GB gp3, pre-populated from an EBS snapshot of the STAR index directory — attached at launch via Launch Template user data

The index EBS snapshot means each instance starts with the STAR index already available at `/ebs/star-index/GenomeDir` without downloading from S3. AWS EBS Fast Snapshot Restore (FSR) in us-east-1 ensures the first read from the snapshot incurs no cold-start I/O penalty. This eliminates the 5–10 minute per-instance S3 download.

Creating the snapshot:
```bash
# One-time setup: build index, create snapshot
aws ec2 create-volume --size 50 --volume-type gp3 --availability-zone us-east-1a
# ... mount, copy index, create snapshot
aws ec2 create-snapshot --volume-id vol-XXX --description "STAR-GRCh38-index-v111"
# Enable FSR on the snapshot in all us-east-1 AZs
aws ec2 enable-fast-snapshot-restores \
  --availability-zones us-east-1a us-east-1b us-east-1c us-east-1d us-east-1f \
  --source-snapshot-ids snap-XXX
```

The snapshot AMI approach is encapsulated in a Launch Template that Batch's compute environment references.

---

## Data Flow & Storage Lifecycle

### Storage Buckets

All data lives in a single S3 bucket `s3://atlas-pipeline-data/` with the following prefix structure:

```
s3://atlas-pipeline-data/
├── reference/
│   ├── star-index/                   # STAR GRCh38 index (~30 GB), permanent
│   └── Homo_sapiens.GRCh38.dna.primary_assembly.fa  # permanent
├── fastq/
│   └── {SRR_ID}/                     # FASTQ files, ephemeral (lifecycle: delete after 3 days)
├── counts/
│   └── {SRR_ID}/
│       └── {SRR_ID}ReadsPerGene.out.tab  # STAR gene counts, permanent
├── logs/
│   └── {SRR_ID}/
│       └── Log.final.out             # STAR alignment metrics, permanent
└── deseq2/
    └── {tissue}/
        └── normalized_counts.tsv     # DESeq2 output, permanent
```

### S3 Lifecycle Policies

```json
{
  "Rules": [
    {
      "Id": "DeleteEphemeralFASTQ",
      "Filter": {"Prefix": "fastq/"},
      "Status": "Enabled",
      "Expiration": {"Days": 3}
    }
  ]
}
```

The 3-day TTL on FASTQ files ensures automatic cleanup even if the alignment job's explicit `aws s3 rm` cleanup fails.

### Data Flow Per Sample

```
NCBI SRA (S3 Registry of Open Data, us-east-1)
    │
    │ prefetch (free egress in us-east-1)
    ▼
EC2 Download Worker (/scratch/sra/{SRR_ID}/, ephemeral EBS)
    │
    │ fasterq-dump (CPU + I/O)
    ▼
/scratch/fastq/{SRR_ID}/ (same worker, ephemeral)
    │
    │ aws s3 cp (upload FASTQ to S3)
    ▼
s3://atlas-pipeline-data/fastq/{SRR_ID}/  (S3, ephemeral lifecycle)
    │
    │ aws s3 cp (download to alignment worker)
    ▼
EC2 Alignment Worker (/scratch/fastq/{SRR_ID}/)
    │
    │ STAR --quantMode GeneCounts
    ▼
/scratch/star_out/{SRR_ID}/ (counts + logs)
    │
    │ aws s3 cp (counts + log only; BAMs are discarded)
    ▼
s3://atlas-pipeline-data/counts/{SRR_ID}/  (permanent)
s3://atlas-pipeline-data/logs/{SRR_ID}/    (permanent)
    │
    │ (FASTQ deleted from S3 and local disk)
    ▼
DESeq2 Worker (collects all count files for tissue)
    │
    │ DESeq2 normalization per tissue
    ▼
s3://atlas-pipeline-data/deseq2/{tissue}/normalized_counts.tsv  (permanent)
```

### Why Separate Download and Alignment Jobs?

Separating download/convert from alignment allows:
1. Different instance types optimized for each stage (m6a for I/O, r6a for RAM)
2. Independent retry: a failed STAR alignment doesn't re-download the SRA file
3. Independent scaling: if alignment is the bottleneck, scale alignment workers without scaling download workers
4. Decoupled failure domains: a download failure doesn't consume alignment compute

The trade-off is that FASTQ files must transit through S3 between stages. At ~35 GB average FASTQ per sample, this adds ~3–5 minutes of transfer time per sample, which is acceptable.

### Intermediate Storage Sizing

Peak concurrent scratch usage:
- 200 concurrent download jobs × 150 GB (SRA + FASTQ) = 30 TB on EBS (across all instances)
- 400 concurrent alignment jobs × 50 GB (FASTQ + STAR output) = 20 TB on EBS (across all instances)
- This is ephemeral and does not accumulate: each job deletes its scratch after completion.

Durable S3 storage at completion:
- Count files: 7,250 × ~2 MB = ~15 GB
- STAR logs: 7,250 × ~50 KB = ~360 MB
- DESeq2 outputs: 20 tissues × ~50 MB = ~1 GB
- STAR index: ~30 GB (reference data)
- **Total permanent S3**: ~46 GB

---

## STAR Genome Index Distribution

### Index Build (One-Time Setup)

The STAR index must be built before the pipeline runs. Build on a single r6a.4xlarge instance (128 GB RAM ensures comfort):

```bash
# Instance: r6a.4xlarge, Ubuntu 22.04, 200 GB EBS
STAR \
  --runThreadN 16 \
  --runMode genomeGenerate \
  --genomeDir /ebs/star-index/GenomeDir \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.primary_assembly.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
  --sjdbOverhang 149 \
  --genomeSAindexNbases 14 \
  --limitGenomeGenerateRAM 60000000000

# Upload to S3 (~30 GB)
aws s3 sync /ebs/star-index/ s3://atlas-pipeline-data/reference/star-index/

# Create EBS snapshot for worker instances
VOLUME_ID=$(aws ec2 describe-volumes --filters "Name=attachment.instance-id,Values=$(curl -s http://169.254.169.254/latest/meta-data/instance-id)" --query "Volumes[0].VolumeId" --output text)
SNAP_ID=$(aws ec2 create-snapshot --volume-id $VOLUME_ID --description "STAR-GRCh38-index-v111" --query SnapshotId --output text)
# Enable Fast Snapshot Restore in all us-east-1 AZs
aws ec2 enable-fast-snapshot-restores \
  --availability-zones us-east-1a us-east-1b us-east-1c us-east-1d us-east-1f \
  --source-snapshot-ids $SNAP_ID
```

### Index Distribution to Workers

Workers use an EC2 Launch Template that attaches the snapshot at `/dev/xvdb` (mounted to `/ebs`):

```json
{
  "LaunchTemplateData": {
    "BlockDeviceMappings": [
      {
        "DeviceName": "/dev/xvdb",
        "Ebs": {
          "SnapshotId": "snap-XXXXXXXX",
          "VolumeSize": 50,
          "VolumeType": "gp3",
          "Throughput": 250,
          "DeleteOnTermination": true
        }
      }
    ],
    "UserData": "base64(#!/bin/bash\nmkdir -p /ebs\nmount /dev/xvdb /ebs)"
  }
}
```

With EBS Fast Snapshot Restore enabled, the first STAR process can read the index from the EBS volume immediately — the volume is pre-warmed by AWS, eliminating the cold-start I/O latency that would otherwise occur when accessing an EBS snapshot for the first time.

**Result**: Each worker incurs zero additional time for index distribution. The index is available at `/ebs/star-index/GenomeDir` when the container starts.

### Fallback: S3 Download

If FSR is not available in an AZ (e.g., during Spot interruption and failover to a new AZ where the snapshot doesn't have FSR enabled), the job entrypoint checks for the index and falls back to downloading from S3:

```bash
if [ ! -f /ebs/star-index/GenomeDir/genomeParameters.txt ]; then
    echo "Index not found on EBS, downloading from S3..."
    aws s3 sync s3://atlas-pipeline-data/reference/star-index/ /ebs/star-index/ \
      --no-progress --quiet
fi
```

This S3 download takes ~5–8 minutes for 30 GB and is acceptable as a fallback.

---

## Error Handling

### Download Stage Failures

| Failure Mode | Detection | Response |
|---|---|---|
| `prefetch` network timeout | Non-zero exit code | Batch retry (max 2 attempts, 5-min exponential backoff) |
| SRA file not found / accession invalid | `prefetch` exit code 11 | Mark DynamoDB status = `not_found`; no retry; skip sample |
| SRA file is not human data | Detected after STAR (low mapping rate) | Quality filter step handles this post-alignment |
| Disk full during fasterq-dump | Non-zero exit | Batch retry on fresh instance (clean scratch); alert if repeated |
| Partial download | fasterq-dump integrity check fails | Retry on fresh instance (prefetch removes incomplete files) |
| Spot interruption during download | ECS task stopped | Batch automatically requeues job; DynamoDB status reset to `queued` |

The download job writes a DynamoDB heartbeat every 5 minutes. If the status has not changed to `downloaded` after `timeout_hours = 4`, a Lambda (triggered by EventBridge Scheduler every 30 minutes) marks the sample `timed_out` and records it in the SQS dead-letter queue for manual review.

### Alignment Stage Failures

| Failure Mode | Detection | Response |
|---|---|---|
| STAR OOM (index too large) | STAR exit code 134 (SIGABRT) / log contains "EXITING: fatal error" | Alert operator; check instance RAM; no retry until instance type changed |
| Corrupt FASTQ | STAR exit code non-zero; log "Input file is not long enough" | Mark `failed_input`; no retry |
| Spot interruption during alignment | ECS task stopped | Batch requeues (1 retry); FASTQ still in S3 so no re-download needed |
| STAR segfault | STAR exit code 139 | Retry once; if repeated, mark `failed_star` |
| Low mapping rate (see Quality Filtering) | Post-STAR check in entrypoint | Mark `low_mapping_rate`; continue (exclusion from DESeq2 is handled later) |

### Normalization Stage Failures

| Failure Mode | Detection | Response |
|---|---|---|
| Too few passing samples | Lambda count check | Abort tissue; alert via SNS; log to DynamoDB |
| DESeq2 R error | Non-zero exit | Retry once; if failed, alert and save error log to S3 |
| Insufficient samples after size-factor estimation | DESeq2 R warning | Log warning; proceed with available samples if ≥ 50 |

### DynamoDB State Machine

Each sample has a DynamoDB item:

```json
{
  "srr_id": "SRR12345678",
  "tissue": "liver",
  "status": "aligned",             // queued|downloading|downloaded|aligning|aligned|failed_*|low_mapping_rate
  "mapping_rate": 78.3,
  "retry_count": 0,
  "download_job_id": "...",
  "alignment_job_id": "...",
  "updated_at": "2026-03-18T10:00:00Z",
  "error_message": null
}
```

Status transitions are written atomically by the job entrypoints. Step Functions waits for DynamoDB status changes (polled by Lambda via `.waitForTaskToken` pattern) rather than polling Batch job status directly.

### Alerting

CloudWatch Alarms notify an SNS topic (email/Slack) for:
- Any tissue with alignment job failure rate > 30%
- Any sample stuck in `downloading` or `aligning` for > 6 hours
- DESeq2 job failure
- Batch compute environment hitting vCPU limit (risk of queue backup)

---

## Quality Filtering

### Filtering Thresholds

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | < 60% | Mark `low_mapping_rate`; exclude from normalization |
| Total mapped reads (unique + multi) | < 70% | Additional flag but not hard exclusion (informational) |
| Number of mapped reads (absolute) | < 1,000,000 | Mark `insufficient_reads`; exclude |
| Mismatch rate | > 10% | Flag in log; operator review |

The 60% unique mapping threshold is standard for Illumina RNA-seq quality control. Samples from non-human organisms (false positives in SRA metadata) typically map at < 10% and are cleanly caught by this filter.

### When Filtering Happens

Quality filtering cannot occur before alignment because mapping rate is only knowable after STAR runs. The pipeline therefore:

1. **Runs alignment on all queued samples** (up to 400 per tissue)
2. **After STAR completes**, the entrypoint script reads the mapping rate from `Log.final.out` and writes it to DynamoDB
3. **The Step Functions Lambda** queries DynamoDB to count passing samples before submitting the DESeq2 job
4. **DESeq2** receives only the list of passing sample SRR IDs

This means compute is spent on samples that ultimately fail quality. This is unavoidable given the data quality uncertainty, but the cost of alignment for failed samples (~20% of budget at worst) is accepted as the cost of data validation.

### Tissue-Level Decision

After alignment of all samples in a tissue:
- If ≥ 100 samples pass → proceed to normalization (target: 100–200 per tissue)
- If 80–99 samples pass → proceed to normalization with a warning logged
- If < 80 samples pass → abort tissue; alert operator to select additional SRA accessions

The target of sampling 400 accessions per tissue (to yield 100–200 post-filtering) provides a 2–4× buffer. Based on typical SRA metadata quality for human Illumina RNA-seq, 60–75% of samples are expected to pass filtering, so 400 inputs should yield 240–300 passing samples, well above the minimum.

### Quality Report

After the full run, a summary Lambda scans DynamoDB and produces a per-tissue quality report uploaded to S3:
```
s3://atlas-pipeline-data/reports/quality_report.tsv
```
Columns: tissue, total_queued, total_aligned, pass_60pct, pass_70pct, mean_mapping_rate, deseq2_submitted, deseq2_passed

---

## Cost Estimation

### Assumptions

| Parameter | Value |
|---|---|
| Total SRA files | 7,250 |
| Failed quality (est. 25%) | 1,812 samples — alignment still runs, excluded from DESeq2 |
| Average download + convert time | 35 min per sample |
| Average STAR alignment time | 50 min per sample |
| Spot discount vs. on-demand | ~70% (us-east-1, r6a/m6a, SPOT_CAPACITY_OPTIMIZED) |
| Concurrent alignment workers | 150 (across 20 tissues) |
| Wall-clock time | ~5 days |

### Compute Costs

| Stage | Instance | Count | Time/sample | Spot price | Total hours | Cost |
|---|---|---|---|---|---|---|
| Download/Convert | m6a.2xlarge | 7,250 jobs | 35 min | $0.10/hr | 4,229 | **$423** |
| STAR Alignment | r6a.2xlarge | 7,250 jobs | 50 min | $0.15/hr | 6,042 | **$906** |
| DESeq2 (20 tissues) | m6a.xlarge | 20 jobs | 45 min | $0.18/hr (on-demand) | 15 | **$3** |
| Index build (one-time) | r6a.4xlarge | 1 | 3 hr | $0.36/hr (on-demand) | 3 | **$1** |
| Lambda / Step Functions | — | — | — | — | — | **~$20** |
| **Compute subtotal** | | | | | | **~$1,353** |

### Storage Costs

| Item | Size | Duration | Cost |
|---|---|---|---|
| EBS (download workers): 200 GB × 250 instances avg | 50 TB-hours | 2 days | **$47** |
| EBS (alignment workers): 200 GB × 200 instances avg | 40 TB-hours | 4 days | **$63** |
| EBS FSR (Fast Snapshot Restore charges) | — | 5 days | **~$40** |
| S3 standard (STAR index + outputs, permanent) | ~46 GB | ongoing | **~$1/month** |
| S3 ephemeral FASTQ (peak ~50 TB, avg dwell 2 hr) | — | — | **~$180** |
| SRA data egress | 17 TB | — | **$0** (Registry of Open Data, intra-AWS free) |
| **Storage subtotal** | | | **~$331** |

### Other Costs

| Item | Cost |
|---|---|
| DynamoDB (7,250 items, write-heavy) | **~$5** |
| SQS | **~$1** |
| CloudWatch Logs (~10 GB) | **~$5** |
| ECR image storage | **~$2** |
| **Other subtotal** | **~$13** |

### Total Cost Estimate

| Category | Cost |
|---|---|
| Compute | $1,353 |
| Storage | $331 |
| Other | $13 |
| **Subtotal** | **$1,697** |
| Contingency (20%: retries, Spot reclaim, failed jobs re-run) | $339 |
| **Grand Total** | **~$2,036** |

**Conservative upper bound** (accounting for higher Spot prices, more retries, and slower alignment for large samples): **$3,500–$4,500**.

**Note on egress**: Because NCBI SRA data is hosted in the AWS Registry of Open Data in us-east-1, and all compute runs in us-east-1, there are zero data transfer costs for downloading SRA files.

---

## Testing Approach

### Phase 0: Unit Testing (Local / CI)

Before any AWS infrastructure is touched:
- **Container image validation**: Build each Docker image (download, alignment, deseq2); run them locally with a toy SRA accession (e.g., SRR1734025, a small 200 MB human brain sample) to verify the entrypoint scripts execute without error.
- **Script parameter validation**: Test that all Bash parameters are correctly passed and that the DynamoDB update command syntax is valid.
- **Mock Step Functions**: Use AWS Step Functions Local (Docker image) to test the state machine logic without incurring AWS costs.

### Phase 1: Micro-Scale Test (2–5 samples, 1 tissue)

Deploy the full AWS infrastructure (Batch, Step Functions, DynamoDB, S3) in a test AWS account or isolated namespace. Select one tissue (e.g., liver) and run 5 samples:

- **Selection**: Choose 5 SRA accessions of varying size (200 MB, 1 GB, 5 GB, 15 GB, 30 GB) to cover the size range
- **Validation checklist**:
  - [ ] Download job completes; FASTQ uploaded to S3
  - [ ] Alignment job starts from S3 FASTQ; STAR completes
  - [ ] Count file uploaded to S3 with correct format (4-column tab-separated)
  - [ ] Log.final.out uploaded; mapping rate extracted and written to DynamoDB
  - [ ] FASTQ deleted from S3 after alignment (lifecycle or explicit)
  - [ ] DESeq2 job runs on 5 samples; normalized_counts.tsv uploaded
  - [ ] All DynamoDB status fields are correct
  - [ ] CloudWatch logs contain no unexpected errors

Expected cost: < $5.

### Phase 2: Tissue-Scale Test (1 tissue, 50 samples)

Run one full tissue (e.g., lung, which is typically diverse and well-represented in SRA) with 50 samples to validate:
- Parallelism: 50 concurrent download + alignment jobs
- Quality filtering: at least 1 intentional low-quality sample included to verify it is filtered
- DESeq2: normalization of ~40 passing samples
- Cost: < $50
- Duration: < 8 hours

**Intentional failure injection**:
- Include 2 accessions known to be non-human (to validate mapping rate filter)
- Include 1 accession that requires > 4 hours download (to validate timeout handling)
- Manually cancel 1 Batch job mid-run (to validate retry logic)

### Phase 3: Multi-Tissue Test (5 tissues, 20 samples each)

Run 5 tissues concurrently with 20 samples each to validate:
- Cross-tissue parallelism in Step Functions
- DynamoDB performance under concurrent writes
- Batch compute environment auto-scaling from 0 to ~100 instances
- Cost: < $150
- Duration: < 12 hours

After Phase 3 passes, proceed to full-scale execution.

### Phase 4: Full-Scale Execution

Run all 20 tissues with up to 400 samples each. Monitor:
- Daily CloudWatch dashboard review
- DynamoDB scan every 6 hours for stuck samples
- Spot interruption rate (target < 5%)
- Per-tissue progress toward 100 passing samples

**Go/no-go criteria after first 500 samples**:
- Mapping rate distribution (mean > 70%, < 5% of samples below 40%)
- No systematic STAR failures (< 2% STAR crash rate)
- Cost-per-sample within 20% of estimate

### Validation of Outputs

After full run:
- **Count file format**: Each `ReadsPerGene.out.tab` has 4 columns (gene_id, unstranded, strand1, strand2); verify with `awk '{if(NF!=4) print FILENAME}' *.tab`
- **DESeq2 output format**: Check that `normalized_counts.tsv` has correct gene count (expected: ~60,000 rows for Ensembl GRCh38, or filtered to ~20,000 protein-coding genes)
- **Cross-tissue gene consistency**: All 20 tissues' count matrices should share identical gene sets
- **Batch correction check**: PCA of normalized counts should cluster by tissue, not by batch (sequencing date/lab)
- **Known marker genes**: EPCAM should be high in epithelial tissues; CD3D in blood; ACTB should be uniformly expressed across tissues (housekeeping validation)

---

## Implementation Phases

### Phase A: Infrastructure Setup (Week 1)

1. **AWS account setup**: Create dedicated AWS account for the atlas project; configure IAM roles, S3 bucket with lifecycle policies, DynamoDB table with correct schema and provisioned throughput.
2. **Docker images**: Build and push three Docker images (download-convert, star-align, deseq2) to ECR. Base images:
   - `download-convert`: `ubuntu:22.04` + SRA Toolkit 3.0+
   - `star-align`: `ubuntu:22.04` + STAR 2.7.11a
   - `deseq2`: `bioconductor/bioconductor_docker:RELEASE_3_19` + DESeq2 + custom R script
3. **Reference data**: Download GRCh38 primary assembly FASTA + Ensembl 111 GTF from Ensembl FTP; upload to S3.
4. **STAR index build**: Launch r6a.4xlarge spot, build index, upload to S3, create EBS snapshot, enable FSR.
5. **Batch compute environments**: Create Download and Alignment compute environments with appropriate instance type lists and vCPU limits.
6. **Step Functions state machine**: Deploy state machine with correct IAM roles.
7. **DynamoDB**: Load `tissues_list.txt` SRA accessions into DynamoDB (initial status: `queued`).

### Phase B: Testing (Week 2)

Execute Phases 0–3 as described in [Testing Approach](#testing-approach). Fix any issues. Update Docker images as needed.

### Phase C: Full-Scale Execution (Weeks 3–4)

Launch all 20 tissue state machines. Monitor daily. Handle any tissue-level failures by supplementing with additional SRA accessions.

### Phase D: Quality Review & Output Packaging (Week 5)

Review quality reports, generate summary statistics, package final DESeq2 outputs for downstream use.

---

## Key Design Decisions and Rationale

### Why AWS Batch over Nextflow/nf-core?

The task specifies adapting existing SLURM scripts. AWS Batch is the most direct cloud analog to SLURM: it manages a queue of containerized jobs, auto-scales the compute fleet, and handles retry logic. Nextflow (nf-core/rnaseq) is a higher-level abstraction that would require rewriting the pipeline in the Nextflow DSL. For teams familiar with the existing SLURM scripts, AWS Batch preserves the same job-level structure while adding managed scaling, Spot support, and container isolation.

### Why Step Functions over pure SQS?

Step Functions provides a visual workflow graph, built-in retry logic, fan-out/fan-in coordination (Map state), and auditable execution history. For a 20-tissue × 400-sample pipeline with complex dependencies, Step Functions significantly reduces the custom coordination code that would otherwise be needed with SQS alone.

### Why Separate Download and Alignment Compute Environments?

- Memory profiles differ sharply: download needs fast disk I/O, alignment needs 40–55 GB RAM in STAR
- Using separate environments allows independent Spot bidding strategies and instance type pools
- Cost efficiency: avoiding r6a instances (expensive) for download work

### Why Not AWS HealthOmics?

AWS HealthOmics is purpose-built for genomics workflows and provides managed storage for sequence data. However, it adds vendor lock-in, requires reformatting the SRA data into HealthOmics sequence stores (additional cost and time), and the existing SLURM scripts are not easily portable to HealthOmics run workflows. For a batch atlas processing job (run once, predictable workload), the AWS Batch + Step Functions approach is more transparent, controllable, and cheaper.

### Why Not EFS for the STAR Index?

Amazon EFS would allow all workers to share a single mounted index directory without per-instance downloads. However:
- EFS throughput scales with stored data; at 30 GB index size, the baseline throughput is ~1 MB/s (burst credits needed)
- 400 concurrent instances all loading the same 30 GB EFS path simultaneously would saturate EFS throughput even with provisioned throughput (which is expensive: ~$6/MB/s/month)
- EBS snapshots with FSR provide per-instance, locally attached storage that is not shared and therefore scales linearly with instance count
- EBS snapshot approach is faster, cheaper, and more reliable at this scale

---

## Appendix: Environment Variable Reference

| Variable | Description | Example |
|---|---|---|
| `SRR_ID` | SRA accession number | `SRR12345678` |
| `TISSUE` | Tissue name (from tissues_list.txt) | `liver` |
| `S3_BUCKET` | S3 bucket for all pipeline data | `atlas-pipeline-data` |
| `STAR_INDEX_PATH` | Local path to STAR index | `/ebs/star-index/GenomeDir` |
| `SCRATCH_DIR` | Local ephemeral scratch | `/scratch` |
| `DYNAMO_TABLE` | DynamoDB table name | `atlas-sample-state` |
| `MAPPING_RATE_THRESHOLD` | Min unique mapping % | `60` |
| `MIN_PASSING_SAMPLES` | Min samples per tissue for DESeq2 | `80` |

## Appendix: DynamoDB Table Schema

```
Table: atlas-sample-state
Partition key: srr_id (String)
Global Secondary Index: tissue-status-index
  Partition key: tissue (String)
  Sort key: status (String)

Attributes:
  srr_id          String  (PK)
  tissue          String
  status          String  (queued|downloading|downloaded|aligning|aligned|
                           low_mapping_rate|insufficient_reads|
                           failed_download|failed_star|not_found|timed_out)
  mapping_rate    Number
  total_reads     Number
  retry_count     Number
  download_job_id String
  align_job_id    String
  created_at      String (ISO-8601)
  updated_at      String (ISO-8601)
  error_message   String
```

Provisioned throughput for the full run:
- Write capacity: 50 WCU (7,250 items × ~5 writes each / 5 days / 86,400 sec ≈ 0.08 WCU/s; 50 WCU provides ample headroom for bursts)
- Read capacity: 20 RCU

Total DynamoDB cost for the 5-day run: < $5.
