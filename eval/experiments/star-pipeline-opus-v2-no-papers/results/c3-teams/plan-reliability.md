# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas

### 1. Architecture Overview

The pipeline migrates an existing SLURM-based HPC workflow to AWS, processing ~7,250 RNA-seq samples from the NCBI SRA across 20 human tissue types. The architecture uses **AWS Batch** for compute orchestration, **Amazon S3** for durable storage, and **Amazon ECR** for container images. All resources are deployed in **us-east-1** to co-locate with the SRA public dataset and minimize data transfer costs.

```
┌─────────────┐     ┌─────────────────┐     ┌──────────────────┐     ┌─────────────┐
│  Step 0:     │     │  Step 1:        │     │  Step 2:         │     │  Step 3:     │
│  STAR Index  │────▶│  SRA Download   │────▶│  STAR Alignment  │────▶│  DESeq2     │
│  Generation  │     │  + FASTQ Conv.  │     │  + Gene Counts   │     │  Normalize  │
│  (1 job)     │     │  (7,250 jobs)   │     │  (7,250 jobs)    │     │  (20 jobs)  │
└─────────────┘     └─────────────────┘     └──────────────────┘     └─────────────┘
      │                     │                       │                       │
      ▼                     ▼                       ▼                       ▼
   S3: /index/           S3: /fastq/             S3: /counts/           S3: /atlas/
```

### 2. Pipeline Orchestration

#### 2.1 Orchestrator: AWS Step Functions + AWS Batch

**AWS Step Functions** orchestrates the end-to-end workflow as a state machine with the following states:

1. **Generate STAR Index** — Single AWS Batch job; blocks until complete.
2. **Fan-out Download+Align** — A `Map` state iterates over the sample manifest (JSON array of SRA accession IDs). Each iteration submits a two-step sequential Batch job (download → align). Step Functions Map state supports up to 10,000 concurrent iterations, well within the ~7,250 sample count.
3. **Collect and Filter** — A Lambda function reads alignment logs from S3, filters samples below the mapping rate threshold, and produces per-tissue sample lists.
4. **Fan-out DESeq2 Normalization** — A `Map` state over 20 tissue types, each submitting a Batch job for DESeq2 normalization.
5. **Finalize** — Lambda aggregates per-tissue outputs, writes a manifest, and sends an SNS completion notification.

**Why Step Functions over Nextflow/Snakemake on Batch?** Step Functions provides native AWS integration, built-in retry/catch semantics per state, visual execution history, and no additional cluster to manage. For a pipeline with simple linear per-sample stages and a final aggregation, it is operationally simpler than deploying a workflow engine. However, Nextflow on AWS Batch is a viable alternative if the team prefers a bioinformatics-native DSL.

#### 2.2 Per-Sample Job Structure

Each of the ~7,250 samples runs as a **single AWS Batch job with two sequential container commands** (download then align), or as two dependent Batch jobs linked by a job dependency. The single-job approach is preferred to reduce scheduling overhead and simplify retry logic:

```
Container entrypoint script (per sample):
  1. prefetch $SRR_ID --max-size 35G -O /scratch/sra/
  2. fasterq-dump /scratch/sra/$SRR_ID --split-files -e 8 -O /scratch/fastq/
  3. rm -rf /scratch/sra/$SRR_ID   # free SRA space
  4. Copy STAR index from S3 to /scratch/index/ (or use pre-loaded AMI — see §5)
  5. STAR --runThreadN 8 \
       --genomeDir /scratch/index/ \
       --readFilesIn /scratch/fastq/${SRR_ID}_1.fastq /scratch/fastq/${SRR_ID}_2.fastq \
       --quantMode GeneCounts \
       --outSAMtype None \
       --outFileNamePrefix /scratch/star_out/${SRR_ID}_
  6. Upload ${SRR_ID}_ReadsPerGene.out.tab to s3://atlas-bucket/counts/$TISSUE/
  7. Upload ${SRR_ID}_Log.final.out to s3://atlas-bucket/logs/$TISSUE/
  8. Parse Log.final.out → extract "Uniquely mapped reads %" → write to stdout for CloudWatch
  9. Cleanup /scratch/
```

#### 2.3 Concurrency Control

- **AWS Batch Compute Environment** max vCPUs set to limit concurrency (e.g., 2,000 vCPUs → ~250 concurrent r5.xlarge jobs). This controls cost and avoids SRA throttling.
- **SRA download rate limiting**: The NCBI SRA may throttle or reject excessive parallel downloads. Limit concurrent download jobs to ~100–150 using a separate Batch Job Queue with lower compute environment capacity, or by pacing the Step Functions Map state with a `MaxConcurrency` of 150.
- Step Functions Map state `MaxConcurrency` parameter directly controls fan-out parallelism.

### 3. Resource Management

#### 3.1 Compute — Instance Sizing

| Stage | Instance Type | vCPUs | RAM | Rationale |
|-------|--------------|-------|-----|-----------|
| STAR Index Generation | r5.4xlarge | 16 | 128 GB | Index generation needs ~100 GB RAM (original SLURM script requests 180 GB but 128 GB suffices for genomeGenerate with `--limitGenomeGenerateRAM`) |
| Download + FASTQ conversion | c5.xlarge | 4 | 8 GB | I/O-bound; fasterq-dump uses ~4 threads; minimal RAM |
| STAR Alignment | r5.2xlarge | 8 | 64 GB | STAR genome load requires ~32 GB RAM; 8 threads for alignment (original SLURM used 12 cores, 180 GB — but 64 GB is sufficient when not generating index, and 8 threads provide good throughput) |
| DESeq2 Normalization | r5.xlarge | 4 | 32 GB | R/DESeq2 on 100–200 samples × ~60K genes fits in 16 GB; extra headroom |

**Spot Instances**: Use Spot for download and alignment jobs (70–80% cost savings). STAR alignment jobs are idempotent and take 15–45 min, making them excellent Spot candidates. Use a mixed instance policy (r5.2xlarge, r5a.2xlarge, r5b.2xlarge, r6i.2xlarge) to improve Spot availability.

#### 3.2 Storage

| Storage | Type | Size | Purpose |
|---------|------|------|---------|
| Local scratch (per worker) | EBS gp3 or instance store | 500 GB | SRA download, FASTQ (temp), STAR working files. A 30 GB SRA file expands to ~100–200 GB FASTQ. |
| S3 — atlas-bucket | S3 Standard | ~2 TB | Gene count files (~50 KB each × 7,250 = ~360 MB), logs, normalized matrices, STAR index (32 GB) |
| S3 — FASTQ intermediate (optional) | S3 Standard | 0 (not stored) | FASTQs are NOT persisted to S3; processed locally then deleted. Storing 17 TB of FASTQs would cost ~$400/month. |
| EBS — STAR index AMI | EBS snapshot | 35 GB | Pre-baked AMI with STAR index on root or attached volume (see §5) |

#### 3.3 Container Images (ECR)

Three Docker images pushed to Amazon ECR:

1. **sra-star** — Ubuntu base + SRA Toolkit 3.0+ + STAR 2.7.11b + awscli. Used for download+alignment jobs.
2. **deseq2** — rocker/r-ver base + DESeq2, tximport, dplyr, readr. Used for normalization.
3. **utils** — Python 3.11 + boto3 + pandas. Used for Lambda-like utilities if running on Batch instead of Lambda.

### 4. Data Flow

#### 4.1 Stage-by-Stage

```
                 SRA (NCBI, us-east-1)
                        │
                   ┌────▼────┐
                   │ prefetch │  → /scratch/sra/{SRR}.sra  (temp, ~2.5 GB avg)
                   └────┬────┘
                   ┌────▼──────────┐
                   │ fasterq-dump  │  → /scratch/fastq/{SRR}_1.fastq, _2.fastq  (temp, ~10 GB avg)
                   └────┬──────────┘
                        │  (delete .sra)
                   ┌────▼────┐
                   │  STAR   │  → /scratch/star_out/{SRR}_ReadsPerGene.out.tab  (~50 KB)
                   └────┬────┘       /scratch/star_out/{SRR}_Log.final.out       (~2 KB)
                        │  (delete FASTQs)
                   ┌────▼────┐
                   │ Upload  │  → s3://atlas-bucket/counts/{tissue}/{SRR}_ReadsPerGene.out.tab
                   └────┬────┘    s3://atlas-bucket/logs/{tissue}/{SRR}_Log.final.out
                        │
              ┌─────────▼──────────┐
              │  Quality Filter    │  (Lambda: parse logs, discard <60% mapping rate)
              └─────────┬──────────┘
              ┌─────────▼──────────┐
              │  DESeq2 per tissue │  → s3://atlas-bucket/atlas/{tissue}_normalized_counts.tsv
              └────────────────────┘
```

#### 4.2 Temporary Storage Lifecycle

- SRA file deleted immediately after FASTQ conversion completes.
- FASTQ files deleted immediately after STAR alignment completes.
- BAM files are NOT generated (`--outSAMtype None`), saving ~90% of STAR output storage.
- Local scratch is ephemeral per Batch job; EBS volumes are auto-deleted on instance termination.

#### 4.3 No Intermediate S3 Persistence for FASTQs

FASTQs are not uploaded to S3 between stages. Each per-sample job runs download→align sequentially on the same instance. This eliminates ~17 TB of intermediate storage and associated transfer time. The trade-off: if alignment fails, the download must be re-run. Given downloads average 5–10 min and alignment 15–45 min, the re-download cost on retry is acceptable.

### 5. STAR Genome Index Distribution

The STAR genome index for GRCh38 is ~32 GB. Loading it onto every worker is a critical bottleneck. Three strategies, in order of preference:

#### Strategy A: Pre-baked AMI with Index on EBS (Recommended)

1. Build the STAR index once (Step 0) on an r5.4xlarge instance.
2. Copy index to an EBS volume, create an EBS snapshot.
3. Create a custom AMI that mounts this snapshot at `/data/star_index/`.
4. Configure the AWS Batch Compute Environment to use this AMI.
5. All worker instances launch with the index already on local disk — no download delay.

**Advantages**: Zero per-job index transfer time; instant availability; EBS snapshots are replicated within the AZ.
**Disadvantages**: AMI must be rebuilt when the reference changes; snapshot must be in the same region.

#### Strategy B: S3 + Instance Launch Script

1. Store index as a tar archive on S3 (`s3://atlas-bucket/index/star_index.tar`).
2. AWS Batch Launch Template user-data script downloads and extracts the index to NVMe/EBS on instance startup.
3. All jobs on that instance share the pre-loaded index.

**Advantages**: Simpler to update; no custom AMI.
**Disadvantages**: ~5–10 min download per instance launch (S3 throughput ~500 MB/s → ~65 seconds, but extraction adds time). Acceptable if instances run many jobs before termination.

#### Strategy C: Amazon FSx for Lustre (High-Performance Alternative)

1. Create an FSx for Lustre filesystem linked to the S3 bucket containing the index.
2. Mount FSx on all Batch worker instances.
3. Index is lazily loaded from S3 on first read, then cached on FSx.

**Advantages**: Shared high-performance filesystem; also useful if FASTQs needed to persist.
**Disadvantages**: Higher cost (~$140/TB/month); operational complexity; overkill for this use case since only the index needs sharing.

**Recommendation**: Strategy A for production (fastest job startup), Strategy B for development/testing (simpler iteration).

### 6. Error Handling and Fault Tolerance

#### 6.1 Download Failures

| Failure Mode | Detection | Response |
|---|---|---|
| SRA throttling (HTTP 429 / timeout) | Non-zero exit code from `prefetch` | AWS Batch automatic retry with exponential backoff (3 attempts, 60s/120s/240s delays). Step Functions catches final failure. |
| Corrupt SRA file | `fasterq-dump` fails with checksum error | Retry once; if persistent, log and skip sample. |
| SRA accession not found | `prefetch` returns "not found" | Log as metadata error; mark sample as excluded in DynamoDB tracking table. |
| Network partition | Timeout after 30 minutes with no progress | Batch job timeout; auto-retry on different instance. |

#### 6.2 Alignment Failures

| Failure Mode | Detection | Response |
|---|---|---|
| STAR out-of-memory | Exit code 137 (OOM kill) | Retry on larger instance type via a fallback Batch Job Queue with r5.4xlarge. |
| STAR segfault or crash | Non-zero exit code | Retry up to 2 times; if persistent, log and skip. |
| Low mapping rate (<60%) | Post-alignment log parsing | Sample excluded from DESeq2 input. Log for manual review. Not a job failure. |
| Very low mapping rate (<10%) | Post-alignment log parsing | Flag as likely non-human or contaminated. Exclude and report in QC summary. |
| Spot interruption (2-min warning) | Instance termination notice | AWS Batch automatically reschedules job on a new instance. No special handling needed; jobs are idempotent. |

#### 6.3 DESeq2 Failures

| Failure Mode | Detection | Response |
|---|---|---|
| Too few samples after filtering | Pre-check: <10 samples for a tissue | Skip tissue; alert via SNS. |
| R/DESeq2 crash | Non-zero exit code | Retry once; if persistent, collect logs and alert. |
| Singular count matrix | DESeq2 error message | Remove zero-variance genes and retry. |

#### 6.4 Idempotency and Checkpointing

- **S3 as checkpoint store**: Before starting a sample, check if `s3://atlas-bucket/counts/{tissue}/{SRR}_ReadsPerGene.out.tab` already exists. If so, skip. This allows safe re-execution of the entire pipeline to fill in only failed/missing samples.
- **DynamoDB tracking table** (optional but recommended): Record per-sample status (PENDING, DOWNLOADING, ALIGNING, COMPLETE, FAILED, EXCLUDED) with timestamps. Enables dashboards and targeted re-runs.
- **Step Functions execution history**: Provides a durable record of every state transition, input/output, and error for up to 90 days.

#### 6.5 Resilience Analysis — Single Points of Failure

| Component | Single Point of Failure? | Mitigation |
|---|---|---|
| Step Functions state machine | No — managed service, multi-AZ, 99.9% SLA | N/A |
| AWS Batch | No — managed service | Use multiple Compute Environments across AZs |
| S3 | No — 99.999999999% durability | N/A |
| STAR index EBS snapshot | Low risk — snapshots replicated within region | Keep S3 copy as backup (Strategy B fallback) |
| NCBI SRA service | **YES** — external dependency, can be throttled or down | Implement circuit breaker: if >20% of downloads fail in a 10-min window, pause the Map state for 30 min. Cache downloaded SRA files to S3 if re-runs are anticipated. |
| DynamoDB tracking table | Low risk — managed, multi-AZ | Enable point-in-time recovery |
| Custom AMI | Low risk — stored in region | Document AMI build process; store build scripts in version control |
| ECR container images | Low risk — managed | Tag images with pipeline version; keep at least 2 recent versions |

#### 6.6 Missing Error-Handling Gaps in Original HPC Scripts

The original SLURM scripts have several gaps this plan addresses:

1. **No retry logic** — SLURM jobs either succeed or fail; no automatic retry. AWS Batch provides configurable retry strategies.
2. **No quality filtering** — The original scripts do not check mapping rates. This plan adds post-alignment QC.
3. **No checkpointing** — Re-running the original pipeline re-processes everything. S3-based checkpointing avoids this.
4. **No monitoring** — Original scripts rely on email notifications. This plan uses CloudWatch metrics/alarms and an optional dashboard.
5. **No resource cleanup** — Original scripts don't explicitly clean temp files. Container-based jobs have ephemeral filesystems.
6. **Hard-coded paths** — Original scripts use absolute paths to shared filesystems. Containerization eliminates this.

### 7. Quality Filtering

#### 7.1 When and How

Quality filtering occurs at **two gates**:

**Gate 1 — Pre-submission (metadata filtering)**:
- Query SRA metadata via Entrez E-utilities or BigQuery (SRA metadata on GCP, also accessible via AWS Athena on SRA's Open Data).
- Filter: organism = "Homo sapiens", platform = "ILLUMINA", library_strategy = "RNA-Seq", library_layout = "PAIRED", file size between 200 MB–30 GB.
- Sample 400 accessions per tissue type (expecting ~50% pass rate after alignment QC → ~200 final samples per tissue).

**Gate 2 — Post-alignment (mapping rate filtering)**:
- Parse STAR `Log.final.out` for each sample.
- **Exclude** if: uniquely mapped reads % < 60%, OR total mapped (unique + multi) < 70%, OR number of input reads < 1 million.
- **Flag for review** if: uniquely mapped 60–70% (borderline).
- Target: 100–200 passing samples per tissue type.

**Gate 3 — Pre-normalization (outlier detection)**:
- In the DESeq2 step, compute pairwise correlation of raw counts. Remove samples with median correlation < 0.8 to other samples in the same tissue (likely mis-annotated or contaminated).

#### 7.2 Handling Metadata False Positives

SRA metadata is notoriously unreliable. Some samples labeled "Homo sapiens" may be mouse xenografts or contaminated. The mapping rate filter (Gate 2) catches most of these — non-human reads will not map to GRCh38. Samples with 10–60% mapping rates may be xenograft mixtures and should be excluded.

### 8. Cost Estimation

#### 8.1 Compute

| Stage | Instance | Count | Duration (avg) | Spot Price/hr | Total |
|-------|----------|-------|-----------------|---------------|-------|
| STAR Index | r5.4xlarge | 1 | 2 hr | $0.36 (On-Demand: $1.008) | $2 |
| Download+Align | r5.2xlarge (Spot) | 7,250 jobs | 0.75 hr avg | $0.18 | **$979** |
| DESeq2 | r5.xlarge | 20 jobs | 0.5 hr | $0.09 | $1 |
| **Compute subtotal** | | | | | **~$982** |

**Note**: Spot pricing fluctuates; $0.18/hr for r5.2xlarge is ~70% off On-Demand ($0.504). On-Demand fallback would cost ~$2,740.

#### 8.2 Storage

| Resource | Size | Duration | Cost |
|----------|------|----------|------|
| S3 — final outputs (counts, logs, atlas) | ~5 GB | Permanent | $0.12/month |
| S3 — STAR index | 32 GB | Pipeline duration (~1 week) | $0.18 |
| EBS scratch (per instance, gp3 500 GB) | 500 GB × 250 concurrent | ~1 week | ~$250 |
| EBS — STAR index snapshot | 35 GB | Permanent | $0.88/month |
| **Storage subtotal** | | | **~$260** |

#### 8.3 Other Services

| Service | Estimated Cost |
|---------|---------------|
| AWS Batch | Free (pay only for underlying EC2) |
| Step Functions | ~$2 (14,500 state transitions × $0.025/1000) |
| ECR | ~$3 (container storage) |
| CloudWatch Logs | ~$15 (7,250 jobs × ~1 KB logs × $0.50/GB ingestion) |
| Data Transfer | $0 (SRA is in us-east-1; all within region) |
| DynamoDB (tracking) | ~$5 (on-demand; 7,250 items, low throughput) |
| **Services subtotal** | **~$25** |

#### 8.4 Total Estimated Cost

| Category | Cost |
|----------|------|
| Compute (Spot) | $982 |
| Storage | $260 |
| Services | $25 |
| **Total** | **~$1,270** |
| Contingency (+30% for retries, Spot price spikes) | **~$1,650** |

On-Demand fallback total: ~$3,025.

### 9. Testing Approach

#### 9.1 Unit Tests (Day 1)

- **Container build & run**: Build each Docker image locally; run with a single sample (e.g., SRR13696760 from the original scripts).
- **STAR index generation**: Verify index builds successfully on r5.4xlarge; compare checksum against HPC-generated index.
- **DESeq2 script**: Run with 5 mock count files; verify normalized output format and values.

#### 9.2 Integration Test — Small Scale (Day 2–3)

- **5 samples, 1 tissue**: Deploy the full Step Functions + Batch pipeline. Process 5 samples from one tissue type (e.g., "liver tissues").
- Verify:
  - S3 checkpoint logic (re-run skips completed samples)
  - Retry logic (kill a job mid-flight; confirm it restarts)
  - Quality filtering (include at least one known-bad accession)
  - DESeq2 runs on the 3–5 passing samples
  - CloudWatch logs and DynamoDB tracking populated correctly
  - Spot interruption handling (manually terminate a Spot instance)

#### 9.3 Scale Test — Medium (Day 4–5)

- **100 samples, 3 tissues**: Validate concurrent scheduling, Spot availability, download throttling behavior.
- Monitor: CloudWatch metrics for job duration distribution, Spot interruption rate, SRA download throughput.
- Verify: Batch scaling behavior (does it reach target concurrency? do instances drain properly?).

#### 9.4 Full-Scale Execution (Day 6–12)

- **All 7,250 samples, 20 tissues**: Execute the full pipeline.
- Monitor via CloudWatch dashboard: jobs pending/running/succeeded/failed, instance count, estimated cost.
- Expected duration: ~3–5 days at 150–250 concurrent jobs.

#### 9.5 Validation

- Compare gene count distributions against known references (GTEx, Human Protein Atlas) for overlapping tissues.
- Verify that normalized expression matrices have expected dimensions (rows = genes, columns = passing samples).
- Spot-check: manually inspect 2–3 samples per tissue — confirm STAR parameters match expectations, mapping rates are reasonable, gene counts are non-trivial.

### 10. Monitoring and Observability

#### 10.1 CloudWatch Dashboard

Create a CloudWatch dashboard with:
- **Batch metrics**: Jobs submitted / pending / running / succeeded / failed (per job queue)
- **Custom metrics** (emitted by wrapper script): Download duration, alignment duration, mapping rate per sample
- **EC2 Spot metrics**: Interruption count, instance type distribution
- **Cost Explorer widget**: Running spend vs. budget

#### 10.2 Alarms

| Alarm | Threshold | Action |
|-------|-----------|--------|
| Job failure rate | >10% in 1 hour | SNS → email/Slack |
| Download failure rate | >20% in 10 min | SNS → pause pipeline (circuit breaker) |
| Spot interruption rate | >30% in 1 hour | SNS → consider On-Demand fallback queue |
| Monthly spend | >$2,000 | SNS → review and potentially pause |

### 11. Deployment and Infrastructure-as-Code

All infrastructure defined in **Terraform** (or AWS CDK):

- VPC with public + private subnets in us-east-1 (2 AZs minimum)
- AWS Batch: Compute environments (Spot + On-Demand fallback), Job Queues, Job Definitions
- Step Functions state machine
- S3 bucket with lifecycle rules (delete incomplete multipart uploads after 7 days)
- ECR repositories
- IAM roles (Batch execution role, Step Functions role, Lambda role)
- DynamoDB table for tracking
- CloudWatch dashboard, log groups, alarms
- SNS topic for notifications

### 12. Security Considerations

- All compute in private subnets; NAT Gateway for outbound internet (SRA downloads).
- S3 bucket policy: block public access; server-side encryption (SSE-S3).
- IAM roles follow least privilege: Batch jobs can read/write only to `atlas-bucket`; Step Functions can only submit Batch jobs and invoke Lambda.
- No long-lived credentials; EC2 instance roles via instance metadata.
- VPC Flow Logs enabled for network audit trail.

### 13. Operational Runbook

#### 13.1 Re-running Failed Samples

```bash
# Query DynamoDB for failed samples
aws dynamodb scan --table-name atlas-tracking \
  --filter-expression "job_status = :s" \
  --expression-attribute-values '{":s":{"S":"FAILED"}}' \
  --projection-expression "srr_id, tissue, error_message"

# Generate new manifest with only failed samples
# Re-execute Step Functions with the filtered manifest
aws stepfunctions start-execution \
  --state-machine-arn arn:aws:states:us-east-1:ACCOUNT:stateMachine:atlas-pipeline \
  --input file://failed_samples_manifest.json
```

#### 13.2 Adding New Tissue Types

1. Query SRA for new tissue type accessions; add to manifest.
2. Update `tissues_list.txt` and DynamoDB.
3. Re-run pipeline with new manifest (existing completed samples auto-skipped via S3 checkpoint).

#### 13.3 Updating Reference Genome / Annotations

1. Rebuild STAR index (Step 0) with new reference.
2. Create new EBS snapshot and AMI.
3. Update Batch Compute Environment to use new AMI.
4. Re-run all samples (clear S3 counts directory or use a new output prefix).

### 14. Summary of Resilience Improvements Over Original HPC Pipeline

| Dimension | Original (SLURM) | AWS Pipeline |
|-----------|-------------------|--------------|
| **Retry** | None; manual resubmission | Automatic: 3 retries with backoff per job; Step Functions catch + retry at workflow level |
| **Spot/preemption** | N/A (dedicated cluster) | Spot interruptions handled by Batch rescheduling; multi-instance-type pools for availability |
| **Checkpointing** | None; full re-run on failure | S3-based: skip completed samples on re-run |
| **Quality gates** | None | Mapping rate filter, outlier detection, circuit breaker on download failures |
| **Monitoring** | Email on job completion | Real-time CloudWatch dashboard, alarms, SNS notifications |
| **Scalability** | Fixed cluster size | Auto-scaling 0→250+ instances; scale to zero when idle |
| **Cost** | Fixed allocation (even when idle) | Pay-per-use; Spot pricing; ~$1,300 total |
| **Reproducibility** | Module loads, shared filesystem | Container images (versioned); IaC; S3-durable outputs |
| **Single points of failure** | Shared filesystem, head node | All managed services; external SRA dependency mitigated by circuit breaker |
