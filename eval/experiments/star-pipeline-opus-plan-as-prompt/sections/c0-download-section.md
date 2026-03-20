# C0 Baseline Plan — Stage 1: Download and Convert

## Stage 1: Download and Convert

**Per-sample job logic:**

```bash
#!/bin/bash
set -euo pipefail
SRR_ID=$1
SCRATCH=/scratch

# 1. Prefetch SRA file (downloads compressed .sra to local scratch)
prefetch --max-size 35G --output-directory $SCRATCH $SRR_ID

# 2. Convert to paired-end FASTQ
fasterq-dump --split-files --threads 6 --temp $SCRATCH/tmp \
  --outdir $SCRATCH/fastq $SCRATCH/$SRR_ID/$SRR_ID.sra

# 3. Compress FASTQ files
pigz -p 6 $SCRATCH/fastq/${SRR_ID}_1.fastq
pigz -p 6 $SCRATCH/fastq/${SRR_ID}_2.fastq

# 4. Upload to S3
aws s3 cp $SCRATCH/fastq/${SRR_ID}_1.fastq.gz s3://atlas-pipeline-fastq/$SRR_ID/
aws s3 cp $SCRATCH/fastq/${SRR_ID}_2.fastq.gz s3://atlas-pipeline-fastq/$SRR_ID/

# 5. Record success
echo "{\"sample\":\"$SRR_ID\",\"stage\":\"download\",\"status\":\"success\"}" \
  | aws s3 cp - s3://atlas-pipeline-logs/$SRR_ID/download_status.json
```

**Key differences from original SLURM script**: Uses `fasterq-dump` instead of `fastq-dump` (multi-threaded, 5-10x faster). Uses `prefetch` first to ensure reliable download with resume capability. Compresses output FASTQs with `pigz` for efficient S3 transfer.

**EBS sizing**: Stage 1 scratch needs space for the SRA file (up to 30 GB) plus unpacked FASTQs (up to 3-4x the SRA size for large files). 200 GB gp3 provides sufficient headroom.

## Error Handling for Download Failures (Stage 1)

| Failure Mode | Detection | Response |
|---|---|---|
| Network timeout / SRA server error | Non-zero exit code from `prefetch` | AWS Batch auto-retry (up to 3 attempts with exponential backoff) |
| SRA file not found / withdrawn | `prefetch` returns specific error code | Mark sample as `download_failed` in DynamoDB; skip Stage 2 |
| Corrupted download | `fasterq-dump` fails on corrupt .sra file | Retry from scratch (re-prefetch); if still fails after 3 retries, mark as failed |
| Disk space exhaustion | `fasterq-dump` I/O error | Increase EBS volume size in job definition for large samples; retry |

## Resource Requirements

| Instance Type | vCPUs | RAM | Local Storage | Container Image | Estimated Runtime |
|---|---|---|---|---|---|
| c5.2xlarge (8 vCPU, 16 GB) | 6 | 12 GB | 200 GB EBS gp3 | Custom (SRA Toolkit 3.0+) | 15-60 min/sample |

## Docker Image

**sra-tools image**: Ubuntu base + SRA Toolkit 3.0+ (`prefetch`, `fasterq-dump`), AWS CLI
