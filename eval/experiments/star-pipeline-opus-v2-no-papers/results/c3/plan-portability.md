# Plan

## AWS-Based RNA-seq Transcriptomics Atlas Pipeline: Implementation Plan

### 1. Architecture Overview

This plan migrates the existing SLURM-based RNA-seq pipeline (SRA download -> STAR alignment -> DESeq2 normalization) to AWS, processing ~7,250 paired-end RNA-seq samples across 20 human tissue types into normalized gene expression matrices.

**Primary orchestration**: AWS Batch (managed compute, job queues, job dependencies)
**Compute**: EC2 instances via AWS Batch managed compute environments
**Storage**: Amazon S3 for persistent data, local NVMe/EBS for scratch
**Containerization**: Docker images hosted on Amazon ECR
**Workflow coordination**: AWS Step Functions for tissue-level orchestration

```
                        +------------------+
                        | Step Functions   |
                        | (per-tissue      |
                        |  orchestration)  |
                        +--------+---------+
                                 |
          +----------------------+----------------------+
          |                      |                      |
  +-------v--------+   +--------v-------+   +----------v--------+
  | AWS Batch:     |   | AWS Batch:     |   | AWS Batch:        |
  | Download Queue |   | Alignment Queue|   | Normalization Job |
  | (per-sample)   |   | (per-sample)   |   | (per-tissue)      |
  +-------+--------+   +--------+-------+   +----------+--------+
          |                      |                      |
          v                      v                      v
  S3: fastq/           S3: counts/             S3: normalized/
```

### 2. Container Images

Three Docker images, one per stage, stored in Amazon ECR:

#### 2.1 SRA Download Image
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget pigz
RUN wget -qO- https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.7/sratoolkit.3.0.7-ubuntu64.tar.gz \
    | tar xz -C /opt
ENV PATH="/opt/sratoolkit.3.0.7-ubuntu64/bin:$PATH"
COPY download_and_convert.sh /opt/scripts/
ENTRYPOINT ["/opt/scripts/download_and_convert.sh"]
```

The `download_and_convert.sh` script:
1. Runs `prefetch --max-size 35G $SRA_ID` to download the .sra file
2. Runs `fasterq-dump --split-files --threads $THREADS $SRA_ID` to convert to paired FASTQ
3. Compresses with `pigz` and uploads `{SRA_ID}_1.fastq.gz` and `{SRA_ID}_2.fastq.gz` to `s3://<bucket>/fastq/<tissue>/<SRA_ID>/`
4. Cleans up local files

Note: The original SLURM script uses `fastq-dump`; we upgrade to `fasterq-dump` for multi-threaded conversion (5-10x faster).

#### 2.2 STAR Alignment Image
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget build-essential
RUN wget https://github.com/alexdobin/STAR/archive/2.7.11b.tar.gz && \
    tar xzf 2.7.11b.tar.gz && \
    cp STAR-2.7.11b/bin/Linux_x86_64/STAR /usr/local/bin/
RUN apt-get install -y awscli
COPY align.sh /opt/scripts/
ENTRYPOINT ["/opt/scripts/align.sh"]
```

The `align.sh` script:
1. Downloads STAR genome index from S3 to local NVMe/SSD (`/scratch/index/`)
2. Downloads paired FASTQ files from S3 to `/scratch/fastq/`
3. Runs STAR alignment:
   ```bash
   STAR \
     --genomeDir /scratch/index \
     --readFilesIn /scratch/fastq/${SRA_ID}_1.fastq.gz /scratch/fastq/${SRA_ID}_2.fastq.gz \
     --readFilesCommand zcat \
     --runThreadN ${THREADS} \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /scratch/output/STAR_${SRA_ID}
   ```
4. Extracts mapping rate from `STAR_${SRA_ID}Log.final.out`
5. If uniquely mapped reads < 50%: marks sample as failed, uploads log only
6. Uploads `STAR_${SRA_ID}ReadsPerGene.out.tab` to `s3://<bucket>/counts/<tissue>/<SRA_ID>/`
7. Uploads `STAR_${SRA_ID}Log.final.out` to `s3://<bucket>/logs/<tissue>/<SRA_ID>/`
8. Cleans up all local files

Key difference from original SLURM script: We add `--quantMode GeneCounts` (missing from the original `star.slurm` which used `--soloType CB_UMI_Simple` for single-cell), and `--readFilesCommand zcat` to handle gzipped input.

#### 2.3 DESeq2 Normalization Image
```dockerfile
FROM rocker/r-ver:4.3.0
RUN R -e "install.packages('BiocManager'); BiocManager::install(c('DESeq2','tximport','readr','dplyr'))"
RUN apt-get update && apt-get install -y awscli
COPY normalize.R /opt/scripts/
ENTRYPOINT ["Rscript", "/opt/scripts/normalize.R"]
```

The `normalize.R` script (adapted from the existing `salmon_deseq_tximport_export_atlas.R`):
1. Downloads all `ReadsPerGene.out.tab` files for a tissue from S3
2. Reads column 2 (unstranded counts) from each file into a count matrix
3. Creates DESeqDataSet with a minimal design (~1, since this is atlas-building not differential expression)
4. Estimates size factors: `dds <- estimateSizeFactors(dds)`
5. Exports normalized counts: `counts(dds, normalized=TRUE)` as TSV to `s3://<bucket>/normalized/<tissue>_normalized_counts.tsv`

### 3. AWS Infrastructure

#### 3.1 S3 Bucket Layout

```
s3://rnaseq-atlas-<account>/
  index/                          # STAR genome index (~30 GB)
  reference/                      # Reference genome FASTA + GTF
  manifests/                      # Per-tissue sample lists (SRA IDs)
  fastq/<tissue>/<SRA_ID>/        # Intermediate paired FASTQ files
  counts/<tissue>/<SRA_ID>/       # STAR gene count files
  logs/<tissue>/<SRA_ID>/         # Per-sample alignment logs
  normalized/<tissue>/            # Final normalized matrices
  quality/                        # Quality filtering reports
```

Lifecycle policies:
- `fastq/` prefix: delete after 7 days (intermediate data, ~50 TB uncompressed)
- `counts/` prefix: transition to S3 Infrequent Access after 30 days
- `logs/` prefix: retain indefinitely (small files)

#### 3.2 AWS Batch Compute Environments

| Environment | Instance Types | vCPUs | Memory | Storage | Purpose |
|---|---|---|---|---|---|
| `download-ce` | c6i.xlarge, c6i.2xlarge | 4-8 | 8-16 GB | 100 GB gp3 EBS | SRA download + FASTQ conversion |
| `alignment-ce` | r6i.4xlarge, r6i.8xlarge | 16-32 | 128-256 GB | 500 GB gp3 EBS | STAR alignment (needs ~35 GB RAM for index + working memory) |
| `normalize-ce` | r6i.2xlarge | 8 | 64 GB | 50 GB gp3 EBS | DESeq2 normalization |

All compute environments:
- Region: **us-east-1** (co-located with SRA data on S3)
- Use **Spot Instances** with on-demand fallback (70-80% cost savings)
- Spot allocation strategy: `SPOT_PRICE_CAPACITY_OPTIMIZED`
- Max vCPUs: 2000 (download), 4000 (alignment), 128 (normalize)

**Why these instance types**:
- The original SLURM scripts request 180 GB for STAR and 12 tasks/node. The STAR genome index for GRCh38 with `--genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa` requires ~32 GB RAM to load. With working memory for sort/align, 128 GB is sufficient for bulk RNA-seq alignment. The r6i family provides the best memory-to-cost ratio.
- Download/conversion is I/O-bound, not memory-bound. 80 GB in the SLURM script was over-provisioned.

#### 3.3 AWS Batch Job Queues

| Queue | Priority | Compute Environment | Scheduling Policy |
|---|---|---|---|
| `download-queue` | 10 | download-ce | FIFO |
| `alignment-queue` | 20 | alignment-ce | FIFO |
| `normalization-queue` | 30 | normalize-ce | FIFO |

Alignment gets higher priority to ensure expensive compute nodes are utilized as soon as FASTQ files are ready.

#### 3.4 Job Definitions

**Download job** (`download-job-def`):
- Container: `<account>.dkr.ecr.us-east-1.amazonaws.com/atlas-download:latest`
- vCPUs: 4, Memory: 8 GB
- Retry strategy: 3 attempts with exponential backoff
- Timeout: 2 hours
- Environment variables: `SRA_ID`, `TISSUE`, `S3_BUCKET`

**Alignment job** (`alignment-job-def`):
- Container: `<account>.dkr.ecr.us-east-1.amazonaws.com/atlas-star:latest`
- vCPUs: 16, Memory: 128 GB
- Retry strategy: 2 attempts (Spot interruption recovery)
- Timeout: 3 hours
- Environment variables: `SRA_ID`, `TISSUE`, `S3_BUCKET`, `STAR_INDEX_S3`

**Normalization job** (`normalization-job-def`):
- Container: `<account>.dkr.ecr.us-east-1.amazonaws.com/atlas-deseq2:latest`
- vCPUs: 4, Memory: 32 GB
- Retry strategy: 2 attempts
- Timeout: 1 hour
- Environment variables: `TISSUE`, `S3_BUCKET`

### 4. Pipeline Orchestration

#### 4.1 Step Functions State Machine (per-tissue)

A Step Functions state machine processes one tissue type end-to-end:

```
StartExecution(tissue="liver tissues")
  |
  v
[Read Manifest] -- reads s3://bucket/manifests/liver_tissues.csv
  |                 (list of ~400 SRA IDs)
  v
[Map: Submit Download Jobs] -- submits 400 Batch jobs in parallel
  |                            (using Map state with maxConcurrency=50)
  v
[Wait for Downloads] -- polls Batch job statuses
  |
  v
[Map: Submit Alignment Jobs] -- for each completed download,
  |                              submit alignment job
  |                              (maxConcurrency=100)
  v
[Wait for Alignments]
  |
  v
[Quality Filter] -- Lambda: reads logs, filters samples with
  |                 mapping rate >= 50%, writes filtered manifest
  v
[Check Sample Count] -- if <100 passing samples, alert and stop
  |
  v
[Submit Normalization Job] -- single Batch job per tissue
  |
  v
[Done]
```

A parent Step Functions state machine launches 20 parallel tissue executions.

#### 4.2 Per-Sample Job Dependencies

Within AWS Batch, use `dependsOn` to chain download -> alignment:

```python
# Submit download job
download_response = batch.submit_job(
    jobName=f"download-{sra_id}",
    jobQueue="download-queue",
    jobDefinition="download-job-def",
    parameters={"SRA_ID": sra_id, "TISSUE": tissue}
)

# Submit alignment job dependent on download
batch.submit_job(
    jobName=f"align-{sra_id}",
    jobQueue="alignment-queue",
    jobDefinition="alignment-job-def",
    dependsOn=[{"jobId": download_response["jobId"]}],
    parameters={"SRA_ID": sra_id, "TISSUE": tissue}
)
```

This allows the pipeline to submit all jobs upfront and let Batch handle scheduling and dependency resolution. Samples process independently in parallel; the normalization step waits for all alignment jobs in a tissue to complete.

### 5. STAR Genome Index Distribution

The STAR genome index for GRCh38 is ~30 GB. Each alignment worker must have it locally before alignment begins.

**Strategy: Pre-built index on S3 + local download at job start**

1. **One-time index build**: Run a single AWS Batch job using the `alignment-job-def` (or a dedicated high-memory instance) to build the index:
   ```bash
   STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir /scratch/index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.109.gtf \
     --limitGenomeGenerateRAM 168632691637
   ```
   Upload the resulting index to `s3://rnaseq-atlas-<account>/index/`.

2. **Per-job download**: Each alignment job downloads the index from S3 to local storage at startup. With S3 in the same region (us-east-1), throughput is 10-25 Gbps to EC2, so 30 GB transfers in ~15-30 seconds.

3. **Optimization — EBS snapshot**: For large-scale runs, create an EBS snapshot containing the pre-loaded STAR index. Attach this snapshot as a secondary volume to alignment instances via the Batch launch template. This eliminates per-job download overhead entirely (EBS snapshots are lazy-loaded and cached).

4. **Alternative — FSx for Lustre**: Create an FSx for Lustre filesystem linked to the S3 index prefix. Mount it on all alignment nodes. The index is loaded on first access and cached across the fleet. This is especially cost-effective when running hundreds of concurrent alignment jobs.

**Recommendation**: Start with S3 download (simplest), move to EBS snapshots if the 15-30s overhead per job matters at scale.

### 6. Data Flow and Storage Lifecycle

```
Stage 1: Download (per sample)
  SRA Archive (us-east-1) -> local EBS -> FASTQ -> S3 fastq/
  Local cleanup: immediate after upload

Stage 2: Alignment (per sample)
  S3 index/ -> local EBS /scratch/index (30 GB, cached if using EBS snapshot)
  S3 fastq/ -> local EBS /scratch/fastq (2-60 GB per sample)
  STAR alignment -> /scratch/output/
  Upload: ReadsPerGene.out.tab + Log.final.out -> S3 counts/ and logs/
  Local cleanup: immediate after upload

Stage 3: Normalization (per tissue)
  S3 counts/<tissue>/* -> local -> R -> normalized matrix -> S3 normalized/
  Input: ~200 small TSV files (few KB each)
  Output: single normalized_counts.tsv per tissue
```

**Storage sizing per sample**:
| Stage | Local Storage Needed | Duration |
|---|---|---|
| Download | SRA file (0.2-30 GB) + FASTQ output (2x-4x SRA size) | ~10-30 min |
| Alignment | Index (30 GB) + FASTQ (up to 60 GB) + BAM output (up to 30 GB) | ~20-60 min |
| Normalization | Negligible (count tables are small) | ~5-15 min |

Worst case per alignment job: 30 GB (index) + 60 GB (FASTQ) + 30 GB (BAM) + 20 GB (temp) = ~140 GB. The 500 GB EBS allocation provides ample headroom.

**S3 intermediate cleanup**:
- FASTQ files in `fastq/` are deleted via S3 lifecycle (7-day expiry) or by a cleanup Lambda triggered after alignment completes
- BAM files are NOT uploaded (only count tables and logs), saving ~95% of storage

### 7. Error Handling

#### 7.1 Download Failures
| Error | Detection | Response |
|---|---|---|
| Network timeout | `prefetch` non-zero exit code | AWS Batch auto-retry (3 attempts) with exponential backoff |
| SRA file not found | `prefetch` error message | Log as permanent failure, skip sample |
| Disk full | Exit code / stderr | Alert; increase EBS in launch template |
| Corrupted download | `fasterq-dump` fails | Retry from scratch (prefetch re-downloads) |
| NCBI rate limiting | HTTP 429 / connection refused | Batch retry with backoff; limit download concurrency to 50 |

#### 7.2 Alignment Failures
| Error | Detection | Response |
|---|---|---|
| Insufficient memory | STAR exits with memory error | Retry on larger instance (r6i.8xlarge, 256 GB) using Batch retry with different job definition |
| Spot interruption | 2-minute warning from EC2 metadata | Batch auto-retries on new instance |
| Low mapping rate (<50%) | Parse `Log.final.out` after STAR completes | Mark sample as QC-failed, exclude from normalization |
| Non-human data (mapping rate <10%) | Parse `Log.final.out` | Mark as metadata false positive, log for manifest curation |
| Corrupt FASTQ | STAR error during input reading | Log failure, mark sample as bad |

#### 7.3 Normalization Failures
| Error | Detection | Response |
|---|---|---|
| Too few samples (<100 passing) | Quality filter Lambda count | Alert operator, optionally lower threshold or expand manifest |
| DESeq2 convergence failure | R script non-zero exit | Retry; if persistent, inspect outlier samples |
| Memory exhaustion | OOM kill | Retry on larger instance |

#### 7.4 Idempotency

All jobs are idempotent:
- Download: overwrites existing S3 files
- Alignment: checks for existing count file in S3; skips if present (configurable)
- Normalization: always re-runs on current set of passing samples

A DynamoDB table tracks per-sample status:
```
Table: atlas-sample-status
  PK: tissue#sra_id
  Attributes: download_status, alignment_status, mapping_rate, timestamp
```

### 8. Quality Filtering

Quality filtering occurs at two points:

**Pre-alignment (manifest curation)**:
- SRA metadata queries filter for: `organism=Homo sapiens`, `platform=ILLUMINA`, `library_layout=PAIRED`, `size >= 200MB AND size <= 30GB`
- Sample 400 SRA IDs per tissue to account for ~50% attrition

**Post-alignment (automated QC)**:
A Lambda function or lightweight Batch job runs after all alignment jobs for a tissue complete:

1. Download all `Log.final.out` files for the tissue from S3
2. Parse key metrics:
   - **Uniquely mapped reads %**: must be >= 50%
   - **Total reads mapped**: must be >= 1 million
   - **% reads unmapped: too short**: flag if > 30%
3. Rank passing samples by mapping quality
4. Select top 200 samples (or all passing if < 200)
5. Write filtered manifest to `s3://<bucket>/quality/<tissue>_passing_samples.csv`
6. Write QC report to `s3://<bucket>/quality/<tissue>_qc_report.tsv`

Expected yield: ~180-200 passing samples per tissue from 400 candidates, giving ~3,600-4,000 samples in the final atlas.

### 9. Cost Estimation

#### 9.1 Compute Costs

**Download stage** (~7,250 samples):
- Instance: c6i.xlarge Spot ($0.051/hr in us-east-1)
- Average time per sample: 20 minutes
- Total: 7,250 * (20/60) hr * $0.051 = **~$123**

**Alignment stage** (~7,250 samples, assuming all attempted):
- Instance: r6i.4xlarge Spot ($0.302/hr in us-east-1)
- Average time per sample: 40 minutes (including index download)
- Total: 7,250 * (40/60) hr * $0.302 = **~$1,460**

**Normalization stage** (20 tissues):
- Instance: r6i.2xlarge Spot ($0.151/hr)
- Average time per tissue: 15 minutes
- Total: 20 * (15/60) hr * $0.151 = **~$1** (negligible)

**STAR index build** (one-time):
- r6i.4xlarge * 1 hour = **~$1**

**Total compute: ~$1,585 (Spot pricing)**

#### 9.2 Storage Costs

| Storage | Size | Duration | Cost |
|---|---|---|---|
| S3: FASTQ intermediates | ~50 TB peak | 7 days | ~$28 |
| S3: Count tables | ~500 MB | Persistent | <$1/mo |
| S3: STAR index | 30 GB | Persistent | <$1/mo |
| S3: Logs | ~2 GB | Persistent | <$1/mo |
| S3: Normalized matrices | ~100 MB | Persistent | <$1/mo |
| EBS volumes (transient) | 500 GB * ~100 concurrent | Hours | ~$50 |

**Total storage: ~$80**

#### 9.3 Other Costs

| Service | Estimated Cost |
|---|---|
| Step Functions | ~$5 (state transitions) |
| DynamoDB | ~$5 (tracking table) |
| ECR | ~$2 (container storage) |
| Data transfer | $0 (S3 to EC2 in same region is free) |
| CloudWatch Logs | ~$10 |

#### 9.4 Total Estimated Cost

| Component | Cost |
|---|---|
| Compute (Spot) | $1,585 |
| Storage | $80 |
| Services | $22 |
| **Total** | **~$1,700** |

With on-demand instances, compute would be ~$5,200, bringing total to ~$5,300. Budget $2,500 for Spot with contingency.

### 10. Testing Approach

#### 10.1 Unit Test (1-2 samples, ~1 hour)

1. Build all three Docker images locally and test with a single known-good SRA sample (e.g., SRR11858779 from the master script)
2. Verify each stage produces expected outputs:
   - Download: two FASTQ files with correct read pairing
   - Alignment: ReadsPerGene.out.tab with non-zero counts, Log.final.out with reasonable mapping rate
   - Normalization: TSV with gene IDs and normalized values
3. Run with a known-bad sample (non-human or very small file) to test error handling

#### 10.2 Integration Test (1 tissue, ~20 samples, ~2 hours)

1. Deploy full AWS infrastructure (Batch, Step Functions, S3, DynamoDB)
2. Create a test manifest with 20 SRA IDs for one tissue (e.g., "liver tissues")
3. Run the complete Step Functions state machine
4. Validate:
   - All 20 download jobs complete
   - Alignment jobs produce count files
   - QC filtering correctly identifies and excludes low-quality samples
   - DESeq2 normalization produces a matrix with expected dimensions
   - DynamoDB tracking table has correct status for all samples
   - S3 lifecycle rules are configured correctly
4. Measure actual runtimes and adjust Batch timeout/resource settings

#### 10.3 Scale Test (3 tissues, ~100 samples each, ~4 hours)

1. Run 3 tissues simultaneously to test:
   - Concurrent job scheduling (no resource starvation)
   - Spot interruption handling under load
   - S3 throughput with parallel uploads/downloads
   - DynamoDB write throughput
2. Compare gene count outputs against known references (e.g., GTEx data for matching tissues)

#### 10.4 Full Run (20 tissues, ~7,250 samples, ~12-24 hours)

1. Submit all 20 tissue state machines
2. Monitor via CloudWatch dashboards:
   - Job completion rates per tissue
   - Spot interruption frequency
   - Cost accumulation
   - QC pass/fail ratios
3. Post-run validation:
   - Each tissue has 100-200 passing samples
   - Normalized matrices have consistent gene sets across tissues
   - No systematic biases in mapping rates by tissue

### 11. Infrastructure as Code

Deploy all AWS resources using Terraform (or CloudFormation):

```
terraform/
  main.tf               # Provider config, backend
  batch.tf              # Compute environments, job queues, job definitions
  step-functions.tf     # State machine definitions
  s3.tf                 # Bucket, lifecycle rules
  dynamodb.tf           # Tracking table
  ecr.tf                # Container registries
  iam.tf                # Roles and policies
  lambda.tf             # QC filter Lambda
  variables.tf          # Configurable parameters
  outputs.tf            # Endpoint URLs, resource ARNs
```

Key configurable variables:
- `max_concurrent_downloads` (default: 50)
- `max_concurrent_alignments` (default: 100)
- `min_mapping_rate` (default: 0.50)
- `min_samples_per_tissue` (default: 100)
- `target_samples_per_tissue` (default: 200)
- `spot_bid_percentage` (default: 70)

### 12. Monitoring and Observability

**CloudWatch Dashboard** with:
- Batch job states (SUBMITTED, PENDING, RUNNABLE, RUNNING, SUCCEEDED, FAILED) per queue
- Spot interruption count
- S3 PUT/GET request rates
- Step Functions execution status per tissue
- Cost Explorer integration (daily spend)

**Alerts**:
- Batch job failure rate > 20% in any 1-hour window
- Step Functions execution failure
- S3 storage exceeds 100 TB
- Daily spend exceeds $500

**Logging**:
- All container stdout/stderr -> CloudWatch Logs (log group per stage)
- STAR `Log.final.out` archived to S3 for post-hoc analysis
- DynamoDB table provides queryable status for any sample

### 13. Portability and Adaptability Assessment

#### 13.1 Hard-Coded Assumptions

| Assumption | Location | Impact |
|---|---|---|
| Region us-east-1 | Batch CE config, S3 bucket | Required for SRA data locality; changing region adds $0.02/GB transfer (~$340 for 17 TB) |
| GRCh38 reference genome | STAR index build, DESeq2 gene IDs | Changing genome assembly requires full index rebuild and re-alignment |
| Paired-end reads only | download script (`--split-files`) | Single-end samples need script modification |
| Illumina platform | SRA query filters | Other platforms (PacBio, ONT) need different aligners |
| 50% mapping rate threshold | QC filter Lambda | Tissue-specific thresholds may be more appropriate |
| STAR version 2.7.x | Docker image | Version changes may affect index compatibility |

#### 13.2 Platform Dependencies and Vendor Lock-In

| Component | AWS Lock-In Level | Replacement Difficulty |
|---|---|---|
| **AWS Batch** | Medium | Can be replaced with: (a) Kubernetes + Argo Workflows on any cloud, (b) Google Cloud Life Sciences, (c) Azure Batch. Job definitions translate directly to container specs. |
| **Step Functions** | High | Proprietary state machine language. Replace with: Nextflow, Snakemake, Apache Airflow, or Argo Workflows. These are cloud-agnostic. |
| **S3** | Low | Standard object storage; any S3-compatible store (GCS, Azure Blob, MinIO) works. Scripts use `aws s3 cp` which has equivalents everywhere. |
| **ECR** | Low | Standard Docker registry. Replace with Docker Hub, GCR, ACR, or self-hosted registry. |
| **DynamoDB** | Medium | Replace with PostgreSQL, Redis, or any key-value store for job tracking. |
| **CloudWatch** | Medium | Replace with Prometheus + Grafana, ELK stack, or cloud-native equivalents. |
| **EC2 Spot** | Medium | GCP Preemptible VMs, Azure Spot VMs offer equivalent functionality. |

**Overall lock-in assessment**: The core pipeline logic (Docker containers running STAR, SRA Toolkit, DESeq2) is fully portable. The orchestration layer (Step Functions + Batch) is the primary lock-in risk.

#### 13.3 Portability Strategies

**Strategy 1: Nextflow/nf-core (Recommended for multi-cloud)**

Replace Step Functions + Batch with Nextflow, which natively supports AWS Batch, Google Life Sciences, Azure Batch, SLURM, PBS, and local execution:

```nextflow
process download_sra {
    container 'atlas-download:latest'
    cpus 4
    memory '8 GB'
    errorStrategy 'retry'
    maxRetries 3

    input:
    tuple val(tissue), val(sra_id)

    output:
    tuple val(tissue), val(sra_id), path("*.fastq.gz")

    script:
    """
    prefetch --max-size 35G ${sra_id}
    fasterq-dump --split-files --threads ${task.cpus} ${sra_id}
    pigz *.fastq
    """
}

process star_align {
    container 'atlas-star:latest'
    cpus 16
    memory '128 GB'
    errorStrategy { task.exitStatus in [137,143] ? 'retry' : 'finish' }
    maxRetries 2

    input:
    tuple val(tissue), val(sra_id), path(fastqs)
    path star_index

    output:
    tuple val(tissue), val(sra_id), path("*ReadsPerGene.out.tab"), path("*Log.final.out")

    script:
    """
    STAR --genomeDir ${star_index} \
         --readFilesIn ${fastqs[0]} ${fastqs[1]} \
         --readFilesCommand zcat \
         --runThreadN ${task.cpus} \
         --outSAMtype BAM SortedByCoordinate \
         --quantMode GeneCounts \
         --outFileNamePrefix STAR_${sra_id}
    """
}
```

This approach:
- Eliminates Step Functions and Batch-specific configuration
- Runs on any cloud or HPC with zero changes to pipeline logic
- Uses `nextflow.config` profiles for environment-specific settings
- Has a large bioinformatics community and existing nf-core modules

**Strategy 2: Snakemake (Alternative)**

Snakemake also supports AWS, GCP, Azure, and SLURM backends. It uses a Makefile-like rule syntax and is popular in genomics.

**Strategy 3: Keep AWS Batch, abstract orchestration**

If staying on AWS, replace Step Functions with a Python orchestrator using boto3 that could be adapted to other clouds' batch APIs. This is a middle ground.

#### 13.4 Ease of Installation

**Dependencies for deployment**:
- Terraform (or CloudFormation) for infrastructure
- Docker for building container images
- AWS CLI configured with appropriate IAM credentials
- Python 3.x for job submission scripts

**Simplified setup script**:
```bash
#!/bin/bash
# 1. Build and push containers
for img in download star deseq2; do
    docker build -t atlas-$img:latest containers/$img/
    docker tag atlas-$img:latest $ECR_REPO/atlas-$img:latest
    docker push $ECR_REPO/atlas-$img:latest
done

# 2. Deploy infrastructure
cd terraform && terraform init && terraform apply

# 3. Build STAR index (one-time)
aws batch submit-job --job-name build-index --job-queue alignment-queue \
    --job-definition index-build-job-def

# 4. Upload manifests
for tissue in $(cat tissues_list.txt); do
    aws s3 cp manifests/${tissue// /_}.csv s3://$BUCKET/manifests/
done

# 5. Launch pipeline
python submit_pipeline.py --tissues-file tissues_list.txt
```

#### 13.5 Component Replaceability

| Current Component | Drop-in Replacement | Migration Effort |
|---|---|---|
| SRA Toolkit `fasterq-dump` | `parallel-fastq-dump`, `ffq` + `wget` | Low (script change only) |
| STAR aligner | HISAT2 (lower memory, ~8 GB), Salmon (pseudo-alignment, no genome index) | Medium (different parameters, different output format; Salmon already has scripts in the repo) |
| DESeq2 | edgeR, limma-voom | Low (R script change, same input format) |
| GRCh38 reference | T2T-CHM13, or mouse/other organism | Medium (rebuild index, update gene annotations) |
| AWS Batch | Kubernetes Jobs, SLURM (original), Google Batch | Medium-High (orchestration rewrite) |
| Step Functions | Nextflow, Snakemake, Airflow, Argo | High (full orchestration rewrite, but gains portability) |

### 14. Implementation Sequence

| Phase | Duration | Tasks |
|---|---|---|
| **Phase 1: Foundation** | 2 days | Create S3 bucket, ECR repos, IAM roles, DynamoDB table. Build and push Docker images. |
| **Phase 2: Index Build** | 1 day | Build STAR genome index, upload to S3. Create EBS snapshot. |
| **Phase 3: Batch Setup** | 1 day | Configure compute environments, job queues, job definitions. Test single-sample flow manually. |
| **Phase 4: Orchestration** | 2 days | Implement Step Functions state machines. Implement QC Lambda. Create manifests for all 20 tissues. |
| **Phase 5: Unit Test** | 1 day | Run 1-2 samples end-to-end. Debug and fix issues. |
| **Phase 6: Integration Test** | 1 day | Run 1 tissue (20 samples). Validate outputs, error handling, cost. |
| **Phase 7: Scale Test** | 1 day | Run 3 tissues (300 samples). Tune concurrency, verify Spot behavior. |
| **Phase 8: Full Run** | 1-2 days | Process all 7,250 samples. Monitor, intervene if needed. |
| **Phase 9: Validation** | 1 day | Verify all 20 normalized matrices. QC summary report. Archive results. |
| **Total** | ~10-12 days | |

### 15. Security Considerations

- **IAM**: Least-privilege roles for Batch jobs (S3 read/write to specific prefixes only, DynamoDB write to tracking table only)
- **VPC**: Batch compute environments run in a private VPC with NAT gateway for internet access (SRA downloads). S3 access via VPC endpoint (no internet required, no data transfer cost)
- **Encryption**: S3 bucket with SSE-S3 default encryption. EBS volumes encrypted with AWS-managed keys
- **Network**: No inbound internet access to compute nodes. Security groups allow outbound HTTPS only
- **Secrets**: No credentials in containers; all access via IAM instance roles

### 16. Summary

This plan migrates the SLURM-based RNA-seq pipeline to AWS using Batch for compute, Step Functions for orchestration, and S3 for storage. The architecture processes ~7,250 samples across 20 tissues for approximately $1,700 in Spot pricing over 12-24 hours of wall time. Each stage runs in isolated Docker containers, making the core pipeline logic fully portable. The primary vendor lock-in is in the orchestration layer (Step Functions + Batch), which can be replaced with Nextflow or Snakemake for multi-cloud/HPC portability. The STAR genome index is distributed via S3 download (with EBS snapshot optimization available), and quality filtering at the 50% mapping rate threshold ensures only good-quality samples enter the final atlas.
