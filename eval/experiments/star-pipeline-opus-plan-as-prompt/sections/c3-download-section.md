# C3 Merged Plan — Download and SRA-to-FASTQ Conversion

## Architecture Decision: Combined Download + Alignment

Merging SRA download and STAR alignment into one container eliminates ~120 TB of intermediate FASTQ storage on S3 and avoids associated S3 PUT/GET transfer costs (~$2,600 savings). FASTQs are processed locally and deleted immediately after alignment. Trade-off: if alignment fails, the download must be re-run (5-10 min), which is acceptable given AWS Batch's automatic retry. [Source: performance]

## Per-Sample Download and Conversion Script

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
```

**Key parameter choices and rationale:**
- `fasterq-dump` replaces `fastq-dump` from original SLURM script for 3-10x speedup. Requires more temporary disk. [Source: critical-review]
- Direct S3 copy from `s3://sra-pub-run-odp` bypasses NCBI rate limiting entirely. Falls back to `prefetch` only if the file is not in the S3 bucket (recently deposited accessions may lag 1-2 days). [Source: critical-review]
- Paired-end validation catches metadata errors (single-end samples incorrectly labeled as paired-end).
- Idempotency check at the start prevents duplicate processing when Batch retries overlap.

**Resource profile per sample:**
- Peak disk: FASTQ files (~200 GB for largest samples) + STAR temp + index (~30 GiB) = ~280 GB peak
- Peak memory: ~35 GiB (32 GiB index + working memory)
- Duration: 15-60 minutes (5 min index copy + 5 min download + 5 min fasterq-dump + 5-30 min STAR + 2 min upload/cleanup)

## Error Handling for Download Failures

| Error | Detection | Response |
|---|---|---|
| **SRA not in S3 bucket** | HTTP 404 from `aws s3 cp` | Fall back to `prefetch --type sra`; if that fails, mark as unavailable |
| **NCBI rate limiting** | HTTP 429 / connection refused from `prefetch` | Circuit breaker: if >20% downloads fail in 10-min window, pause Step Functions Map state for 30 min [Source: reliability] |
| **fasterq-dump produces 1 file** | Count output files != 2 | Flag as single-end, skip (metadata was wrong) |
| **fasterq-dump disk full** | Exit code / ENOSPC | Fail permanently; indicates storage under-provisioning or extreme sample |
| **Spot interruption** | Batch status `FAILED` with reason `Host EC2*` | Automatic retry by Batch on new instance |

## AWS Batch Retry Configuration

```json
{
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
- `Host EC2*` = Spot interruption -> automatic retry on new instance
- Exit code 137 = OOM kill -> retry once (may be transient); if repeated, a secondary job queue with r6i.4xlarge (128 GiB) handles persistent OOM cases [Source: reliability]
- Exit code 0 = success -> do not retry
- Other exit codes = application error -> do not retry (likely data issue, not transient)
- 2-hour timeout: most samples complete in 20-40 min; 30 GB SRA files may approach 90 min total

## Idempotency and Checkpointing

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

## Resource Requirements

| Instance Type | vCPU | RAM | Storage | Pricing |
|---|---|---|---|---|
| r6id.2xlarge (Spot) preferred | 8 | 64 GiB | 474 GiB NVMe (free) | ~$0.15/hr |
| r6i.2xlarge (Spot) fallback | 8 | 64 GiB | 500 GiB EBS gp3 | ~$0.15/hr + EBS |
| r6i.4xlarge (OOM fallback) | 16 | 128 GiB | 500 GiB EBS gp3 | ~$0.30/hr |

## Docker Image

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
```

## Quality Gate 1: Pre-Download Metadata Filtering

Applied before downloading, using NCBI SRA metadata queries:
- Organism: Homo sapiens (taxon ID 9606)
- Platform: Illumina
- Layout: Paired-end
- Library strategy: RNA-Seq
- Library source: TRANSCRIPTOMIC
- File size: 200 MB - 30 GB

~400 samples queried per tissue to account for ~50% attrition from post-alignment quality filters.

**Improvement opportunity:** The 50% rejection rate means half of compute is "wasted" (~$200-500). Better metadata filtering (requiring BioProject accessions known to be bulk RNA-seq, filtering by library strategy) could reduce the false-positive rate and save significant compute. [Source: critical-review]

## Single Points of Failure Analysis [Source: reliability]

| Component | SPOF? | Mitigation |
|---|---|---|
| **NCBI SRA service** | **YES - external dependency** | Circuit breaker pattern; use S3 direct copy (`sra-pub-run-odp`) instead of NCBI API; cache SRA files to S3 if re-runs anticipated |
| AWS Batch | No - managed service | Multiple compute environments across AZs |
| S3 | No - 99.999999999% durability | N/A |
