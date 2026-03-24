# Plan

## AWS-Based RNA-seq Pipeline for Human Transcriptomics Atlas — Security-Focused Implementation Plan

### 1. Architecture Overview

The pipeline processes ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three sequential stages: (1) SRA download and FASTQ conversion, (2) STAR alignment with gene counting, and (3) DESeq2 normalization. The cloud-native architecture uses EC2 Spot instances in an AutoScaling Group, SQS for job distribution, an NFS server for STAR index distribution, DynamoDB for metadata tracking, S3 for results, and CloudWatch for monitoring. Infrastructure is deployed via Terraform in us-east-1 (co-located with NCBI SRA data).

```
NCBI SRA (S3, us-east-1)
       |
       | prefetch (HTTPS)
       v
  SQS Queue ──> EC2 Spot Workers (r7a.2xlarge x 50, AutoScaling Group)
                  |  - Mount NFS for STAR index (29.5 GiB)
                  |  - 550 GB GP3 EBS per worker
                  |  - prefetch -> fasterq-dump -> STAR -> upload
                  |
                  ├──> S3 Results Bucket (GeneCounts TSV, BAM, logs)
                  ├──> DynamoDB (processing metadata, status tracking)
                  └──> CloudWatch (metrics, logs, alarms)

NFS Server (c6in.xlarge) ──> Hosts pre-computed STAR index (Release 111)

DESeq2 Normalization (single R instance, post-alignment batch job)
       |
       v
  S3: Normalized expression matrices per tissue type (TSV)
```

---

### 2. Pipeline Orchestration

#### 2.1 Job Queue and Distribution

- **SQS Standard Queue**: A metadata query system pre-populates an SQS queue with SRA IDs (one message per sample). Each message contains the SRA accession ID, tissue type label, and expected compressed file size.
- **Visibility timeout**: Set to 120 minutes (generous upper bound for the largest 30 GB files). If a worker fails to delete the message (i.e., crashes), the message becomes visible again and another worker picks it up.
- **Dead-letter queue (DLQ)**: After 3 failed receive attempts, messages move to a DLQ for manual inspection.

#### 2.2 Worker Lifecycle

Each EC2 Spot worker follows this sequence on boot (via user-data script in the launch template):

1. **Initialize**: Mount NFS share, load STAR index into shared memory (`--genomeLoad LoadAndKeep`), configure SRA Toolkit.
2. **Poll loop**: Long-poll SQS for next SRA ID.
3. **Process**: Run the three-stage pipeline (download → align → upload results).
4. **Report**: Write metadata to DynamoDB (status, mapping rate, timing, errors).
5. **Cleanup**: Delete intermediate files from EBS, delete SQS message on success.
6. **Repeat**: Return to step 2 until queue is empty.
7. **Self-terminate**: When no messages are received for 5 minutes, the instance signals the ASG and terminates.

#### 2.3 Stage Dependencies

Within each sample, the three stages are strictly sequential:
- `prefetch $SRA_ID` → produces `.sra` file on local EBS
- `fasterq-dump --split-files $SRA_ID` → produces `_1.fastq` and `_2.fastq` (paired-end); delete `.sra` file immediately after
- `STAR --genomeDir /mnt/nfs/index --readFilesIn *_1.fastq *_2.fastq --quantMode GeneCounts --runThreadN 8 --outSAMtype BAM SortedByCoordinate --outFileNamePrefix STAR_${SRA_ID}` → produces `ReadsPerGene.out.tab` and sorted BAM
- Upload `ReadsPerGene.out.tab` and `Log.final.out` to S3; delete FASTQ and BAM from local EBS

DESeq2 normalization runs as a separate batch job after all alignment jobs for a tissue type complete.

#### 2.4 Parallelism Model

- **Inter-sample parallelism**: 50 concurrent EC2 workers, each processing one sample at a time. The ASG scales based on SQS `ApproximateNumberOfMessagesVisible`.
- **Intra-sample parallelism**: STAR uses `--runThreadN 8` threads (optimal for r7a.2xlarge's 8 physical cores, avoiding SMT efficiency loss observed in benchmarks).
- **No cross-sample dependencies** during alignment; DESeq2 requires all samples per tissue.

---

### 3. Resource Management

#### 3.1 Compute — EC2 Instance Sizing

| Component | Specification | Rationale |
|---|---|---|
| Instance type | r7a.2xlarge | 8 vCPU (8 physical cores, no SMT), 64 GiB RAM, AMD EPYC 9R14. Benchmarked as fastest and cheapest for STAR alignment ($3.33 for 50 files vs $4.05 for r6a/r6i/r7i). |
| Fleet size | 50 Spot instances | Validated in large-scale experiment: 1,102.5 node-hours for 7,216 files (~22 hours wall-clock). |
| Spot pricing | ~$0.18–0.24/hr (~60% discount) | r7a.2xlarge shows low interruption rates; 138 interruptions across 7,216 files (2.9% of total runtime wasted). |
| AMI | Custom AMI with SRA Toolkit 3.0+, STAR 2.7.10b, R with DESeq2 pre-installed | Eliminates per-boot software installation overhead. |

#### 3.2 Storage

| Storage | Size | Type | Purpose |
|---|---|---|---|
| Worker EBS | 550 GiB per instance | GP3 (500 MiB/s, 3000 IOPS) | Local scratch for SRA, FASTQ, BAM intermediates. Sized for worst case: 30 GB SRA × 17x expansion = 510 GB FASTQ + BAM sorting overhead. |
| NFS server EBS | 50 GiB | GP3 | Hosts 29.5 GiB STAR genome index (Release 111). |
| S3 results bucket | ~500 GiB estimated | S3 Standard | GeneCounts TSV files (~few KB each), alignment logs, and final normalized matrices. |

#### 3.3 NFS Server for STAR Index

- **Instance**: c6in.xlarge (4 vCPU, 8 GiB RAM, up to 30 Gbps network) — sufficient bandwidth to serve the 29.5 GiB index to 50 workers simultaneously in ~14 minutes.
- Workers mount the NFS share read-only and STAR loads the index directly from NFS into local RAM (`--genomeLoad LoadAndKeep`).
- Cross-AZ data transfer cost: ~$0.30 per worker initialization ($0.01/GB × 29.5 GiB).
- **Alternative considered**: EFS (managed, no server maintenance) — viable but higher per-GB cost. S3 Express One Zone could reduce cross-AZ costs in future.

---

### 4. Data Encryption and Protection

#### 4.1 Encryption in Transit

| Data path | Encryption mechanism | Details |
|---|---|---|
| SRA download (NCBI → EC2) | HTTPS/TLS 1.2+ | SRA Toolkit's `prefetch` downloads from NCBI's S3 buckets via HTTPS by default. Enforce with `vdb-config --set /repository/remote/main/CGI/resolver-cgi=https://...`. |
| EC2 worker → S3 results | HTTPS/TLS 1.2+ | AWS SDK and CLI use HTTPS endpoints by default. Enforce with S3 bucket policy: `"Condition": {"Bool": {"aws:SecureTransport": "false"}} → Deny`. |
| EC2 worker → DynamoDB | HTTPS/TLS 1.2+ | DynamoDB API calls are always over HTTPS. |
| EC2 worker → NFS (STAR index) | NFS over VPC (unencrypted by default) | The NFS traffic stays within the VPC. For defense-in-depth, use `stunnel` or migrate to EFS with encryption in transit enabled (`-o tls` mount option). Since the STAR index is derived from a publicly available reference genome (Ensembl), the confidentiality risk is low. |
| EC2 worker → SQS | HTTPS/TLS 1.2+ | SQS API calls use HTTPS. |

#### 4.2 Encryption at Rest

| Storage | Encryption mechanism | Details |
|---|---|---|
| Worker EBS volumes (550 GiB) | AES-256 via AWS-managed keys (aws/ebs) | Enable `"Encrypted": true` in the launch template's block device mapping. All FASTQ, BAM, and intermediate genomic data written to EBS is encrypted transparently. No performance penalty on modern instances (hardware-accelerated). |
| S3 results bucket | SSE-S3 (AES-256) or SSE-KMS | Enable default encryption on the bucket: `"ServerSideEncryptionConfiguration"` with `"SSEAlgorithm": "aws:kms"` using a dedicated KMS key for audit trail. Enforce with bucket policy denying `PutObject` without encryption headers. |
| DynamoDB table | AWS-owned keys (default) or customer-managed KMS key | DynamoDB encrypts all data at rest by default. Upgrade to customer-managed KMS key for full audit trail of key usage in CloudTrail. |
| NFS server EBS | AES-256 via AWS-managed keys | Encrypted EBS on the NFS server instance. Though the index is public data, encryption provides defense-in-depth. |
| SQS queue messages | SSE-SQS or SSE-KMS | Enable server-side encryption on the SQS queue. Messages contain only SRA IDs (not genomic data), but encryption prevents metadata leakage. |

#### 4.3 Spot Instance Termination and Residual Data on EBS

When a Spot instance is reclaimed (2-minute warning via instance metadata endpoint):

1. **Interruption handler script** (running as a systemd service polling the metadata endpoint every 5 seconds):
   - Immediately stops the current pipeline step (kills STAR/fasterq-dump process).
   - Does NOT delete the SQS message — the visibility timeout will expire and another worker will reprocess the file.
   - Writes a `TERMINATED` status to DynamoDB for the current SRA ID.
   - **Attempts to wipe intermediate FASTQ/BAM files** from the EBS volume using `shred -u` or at minimum `rm -f` (time-permitting within the 2-minute window).

2. **EBS volume fate after termination**:
   - The launch template must set `"DeleteOnTermination": true` for the root and data EBS volumes. This ensures the EBS volume is deleted when the instance terminates, preventing orphaned volumes with unencrypted data.
   - Even if `DeleteOnTermination` is set, AWS does not guarantee immediate physical erasure of the underlying storage blocks. **This is why EBS encryption is critical**: with encrypted EBS, even if blocks linger, they are AES-256 encrypted and the key is managed by KMS. Without the key, residual data is cryptographically inaccessible.
   - **Monitoring**: A Lambda function triggered by ASG lifecycle hooks or CloudWatch EC2 termination events scans for any orphaned EBS volumes (state = `available`, tagged with the pipeline project tag) and deletes them. Run this sweep daily as a safety net.

3. **Quantified risk**: The large-scale experiment observed 138 Spot interruptions across 7,216 files. With encrypted EBS and `DeleteOnTermination`, the residual data risk is mitigated. Without encryption, up to 138 volumes could theoretically retain unencrypted FASTQ data on detached storage — this is unacceptable and is why EBS encryption is mandatory.

---

### 5. IAM and Access Control

#### 5.1 IAM Role Architecture (Principle of Least Privilege)

```
                        ┌─────────────────────────┐
                        │  Pipeline Admin Role     │
                        │  (human operator only)   │
                        │  - Full Terraform access  │
                        │  - ASG management         │
                        │  - KMS key admin          │
                        └─────────────────────────┘

  ┌──────────────────┐   ┌──────────────────┐   ┌──────────────────┐
  │ EC2 Worker Role   │   │ NFS Server Role   │   │ Lambda Cleanup   │
  │ (instance profile)│   │ (instance profile)│   │ Role             │
  └──────────────────┘   └──────────────────┘   └──────────────────┘
```

#### 5.2 EC2 Worker Instance Profile — `PipelineWorkerRole`

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "SQSConsumeMessages",
      "Effect": "Allow",
      "Action": [
        "sqs:ReceiveMessage",
        "sqs:DeleteMessage",
        "sqs:GetQueueAttributes",
        "sqs:ChangeMessageVisibility"
      ],
      "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:transcriptomics-pipeline-queue"
    },
    {
      "Sid": "S3UploadResults",
      "Effect": "Allow",
      "Action": [
        "s3:PutObject",
        "s3:PutObjectTagging"
      ],
      "Resource": "arn:aws:s3:::transcriptomics-results-ACCOUNT/*"
    },
    {
      "Sid": "S3DenyRead",
      "Effect": "Deny",
      "Action": [
        "s3:GetObject",
        "s3:ListBucket"
      ],
      "Resource": "*",
      "Condition": {
        "StringNotEquals": {
          "s3:prefix": [""]
        }
      }
    },
    {
      "Sid": "DynamoDBWriteMetadata",
      "Effect": "Allow",
      "Action": [
        "dynamodb:PutItem",
        "dynamodb:UpdateItem",
        "dynamodb:GetItem"
      ],
      "Resource": "arn:aws:dynamodb:us-east-1:ACCOUNT:table/transcriptomics-metadata"
    },
    {
      "Sid": "CloudWatchPublishMetrics",
      "Effect": "Allow",
      "Action": [
        "cloudwatch:PutMetricData",
        "logs:CreateLogStream",
        "logs:PutLogEvents"
      ],
      "Resource": "*",
      "Condition": {
        "StringEquals": {
          "cloudwatch:namespace": "TranscriptomicsPipeline"
        }
      }
    },
    {
      "Sid": "KMSDecryptForEBS",
      "Effect": "Allow",
      "Action": [
        "kms:Decrypt",
        "kms:GenerateDataKey"
      ],
      "Resource": "arn:aws:kms:us-east-1:ACCOUNT:key/EBS-KEY-ID"
    }
  ]
}
```

**Key design decisions**:
- Workers **cannot read from the S3 results bucket** — they can only upload (write). This prevents a compromised worker from exfiltrating other samples' results.
- Workers **cannot send messages to SQS** — they can only receive and delete. This prevents queue poisoning.
- Workers **cannot scan/query DynamoDB** — only `PutItem`, `UpdateItem`, and `GetItem` on specific items. This limits metadata exposure.
- Workers **have no access to SRA files on S3 via IAM** — SRA files are in NCBI-owned public S3 buckets; `prefetch` accesses them via HTTPS without needing AWS credentials.
- **No broad `s3:*` or `dynamodb:*` permissions**. Each action is explicitly listed.

#### 5.3 NFS Server Role — `PipelineNFSRole`

- Minimal permissions: only CloudWatch log publishing and EBS access for its own volume.
- No S3, SQS, or DynamoDB permissions.
- Security group: allows NFS (TCP/UDP 2049) only from the worker security group. Denies all other inbound traffic except SSH from a bastion host CIDR.

#### 5.4 Network-Level Access Control for STAR Index on NFS

```
# NFS server /etc/exports
/mnt/star-index  10.0.0.0/16(ro,sync,no_subtree_check,root_squash)
```

- **Read-only export** (`ro`): Workers cannot modify the index.
- **VPC-restricted**: The NFS security group allows inbound port 2049 only from the EC2 worker security group ID. No public internet access.
- **`root_squash`**: Prevents root on worker instances from having root access to the NFS share.
- **The STAR index contains only publicly available Ensembl reference genome data** (Release 111, GRCh38). Unauthorized read access to reference genome data is a low-severity risk since the same data is freely downloadable from Ensembl FTP. Nevertheless, network-level controls prevent any unauthenticated access.

#### 5.5 VPC and Network Security

- **Private subnets**: All EC2 workers and the NFS server run in private subnets with no public IP addresses.
- **NAT Gateway**: Workers access NCBI SRA (via `prefetch`) and AWS API endpoints through a NAT Gateway.
- **VPC Endpoints** (Gateway type): For S3 and DynamoDB — traffic stays within the AWS network, avoiding NAT Gateway data processing charges and reducing attack surface.
- **VPC Endpoint** (Interface type): For SQS, CloudWatch Logs, KMS — private connectivity without traversing the public internet.
- **Security groups**: Stateful firewalls with minimal ingress rules. Workers allow no inbound connections. NFS server allows TCP 2049 from worker SG only.

---

### 6. Regulatory and Ethical Considerations

#### 6.1 HIPAA Applicability

- **SRA data is publicly available and de-identified**: The NCBI SRA open-access tier contains data that has been consented for public sharing. It is not Protected Health Information (PHI) under HIPAA, as it has been stripped of the 18 HIPAA identifiers before submission to SRA.
- **However**: Some SRA submissions may have associated metadata (e.g., disease state, age, sex) in the BioSample database. While this metadata alone does not constitute PHI (no direct identifiers), the combination of tissue type + disease state + sequencing data could theoretically re-identify individuals in rare-disease cohorts.
- **Mitigation**: The pipeline processes data in aggregate to build expression atlases, not to analyze individual patients. Individual-level BAM files are treated as intermediate data and deleted after gene counting. Only aggregated GeneCounts matrices are retained.

#### 6.2 IRB Considerations

- **No IRB approval is typically required** for secondary analysis of publicly available, de-identified SRA data. The data was already consented for public sharing by the original submitters under their own IRB protocols.
- **Institutional policy check**: Before starting the pipeline, verify with your institution's IRB or research compliance office that secondary analysis of public SRA data does not require an exemption determination. Some institutions require a "not human subjects research" determination even for public data.
- **dbGaP controlled-access data**: This pipeline targets only open-access SRA data. If any SRA IDs are from dbGaP controlled-access datasets (identifiable via accession prefix `SRR` linked to a `phs` study with controlled access), they must be excluded unless a Data Access Request has been approved. The metadata query system should filter these out automatically.

#### 6.3 Data Retention and Minimization

- Intermediate FASTQ and BAM files are deleted from worker EBS immediately after gene counts are extracted and uploaded to S3.
- Only GeneCounts matrices (aggregated, non-identifiable) and alignment quality logs are retained long-term in S3.
- S3 lifecycle policies automatically transition results to S3 Glacier after 90 days and delete after 1 year (configurable).
- DynamoDB metadata records contain only SRA IDs, processing status, and quality metrics — no genomic sequences.

---

### 7. Secrets Management and Credential Hygiene

#### 7.1 AWS Credentials

- **No long-lived access keys**: EC2 workers use instance profiles (IAM roles) that provide temporary credentials via the EC2 Instance Metadata Service (IMDS). Credentials are automatically rotated by AWS (typically every 6 hours).
- **IMDSv2 enforced**: The launch template sets `HttpTokens: required` to enforce IMDSv2, preventing SSRF-based credential theft via the metadata endpoint. This is critical because worker instances run third-party software (SRA Toolkit, STAR) that could have vulnerabilities.
- **No credentials in AMI**: The custom AMI does not bake in any AWS access keys, SRA tokens, or other secrets. All credentials come from the instance profile at runtime.

#### 7.2 SRA Toolkit Configuration

- SRA Toolkit's `prefetch` accesses public SRA data without authentication. No NCBI API tokens are required for open-access data.
- If NCBI API keys are used (to increase rate limits), store them in AWS Secrets Manager and retrieve them at instance boot via the worker's IAM role (add `secretsmanager:GetSecretValue` for the specific secret ARN).
- The SRA Toolkit cache directory (`~/.ncbi/`) is on the encrypted EBS volume.

#### 7.3 Secret Rotation

| Secret type | Rotation mechanism | Frequency |
|---|---|---|
| EC2 instance profile credentials | Automatic (AWS STS) | ~6 hours |
| KMS keys (EBS, S3, DynamoDB) | Automatic annual rotation (AWS-managed) or custom rotation policy | Annual |
| NCBI API key (if used) | AWS Secrets Manager automatic rotation via Lambda | 90 days |
| SSH keys for NFS server | AWS Systems Manager Session Manager (no SSH keys needed) | N/A |

---

### 8. Audit Trail and Monitoring

#### 8.1 CloudTrail — API-Level Audit

- **Enable CloudTrail** in the pipeline's AWS account with:
  - Management events: All read/write API calls (EC2, S3, SQS, DynamoDB, KMS, IAM).
  - Data events: S3 `PutObject` on the results bucket (logs every file upload by workers).
  - Data events: DynamoDB `PutItem`/`UpdateItem` on the metadata table.
- CloudTrail logs are delivered to a separate S3 bucket with:
  - SSE-KMS encryption.
  - S3 Object Lock (WORM) to prevent log tampering.
  - Access restricted to the security/audit IAM role only.
- **CloudTrail Lake**: Enable for SQL-based querying of audit events (e.g., "show all S3 PutObject calls by worker instances between timestamps X and Y").

#### 8.2 CloudWatch — Operational Monitoring

| Metric/alarm | Source | Threshold | Action |
|---|---|---|---|
| SQS `ApproximateNumberOfMessagesVisible` | SQS | Drives ASG scaling (target tracking) | Scale out/in workers |
| SQS `ApproximateAgeOfOldestMessage` | SQS | > 2 hours | SNS alert (stuck messages) |
| DLQ `ApproximateNumberOfMessagesVisible` | SQS DLQ | > 0 | SNS alert (failed samples) |
| EC2 CPU utilization (avg across ASG) | CloudWatch | < 20% for 10 min | Scale in / investigate idle workers |
| Custom: `SamplesProcessed` | Worker → CloudWatch | Tracks throughput | Dashboard visualization |
| Custom: `MappingRate` per sample | Worker → CloudWatch | < 30% triggers early stopping | Logged for quality analysis |
| Custom: `SpotInterruptions` | Worker → CloudWatch | Count | Dashboard, cost impact analysis |
| EBS volume count (state=available, project tag) | Lambda (scheduled) | > 0 | Auto-delete orphaned volumes |

#### 8.3 CloudWatch Logs

- Workers stream processing logs to CloudWatch Logs (`/pipeline/workers` log group) including:
  - SRA download duration and status
  - FASTQ conversion duration
  - STAR alignment `Log.final.out` (mapping rate, number of reads, multi-mapped %)
  - Upload confirmation
  - Error stack traces
- Log retention: 30 days (sufficient for debugging; long-term records are in DynamoDB and S3).
- **Log Insights queries** for operational analysis:
  ```
  fields @timestamp, sra_id, mapping_rate, status
  | filter status = "FAILED"
  | sort @timestamp desc
  ```

---

### 9. Error Handling and Quality Filtering

#### 9.1 Download Failures

- **`prefetch` failures** (network timeout, SRA server error, corrupted file): Retry up to 3 times with exponential backoff (built into SRA Toolkit with `--max-retries`). If all retries fail, write `DOWNLOAD_FAILED` to DynamoDB, do not delete SQS message (let it route to DLQ after 3 receives).
- **Disk space check**: Before `fasterq-dump`, verify available EBS space is at least 8× the SRA file size. If insufficient, skip and log.

#### 9.2 Alignment Failures

- **STAR crashes** (OOM during BAM sorting for very large files — observed in 1% of samples): Log the error, write `STAR_OOM` to DynamoDB. These files can be retried on a larger instance type (e.g., r7a.4xlarge with 128 GiB RAM) in a follow-up run.
- **Early stopping** (mapping rate < 30% after processing 10% of reads): STAR writes intermediate mapping rates to `Log.progress.out`. A monitoring script checks this file every 30 seconds. If the mapping rate is below 30% after 10% of spots are processed, kill STAR, log `EARLY_STOPPED` with the mapping rate, clean up, and move to the next sample. This saves ~23% of total STAR execution time based on validated benchmarks.
- **Non-human data** (false positives from SRA metadata query): These naturally produce very low mapping rates and are caught by early stopping. Additionally, post-alignment filtering removes any sample with final mapping rate < 30%.

#### 9.3 Quality Filtering

| Filter | Stage | Threshold | Action |
|---|---|---|---|
| Mapping rate | During STAR (early stopping) | < 30% at 10% of reads | Kill alignment, mark `EARLY_STOPPED` |
| Final mapping rate | Post-STAR | < 30% | Exclude from DESeq2 input |
| Uniquely mapped reads | Post-STAR | < 1 million | Exclude (insufficient coverage) |
| Multi-mapping rate | Post-STAR | > 60% | Flag for review (possible contamination) |
| Per-tissue sample count | Pre-DESeq2 | < 100 passing samples | Alert; may need to query more SRA IDs |

#### 9.4 Spot Interruption Recovery

- On interruption, the SQS message is NOT deleted → it reappears after the visibility timeout → another worker picks it up and reprocesses from scratch.
- DynamoDB records the interruption event for cost analysis.
- The ASG automatically launches a replacement instance.
- Observed impact: 138 interruptions across 7,216 files = 2.9% of total runtime wasted. Acceptable given the 50–60% Spot discount.

---

### 10. Data Flow and Storage Lifecycle

#### 10.1 Per-Sample Data Flow

```
Step 1: prefetch
  Input:  SRA ID from SQS
  Output: /data/$SRA_ID/$SRA_ID.sra on local EBS (200 MB – 30 GB)

Step 2: fasterq-dump
  Input:  /data/$SRA_ID/$SRA_ID.sra
  Output: /data/$SRA_ID/${SRA_ID}_1.fastq, ${SRA_ID}_2.fastq (7.5x avg expansion)
  Cleanup: Delete .sra file immediately

Step 3: STAR alignment
  Input:  /data/$SRA_ID/${SRA_ID}_1.fastq, ${SRA_ID}_2.fastq
          /mnt/nfs/star-index/ (loaded into RAM)
  Output: /data/$SRA_ID/STAR_${SRA_ID}ReadsPerGene.out.tab
          /data/$SRA_ID/STAR_${SRA_ID}Aligned.sortedByCoord.out.bam
          /data/$SRA_ID/STAR_${SRA_ID}Log.final.out
  Cleanup: Delete FASTQ files after STAR completes

Step 4: Upload & cleanup
  Upload: GeneCounts .tab → s3://results-bucket/genecounts/$TISSUE/$SRA_ID/
          Log.final.out → s3://results-bucket/logs/$TISSUE/$SRA_ID/
  Cleanup: Delete ALL files in /data/$SRA_ID/ (BAM, counts, logs)
```

#### 10.2 Intermediate File Size Budget (per sample, worst case)

| Stage | Files present on EBS | Max size |
|---|---|---|
| After prefetch | .sra | 30 GB |
| After fasterq-dump | .sra + 2x .fastq | 30 + 510 = 540 GB |
| After SRA deletion | 2x .fastq | 510 GB |
| During STAR | 2x .fastq + BAM (sorting temp) | 510 + ~30 GB = 540 GB |
| After STAR | BAM + GeneCounts + logs | ~30 GB + few KB |
| After cleanup | Empty | 0 |

The 550 GiB EBS volume accommodates the worst case with margin.

#### 10.3 S3 Lifecycle Policy

```json
{
  "Rules": [
    {
      "ID": "TransitionToGlacier",
      "Status": "Enabled",
      "Filter": {"Prefix": "genecounts/"},
      "Transitions": [{"Days": 90, "StorageClass": "GLACIER"}]
    },
    {
      "ID": "DeleteOldLogs",
      "Status": "Enabled",
      "Filter": {"Prefix": "logs/"},
      "Expiration": {"Days": 365}
    }
  ]
}
```

---

### 11. STAR Index Distribution

#### 11.1 Index Generation (One-Time)

- Run on a dedicated r7a.2xlarge instance:
  ```bash
  STAR --runMode genomeGenerate \
       --runThreadN 8 \
       --genomeDir /mnt/star-index \
       --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
       --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
       --limitGenomeGenerateRAM 60000000000
  ```
- **Ensembl Release 111** (not 108): Index is 29.5 GiB (vs 85 GiB for Release 108) and produces 12x faster alignments with < 1% difference in mapping rates.
- Upload the generated index to S3 as a backup: `s3://results-bucket/reference/star-index-r111/`.

#### 11.2 NFS Distribution to Workers

- NFS server (c6in.xlarge) hosts the index on an encrypted GP3 EBS volume.
- Workers mount at boot: `mount -t nfs4 -o ro,hard,nointr NFS_IP:/mnt/star-index /mnt/nfs/star-index`
- STAR loads the index into shared memory on the first alignment: `--genomeLoad LoadAndKeep`.
- Subsequent alignments on the same worker reuse the loaded index (no re-read from NFS).
- Index load time: ~5–10 minutes per worker (validated benchmark: 8.3 minutes for 50 workers simultaneously from a single c6in.xlarge).

---

### 12. DESeq2 Normalization

After all alignment jobs for a given tissue type complete (tracked via DynamoDB query: all SRA IDs for tissue X have status `COMPLETED` or `FILTERED`):

1. Launch a single r7a.2xlarge instance (or use an existing worker).
2. Download all `ReadsPerGene.out.tab` files for the tissue from S3.
3. Run the R script:
   ```r
   library(DESeq2)
   # Read all GeneCounts files into a count matrix
   # Column 2 of ReadsPerGene.out.tab = unstranded counts
   count_matrix <- ... # assemble from all files
   sample_info <- data.frame(tissue = rep(TISSUE, ncol(count_matrix)))
   dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                                  colData = sample_info,
                                  design = ~ 1)
   dds <- estimateSizeFactors(dds)
   normalized_counts <- counts(dds, normalized = TRUE)
   write.table(normalized_counts,
               file = paste0(TISSUE, "_normalized_counts.tsv"),
               sep = "\t", quote = FALSE, col.names = NA)
   ```
4. Upload the normalized matrix to `s3://results-bucket/atlas/$TISSUE/normalized_counts.tsv`.

---

### 13. Cost Estimation

#### 13.1 Compute Costs

| Component | Calculation | Cost |
|---|---|---|
| EC2 Spot workers | 50 × r7a.2xlarge × ~22 hours × $0.24/hr (Spot) | ~$264 |
| NFS server | 1 × c6in.xlarge × 24 hours × $0.222/hr (On-Demand) | ~$5 |
| DESeq2 instances | 20 tissues × 1 hour × $0.6086/hr | ~$12 |
| **Compute subtotal** | | **~$281** |

#### 13.2 Storage Costs

| Component | Calculation | Cost |
|---|---|---|
| EBS volumes (workers) | 50 × 550 GiB × ~$0.08/GiB-month × (1 day / 30 days) | ~$73 |
| EBS volume (NFS) | 50 GiB × $0.08/GiB-month × (1 day / 30 days) | ~$0.13 |
| S3 results (long-term) | ~500 GiB × $0.023/GiB-month | ~$12/month |
| **Storage subtotal** | | **~$85** |

#### 13.3 Data Transfer and Other

| Component | Calculation | Cost |
|---|---|---|
| Cross-AZ NFS transfer | 50 workers × 29.5 GiB × $0.01/GB | ~$15 |
| NAT Gateway (SRA downloads) | 17 TB × $0.045/GB | ~$765 |
| DynamoDB (on-demand) | ~7,250 writes + reads | < $1 |
| SQS | ~7,250 messages | < $1 |
| **Other subtotal** | | **~$781** |

#### 13.4 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute | ~$281 |
| Storage | ~$85 |
| Data transfer | ~$781 |
| **Total** | **~$1,147** |

**Cost optimization note**: The large-scale experiment reported ~$477 total cost. The difference is primarily the NAT Gateway data transfer cost for SRA downloads (~$765). To reduce this:
- Use a **VPC endpoint for S3** (Gateway type, free) — but this only helps if NCBI SRA files are accessed via S3 protocol, not HTTPS. SRA Toolkit's `prefetch` can be configured to use the S3 protocol (`--type s3`), which would route through the free S3 VPC endpoint and eliminate the NAT Gateway cost, bringing the total closer to **~$400**.
- Alternatively, run workers in a **public subnet with public IPs** (no NAT Gateway) — this avoids the $0.045/GB NAT charge. Outbound data is free for S3 within the same region via VPC endpoint.

#### 13.5 Cost Per Sample

- With NAT Gateway optimization: ~$400 / 7,250 = **~$0.055 per sample**
- Without optimization: ~$1,147 / 7,250 = **~$0.158 per sample**

---

### 14. Testing Approach

#### 14.1 Phase 1 — Unit Validation (1–5 samples, single instance)

- Launch a single r7a.2xlarge On-Demand instance.
- Manually run the full pipeline on 5 known-good SRA IDs (one per tissue type) with expected mapping rates > 60%.
- Verify:
  - `prefetch` and `fasterq-dump` produce expected FASTQ files (correct read count, paired-end).
  - STAR produces `ReadsPerGene.out.tab` with non-zero gene counts.
  - EBS encryption is active (`lsblk -o NAME,SIZE,TYPE,MOUNTPOINT` + `aws ec2 describe-volumes`).
  - Mapping rates match published values for these SRA IDs (if available).
  - Early stopping triggers correctly on a known-bad SRA ID (e.g., single-cell data).
  - S3 uploads succeed with server-side encryption.
  - DynamoDB records are written correctly.

#### 14.2 Phase 2 — Integration Test (50 samples, 5 workers)

- Deploy the full infrastructure via Terraform with ASG size = 5.
- Enqueue 50 SRA IDs (mixed sizes, mixed tissues, include 5 known-bad IDs).
- Verify:
  - SQS message flow (receive, process, delete, DLQ routing for failures).
  - Spot interruption handling (simulate by terminating an instance mid-alignment).
  - NFS index distribution to 5 workers simultaneously.
  - Concurrent processing without race conditions.
  - CloudWatch metrics and alarms fire correctly.
  - DynamoDB records show correct status for all 50 samples.
  - DESeq2 normalization runs on the completed tissue's gene counts.
  - IAM permissions are sufficient (no `AccessDenied` errors) and minimal (test that workers cannot read from S3 results bucket).

#### 14.3 Phase 3 — Scale Test (1,000 samples, 20 workers)

- Validate with ~1,000 SRA IDs across all 20 tissues.
- Verify ASG scaling behavior (scales out as queue fills, scales in as queue drains).
- Measure actual per-sample cost and compare against estimates.
- Verify early stopping saves ~19–23% of alignment time.
- Confirm no orphaned EBS volumes after all workers terminate.
- Run the full DESeq2 normalization for tissues with sufficient passing samples.

#### 14.4 Phase 4 — Full Production Run (7,250 samples, 50 workers)

- Deploy at full scale.
- Monitor via CloudWatch dashboard throughout the ~22-hour run.
- Expected outcome: ~100–200 passing samples per tissue type, normalized expression matrices for all 20 tissues.

---

### 15. Infrastructure as Code (Terraform)

Key Terraform resources:

```hcl
# Launch template with encrypted EBS and IMDSv2
resource "aws_launch_template" "worker" {
  image_id      = var.worker_ami_id
  instance_type = "r7a.2xlarge"

  metadata_options {
    http_tokens   = "required"  # IMDSv2 enforced
    http_endpoint = "enabled"
  }

  block_device_mappings {
    device_name = "/dev/sda1"
    ebs {
      volume_size           = 550
      volume_type           = "gp3"
      throughput            = 500
      iops                  = 3000
      encrypted             = true
      kms_key_id            = aws_kms_key.ebs.arn
      delete_on_termination = true
    }
  }

  iam_instance_profile {
    arn = aws_iam_instance_profile.worker.arn
  }

  vpc_security_group_ids = [aws_security_group.worker.id]
  user_data              = base64encode(file("worker-init.sh"))
}

# AutoScaling Group with Spot instances
resource "aws_autoscaling_group" "workers" {
  desired_capacity    = 50
  max_size            = 60
  min_size            = 0
  vpc_zone_identifier = var.private_subnet_ids

  mixed_instances_policy {
    instances_distribution {
      spot_allocation_strategy = "capacity-optimized"
      on_demand_percentage     = 0
    }
    launch_template {
      launch_template_specification {
        launch_template_id = aws_launch_template.worker.id
        version            = "$Latest"
      }
    }
  }
}

# SQS queue with encryption and DLQ
resource "aws_sqs_queue" "pipeline" {
  name                       = "transcriptomics-pipeline-queue"
  visibility_timeout_seconds = 7200
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dlq.arn
    maxReceiveCount     = 3
  })
}

# S3 bucket with encryption and secure transport policy
resource "aws_s3_bucket_server_side_encryption_configuration" "results" {
  bucket = aws_s3_bucket.results.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.s3.arn
    }
  }
}
```

---

### 16. Summary of Security Controls

| Threat | Control | Implementation |
|---|---|---|
| Genomic data intercepted in transit | TLS 1.2+ everywhere | HTTPS for SRA download, S3, DynamoDB, SQS; VPC endpoints for AWS services |
| Genomic data exposed at rest on EBS | AES-256 EBS encryption | Launch template `encrypted = true` with KMS key |
| Orphaned EBS volumes after Spot termination | `DeleteOnTermination` + Lambda sweep | Launch template setting + scheduled Lambda audit |
| Residual data on detached EBS blocks | Encrypted EBS (cryptographic erasure) | KMS-managed keys; without key, residual blocks are unreadable |
| Over-privileged workers | Least-privilege IAM | Workers: SQS receive/delete, S3 PutObject only, DynamoDB PutItem/GetItem only |
| Worker accessing other workers' data | No cross-worker data paths | Each worker uses only its own local EBS; no shared writable storage |
| SSRF credential theft via IMDS | IMDSv2 enforced | `HttpTokens: required` in launch template |
| Unauthorized NFS index access | Security group + NFS exports | Port 2049 restricted to worker SG; `ro,root_squash` |
| Credential leakage | No long-lived keys; Secrets Manager | Instance profiles with auto-rotating STS credentials |
| Audit gap for data access | CloudTrail + CloudWatch | S3 data events, DynamoDB data events, CloudTrail Lake for queries |
| HIPAA/IRB non-compliance | Public data only; no PHI | Filter out dbGaP controlled-access data; no direct identifiers in pipeline |
| Queue poisoning | Workers cannot send to SQS | IAM policy: only `ReceiveMessage` and `DeleteMessage` |
| Log tampering | S3 Object Lock on CloudTrail bucket | WORM protection for audit logs |
