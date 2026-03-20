# C0 Plan Section: Pipeline Orchestration, Resource Management, and Error Handling

## Pipeline Orchestration

### Workflow Coordinator: AWS Step Functions

A single Step Functions state machine orchestrates the entire pipeline per tissue type. For each of the 20 tissues, the state machine:

1. Reads the sample manifest (a JSON file in S3 listing SRA accessions per tissue, ~400 per tissue)
2. Launches a **Map** state that fans out Stage 1 + Stage 2 as a chained pair per sample (up to 40 concurrent executions per tissue to control costs)
3. After all per-sample jobs complete, launches a single Stage 3 normalization job per tissue
4. Records final status and outputs to a DynamoDB tracking table

**Why Step Functions over Nextflow/Snakemake:** Step Functions provides native AWS Batch integration, automatic retry policies, visual execution tracking, and no need for a long-running head node. The pipeline logic is straightforward (linear per-sample stages + a fan-in normalization) and does not require the complex DAG features of dedicated workflow managers.

### Per-Sample Job Chaining

Each sample is processed as a two-step chain within a single AWS Batch array job or sequential Step Functions tasks:

```
Stage 1 (Download+Convert) → Stage 2 (STAR Alignment) → cleanup intermediates
```

Stage 2 depends on Stage 1 completing successfully. If Stage 1 fails, Stage 2 is skipped and the sample is marked as failed.

Stage 3 (DESeq2 normalization) runs once per tissue after all per-sample jobs for that tissue complete. It only needs the gene count files (small TSV files) from Stage 2.

### Concurrency Control

- **Per-tissue parallelism**: Up to 40 samples processing concurrently per tissue (controlled via Step Functions Map `MaxConcurrency`)
- **Cross-tissue parallelism**: Up to 5 tissues processed in parallel (total ~200 concurrent jobs)
- **Rationale**: 200 concurrent r5.4xlarge instances is a reasonable limit to avoid hitting EC2 service quotas and to manage Spot availability. This can be tuned up after validation.
- **AWS Batch compute environment**: Managed compute environment with Spot instances, max vCPUs set to 3,200 (200 × 16 vCPUs)

## Resource Management

### Instance and Container Sizing

| Stage | Instance Type | vCPUs | RAM | Local Storage | Container Image | Estimated Runtime |
|---|---|---|---|---|---|---|
| Stage 1: Download + Convert | c5.2xlarge (8 vCPU, 16 GB) | 6 | 12 GB | 200 GB EBS gp3 | Custom (SRA Toolkit 3.0+) | 15–60 min/sample |
| Stage 2: STAR Alignment | r5.4xlarge (16 vCPU, 128 GB) | 12 | 120 GB | 300 GB EBS gp3 | Custom (STAR 2.7.11+) | 15–45 min/sample |
| Stage 3: DESeq2 Normalization | r5.xlarge (4 vCPU, 32 GB) | 4 | 24 GB | 50 GB EBS gp3 | Custom (R 4.3+, DESeq2) | 10–30 min/tissue |

### Spot Instances

All stages use **Spot Instances** to reduce costs by 60–70%:

- Stage 1 and Stage 2 are idempotent (can be restarted from scratch if interrupted)
- AWS Batch automatically retries Spot interruptions
- Bid at on-demand price; use multiple instance type families (r5, r5a, r5n, r6i for Stage 2) for better Spot availability
- Set `maxRetries: 3` in AWS Batch job definitions

### Storage Architecture

| Storage Tier | Purpose | Lifecycle |
|---|---|---|
| S3 `atlas-pipeline-input/` | Sample manifests, STAR index archive | Permanent |
| S3 `atlas-pipeline-fastq/` | FASTQ files from Stage 1 | Deleted after Stage 2 succeeds |
| S3 `atlas-pipeline-counts/` | STAR gene count files (ReadsPerGene.out.tab) | Permanent (input to Stage 3) |
| S3 `atlas-pipeline-logs/` | Per-sample logs, alignment metrics | Permanent |
| S3 `atlas-pipeline-output/` | Final normalized expression matrices | Permanent |
| EBS gp3 (per-job) | Local scratch for active processing | Destroyed with instance |

**S3 storage classes**: Use S3 Standard for active data, with a lifecycle policy to transition logs and intermediate counts to S3 Intelligent-Tiering after 30 days.

## Error Handling

### Download Failures (Stage 1)

| Failure Mode | Detection | Response |
|---|---|---|
| Network timeout / SRA server error | Non-zero exit code from `prefetch` | AWS Batch auto-retry (up to 3 attempts with exponential backoff) |
| SRA file not found / withdrawn | `prefetch` returns specific error code | Mark sample as `download_failed` in DynamoDB; skip Stage 2 |
| Corrupted download | `fasterq-dump` fails on corrupt .sra file | Retry from scratch (re-prefetch); if still fails after 3 retries, mark as failed |
| Disk space exhaustion | `fasterq-dump` I/O error | Increase EBS volume size in job definition for large samples; retry |

### Alignment Failures (Stage 2)

| Failure Mode | Detection | Response |
|---|---|---|
| STAR out of memory | Non-zero exit; killed by OOM | Log and mark failed; typically means an exceptionally large sample — could retry on r5.8xlarge |
| Low mapping rate (<50% uniquely mapped) | Parse `Log.final.out` after STAR completes | Mark sample as `low_quality`; do NOT include in Stage 3 |
| Very low mapping rate (<20%) | Parse `Log.final.out` | Mark as `likely_non_human`; flag for manual review |
| Non-human data (despite metadata filtering) | Mapping rate near 0% | Mark as `non_human`; exclude from atlas |
| Spot interruption | AWS Batch detects termination | Auto-retry on new instance (up to 3 times) |

### Normalization Failures (Stage 3)

| Failure Mode | Detection | Response |
|---|---|---|
| Too few samples pass QC for a tissue | Pre-check before DESeq2 | If fewer than 30 good samples, flag tissue for manual review; do not normalize |
| DESeq2 size factor estimation fails | Non-zero R exit code | Check for outlier samples with extreme library sizes; remove and retry |
| Memory exhaustion | OOM signal | Unlikely with 100–200 samples; if occurs, use larger instance |

### Tracking and Alerting

- **DynamoDB table** (`atlas-pipeline-tracking`): Tracks per-sample status (`queued`, `downloading`, `downloaded`, `aligning`, `aligned`, `low_quality`, `failed`, etc.)
- **CloudWatch Alarms**: Alert (via SNS → email/Slack) if failure rate exceeds 20% within a tissue, or if total failures exceed 500
- **CloudWatch Dashboard**: Real-time view of job counts by status, active instance count, estimated completion time
