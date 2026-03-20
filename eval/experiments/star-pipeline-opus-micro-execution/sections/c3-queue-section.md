# C3 Plan Section: Pipeline Orchestration, Resource Management, and Error Handling

## Pipeline Orchestration

### Step Functions State Machine (Per Tissue)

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
  │     - Apply 3-gate quality filter (see Quality Filtering section)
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

### AWS Batch Configuration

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
- Exit code 137 = OOM kill → retry once (may be transient); if repeated, a secondary job queue with r6i.4xlarge (128 GiB) handles persistent OOM cases
- Exit code 0 = success → do not retry
- Other exit codes = application error → do not retry (likely data issue, not transient)
- 2-hour timeout: most samples complete in 20–40 min; 30 GB SRA files may approach 90 min total

### Idempotency and Checkpointing

**S3-based checkpointing:** Each job checks for existing output on S3 before processing. Re-running the entire pipeline safely skips completed samples.

**DynamoDB tracking table:**
```
Table: atlas-tracking
Primary Key: sra_id (String)
Attributes: tissue, job_status (PENDING|DOWNLOADING|ALIGNING|COMPLETE|FAILED|EXCLUDED),
            mapping_rate, total_reads, error_message, started_at, completed_at
GSI: tissue-status-index (tissue + job_status)
```

**Race condition prevention:** Use DynamoDB conditional writes (`ConditionExpression: attribute_not_exists(job_status) OR job_status <> :complete`) to prevent duplicate processing when Batch retries overlap.

## Resource Management

### Compute

| Stage | Instance Type | vCPU | RAM | Pricing | Rationale |
|---|---|---|---|---|---|
| Index generation | r6i.2xlarge (on-demand) | 8 | 64 GiB | $0.504/hr | One-time; ~35 GiB needed |
| Download + Align | r6id.2xlarge (Spot) preferred, r6i.2xlarge fallback | 8 | 64 GiB | ~$0.15/hr | STAR needs ~35 GiB with `--outSAMtype None`. r6id includes 474 GiB NVMe instance store, eliminating EBS cost |
| OOM fallback | r6i.4xlarge (Spot) | 16 | 128 GiB | ~$0.30/hr | For samples that OOM on 64 GiB (rare) |
| DESeq2 | m6i.large (Spot) | 2 | 8 GiB | ~$0.03/hr | Small count matrices; minimal compute |

**Why 64 GiB (r6i.2xlarge) instead of 128 GiB (r6i.4xlarge)?**
STAR's genome index for GRCh38 is ~30 GiB. With `--outSAMtype None` (no BAM sorting), working memory is only 2–5 GiB. Total peak: ~35 GiB. The original SLURM script's 180 GB allocation reflects single-cell mode (`--soloType`), not bulk RNA-seq. Using 64 GiB instead of 128 GiB halves per-job cost. The OOM fallback queue handles the rare edge case.

### Storage

| Storage | Type | Size | Cost | Purpose |
|---|---|---|---|---|
| Worker scratch | r6id NVMe instance store (preferred) or EBS gp3 | 474 GiB (NVMe) or 500 GiB (EBS) | $0 (NVMe) or ~$137 total (EBS) | SRA files, FASTQs, STAR temp |
| S3 output bucket | S3 Standard | ~5 GiB | ~$0.12/mo | GeneCounts + logs + normalized matrices |
| S3 index archive | S3 Standard | 30 GiB | ~$0.70/mo | STAR index tarball |
| EBS index snapshot | EBS snapshot | 35 GiB | ~$0.88/mo | For pre-baked AMI strategy |

**Instance store vs EBS rationale:** The r6id.2xlarge includes 474 GiB NVMe instance store at no additional cost. Since all important data is uploaded to S3 before job completion, data loss on instance termination is acceptable. Using NVMe eliminates ~$137 in EBS costs and provides faster I/O. When r6id instances are unavailable, fall back to r6i.2xlarge with 500 GiB gp3 EBS.

## Error Handling and Fault Tolerance

### Error Taxonomy

| Error | Detection | Response |
|---|---|---|
| **SRA not in S3 bucket** | HTTP 404 from `aws s3 cp` | Fall back to `prefetch --type sra`; if that fails, mark as unavailable |
| **NCBI rate limiting** | HTTP 429 / connection refused from `prefetch` | Circuit breaker: if >20% downloads fail in 10-min window, pause Step Functions Map state for 30 min |
| **fasterq-dump produces 1 file** | Count output files ≠ 2 | Flag as single-end, skip (metadata was wrong) |
| **fasterq-dump disk full** | Exit code / ENOSPC | Fail permanently; indicates storage under-provisioning or extreme sample |
| **STAR OOM kill** | Exit code 137 | Retry once on same queue; if repeated, route to OOM fallback queue (r6i.4xlarge) |
| **STAR low mapping rate** | Parse `Log.final.out` | Apply Gate 2 filters; not a job failure |
| **Spot interruption** | Batch status `FAILED` with reason `Host EC2*` | Automatic retry by Batch on new instance |
| **DESeq2 convergence failure** | R non-zero exit | Retry with `estimateSizeFactors(type="iterate")`; if persistent, inspect outliers |
| **Too few samples per tissue** | Pre-check in normalization | Abort with SNS alert if < 30 passing samples |

### Single Points of Failure Analysis

| Component | SPOF? | Mitigation |
|---|---|---|
| Step Functions | No — managed, multi-AZ, 99.9% SLA | N/A |
| AWS Batch | No — managed service | Multiple compute environments across AZs |
| S3 | No — 99.999999999% durability | N/A |
| **NCBI SRA service** | **YES — external dependency** | Circuit breaker pattern; use S3 direct copy (`sra-pub-run-odp`) instead of NCBI API; cache SRA files to S3 if re-runs anticipated |
| DynamoDB | No — managed, multi-AZ | Enable point-in-time recovery |
| Custom AMI | Low risk | Document build process; keep S3 fallback for index |

### Resilience Improvements Over Original HPC Pipeline

| Dimension | Original (SLURM) | AWS Pipeline |
|---|---|---|
| **Retry** | None; manual resubmission | 3 automatic retries with backoff; circuit breaker |
| **Spot/preemption** | N/A (dedicated cluster) | Spot interruptions handled by Batch; 7+ instance types for availability |
| **Checkpointing** | None; full re-run on failure | S3-based: skip completed samples on re-run |
| **Quality gates** | None | 3-gate system: metadata, mapping rate, outlier correlation |
| **Monitoring** | SLURM email on completion | Real-time CloudWatch dashboard, alarms, SNS |
| **Scalability** | Fixed cluster size | Auto-scaling 0→200+ instances; scale to zero when idle |
| **Reproducibility** | Module loads, shared filesystem | Pinned container images; IaC; S3-durable outputs |

## Monitoring and Alerting

### CloudWatch Dashboard

- **Batch metrics:** Jobs submitted / pending / running / succeeded / failed per queue
- **Custom metrics:** Download duration, alignment duration, mapping rate per sample
- **EC2 Spot metrics:** Interruption count, instance type distribution
- **Cost:** Running spend vs budget (Cost Explorer widget)
- **Progress:** Samples completed per tissue (query DynamoDB GSI)

### Alarms

| Alarm | Threshold | Action |
|---|---|---|
| Job failure rate | > 10% in 1 hour | SNS → email/Slack |
| Download failure rate | > 20% in 10 min | SNS → circuit breaker (pause Map state 30 min) |
| Spot interruption rate | > 30% in 1 hour | SNS → consider enabling On-Demand fallback queue |
| Daily spend | > $500 | SNS → review and potentially pause |
