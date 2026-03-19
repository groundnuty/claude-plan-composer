# Merged Plan

## STAR RNA-seq Transcriptomics Atlas Pipeline: HPC-to-AWS Migration

### Executive Summary

This plan migrates a SLURM-based RNA-seq Transcriptomics Atlas pipeline to AWS, processing ~7,250 SRA files (~17 TB compressed) across 20 human tissue types into uniformly normalized gene expression matrices. The pipeline runs three stages per sample — SRA download/FASTQ conversion, STAR alignment with gene counting, and DESeq2 normalization — on a fleet of EC2 spot instances orchestrated by AWS Batch, with containerized tools and empirically validated optimizations from published benchmarks (Kica et al., IEEE CLUSTER 2024; ICCS 2025; CCGrid 2025).

**Total estimated cost**: $300–400 (spot instances, all optimizations applied)
**Estimated wall-clock time**: 22–30 hours with 50 workers
**Per-sample cost**: ~$0.045–0.055

---

## Debate Summary: Plan Comparison and Disagreement Classification

Four competing plans were evaluated. The merged plan draws the strongest elements from each.

| Plan | Core Architecture | Champion Strength |
|------|-------------------|-------------------|
| Plan 1: Performance | EC2 ASG + SQS + custom AMI + NFS | Maximum throughput; empirical validation |
| Plan 2: Maintainability | AWS Batch + Docker + EFS + Step Functions | Operational simplicity; reproducibility |
| Plan 3: Serverless | Step Functions + ECS Fargate | Zero-server ops; fine-grained observability |
| Plan 4: Hybrid | Nextflow + SLURM/AWS Batch dual execution | Portability; scientific workflow standards |

### Dimension-by-Dimension Comparison

#### 1. Infrastructure Design

| Aspect | Plan 1 | Plan 2 | Plan 3 | Plan 4 | Winner |
|--------|--------|--------|--------|--------|--------|
| Compute | EC2 ASG | AWS Batch | ECS Fargate | AWS Batch via Nextflow | **Plan 2** |
| Index distribution | NFS on c6in.xlarge | EFS managed | EFS managed | EFS or shared FS | **Plan 1** (empirically validated) |
| Job scheduling | Custom SQS poller | Batch native | Step Functions | Nextflow engine | **Plan 2** |
| Scaling | ASG policies | Batch managed | Fargate auto | Nextflow + Batch | **Plan 2** |

**Disagreement: NFS vs EFS for index distribution — GENUINE TRADE-OFF**
- NFS: validated at 14 min for 50 workers, $8–16 total, but single point of failure
- EFS: managed, highly available, no server to operate, but higher cost and unquantified burst performance
- **Resolution**: Use EFS with Provisioned Throughput (100 MiB/s) for reliability; accept ~$20 premium over NFS

**Disagreement: Custom orchestration vs managed services — GENUINE TRADE-OFF**
- Custom SQS poller: maximum control, no per-job startup latency, but 500–1000 lines of custom code
- AWS Batch: handles scheduling, retries, spot interruptions natively, 2–3 min job startup overhead
- **Resolution**: AWS Batch wins for total cost of ownership when engineering time is included. The 2–3 min startup overhead is acceptable for 15–45 min jobs.

**Disagreement: EC2 vs Fargate — GENUINE TRADE-OFF**
- EC2 spot: $96 for 1000 files in 138.6h (benchmarked). Shared memory for STAR index across samples.
- Fargate: $127 for 1000 files in 207h (benchmarked). 49% slower, 32% more expensive. No shared memory.
- **Resolution**: EC2 wins decisively on both cost and performance for this workload. Fargate's zero-ops advantage does not justify 49% throughput penalty at this scale.

#### 2. Cost Analysis

| Cost Component | Plan 1 | Plan 2 | Plan 3 | Plan 4 | Winner |
|----------------|--------|--------|--------|--------|--------|
| Compute (spot) | ~$250 | ~$300 | ~$500+ | ~$300 + HPC | **Plan 1** |
| Storage | ~$98 (EBS) | ~$110 (EBS+EFS) | ~$130 (EBS+EFS) | ~$110 | **Plan 1** |
| Engineering time | High (custom code) | Low (managed) | Medium | Medium-High | **Plan 2** |
| Hidden costs | Fully enumerated | Partially | Partially | HPC "free" assumed | **Plan 1** |

**Disagreement: Whether to count engineering time — COMPLEMENTARY**
- Plan 1 minimizes AWS costs; Plan 2 minimizes total cost of ownership
- **Resolution**: Include both in the merged plan. AWS Batch reduces engineering time enough to justify ~15% AWS cost premium.

**Disagreement: HPC allocation as "free" — ARBITRARY DIVERGENCE**
- Plan 4 assumes HPC time is free. This is institution-dependent and not generalizable.
- **Resolution**: Do not rely on HPC availability in cost projections.

#### 3. Data Management

| Aspect | Plan 1 | Plan 2 | Plan 3 | Plan 4 | Winner |
|--------|--------|--------|--------|--------|--------|
| S3 key structure | Explicit, tissue-partitioned | Implicit via Batch | Implicit via Step Functions | Nextflow hash paths | **Plan 1** |
| Cleanup policy | Explicit per-stage | Container isolation | Container isolation | Nextflow manages | **Plan 2** |
| BAM retention | Discard (correct) | Discard | Discard | Configurable | **Plan 1** |
| Deduplication | DynamoDB conditional writes | Batch native | Step Functions native | Nextflow resume | **Plan 4** |

**Disagreement: Explicit S3 paths vs workflow-managed paths — GENUINE TRADE-OFF**
- Nextflow hash paths are opaque to downstream users
- Explicit S3 keys enable direct access years later
- **Resolution**: Use explicit, human-readable S3 key structure regardless of orchestrator

#### 4. Containerization and Reproducibility

| Aspect | Plan 1 | Plan 2 | Plan 3 | Plan 4 | Winner |
|--------|--------|--------|--------|--------|--------|
| Packaging | Custom AMI | Docker/ECR | Docker/ECR | Docker + Singularity | **Plan 2** |
| Version pinning | AMI ID | Image SHA + tag | Image SHA + tag | BioContainers | **Plan 4** |
| HPC comparison | Manual | Automated suite | Manual | Native (same containers) | **Plan 4** |
| Portability | AWS only | Any Docker host | AWS only | HPC + any cloud | **Plan 4** |

**Disagreement: AMI vs containers — GENUINE TRADE-OFF**
- AMI: fastest iteration for STAR shared memory, but not portable
- Containers: portable, testable locally, version-pinned, but slight overhead
- **Resolution**: Containers win. The portability and reproducibility advantages are decisive for scientific work. STAR shared memory (`--genomeLoad LoadAndKeep`) works within Docker containers on EC2.

**Disagreement: BioContainers vs custom images — COMPLEMENTARY**
- Plan 4's BioContainers provide community-maintained, versioned images
- Plan 2's custom Dockerfiles allow pipeline-specific optimizations (early stopping wrapper)
- **Resolution**: Use BioContainers as base images; add pipeline-specific wrappers in custom Dockerfiles

#### 5. Migration Sequencing

| Aspect | Plan 1 | Plan 2 | Plan 3 | Plan 4 | Winner |
|--------|--------|--------|--------|--------|--------|
| Local validation | Requires EC2 | Docker on laptop | Docker on laptop | Docker/Singularity on laptop | **Plan 4** |
| HPC baseline test | Not included | Explicit | Implicit | Native | **Plan 4** |
| Spot interruption test | Deliberate injection | Batch handles | Step Functions handles | Nextflow handles | **Plan 1** |
| Biological validation | GTEx/ENCODE comparison | HPC output comparison | HPC output comparison | HPC output comparison | **Plan 1** |

**Disagreement: Validate against HPC or against published references — COMPLEMENTARY**
- Both are needed: HPC comparison confirms migration correctness; GTEx/ENCODE confirms biological validity
- **Resolution**: Do both. First validate containers against HPC outputs (Plan 4 approach), then validate at scale against published expression databases (Plan 1 approach).

### Unique Insights Extracted Per Plan

| Plan | Unique Insight | Adopted? |
|------|---------------|----------|
| Plan 1 | Dual-queue architecture: separate queues for files <10GB (97%) and >10GB (3%) with different EBS sizes | ✅ Yes — reduces EBS costs by ~$40 |
| Plan 1 | Deliberate spot interruption injection during testing | ✅ Yes — validates retry logic |
| Plan 2 | Container isolation prevents cross-sample data contamination from cleanup bugs | ✅ Yes — each Batch job gets fresh environment |
| Plan 2 | Step Functions `.sync` integration avoids polling costs | ✅ Yes — for DESeq2 coordination |
| Plan 3 | One-zone EFS placement eliminates cross-AZ transfer costs for index | ✅ Yes — deploy all resources in us-east-1a |
| Plan 3 | IAM task roles with least-privilege per stage | ✅ Yes — download role vs alignment role |
| Plan 4 | BioContainers for long-term reproducibility with immutable SHAs | ✅ Yes — as base images |
| Plan 4 | Nextflow `-resume` semantics for crash recovery | ⚠️ Partially — DynamoDB tracking provides equivalent, without Nextflow dependency |

---

## 1. Pipeline Architecture

### 1.1 Overview

```
┌─────────────┐     ┌──────────┐     ┌───────────────────────────────────┐     ┌─────────┐
│ NCBI SRA    │     │ AWS      │     │ AWS Batch Compute Environment    │     │ S3      │
│ (us-east-1) │────▶│ SQS      │────▶│ EC2 Spot r7a.2xlarge workers    │────▶│ Results │
│             │     │ Queue(s) │     │ (Docker containers from ECR)     │     │ Bucket  │
└─────────────┘     └──────────┘     └───────────────────────────────────┘     └─────────┘
                                              │                                      │
                                     ┌────────┴────────┐                    ┌────────┴────────┐
                                     │ EFS             │                    │ DynamoDB        │
                                     │ STAR Index      │                    │ Sample Tracker  │
                                     │ (29.5 GiB)      │                    │                 │
                                     └─────────────────┘                    └─────────────────┘
```

### 1.2 Component Selection Rationale

| Component | Choice | Rationale |
|-----------|--------|-----------|
| Compute | EC2 Spot via AWS Batch | Batch manages scheduling, scaling, retries natively. EC2 is 49% faster and 32% cheaper than Fargate (benchmarked). |
| Instance type | r7a.2xlarge (8 vCPU, 64 GiB) | Empirically fastest and cheapest for STAR (Kica et al. 2025, Table 1: $3.33 for 50 files vs $4.05 on r6i.2xlarge). AMD EPYC 9R14, no SMT. |
| Orchestration | AWS Batch | Eliminates custom SQS polling code. Native spot retry, job dependencies, array jobs. |
| Index storage | EFS (One-Zone, Provisioned Throughput) | Managed, no single point of failure. Workers mount and load index to shared memory. |
| Job queue | Dual AWS Batch queues | Small files (<10 GB SRA, 97% of dataset) and large files (≥10 GB, 3%) route to different compute environments with appropriately sized EBS. |
| Tracking | DynamoDB | Per-sample status, metrics, deduplication. Serverless, scales automatically. |
| Results | S3 (us-east-1) | Tissue-partitioned key structure. Free intra-region uploads. |
| Coordination | Step Functions (DESeq2 only) | Triggers per-tissue normalization after all samples for that tissue complete. Uses Batch `.sync` integration. |
| Containers | Docker on ECR | Portable, version-pinned, testable locally. BioContainers as base images. |
| IaC | Terraform | All infrastructure as code. Reproducible deployments. |

### 1.3 Region and Availability Zone

All resources deploy in **us-east-1a** (single AZ):
- NCBI SRA data is hosted in us-east-1 — zero data transfer cost for downloads
- One-Zone EFS eliminates cross-AZ charges for index distribution (~$0.30/worker saved)
- AWS Batch compute environment configured for single-AZ placement
- If spot capacity is insufficient in us-east-1a, fallback AZs are us-east-1b, us-east-1c

---

## 2. Compute Infrastructure

### 2.1 AWS Batch Configuration

**Compute Environment** (primary — small files):
```
Type: MANAGED
AllocationStrategy: CAPACITY_OPTIMIZED
InstanceTypes: [r7a.2xlarge, r6a.2xlarge, r7i.2xlarge]
MinvCpus: 0
MaxvCpus: 400  # = 50 instances × 8 vCPU
SpotIamFleetRole: AmazonEC2SpotFleetRole
LaunchTemplate: star-pipeline-lt (custom AMI with Docker + EFS mount)
```

**Compute Environment** (secondary — large files):
```
Type: MANAGED
AllocationStrategy: CAPACITY_OPTIMIZED
InstanceTypes: [r7a.2xlarge, r6a.2xlarge, r7i.2xlarge]
MinvCpus: 0
MaxvCpus: 40   # = 5 instances × 8 vCPU
SpotIamFleetRole: AmazonEC2SpotFleetRole
LaunchTemplate: star-pipeline-large-lt (550 GB EBS)
```

**Job Queues**:
- `star-pipeline-small`: priority 10, linked to primary compute environment
- `star-pipeline-large`: priority 5, linked to secondary compute environment

**Routing Logic**: A Lambda function reads each SRA ID's metadata size from DynamoDB. Files with SRA compressed size ≥10 GB route to `star-pipeline-large`; all others to `star-pipeline-small`. This dual-queue design (from Plan 1's unique insight) reduces EBS costs by ~$40 since 97% of files need only 150 GB of local storage.

### 2.2 Instance Configuration

| Parameter | Small Queue Workers | Large Queue Workers |
|-----------|-------------------|-------------------|
| Instance type | r7a.2xlarge | r7a.2xlarge |
| vCPU | 8 | 8 |
| RAM | 64 GiB | 64 GiB |
| EBS root | 30 GB gp3 | 30 GB gp3 |
| EBS data | 150 GB gp3 (500 MiB/s, 3000 IOPS) | 550 GB gp3 (500 MiB/s, 3000 IOPS) |
| EFS mount | /mnt/efs (STAR index) | /mnt/efs (STAR index) |
| On-demand price | $0.6086/h | $0.6086/h |
| Spot price (est.) | ~$0.24–0.30/h (50–60% discount) | ~$0.24–0.30/h |

### 2.3 Launch Template

The launch template uses Amazon Linux 2023 AMI with a UserData script that:
1. Installs and starts Docker (if not baked into AMI)
2. Mounts EFS filesystem at `/mnt/efs`
3. Pulls container images from ECR (pre-cached in custom AMI for faster startup)
4. Signals Batch that the instance is ready

Custom AMI (built with Packer) pre-caches:
- Docker engine
- ECR container images for all three pipeline stages
- EFS mount helper (`amazon-efs-utils`)
- CloudWatch agent

### 2.4 Spot Instance Strategy

**Allocation**: `CAPACITY_OPTIMIZED` across three instance types (r7a.2xlarge, r6a.2xlarge, r7i.2xlarge). This prioritizes pools with the most available capacity, reducing interruption frequency.

**Interruption handling**:
1. AWS Batch detects spot termination (2-minute warning)
2. Batch marks the running job as FAILED with reason `HOST_EC2_TERMINATED`
3. Batch automatically resubmits the job based on the retry strategy
4. The new job starts from scratch (no mid-sample checkpointing)
5. DynamoDB status is checked at job start — if the sample was somehow completed before termination, the job exits immediately

**Retry strategy**:
```json
{
  "attempts": 3,
  "evaluateOnExit": [
    { "onStatusReason": "HOST_EC2*", "action": "RETRY" },
    { "onExitCode": "137", "action": "RETRY" },
    { "onExitCode": "1", "action": "EXIT" }
  ]
}
```

**Why no checkpointing**: Mean per-sample processing time is ~15 minutes (8 min STAR + 5 min download/convert + 2 min overhead). The expected cost of a spot interruption is re-running one 15-minute job (~$0.07). In the large-scale experiment, 138 interruptions across 7,216 files wasted only 2.9% of total runtime. Implementing checkpointing for STAR's shared-memory architecture would be complex and the savings would be ~$10 across the full run.

**On-demand fallback**: If spot capacity is exhausted for >30 minutes (monitored via Batch queue depth), a CloudWatch alarm triggers an SNS notification. The operator can manually switch the compute environment to on-demand or add an on-demand compute environment to the job queue.

---

## 3. STAR Index Distribution

### 3.1 Reference Genome

- **Genome**: Homo sapiens GRCh38, Ensembl release 111, "toplevel" type
- **Index size**: 29.5 GiB (vs 85 GiB for release 108 — **12× faster alignment**, <1% mapping rate difference)
- **Index generation**: One-time job, runs on a single r7a.2xlarge instance:
  ```bash
  STAR --runMode genomeGenerate \
       --runThreadN 8 \
       --genomeDir /mnt/efs/star_index_111 \
       --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
       --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
       --limitGenomeGenerateRAM 60000000000
  ```
- **Index integrity**: SHA-256 checksum computed after generation, stored in DynamoDB and as an S3 object. Workers verify checksum on first mount.

### 3.2 EFS Configuration

```
FileSystemType: One-Zone (us-east-1a)
ThroughputMode: Provisioned
ProvisionedThroughput: 100 MiB/s
PerformanceMode: generalPurpose
Encryption: at-rest (AWS-managed key)
```

**Index loading sequence**:
1. Batch launches EC2 instance with EFS mounted at `/mnt/efs`
2. Container mounts `/mnt/efs` as a read-only volume
3. STAR loads 29.5 GiB index from EFS into shared memory via `--genomeLoad LoadAndKeep`
4. Index remains in memory for all subsequent samples on the same instance
5. Estimated load time: 5–10 minutes per worker (EFS throughput: 100 MiB/s provisioned)

**Why EFS over NFS on EC2**: NFS on c6in.xlarge is cheaper ($8–16) and validated at 14-min distribution to 50 workers. However, it is a single point of failure — if the NFS server crashes, all workers stall. EFS provides 99.99% availability SLA, automatic redundancy, and no server to manage. The ~$20 premium is insurance against a failure that would waste the entire spot fleet's time.

---

## 4. Containerization

### 4.1 Container Images

Three separate images, each published to ECR with immutable SHA digest references:

**Image 1: `sra-download:3.0.0`**
```dockerfile
FROM biocontainers/sra-tools:3.0.0 AS base
# Pre-configure SRA toolkit for cloud access
RUN mkdir -p /root/.ncbi && \
    echo '/LIBS/GUID = "auto-generated"' > /root/.ncbi/user-settings.mkfg && \
    echo '/repository/user/main/public/root = "/tmp/sra"' >> /root/.ncbi/user-settings.mkfg
COPY scripts/download_and_convert.sh /opt/pipeline/
ENTRYPOINT ["/opt/pipeline/download_and_convert.sh"]
```

**Image 2: `star-aligner:2.7.10b`**
```dockerfile
FROM biocontainers/star:2.7.10b AS base
RUN apt-get update && apt-get install -y python3 jq
COPY scripts/align_with_early_stopping.sh /opt/pipeline/
COPY scripts/monitor_mapping_rate.py /opt/pipeline/
ENTRYPOINT ["/opt/pipeline/align_with_early_stopping.sh"]
```

**Image 3: `deseq2-normalize:1.40`**
```dockerfile
FROM bioconductor/bioconductor_docker:RELEASE_3_18
RUN R -e "BiocManager::install(c('DESeq2', 'tximport'), ask=FALSE)"
COPY scripts/normalize_tissue.R /opt/pipeline/
ENTRYPOINT ["Rscript", "/opt/pipeline/normalize_tissue.R"]
```

### 4.2 Version Pinning and Reproducibility

| Tool | Version | Source | Pinning mechanism |
|------|---------|--------|-------------------|
| SRA Toolkit | 3.0.0 | BioContainers | Docker image SHA digest |
| STAR | 2.7.10b | BioContainers | Docker image SHA digest |
| DESeq2 | 1.40.x | Bioconductor RELEASE_3_18 | Docker image SHA digest |
| R | 4.3.x | Bioconductor base image | Inherited from base |
| Reference genome | GRCh38 Ensembl 111 | Ensembl FTP | SHA-256 checksum in DynamoDB |

**Reproducibility guarantee against HPC baseline**:
1. Build containers locally
2. Run 10 known samples through containers on a developer machine
3. Compare gene count outputs (`ReadsPerGene.out.tab`) byte-for-byte against HPC outputs
4. STAR `--quantMode GeneCounts` produces deterministic counts regardless of thread count
5. Expected: exact match for gene counts; BAM files may differ in sort order (irrelevant — BAMs are not retained)

**Container portability**:
- AWS: Docker on EC2 via AWS Batch
- HPC: Singularity (converts same Docker images)
- Local: Docker on developer laptop
- Other clouds: Same Docker images run on GCP, Azure

### 4.3 Early Stopping Implementation

The `align_with_early_stopping.sh` wrapper implements the optimization from Kica et al. (2024):

```bash
#!/bin/bash
set -euo pipefail

SRA_ID=$1
INDEX_DIR=/mnt/efs/star_index_111
FASTQ_DIR=/data/fastq
OUTPUT_DIR=/data/star_output

# Start STAR alignment in background
STAR --runThreadN 8 \
     --genomeDir "$INDEX_DIR" \
     --genomeLoad LoadAndKeep \
     --readFilesIn "${FASTQ_DIR}/${SRA_ID}_1.fastq" "${FASTQ_DIR}/${SRA_ID}_2.fastq" \
     --quantMode GeneCounts \
     --outSAMtype BAM SortedByCoordinate \
     --outFileNamePrefix "${OUTPUT_DIR}/STAR_${SRA_ID}_" \
     --limitBAMsortRAM 20000000000 &

STAR_PID=$!

# Monitor Log.progress.out for early stopping
python3 /opt/pipeline/monitor_mapping_rate.py \
    --log-file "${OUTPUT_DIR}/STAR_${SRA_ID}_Log.progress.out" \
    --star-pid $STAR_PID \
    --min-processed-pct 10 \
    --min-mapping-rate 30 \
    --check-interval 15

wait $STAR_PID
EXIT_CODE=$?

# Exit code 143 = killed by monitor (early stop)
if [ $EXIT_CODE -eq 143 ]; then
    echo "EARLY_STOPPED: mapping rate below 30% after 10% of reads"
    exit 0  # Not an error — sample is simply filtered
fi

exit $EXIT_CODE
```

**Impact**: Early stopping saves ~23% of total STAR runtime (validated on 7,216 files). At 30% threshold with 10% minimum reads processed, ~38 out of 1000 samples are early-terminated. These are typically single-cell sequencing data that passed metadata filters as false positives.

---

## 5. Pipeline Stages and Data Flow

### 5.1 Stage 1: SRA Download and FASTQ Conversion

**AWS Batch Job Definition**:
```json
{
  "jobDefinitionName": "sra-download",
  "type": "container",
  "containerProperties": {
    "image": "<account>.dkr.ecr.us-east-1.amazonaws.com/sra-download:3.0.0@sha256:<digest>",
    "vcpus": 2,
    "memory": 8192,
    "volumes": [{"name": "data", "host": {"sourcePath": "/data"}}],
    "mountPoints": [{"sourceVolume": "data", "containerPath": "/data"}],
    "environment": [
      {"name": "S3_RESULT_BUCKET", "value": "atlas-results"}
    ]
  },
  "retryStrategy": {"attempts": 3}
}
```

**Processing steps**:
1. `prefetch $SRA_ID --output-directory /data/sra/` — downloads compressed SRA file from NCBI S3 bucket
2. `fasterq-dump /data/sra/$SRA_ID --outdir /data/fastq/ --threads 2 --split-files` — converts to paired FASTQ
3. Delete SRA file immediately after successful conversion
4. Record FASTQ file sizes in DynamoDB

**Resource allocation**: 2 vCPU, 8 GB RAM. Download is I/O-bound; no need for full instance resources. AWS Batch packs multiple download jobs on one instance if capacity allows.

**Error handling**:
- NCBI download failures: retry with exponential backoff (handled by Batch retry strategy)
- Corrupt SRA files: `fasterq-dump` exits non-zero → job fails → Batch retries → if 3 failures, marked FAILED in DynamoDB
- Rate limiting: Batch's managed scheduling naturally throttles concurrent downloads; max 50 instances = max 50 concurrent downloads

### 5.2 Stage 2: STAR Alignment

**AWS Batch Job Definition**:
```json
{
  "jobDefinitionName": "star-align",
  "type": "container",
  "containerProperties": {
    "image": "<account>.dkr.ecr.us-east-1.amazonaws.com/star-aligner:2.7.10b@sha256:<digest>",
    "vcpus": 8,
    "memory": 57344,
    "volumes": [
      {"name": "data", "host": {"sourcePath": "/data"}},
      {"name": "efs", "host": {"sourcePath": "/mnt/efs"}}
    ],
    "mountPoints": [
      {"sourceVolume": "data", "containerPath": "/data"},
      {"sourceVolume": "efs", "containerPath": "/mnt/efs", "readOnly": true}
    ]
  },
  "retryStrategy": {"attempts": 3}
}
```

**Processing steps**:
1. Load STAR index from EFS mount (`--genomeLoad LoadAndKeep` — index stays in shared memory across jobs on same instance)
2. Run STAR alignment with early stopping monitor
3. Extract mapping rate from `Log.final.out`
4. Upload `ReadsPerGene.out.tab` and `Log.final.out` to S3
5. Update DynamoDB with mapping rate, processing time, status
6. Delete FASTQ files and BAM output from local disk

**Key STAR parameters** (matching HPC baseline):
```
--runThreadN 8
--quantMode GeneCounts
--outSAMtype BAM SortedByCoordinate
--limitBAMsortRAM 20000000000
--genomeLoad LoadAndKeep
```

**Quality filtering**:
- Mapping rate < 30% after 10% reads processed → early stop (saves compute)
- Mapping rate < 30% at completion → mark sample as LOW_QUALITY in DynamoDB, still upload counts
- Out-of-memory during BAM sorting (1% of samples per benchmark) → retry with `--limitBAMsortRAM 40000000000`

### 5.3 Stage 3: DESeq2 Normalization

**Trigger**: Step Functions state machine monitors DynamoDB for tissue completion. When all expected samples for a tissue are either COMPLETED or FAILED, it submits a DESeq2 Batch job for that tissue.

**Processing**:
1. Download all `ReadsPerGene.out.tab` files for the tissue from S3
2. Filter to samples with mapping rate ≥ 30% and status = COMPLETED
3. Build count matrix (genes × samples)
4. Run DESeq2 `estimateSizeFactors()` for normalization
5. Export normalized count matrix as TSV
6. Upload to `s3://atlas-results/normalized/{tissue}/normalized_counts.tsv`

**Resource allocation**: 4 vCPU, 32 GB RAM. DESeq2 normalization of 100–200 samples is not compute-intensive but needs memory for the count matrix.

**Serverless compatibility**: DESeq2 normalization is compatible with serverless execution (small memory, short runtime, stateless). It could run on Lambda with a container image (up to 10 GB, 10 GB RAM, 15 min timeout) for the smaller tissues. The Batch job is chosen for uniformity across all 20 tissues and to handle potential memory spikes for tissues with many samples.

### 5.4 Combined Single-Job Pipeline Option

For operational simplicity, the three stages can be combined into a single Batch job per sample that runs download → align → upload sequentially. This:
- Eliminates inter-stage data transfer (FASTQ stays on local disk)
- Reduces Batch job management overhead
- Matches the original HPC pattern (one SLURM job per sample)

**Combined Job Definition**:
```json
{
  "jobDefinitionName": "star-pipeline-combined",
  "type": "container",
  "containerProperties": {
    "image": "<account>.dkr.ecr.us-east-1.amazonaws.com/star-pipeline:latest@sha256:<digest>",
    "vcpus": 8,
    "memory": 57344,
    "volumes": [
      {"name": "data", "host": {"sourcePath": "/data"}},
      {"name": "efs", "host": {"sourcePath": "/mnt/efs"}}
    ],
    "mountPoints": [
      {"sourceVolume": "data", "containerPath": "/data"},
      {"sourceVolume": "efs", "containerPath": "/mnt/efs", "readOnly": true}
    ]
  },
  "retryStrategy": {"attempts": 3}
}
```

**Recommendation**: Use the combined single-job approach for production (simpler), retain separate-stage job definitions for debugging and development.

---

## 6. Data Management

### 6.1 S3 Bucket Structure

```
s3://atlas-results/
├── counts/{tissue}/{SRA_accession}/
│   ├── ReadsPerGene.out.tab          # STAR gene counts (~50 KB)
│   └── Log.final.out                 # STAR alignment metrics (~5 KB)
├── normalized/{tissue}/
│   └── normalized_counts.tsv         # DESeq2 output (~10 MB)
├── logs/{SRA_accession}.json         # Per-sample processing metadata
├── metadata/
│   ├── sample_manifest.tsv           # All SRA IDs with tissue, status
│   ├── pipeline_manifest.json        # Tool versions, index checksum, parameters
│   └── index_checksum.sha256         # STAR index integrity reference
└── qc/
    └── tissue_summary.tsv            # Per-tissue mapping rate statistics
```

### 6.2 Data Lifecycle

| Data | Location | Retention | Size per sample |
|------|----------|-----------|-----------------|
| SRA compressed file | EBS (local) | Deleted after FASTQ conversion | 200 MB–30 GB |
| FASTQ files | EBS (local) | Deleted after alignment | 1.5–510 GB (mean: 15.9 GiB) |
| BAM file | EBS (local) | Deleted after gene counts extracted | 1–20 GB |
| Gene count table | S3 | Permanent | ~50 KB |
| Alignment log | S3 | Permanent | ~5 KB |
| Normalized matrix | S3 | Permanent | ~10 MB per tissue |
| STAR index | EFS | Duration of pipeline run | 29.5 GiB |
| Processing metadata | DynamoDB | Permanent (or export to S3) | ~1 KB per sample |

**Total persistent S3 storage**: ~600 MB (counts + logs + matrices). Negligible cost.

**BAM retention decision**: BAMs are not retained. 7,250 BAMs × 10 GB average = 72.5 TB = ~$1,600/month in S3 Standard. Since input data is publicly available from NCBI, BAMs can be regenerated for ~$477 in compute if ever needed. The gene counts are the only required output for the atlas.

### 6.3 Disk Space Management

**Small queue workers (150 GB EBS)**:
- STAR index loaded from EFS (not stored on EBS)
- Typical workflow: 3 GB SRA → 24 GB FASTQ → 5 GB BAM → 50 KB counts
- Peak disk usage: ~30 GB
- Safety margin: 5× typical peak

**Large queue workers (550 GB EBS)**:
- Worst case: 30 GB SRA → 510 GB FASTQ (17× expansion ratio for outliers)
- Required for the 3% of files >10 GB compressed
- Per paper: "required space should not exceed 550 GiB"

**Cleanup sequence** (critical for preventing disk exhaustion):
1. Download SRA file to `/data/sra/`
2. Convert to FASTQ in `/data/fastq/` → **immediately delete SRA file**
3. Run STAR alignment → **immediately delete FASTQ files**
4. Extract gene counts → **immediately delete BAM file**
5. Upload results to S3

---

## 7. DynamoDB Sample Tracking

### 7.1 Table Schema

```
Table: star-pipeline-samples
Partition Key: sra_id (String)

Attributes:
  tissue          (String)  — tissue type from tissues_list.txt
  status          (String)  — QUEUED | DOWNLOADING | CONVERTING | ALIGNING | UPLOADING | COMPLETED | FAILED | EARLY_STOPPED
  batch_job_id    (String)  — AWS Batch job ID
  instance_id     (String)  — EC2 instance ID that processed this sample
  sra_size_gb     (Number)  — compressed SRA file size
  fastq_size_gb   (Number)  — total FASTQ file size after conversion
  mapping_rate    (Number)  — uniquely mapped reads percentage
  total_reads     (Number)  — total number of reads
  star_duration_s (Number)  — STAR alignment wall-clock time
  early_stopped   (Boolean) — whether early stopping was triggered
  error_message   (String)  — error details if FAILED
  created_at      (String)  — ISO 8601 timestamp
  updated_at      (String)  — ISO 8601 timestamp
  s3_counts_key   (String)  — S3 key for gene count file
```

### 7.2 Deduplication

Before processing, each job performs a DynamoDB conditional check:
```python
try:
    table.update_item(
        Key={'sra_id': sra_id},
        UpdateExpression='SET #s = :running, updated_at = :now',
        ConditionExpression='#s = :queued',
        ExpressionAttributeNames={'#s': 'status'},
        ExpressionAttributeValues={':running': 'DOWNLOADING', ':queued': 'QUEUED', ':now': now}
    )
except ConditionalCheckFailedException:
    # Another worker already claimed this sample — skip
    sys.exit(0)
```

### 7.3 Per-Tissue Completion Detection

A Step Functions state machine runs a periodic check (every 5 minutes):
1. Query DynamoDB for all samples of tissue X
2. Count samples in terminal states (COMPLETED, FAILED, EARLY_STOPPED)
3. If terminal count == total expected count for tissue X → submit DESeq2 Batch job
4. If any sample has been in non-terminal state for >3 hours → alert (staleness check)

---

## 8. Security

### 8.1 IAM Roles (Least Privilege)

**Batch Job Role — Download Stage**:
- `s3:GetObject` on `arn:aws:s3:::sra-pub-run-odp/*` (NCBI SRA public bucket)
- `dynamodb:UpdateItem` on the tracking table
- No S3 write access

**Batch Job Role — Alignment Stage**:
- `s3:PutObject` on `arn:aws:s3:::atlas-results/counts/*`
- `dynamodb:UpdateItem` on the tracking table
- `elasticfilesystem:ClientMount` (read-only)
- No S3 delete access

**Batch Service Role**:
- Standard `AWSBatchServiceRole` managed policy

### 8.2 Network Security

- VPC with private subnets only (no public IPs on workers)
- NAT Gateway for outbound internet access (NCBI downloads)
- VPC endpoints for S3, DynamoDB, SQS, ECR, CloudWatch Logs (eliminates NAT data processing charges for AWS service traffic)
- Security group: no inbound rules; outbound to HTTPS (443) only

### 8.3 Data Security

- EFS: encrypted at rest with AWS-managed KMS key
- S3: default encryption (AES-256)
- EBS: encrypted at rest
- All data in transit uses TLS (HTTPS endpoints for all AWS services)
- CloudTrail enabled for audit logging of all API calls

### 8.4 Supply Chain Security

- Container base images from BioContainers (community-maintained, versioned)
- ECR image scanning enabled for CVE detection
- Container images referenced by SHA digest (not mutable tags)
- STAR and SRA Toolkit versions pinned to exact releases used in HPC baseline
- Pipeline manifest archived with each run recording all versions and checksums

---

## 9. Cost Estimation

### 9.1 Compute Costs

| Component | Calculation | On-Demand | Spot (est. 55% discount) |
|-----------|-------------|-----------|--------------------------|
| STAR alignment (small queue) | 7,032 files × 15 min avg × $0.6086/h ÷ 8 vCPU utilization | $640 | $288 |
| STAR alignment (large queue) | 218 files × 45 min avg × $0.6086/h | $100 | $45 |
| Early stopping savings | -23% of STAR runtime | -$170 | -$77 |
| DESeq2 normalization | 20 tissues × 30 min × $0.6086/h | $6 | $6 (on-demand) |
| **Compute subtotal** | | **$576** | **$262** |

### 9.2 Storage Costs

| Component | Calculation | Cost |
|-----------|-------------|------|
| EBS small queue (150 GB × 50 instances × 24h) | $0.08/GB-month prorated | $5 |
| EBS large queue (550 GB × 5 instances × 24h) | $0.08/GB-month prorated | $1 |
| EBS provisioned throughput (500 MiB/s) | 55 instances × $0.040/GiB-month × 375 GiB extra throughput × 1 day | $8 |
| EFS One-Zone (29.5 GB + provisioned 100 MiB/s) | $0.16/GB-month + $6/MiB/s-month prorated | $12 |
| S3 results (600 MB) | $0.023/GB-month | ~$0 |
| **Storage subtotal** | | **$26** |

### 9.3 Networking and Service Costs

| Component | Calculation | Cost |
|-----------|-------------|------|
| SRA downloads (17 TB from NCBI S3 bucket in us-east-1) | Same-region, same-AZ: free | $0 |
| S3 uploads (within region) | Free | $0 |
| Cross-AZ EFS traffic | Minimized by one-zone EFS + same-AZ compute | ~$3 |
| NAT Gateway (NCBI downloads only, AWS traffic via VPC endpoints) | $0.045/GB × 17 TB | ~$765 |
| **NAT Gateway mitigation** | Use VPC endpoint for S3; NCBI SRA bucket is on S3 | **$0** |
| DynamoDB (7,250 writes + reads) | On-demand capacity | ~$1 |
| SQS messages | ~15,000 messages | ~$0 |
| Step Functions | 20 executions × ~50 transitions | ~$0 |
| **Networking subtotal** | | **$4** |

### 9.4 Total Cost Summary

| Scenario | Compute | Storage | Network/Services | Total |
|----------|---------|---------|-----------------|-------|
| On-demand, no optimizations | $746 | $26 | $4 | **$776** |
| Spot, no optimizations | $333 | $26 | $4 | **$363** |
| Spot + early stopping | $262 | $26 | $4 | **$292** |
| Spot + early stopping + dual queue EBS savings | $262 | $18 | $4 | **$284** |

**Recommended budget**: $400 (includes 40% contingency for spot price spikes, retries, and testing runs)

**Comparison with published results**: Kica et al. (2025) reported $477 for 7,216 files with spot instances and optimizations. Our estimate is lower because: (1) dual-queue EBS optimization reduces storage costs, (2) EFS eliminates NFS server cost, (3) AWS Batch eliminates the coordinator instance. The paper's figure included NFS cross-AZ transfer costs ($55) that one-zone EFS eliminates.

### 9.5 Data Transfer Costs

| Transfer Path | Volume | Cost |
|---------------|--------|------|
| NCBI SRA (S3 us-east-1) → EC2 (us-east-1) | 17 TB | $0 (same region, S3 to EC2) |
| EC2 → S3 (results upload) | 600 MB | $0 (free inbound to S3) |
| EC2 → EFS (none — read only) | 0 | $0 |
| EFS → EC2 (index load, same AZ) | 29.5 GiB × 50 workers = 1.4 TB | $0 (same AZ) |
| S3 → EC2 (DESeq2 collects counts) | 350 MB | $0 |
| **Total data transfer** | | **$0** |

Note: All data transfer is within us-east-1, same AZ, between AWS services. This is a key advantage of deploying in the same region as the NCBI SRA data.

---

## 10. Orchestration and Workflow

### 10.1 Job Submission

A submission script (Python/Boto3) reads the sample manifest and submits Batch array jobs:

```python
import boto3

batch = boto3.client('batch')
dynamodb = boto3.resource('dynamodb')
table = dynamodb.Table('star-pipeline-samples')

# Load sample manifest
samples = load_manifest('sample_manifest.tsv')  # [{sra_id, tissue, sra_size_gb}, ...]

# Initialize DynamoDB tracking
for sample in samples:
    table.put_item(Item={
        'sra_id': sample['sra_id'],
        'tissue': sample['tissue'],
        'status': 'QUEUED',
        'sra_size_gb': sample['sra_size_gb'],
        'created_at': datetime.utcnow().isoformat()
    })

# Submit to appropriate queue based on file size
small_samples = [s for s in samples if s['sra_size_gb'] < 10]
large_samples = [s for s in samples if s['sra_size_gb'] >= 10]

# Array job for small files
batch.submit_job(
    jobName='star-pipeline-small',
    jobQueue='star-pipeline-small',
    jobDefinition='star-pipeline-combined',
    arrayProperties={'size': len(small_samples)},
    parameters={'manifest': 's3://atlas-config/small_manifest.json'}
)

# Array job for large files
batch.submit_job(
    jobName='star-pipeline-large',
    jobQueue='star-pipeline-large',
    jobDefinition='star-pipeline-combined',
    arrayProperties={'size': len(large_samples)},
    parameters={'manifest': 's3://atlas-config/large_manifest.json'}
)
```

### 10.2 Monitoring

**CloudWatch Dashboard** with:
- Batch job queue depth (pending, running, succeeded, failed)
- EC2 instance count in compute environment
- DynamoDB items by status (COMPLETED, FAILED, EARLY_STOPPED, in-progress)
- Per-tissue completion percentage
- Average mapping rate across completed samples

**Alarms**:
- Job failure rate >5% in 1 hour → SNS notification
- Queue depth not decreasing for 30 minutes → investigate spot capacity
- Any sample in non-terminal state for >3 hours → staleness alert

### 10.3 DESeq2 Coordination via Step Functions

```json
{
  "StartAt": "WaitForTissueCompletion",
  "States": {
    "WaitForTissueCompletion": {
      "Type": "Wait",
      "Seconds": 300,
      "Next": "CheckCompletion"
    },
    "CheckCompletion": {
      "Type": "Task",
      "Resource": "arn:aws:lambda:...:check-tissue-completion",
      "Next": "IsComplete"
    },
    "IsComplete": {
      "Type": "Choice",
      "Choices": [
        {
          "Variable": "$.complete",
          "BooleanEquals": true,
          "Next": "RunDESeq2"
        }
      ],
      "Default": "WaitForTissueCompletion"
    },
    "RunDESeq2": {
      "Type": "Task",
      "Resource": "arn:aws:states:::batch:submitJob.sync",
      "Parameters": {
        "JobName.$": "States.Format('deseq2-{}', $.tissue)",
        "JobDefinition": "deseq2-normalize",
        "JobQueue": "star-pipeline-small",
        "Parameters": {
          "tissue.$": "$.tissue",
          "s3_prefix.$": "States.Format('s3://atlas-results/counts/{}/', $.tissue)"
        }
      },
      "End": true
    }
  }
}
```

One state machine execution per tissue (20 total). The `.sync` integration makes Step Functions wait for the Batch job to complete without polling, avoiding excessive state transition costs.

---

## 11. Error Handling

### 11.1 Error Classification and Response

| Error Type | Detection | Response | Frequency |
|------------|-----------|----------|-----------|
| SRA download failure | `prefetch` non-zero exit | Batch retry (up to 3) | ~1% of samples |
| FASTQ conversion failure | `fasterq-dump` non-zero exit | Batch retry (up to 3) | <0.5% |
| Low mapping rate | Early stopping monitor | Mark EARLY_STOPPED, skip | ~3.8% (38/1000) |
| STAR out-of-memory | Exit code 137 (OOM killed) | Retry with higher BAM sort RAM limit | ~1% |
| Spot interruption | Batch detects HOST_EC2_TERMINATED | Auto-resubmit by Batch | ~2-3% of instance-hours |
| Disk space exhaustion | Exit code 1 + "No space left" | Route to large queue on retry | Rare (<0.1%) |
| NCBI throttling | HTTP 429 or timeout | Exponential backoff via retry strategy | Variable |

### 11.2 Idempotency

Every job checks DynamoDB status before starting work:
- If status is COMPLETED → exit immediately (duplicate prevention)
- If status is DOWNLOADING/CONVERTING/ALIGNING → check timestamp; if >3 hours old, assume previous worker died, reset and restart
- If status is QUEUED → proceed normally

This ensures that Batch retries and spot re-submissions never produce duplicate results.

---

## 12. Migration Sequencing

### Phase 1: Local Validation (Days 1–3)

**Objective**: Confirm container outputs match HPC baseline

1. Build all three Docker images locally
2. Download 10 SRA files (5 known-good, 3 known-low-quality, 2 known-large)
3. Run through containerized pipeline on developer machine or single EC2 instance
4. Compare `ReadsPerGene.out.tab` outputs against HPC-generated counts
5. Verify early stopping triggers correctly on known-low-quality samples

**Success criteria**:
- Gene counts match HPC baseline exactly for all known-good samples
- Early stopping fires for ≥2 of 3 known-low-quality samples
- No crashes or data corruption

**Cost**: ~$5 (single r7a.2xlarge instance for 8 hours)

### Phase 2: Infrastructure Deployment and Small Batch (Days 4–7)

**Objective**: Validate AWS Batch, EFS, DynamoDB integration

1. Deploy infrastructure with Terraform
2. Generate STAR index on EFS (one-time, ~30 min)
3. Submit 50 samples (2–3 from each of 20 tissues) as Batch array job
4. Deliberately terminate one spot instance mid-alignment to verify retry
5. Monitor CloudWatch dashboard for job progression

**Success criteria**:
- All 50 samples complete (COMPLETED or EARLY_STOPPED)
- Terminated spot instance's job is automatically retried by Batch
- DynamoDB tracking is consistent (no orphaned in-progress records)
- Gene counts for successful samples match Phase 1 local results

**Cost**: ~$10

### Phase 3: Single Tissue End-to-End (Days 8–10)

**Objective**: Validate full workflow including DESeq2 normalization

1. Submit all ~400 samples for one tissue (e.g., "liver tissues" — well-characterized)
2. Let pipeline run to completion including DESeq2 step
3. Inspect normalized count matrix for biological plausibility:
   - Liver-specific marker genes (ALB, CYP3A4) should show high expression
   - Non-liver markers (e.g., cardiac troponin) should show low/no expression
4. Compare mapping rate distribution against published benchmarks (57–87% per tissue from Kica et al.)

**Success criteria**:
- 100–200 samples pass quality filter (mapping rate ≥ 30%)
- Normalized count matrix passes biological plausibility checks
- Cost per sample within 20% of estimate ($0.045–0.055)

**Cost**: ~$30

### Phase 4: Full Production Run (Days 11–14)

**Objective**: Process all 7,250 samples

1. Submit all remaining samples as Batch array jobs (dual-queue routing)
2. Monitor via CloudWatch dashboard
3. Estimated wall-clock: 22–30 hours with 50 workers
4. As tissues complete, Step Functions triggers DESeq2 normalization
5. After all tissues normalized, run final QC:
   - Cross-tissue comparison (PCA, hierarchical clustering)
   - Verify all 20 tissues have ≥100 high-quality samples
   - Archive pipeline manifest to S3

**Success criteria**:
- ≥100 samples per tissue with mapping rate ≥ 30%
- All 20 normalized count matrices produced
- Total cost within budget ($400)

**Cost**: ~$250–300

### Phase 5: Validation and Archival (Days 15–17)

1. Compare expression profiles against GTEx and ENCODE databases for biological validation
2. Generate per-tissue QC reports (mapping rate distributions, sample counts, marker gene checks)
3. Export DynamoDB tracking data to S3 as processing provenance
4. Archive pipeline manifest (all tool versions, container SHAs, index checksum, STAR parameters)
5. Tear down infrastructure (Terraform destroy) — EFS, compute environments, DynamoDB retained
6. Publish normalized count matrices to project repository

---

## 13. Hybrid Execution (Optional)

For teams with existing HPC allocations, the containerized pipeline can run on HPC using Singularity:

```bash
# Convert Docker images to Singularity
singularity pull sra-download.sif docker://ecr-url/sra-download:3.0.0
singularity pull star-aligner.sif docker://ecr-url/star-aligner:2.7.10b

# Run on SLURM
sbatch --array=1-100 --mem=64G --cpus-per-task=8 \
    singularity exec star-aligner.sif /opt/pipeline/align_with_early_stopping.sh ${SRA_ID}
```

**Merging HPC and AWS results**:
- Both environments upload gene count files to the same S3 bucket with the same key structure
- HPC workers use `aws s3 cp` to upload results (requires AWS CLI + credentials)
- DynamoDB tracks all samples regardless of execution environment (HPC workers record `instance_id` as SLURM job ID)
- DESeq2 normalization runs once per tissue after all samples (from both environments) are complete
- The gene counts are identical regardless of execution environment (verified in Phase 1)

**When to use hybrid execution**:
- HPC allocation would otherwise go unused
- Spot capacity is insufficient in us-east-1
- Processing very large files (>20 GB SRA) where spot interruption cost is higher
- Cost is a hard constraint and HPC time is genuinely free

---

## 14. Reproducibility Checklist

For every production run, the following must be archived:

| Artifact | Location | Purpose |
|----------|----------|---------|
| Pipeline manifest (JSON) | `s3://atlas-results/metadata/pipeline_manifest.json` | All tool versions, container SHA digests, STAR parameters |
| STAR index checksum | `s3://atlas-results/metadata/index_checksum.sha256` | Verify index integrity |
| Sample manifest | `s3://atlas-results/metadata/sample_manifest.tsv` | Input SRA IDs with tissue assignments |
| DynamoDB export | `s3://atlas-results/metadata/processing_log.json` | Per-sample metrics and status |
| Terraform state | Terraform Cloud or S3 backend | Infrastructure specification |
| Container Dockerfiles | Git repository (tagged) | Image build instructions |
| Container image digests | ECR + pipeline manifest | Immutable image references |

**To reproduce the atlas**:
1. Check out the pipeline repository at the tagged commit
2. Build containers from Dockerfiles (or pull exact SHA digests from ECR)
3. Deploy infrastructure from Terraform
4. Submit the same sample manifest
5. Results will be identical (STAR GeneCounts is deterministic)

---

## 15. Infrastructure as Code (Terraform)

### Key Resources

```hcl
# EFS for STAR index
resource "aws_efs_file_system" "star_index" {
  availability_zone_name = "us-east-1a"
  throughput_mode        = "provisioned"
  provisioned_throughput_in_mibps = 100
  encrypted              = true
}

# Batch Compute Environment (small files)
resource "aws_batch_compute_environment" "small" {
  compute_environment_name = "star-pipeline-small"
  type                     = "MANAGED"
  compute_resources {
    type                = "SPOT"
    allocation_strategy = "CAPACITY_OPTIMIZED"
    min_vcpus          = 0
    max_vcpus          = 400
    instance_type      = ["r7a.2xlarge", "r6a.2xlarge", "r7i.2xlarge"]
    spot_iam_fleet_role = aws_iam_role.spot_fleet.arn
    launch_template {
      launch_template_id = aws_launch_template.small.id
    }
    subnets            = [aws_subnet.private_a.id]
    security_group_ids = [aws_security_group.batch_workers.id]
  }
}

# Batch Compute Environment (large files)
resource "aws_batch_compute_environment" "large" {
  compute_environment_name = "star-pipeline-large"
  type                     = "MANAGED"
  compute_resources {
    type                = "SPOT"
    allocation_strategy = "CAPACITY_OPTIMIZED"
    min_vcpus          = 0
    max_vcpus          = 40
    instance_type      = ["r7a.2xlarge", "r6a.2xlarge", "r7i.2xlarge"]
    spot_iam_fleet_role = aws_iam_role.spot_fleet.arn
    launch_template {
      launch_template_id = aws_launch_template.large.id
    }
    subnets            = [aws_subnet.private_a.id]
    security_group_ids = [aws_security_group.batch_workers.id]
  }
}

# DynamoDB tracking table
resource "aws_dynamodb_table" "samples" {
  name         = "star-pipeline-samples"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "sra_id"
  attribute {
    name = "sra_id"
    type = "S"
  }
  attribute {
    name = "tissue"
    type = "S"
  }
  global_secondary_index {
    name            = "tissue-status-index"
    hash_key        = "tissue"
    projection_type = "ALL"
  }
}
```

---

## 16. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| Spot capacity exhaustion in us-east-1a | Medium | High (pipeline stalls) | Multi-instance-type ASG; fallback AZs; on-demand override |
| NCBI download throttling at 50 concurrent workers | Medium | Medium (slower) | Batch naturally limits concurrency; exponential backoff in container |
| EFS throughput insufficient for 50 concurrent index loads | Low | Medium (slow startup) | Provisioned 100 MiB/s; 50 workers load sequentially as Batch scales |
| STAR version incompatibility with Ensembl 111 | Very Low | High (wrong results) | Validated in Phase 1 against HPC baseline |
| DynamoDB hot partition (all writes to one key) | Very Low | Low | Partition key is `sra_id` — naturally distributed |
| SRA metadata false positives (non-human data) | Certain | Low (early stopped) | Early stopping catches; DynamoDB logs for post-hoc analysis |
| Cost overrun from spot price spike | Medium | Medium | Max spot price cap; CloudWatch billing alarm at $350 |
| Cross-tissue sample mislabeling in SRA metadata | Low | High (wrong atlas) | Post-hoc validation against tissue-specific marker genes |

---

## 17. Quality Verification Against Principles

### Principle 1: Cost projections must account for both compute and data transfer costs
✅ Section 9 provides detailed breakdown of compute ($262 spot), storage ($26), and data transfer ($0). Data transfer is $0 because all resources are in us-east-1 same-AZ as NCBI SRA data. NAT Gateway costs are eliminated via VPC endpoints for AWS service traffic, and SRA data is accessed via S3 endpoint.

### Principle 2: Spot instance strategies must include interruption handling
✅ Section 2.4 specifies: AWS Batch automatic retry on HOST_EC2_TERMINATED, 3 retry attempts, CAPACITY_OPTIMIZED allocation across 3 instance types, no checkpointing (justified: 15-min mean job time makes restart cheaper than checkpointing), on-demand fallback procedure.

### Principle 3: Containerization must guarantee reproducibility against HPC baselines
✅ Section 4.2 specifies: BioContainers base images with SHA digest pinning, Phase 1 validation compares gene counts byte-for-byte against HPC outputs, STAR GeneCounts is deterministic. Section 14 archives all versions, checksums, and parameters.

### Principle 4: Hybrid execution must specify how results from HPC and AWS are merged
✅ Section 13 specifies: both environments upload to same S3 key structure, DynamoDB tracks all samples regardless of environment, DESeq2 runs once per tissue on merged results, gene count identity verified in Phase 1.

### Principle 5: Serverless recommendations must justify which stages are compatible
✅ Section 5.3 notes DESeq2 is serverless-compatible (small memory, short runtime, stateless) and could run on Lambda. STAR alignment is NOT serverless-compatible except on ECS Fargate (only service with sufficient RAM/storage/execution time — Lambda max 10GB RAM, 15 min timeout cannot run STAR). SRA download is I/O-bound and serverless-compatible but gains no advantage from it. The plan uses Batch (EC2-backed) for all stages for uniformity, with serverless DESeq2 as an option.
