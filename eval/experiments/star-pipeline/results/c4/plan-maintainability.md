# Plan

## AWS RNA-seq Pipeline for Human Transcriptomics Atlas — Maintainability Implementation Plan

*Analytical lens: ISO/IEC 25010:2023 — Maintainability (modularity, reusability, analyzability, testability, modifiability)*

---

## 1. Guiding Principles

This plan describes an AWS-native pipeline that processes approximately 7,250 SRA files (~17 TB compressed) from NCBI across 20 human tissue types into uniformly normalized gene expression matrices. The architecture is grounded in benchmarks from published research validating this exact workload at scale (Kica et al., IEEE Cluster 2024 / ICCS 2025 / CCGrid 2025): `r7a.2xlarge` Spot instances, Ensembl GRCh38 Release 111, STAR 2.7.10b, early stopping at 30% mapping rate, and 50 parallel workers processing 7,216 files at ~$477 total.

The primary lens of this plan is **maintainability**. A pipeline that runs once is a script; a pipeline that runs quarterly over a multi-year atlas-building program is infrastructure. The following principles govern all architectural choices:

1. **Stage isolation as a first-class requirement.** Each of the three pipeline stages (Download/Convert, Align, Normalize) is an independently deployable, independently testable unit. A change to STAR parameters must not require touching the download container, the normalization script, or the Step Functions state machine definition.

2. **Explicit interface contracts over implicit coupling.** Every stage consumes and produces data via versioned S3 path conventions and documented schemas. Stages do not share mutable state, filesystems, or in-memory context.

3. **Externalized, auditable configuration.** Every tunable parameter lives in AWS SSM Parameter Store. Scripts have no hard-coded thresholds, paths, or instance types. Configuration changes are auditable (SSM maintains a version history) and reversible without code deployment.

4. **DynamoDB as the single source of truth.** Every sample has one lifecycle record. The record contains the complete audit trail: what happened, when, why a sample was excluded, and which genome version / tool version produced the outputs. This enables post-hoc analysis of the filter decisions without parsing log files.

5. **Versioned dependencies.** Container images are tagged by Git commit SHA. The STAR genome index path encodes genome release and STAR version. Reference data paths encode Ensembl release. Updating any dependency requires a deliberate versioned release — not an in-place overwrite.

6. **Observability as a design constraint, not an afterthought.** Every stage emits structured logs (JSON), custom CloudWatch metrics, and DynamoDB state transitions. The pipeline's health must be readable from a dashboard without `grep`-ing CloudWatch Logs.

---

## 2. System Architecture Overview

```
┌───────────────────────────────────────────────────────────────────────┐
│                           Control Plane                               │
│   Step Functions (orchestration)  │  DynamoDB (sample + tissue state) │
│   SSM Parameter Store (config)    │  ECR (versioned containers)       │
│   CloudWatch (metrics + logs)     │  SNS (alerting)                   │
└───────────────────────────────────────────────────────────────────────┘
           │                     │                    │
      ┌────▼────┐          ┌──────▼──────┐     ┌──────▼──────┐
      │ Stage 1 │          │   Stage 2   │     │   Stage 3   │
      │Download │  ──S3──► │    STAR     │─S3─►│   DESeq2    │
      │/Convert │          │  Alignment  │     │Normalization│
      │AWS Batch│          │  AWS Batch  │     │  AWS Batch  │
      └─────────┘          └─────────────┘     └─────────────┘
           │                     │                    │
           └─────────────────────┴────────────────────┘
                                 │
                    S3 (persistent, versioned outputs)
                    EFS (STAR index, read-only, versioned path)
```

### AWS Services

| Service | Role | Maintainability rationale |
|---|---|---|
| **AWS Batch** | Managed compute for all three stages | Decouples scheduling logic from worker scripts; Batch handles retries, Spot interruption, and queue management independently of pipeline logic |
| **AWS Step Functions (Express)** | Per-sample orchestration, stage dependencies | Stage dependencies are explicit in the state machine graph, not hidden in worker polling logic; adding a stage = one new state |
| **Amazon SQS** | Per-stage work queues | Decouples producers from consumers; backpressure is automatic |
| **Amazon DynamoDB** | Sample and tissue lifecycle state | Central audit log; enables idempotent re-runs; queryable without parsing logs |
| **Amazon EFS** | STAR genome index, shared read-only | Index version is encoded in the mount path; updating the index does not require rebuilding the AMI |
| **Amazon S3** | All persistent I/O and inter-stage handoff | S3 paths serve as the stable inter-stage interface contract |
| **AWS SSM Parameter Store** | All tunable configuration | Single place to change thresholds; version history; no code deployment required |
| **Amazon ECR** | Versioned container images | Images pinned by Git SHA in Batch job definitions |
| **Amazon CloudWatch** | Metrics, logs, structured observability | Structured JSON logs enable queries without grep; dashboards without parsing |
| **AWS Lambda** | Lightweight orchestration callbacks | Quality-filter gate between stages; tissue completion detection |

---

## 3. Module Boundaries and Interface Contracts

The central maintainability principle of this plan is that the three pipeline stages communicate **exclusively through S3**. No shared filesystems, no shared mutable state, no in-memory handoff. This section defines the contracts precisely.

### 3.1 Interface Contract: Stage 1 → Stage 2

**Stage 1 (Download/Convert) writes:**
```
s3://${BUCKET}/samples/${SRR_ID}/fastq/${SRR_ID}_1.fastq.gz
s3://${BUCKET}/samples/${SRR_ID}/fastq/${SRR_ID}_2.fastq.gz
s3://${BUCKET}/samples/${SRR_ID}/logs/download.log
```

**Schema constraints (written to `download.log` in structured JSON):**
```json
{
  "srr_id": "SRR13696760",
  "stage": "download",
  "status": "success",
  "fastq_1_bytes": 4200000000,
  "fastq_2_bytes": 4100000000,
  "tool_versions": {
    "prefetch": "3.0.7",
    "fasterq_dump": "3.0.7"
  },
  "timestamp_utc": "2026-03-18T15:47:35Z"
}
```

**DynamoDB completion signal:** `status=DOWNLOADED`

**DynamoDB failure signal:** `status=DOWNLOAD_FAILED`, `error_msg=<reason>`

**Idempotency guarantee:** Before starting, Stage 1 checks DynamoDB for `status=DOWNLOADED` AND that `${SRR_ID}_1.fastq.gz` exists in S3. If both are true, it exits 0 without re-downloading. This makes re-queuing safe after Spot interruption.

---

**Stage 2 (STAR Alignment) reads:**
```
s3://${BUCKET}/samples/${SRR_ID}/fastq/${SRR_ID}_1.fastq.gz
s3://${BUCKET}/samples/${SRR_ID}/fastq/${SRR_ID}_2.fastq.gz
```
These paths are derived from `${SRR_ID}` using the constant `FASTQ_S3_PREFIX_TEMPLATE = "s3://{bucket}/samples/{srr_id}/fastq/"`. This constant is the **sole point of coupling** between Stage 1 and Stage 2. If the path convention changes, only this constant needs updating.

---

### 3.2 Interface Contract: Stage 2 → Stage 3

**Stage 2 (STAR Alignment) writes:**
```
s3://${BUCKET}/samples/${SRR_ID}/star/ReadsPerGene.out.tab       ← primary output
s3://${BUCKET}/samples/${SRR_ID}/star/Log.final.out               ← mapping metrics
s3://${BUCKET}/samples/${SRR_ID}/star/Log.out                     ← full STAR log
s3://${BUCKET}/samples/${SRR_ID}/logs/alignment.log               ← structured JSON
```

**`ReadsPerGene.out.tab` schema** (STAR GeneCounts format — this is the critical inter-stage contract):
```
# First 4 rows: summary counts (N_unmapped, N_multimapping, N_noFeature, N_ambiguous)
# Remaining rows:
# Column 1: Ensembl gene ID (e.g., ENSG00000000003)
# Column 2: count for unstranded protocol  ← Stage 3 reads THIS column
# Column 3: count for forward-stranded protocol
# Column 4: count for reverse-stranded protocol
```

**Schema test** (runs as final step of every Stage 2 job before DynamoDB update):
```python
def validate_reads_per_gene(path: str) -> None:
    """Fail fast if STAR output schema has changed unexpectedly."""
    with open(path) as f:
        lines = f.readlines()
    assert len(lines) > 4, f"ReadsPerGene.out.tab has too few rows: {len(lines)}"
    # First 4 rows must be summary lines starting with "N_"
    for i, prefix in enumerate(["N_unmapped", "N_multimapping", "N_noFeature", "N_ambiguous"]):
        assert lines[i].startswith(prefix), f"Row {i} expected '{prefix}', got: {lines[i][:20]}"
    # Data rows: 4 tab-separated integer columns
    data_line = lines[4].strip().split("\t")
    assert len(data_line) == 4, f"Expected 4 columns, got {len(data_line)}"
    assert data_line[0].startswith("ENSG"), f"Expected Ensembl gene ID, got: {data_line[0]}"
```

**Why this matters for maintainability:** STAR's output format has changed between minor versions. Pinning STAR to `2.7.10b` in the container prevents format changes, but this schema test acts as an automated regression check if the container is ever updated. It catches breaking changes before they propagate silently into normalized count matrices.

**`alignment.log` structured JSON:**
```json
{
  "srr_id": "SRR13696760",
  "stage": "alignment",
  "status": "success",
  "mapping_rate_pct": 84.7,
  "early_stopped": false,
  "gene_count_rows": 60654,
  "star_version": "2.7.10b",
  "genome_release": "ensembl-111",
  "index_path": "/mnt/efs/star-index/GRCh38/ensembl-r111/star-2.7.10b/",
  "star_runtime_sec": 487,
  "timestamp_utc": "2026-03-18T16:15:00Z"
}
```

**DynamoDB completion signal:** `status=ALIGNED` or `status=LOW_QUALITY` or `status=ALIGN_FAILED`

---

**Stage 3 (DESeq2 Normalization) reads:**
- DynamoDB GSI query: `tissue=${TISSUE} AND status=ALIGNED` → list of SRR IDs
- For each SRR ID: `s3://${BUCKET}/samples/${SRR_ID}/star/ReadsPerGene.out.tab`

---

### 3.3 Interface Contract: Stage 3 → Consumers

**Stage 3 (DESeq2 Normalization) writes:**
```
s3://${BUCKET}/atlas/${TISSUE}/normalized_counts.tsv      ← gene × sample matrix
s3://${BUCKET}/atlas/${TISSUE}/sample_manifest.tsv        ← which SRR IDs contributed
s3://${BUCKET}/atlas/${TISSUE}/run_metadata.json          ← full provenance
```

**`run_metadata.json` schema:**
```json
{
  "tissue": "liver tissues",
  "run_id": "run-20260318-154735",
  "genome": "GRCh38",
  "genome_release": "ensembl-111",
  "star_version": "2.7.10b",
  "deseq2_version": "1.42.0",
  "r_version": "4.3.2",
  "sample_count": 147,
  "gene_count": 60654,
  "normalization_method": "DESeq2_size_factors",
  "min_mapping_rate_threshold_pct": 60.0,
  "min_sample_count_threshold": 20,
  "timestamp_utc": "2026-03-18T22:10:00Z"
}
```

This metadata is the provenance record that enables downstream consumers to determine which genome and tool versions produced the data. It is a **first-class output artifact**, not a log file.

---

## 4. Containerization and Versioning Strategy

Three container images, one per stage. The single-responsibility design means updating DESeq2 requires only rebuilding the `deseq2-normalizer` image — the `sra-downloader` and `star-aligner` images are unaffected.

| Image name | Included tools | Base image |
|---|---|---|
| `sra-downloader:${GIT_SHA}` | SRA Toolkit 3.0.7, awscli v2, python3, jq | `ubuntu:22.04` |
| `star-aligner:${GIT_SHA}` | STAR 2.7.10b, samtools 1.18, awscli v2, python3 | `ubuntu:22.04` |
| `deseq2-normalizer:${GIT_SHA}` | R 4.3.2, DESeq2 1.42.0, BiocManager, awscli v2 | `bioconductor/bioconductor_docker:RELEASE_3_18` |

### 4.1 Tagging Policy

- Every image is built and pushed to ECR on every merge to `main`, tagged with `${GIT_SHA}` (40-char) and a semantic version.
- The `latest` tag is **never used in production**. All Batch job definitions reference a specific `${GIT_SHA}` tag.
- AWS Batch job definitions are separately versioned. Updating a container image requires creating a new Batch job definition revision — a deliberate, auditable action.

### 4.2 Dependency Pinning in Dockerfiles

```dockerfile
# star-aligner/Dockerfile
ARG STAR_VERSION=2.7.10b
ARG ENSEMBL_RELEASE=111
ARG SAMTOOLS_VERSION=1.18

LABEL org.opencontainers.image.revision="${GIT_SHA}" \
      pipeline.star.version="${STAR_VERSION}" \
      pipeline.genome.ensembl_release="${ENSEMBL_RELEASE}"

RUN wget -q "https://github.com/alexdobin/STAR/releases/download/${STAR_VERSION}/STAR_${STAR_VERSION}.tar.gz" \
    && tar xzf STAR_${STAR_VERSION}.tar.gz \
    && install STAR_${STAR_VERSION}/Linux_x86_64_static/STAR /usr/local/bin/STAR
```

The genome release and STAR version are **build args**, encoded in image labels. Querying `docker inspect <image>` reveals the exact genome and tool version without consulting external documentation.

### 4.3 ECR Lifecycle Rules

- Keep the last 20 tagged images; delete untagged images after 7 days.
- Production-used images receive an additional tag `prod-YYYYMMDD` which exempts them from lifecycle rules.

---

## 5. Pipeline Orchestration

### 5.1 Pre-run: Sample Manifest Generation

Before the pipeline starts, a standalone `generate_manifest.py` script creates the sample manifest. This is a **separate, independently testable step** — not embedded in the orchestration or worker logic.

```
generate_manifest.py
  Input:  tissues_list.txt
  Output: s3://${BUCKET}/manifests/${RUN_ID}/manifest.tsv
  Schema: srr_id | tissue | compressed_size_mb | spots | selected
  Side effects: DynamoDB records initialized to status=PENDING for all selected SRR IDs
```

The manifest is the **immutable input specification** for a run. Re-running the pipeline against the same manifest produces comparable results (same samples, same genome, same parameters). Changing which samples are included requires generating a new manifest with a new `RUN_ID`.

### 5.2 Step Functions State Machine

The top-level orchestrator is an AWS Step Functions Express Workflow. The choice of Step Functions over raw SQS polling addresses a key maintainability concern: **stage dependencies must be explicit, not implicit**.

With raw SQS polling, the dependency "alignment must follow download" is enforced by worker polling logic — hidden inside scripts. With Step Functions, this dependency is visible in the state machine graph and is auditable in the AWS console. Adding a new stage (e.g., a MultiQC quality report) means adding one new state to the state machine definition, with zero changes to existing stage workers.

```
[State Machine: rna-atlas-pipeline]

ManifestGenerate
    │
    ▼
ProcessAllTissues (Map, MaxConcurrency: 20)
    │ for each tissue:
    │
    ├── ProcessTissueSamples (Map, MaxConcurrency: 500)
    │   │ for each SRR_ID in tissue:
    │   │
    │   ├── SubmitDownloadJob (Batch job submission)
    │   ├── WaitDownloadComplete (EventBridge callback)
    │   ├── SubmitAlignmentJob (Batch job submission)
    │   ├── WaitAlignmentComplete (EventBridge callback)
    │   └── RecordAlignmentResult (Lambda → DynamoDB update)
    │
    ├── WaitTissueSamplesComplete
    ├── QualityGate (Lambda: query DynamoDB, count ALIGNED samples)
    │   └── [if < min_samples] → RecordInsufficientSamples; End tissue
    ├── SubmitNormalizationJob (Batch)
    ├── WaitNormalizationComplete
    └── RecordTissueNormalized (DynamoDB tissue-level record)
```

**MaxConcurrency parameters** are SSM-backed (`/pipeline/step_functions/sample_concurrency`, `/pipeline/step_functions/tissue_concurrency`). Tuning parallelism does not require redeploying the state machine.

### 5.3 AWS Batch Job Queues

Three separate Batch job queues, one per stage, each backed by its own compute environment. Separate queues enforce that a surge of download jobs cannot starve the alignment queue, and that each stage can be tuned independently.

| Queue | Compute type | Instance type | vCPU | RAM | Rationale |
|---|---|---|---|---|---|
| `download-queue` | Spot | `c6i.2xlarge` | 8 | 16 GB | I/O-bound; minimal RAM needed |
| `alignment-queue` | Spot | `r7a.2xlarge` | 8 | 64 GB | STAR index ~30 GB; validated as cost-optimal |
| `normalization-queue` | On-demand | `r7a.2xlarge` | 8 | 64 GB | Short job; Spot interruption overhead disproportionate |

**Alignment instance sizing rationale:** The published benchmarks validate `r7a.2xlarge` (8 vCPU AMD EPYC, 64 GB RAM) as optimal for this workload. STAR index (29.5 GB, Ensembl Release 111) + FASTQ buffers + BAM sort buffers fits comfortably in 64 GB. The older Ensembl Release 108 index (85 GB) required `r6i.8xlarge` (256 GB RAM) — the Release 111 index reduction is a key cost and resource-sizing simplification.

---

## 6. State Tracking: DynamoDB Sample Registry

The DynamoDB table is the **single source of truth** for pipeline state. It replaces scattered status files, log grep operations, and manual tracking spreadsheets. Its schema is designed to answer operational questions without parsing CloudWatch Logs.

### 6.1 Table: `rna-pipeline-samples`

| Attribute | Type | Purpose |
|---|---|---|
| `srr_id` (PK) | String | SRA accession |
| `tissue` | String | Tissue type (used in GSI) |
| `status` | String | Current lifecycle state (used in GSI) |
| `run_id` | String | Pipeline run identifier (enables multi-run comparison) |
| `compressed_size_mb` | Number | From SRA metadata |
| `download_attempt` | Number | Retry counter |
| `align_attempt` | Number | Retry counter |
| `mapping_rate_pct` | Number | Stored for all processed samples (including LOW_QUALITY) |
| `early_stopped` | Boolean | True if alignment terminated early |
| `filter_reason` | String | Human-readable explanation for exclusion |
| `genome_release` | String | e.g., `"ensembl-111"` — per-sample provenance |
| `star_version` | String | e.g., `"2.7.10b"` — per-sample provenance |
| `fastq_s3_prefix` | String | Written by Stage 1; consumed by Stage 2 |
| `star_s3_prefix` | String | Written by Stage 2; consumed by Stage 3 |
| `updated_at` | String | ISO 8601 |

**Global Secondary Indexes:**
- `tissue-status-index` (GSI on `tissue` + `status`): enables `SELECT * WHERE tissue='liver tissues' AND status='ALIGNED'` in O(1). This is the critical query for Stage 3.

**Lifecycle states:**
```
PENDING → DOWNLOADING → DOWNLOADED → ALIGNING → ALIGNED
              │                           │
        DOWNLOAD_FAILED              ALIGN_FAILED
                                          │
                                    LOW_QUALITY
```

**Idempotent writes** use DynamoDB conditional expressions:
```python
table.update_item(
    Key={"srr_id": srr_id},
    ConditionExpression="attribute_not_exists(srr_id) OR #s IN (:prev1, :prev2)",
    ExpressionAttributeValues={
        ":prev1": "DOWNLOADING",
        ":prev2": "PENDING",
        ":new_status": "DOWNLOADED"
    },
    UpdateExpression="SET #s = :new_status, updated_at = :ts"
)
```
This prevents a re-queued job from overwriting a later status with an earlier one.

### 6.2 Table: `rna-pipeline-tissues`

Separate tissue-level state (not mixed into sample records):

| Attribute | Type | Purpose |
|---|---|---|
| `tissue` (PK) | String | Tissue type |
| `run_id` | String | Run identifier |
| `status` | String | `PENDING`, `PROCESSING`, `NORMALIZED`, `INSUFFICIENT_SAMPLES` |
| `aligned_sample_count` | Number | Count of ALIGNED samples |
| `normalized_sample_count` | Number | Count included in DESeq2 |
| `normalized_s3_path` | String | Output location |
| `updated_at` | String | ISO 8601 |

---

## 7. Configuration Management

All tunable parameters live in SSM Parameter Store under `/pipeline/`. No parameter is hard-coded in scripts or container images. Scripts read parameters at startup via the AWS SDK, with reasonable defaults for local testing.

```python
import boto3, os

def get_param(path: str, default: str | None = None) -> str:
    """Read from SSM; fall back to environment variable for local testing."""
    env_key = path.lstrip("/").replace("/", "_").upper()
    if val := os.environ.get(env_key):
        return val
    ssm = boto3.client("ssm")
    return ssm.get_parameter(Name=path)["Parameter"]["Value"]
```

### Full Parameter Catalog

| Parameter path | Default | Description |
|---|---|---|
| `/pipeline/s3/bucket` | — | Output S3 bucket (no default; must be set) |
| `/pipeline/ensembl/genome_release` | `111` | Ensembl release (informational; also in index path) |
| `/pipeline/star/version` | `2.7.10b` | STAR version (informational) |
| `/pipeline/star/index_path` | `/mnt/efs/star-index/GRCh38/ensembl-r111/star-2.7.10b/` | EFS mount path for index |
| `/pipeline/star/threads` | `8` | `--runThreadN` |
| `/pipeline/star/bam_sort_ram_bytes` | `20000000000` | `--limitBAMsortRAM` |
| `/pipeline/star/min_mapping_rate_final_pct` | `60.0` | Post-alignment quality gate |
| `/pipeline/star/min_mapping_rate_early_stop_pct` | `30.0` | Early stopping threshold |
| `/pipeline/star/early_stop_after_read_pct` | `10.0` | When to first evaluate early stopping |
| `/pipeline/deseq2/min_samples_per_tissue` | `20` | Minimum samples for normalization to proceed |
| `/pipeline/batch/download_max_concurrency` | `200` | Parallel download jobs |
| `/pipeline/batch/alignment_max_concurrency` | `500` | Parallel alignment jobs |
| `/pipeline/sqs/visibility_timeout_sec` | `5400` | SQS message visibility (90 min) |

**Change management model:** Raising the minimum mapping rate threshold from 60% to 70% is a single SSM parameter update — auditable in SSM Parameter Store's version history, reversible with one CLI command, requiring zero code changes. Changing genome release requires updating `/pipeline/star/index_path` and `/pipeline/ensembl/genome_release`, then rebuilding the index — but not modifying any worker script.

---

## 8. STAR Genome Index Management

The STAR genome index is the most important shared resource. Managing it correctly is a primary maintainability concern: the index version is tightly coupled to alignment results, and rebuilding it requires ~168 GB RAM and ~4 hours of compute time.

### 8.1 Index Build (One-Time per Genome Release)

```bash
# Run on r6i.8xlarge (32 vCPU, 256 GB RAM) On-demand
# Cost: ~$2.50/hr × 4 hr = ~$10 one-time

STAR \
  --runMode genomeGenerate \
  --runThreadN 16 \
  --genomeDir /data/star-index/GRCh38/ensembl-r111/star-2.7.10b/ \
  --genomeFastaFiles /data/ref/Homo_sapiens.GRCh38.dna.toplevel.fa \
  --sjdbGTFfile /data/ref/Homo_sapiens.GRCh38.111.gtf \
  --limitGenomeGenerateRAM 168000000000

# Archive to S3 as the canonical immutable source
aws s3 sync /data/star-index/GRCh38/ensembl-r111/star-2.7.10b/ \
  s3://${BUCKET}/reference/GRCh38/ensembl-r111/star-2.7.10b-index/
```

**Note on memory:** The Ensembl Release 111 `toplevel` FASTA requires ~168 GB RAM for index generation (as noted in the HPC SLURM reference scripts). Release 111 produces a 29.5 GB index — 3× smaller than Release 108 (85 GB), with <1% difference in mapping rates. This smaller index is what makes `r7a.2xlarge` (64 GB RAM) viable for alignment workers.

### 8.2 Index Distribution: EFS as Primary, S3 as Authoritative Source

**Strategy:** Amazon EFS One Zone (same AZ as compute) serves the index to alignment workers. S3 is the authoritative archive. EFS is populated from S3 at pipeline setup time and treated as a read-only cache.

**Setup:**
```bash
# Populate EFS from S3 (one-time, at pipeline launch)
aws s3 sync \
  s3://${BUCKET}/reference/GRCh38/ensembl-r111/star-2.7.10b-index/ \
  /mnt/efs/star-index/GRCh38/ensembl-r111/star-2.7.10b/

# Mount option in Batch container: ro (read-only)
# EFS Access Point: /star-index (path-based access control)
```

**Alignment workers** mount EFS read-only at container startup. The STAR `genomeDir` parameter is read from SSM (`/pipeline/star/index_path`), which encodes the full versioned path. Workers never write to EFS.

**Versioning:** When the genome release changes (e.g., Ensembl 112), a new subdirectory is created on EFS: `/mnt/efs/star-index/GRCh38/ensembl-r112/star-2.7.10b/`. The old index remains on EFS during the transition. The SSM parameter `/pipeline/star/index_path` is updated to point to the new path — a deliberate configuration change, not a filesystem mutation.

**Tradeoff compared to AMI-baked index:**
- AMI-baked index couples genome version to machine image; a genome update requires a new AMI (30+ min build time), new Launch Template, new ASG rollout.
- EFS-based index decouples genome version from the compute image; a genome update requires building a new index to a new EFS path and updating one SSM parameter.
- The maintainability cost of AMI-baked indices compounds over time as genome versions diverge from image versions.

**Throughput consideration:** At 500 concurrent STAR workers all reading the 29.5 GB index from EFS, EFS One Zone with Elastic Throughput (burst to 3 GiB/s, baseline ~0.2 GiB/s) may become a bottleneck if all 500 workers attempt to load the index simultaneously. The Step Functions Map concurrency limit (`MaxConcurrency: 500`) and AWS Batch's job scheduling will stagger actual index loads. A pre-production load test with 50–100 concurrent alignment jobs is strongly recommended to validate EFS throughput at realistic parallelism before full-scale execution.

---

## 9. Data Flow and S3 Bucket Layout

### 9.1 S3 Bucket Structure

Single bucket with prefix-based namespacing. All paths follow the pattern `{entity-type}/{version-or-id}/{stage-output}`.

```
s3://rna-atlas-${ACCOUNT}-${REGION}/
├── manifests/
│   └── ${RUN_ID}/
│       └── manifest.tsv                    # Immutable input spec for this run
├── reference/
│   └── GRCh38/
│       └── ensembl-r111/
│           ├── Homo_sapiens.GRCh38.dna.toplevel.fa
│           ├── Homo_sapiens.GRCh38.111.gtf
│           └── star-2.7.10b-index/         # Canonical index archive (S3 Glacier IR after 90d)
│               └── [index files]
├── samples/
│   └── ${SRR_ID}/
│       ├── fastq/                          # Stage 1 output (temporary; lifecycle rule)
│       │   ├── ${SRR_ID}_1.fastq.gz
│       │   └── ${SRR_ID}_2.fastq.gz
│       ├── star/                           # Stage 2 output (permanent)
│       │   ├── ReadsPerGene.out.tab        ← inter-stage handoff artifact
│       │   ├── Log.final.out
│       │   └── Log.out
│       └── logs/
│           ├── download.log                # Structured JSON
│           └── alignment.log              # Structured JSON
├── atlas/
│   └── ${TISSUE}/
│       ├── normalized_counts.tsv           # Stage 3 primary output
│       ├── sample_manifest.tsv             # Which SRR IDs contributed
│       └── run_metadata.json              # Full provenance
└── qc/
    └── ${RUN_ID}/
        └── pipeline_summary.tsv            # Per-sample: status, mapping_rate, runtime
```

### 9.2 S3 Lifecycle Policies

| Prefix | Policy | Rationale |
|---|---|---|
| `samples/*/fastq/` | Expire after 30 days | FASTQ files are only needed during alignment; not needed after Stage 2 completes |
| `samples/*/star/` | Retain indefinitely | Small (~1–2 MB); needed for re-normalization |
| `reference/*/star-*/` | Transition to S3 Glacier Instant Retrieval after 90 days | Index rarely needed after run; retrieval in milliseconds when needed |
| `atlas/` | Retain indefinitely | Primary output artifact |
| `manifests/` | Retain indefinitely | Audit trail for run inputs |

### 9.3 Temporary Storage Lifecycle (Per Batch Job, EBS)

Each Batch job gets an ephemeral EBS volume (550 GB GP3, 500 MiB/s) that is deleted when the container exits.

**Peak EBS usage per alignment job:**
- SRA file (deleted after `fasterq-dump`): up to 30 GB
- FASTQ pair: up to 220 GB (17× SRA for worst-case paired-end)
- `fasterq-dump` temp buffers: up to 100 GB
- STAR outputs (BAM + intermediates): up to 50 GB
- **Peak total**: ~400 GB for the worst-case 30 GB SRA file
- **97th percentile**: < 100 GB (most files are < 10 GB SRA)
- **550 GB budget**: comfortable margin for the file size distribution

**Cleanup is explicit and verified:**
```bash
cleanup_scratch() {
    local srr_id="$1"
    rm -rf "/scratch/${srr_id}"
    # Verify cleanup succeeded
    if [ -d "/scratch/${srr_id}" ]; then
        echo "ERROR: cleanup failed for ${srr_id}" >&2
        exit 1
    fi
}
trap "cleanup_scratch ${SRR_ID}" EXIT
```

The `trap ... EXIT` pattern ensures cleanup happens even if the script exits due to an error, preventing accumulated scratch data from filling the EBS volume across multiple samples on long-lived workers.

---

## 10. Quality Filtering

Quality filtering has two implementation points; keeping them separate maintains clear responsibility.

### 10.1 Pre-queue Metadata Filtering

Applied by `generate_manifest.py` during SRA metadata query. Filters applied in sequence:
- Organism: `Homo sapiens` (note: metadata false positives are expected; downstream mapping rate filtering is the real guard)
- Platform: ILLUMINA
- Library layout: PAIRED
- Library strategy: RNA-Seq (exclude WGS, WXS, AMPLICON)
- Compressed file size: 200 MB – 30 GB

The filter logic is **configurable** (filter thresholds in SSM) and **auditable** (manifest records rejected SRR IDs with `selected=false` and `filter_reason`).

### 10.2 Early Stopping (In-band Quality Filter)

A sidecar monitor process runs alongside STAR and monitors `Log.progress.out`:

```python
# early_stop_monitor.py — runs as background process alongside STAR
import time, os, signal, re, sys

STAR_PID = int(sys.argv[1])
PROGRESS_FILE = sys.argv[2]
SRR_ID = sys.argv[3]

MIN_MAP_RATE = float(get_param("/pipeline/star/min_mapping_rate_early_stop_pct"))
CHECK_AFTER_PCT = float(get_param("/pipeline/star/early_stop_after_read_pct"))

while os.path.exists(f"/proc/{STAR_PID}"):
    time.sleep(30)
    stats = parse_progress_file(PROGRESS_FILE)
    if stats and stats["pct_reads_done"] >= CHECK_AFTER_PCT:
        if stats["mapped_pct"] < MIN_MAP_RATE:
            os.kill(STAR_PID, signal.SIGTERM)
            update_dynamo(SRR_ID, status="LOW_QUALITY",
                         filter_reason=f"early_stop:{stats['mapped_pct']:.1f}%<{MIN_MAP_RATE}%",
                         early_stopped=True)
            sys.exit(0)
        sys.exit(0)  # Passed threshold; stop monitoring
```

**The monitor is a separate script** (`early_stop_monitor.py`), not embedded in the STAR wrapper. This makes it independently testable: feed it synthetic `Log.progress.out` content and verify that `SIGTERM` is sent at the correct threshold.

### 10.3 Post-alignment Quality Filter

After STAR completes, the alignment worker parses `Log.final.out` and applies the final mapping rate threshold:

```python
FINAL_MIN = float(get_param("/pipeline/star/min_mapping_rate_final_pct"))
mapping_rate = parse_final_mapping_rate("Log.final.out")  # unit-testable function

if mapping_rate < FINAL_MIN:
    update_dynamo(srr_id, status="LOW_QUALITY", mapping_rate_pct=mapping_rate,
                 filter_reason=f"final_rate:{mapping_rate:.1f}%<{FINAL_MIN}%")
else:
    validate_reads_per_gene("ReadsPerGene.out.tab")  # schema check before upload
    upload_to_s3(...)
    update_dynamo(srr_id, status="ALIGNED", mapping_rate_pct=mapping_rate)
```

**Two thresholds, two purposes:**
- Early-stop (30%): Fast rejection of obviously bad samples to save compute time (~23% savings across the full dataset per Kica et al.)
- Final threshold (60%): Biological quality gate on the complete alignment result

Both thresholds are independently tunable via SSM. Raising the final threshold from 60% to 70% — without touching the early-stop logic — requires one SSM parameter update.

### 10.4 Minimum Sample Count Gate (Tissue-level)

Before DESeq2 runs, a Lambda function queries DynamoDB for `tissue=${TISSUE} AND status=ALIGNED`. If fewer than `min_samples_per_tissue` (default: 20) samples pass quality filtering, normalization is skipped and a `INSUFFICIENT_SAMPLES` status is recorded. DESeq2's size factor estimation is statistically unreliable below this threshold.

This gate is separate from the per-sample quality filters — it operates at a different granularity and can be tuned independently (`/pipeline/deseq2/min_samples_per_tissue`).

---

## 11. Error Handling

Error handling is classified by type; each type has a clear ownership and response path.

### 11.1 Error Classification and Response

| Error type | Detection | Response | Maintainability note |
|---|---|---|---|
| `prefetch` network timeout | Non-zero exit; missing S3 output | Batch retry up to 3× with exponential backoff; after 3 retries → `DOWNLOAD_FAILED` | Retry count in SSM (`/pipeline/batch/download_max_retries`) |
| SRA file not found or invalid | `prefetch` exits with specific code | `DOWNLOAD_FAILED` immediately; do not retry (not a transient error) | Error codes documented in `download_worker.py` docstring |
| `fasterq-dump` OOM or corrupt SRA | Non-zero exit | `DOWNLOAD_FAILED`; do not retry | Distinguish from network errors via exit code |
| STAR OOM (BAM sort) | Out-of-memory kill signal (exit 137) | Retry on fallback `r7a.4xlarge` queue (128 GB); if OOM again → `ALIGN_FAILED` | Fallback queue defined as separate Batch queue; zero code change needed |
| Low mapping rate (early stop) | Monitor sends SIGTERM | `LOW_QUALITY`; delete SQS message; do not retry | Not a transient error; sample quality is a data property |
| Low mapping rate (post-alignment) | Parse `Log.final.out` | `LOW_QUALITY`; do not retry | Same as above |
| Spot interruption (mid-job) | Batch automatically detects | Batch retries job; DynamoDB idempotency prevents double processing | Zero special handling needed in worker code |
| DESeq2 R script failure | Non-zero exit from R | CloudWatch alarm; SNS notification; tissue status → `NORMALIZE_FAILED` | R errors are rare; human intervention required |
| Insufficient samples per tissue | Lambda count check | `INSUFFICIENT_SAMPLES`; SNS notification; tissue does not block other tissues | Implemented in Step Functions gate state |

### 11.2 Dead Letter Queue

Each SQS queue has a DLQ. Messages that fail after all Batch retries are routed to the DLQ. A CloudWatch alarm fires when DLQ depth exceeds 10 messages. DLQ messages contain the full SQS message body (SRR ID, tissue) and can be replayed with `aws sqs send-message` after the underlying issue is resolved.

### 11.3 Blast Radius Containment

- A single sample failure never blocks other samples (Step Functions Map state, each sample is an independent child execution).
- A tissue with widespread failures (all samples `LOW_QUALITY`) triggers `INSUFFICIENT_SAMPLES` for that tissue but does not affect other tissues.
- A normalization failure for one tissue does not affect other tissues (separate Batch jobs).

---

## 12. Monitoring and Observability

Observability is a core maintainability enabler: a system you cannot observe is a system you cannot maintain.

### 12.1 Structured Logging

All worker scripts emit JSON logs to stdout, which Batch routes to CloudWatch Logs. JSON is queryable with CloudWatch Logs Insights without custom log parsing.

```json
{"level": "INFO", "srr_id": "SRR13696760", "stage": "alignment",
 "event": "alignment_complete", "mapping_rate_pct": 84.7,
 "star_runtime_sec": 487, "timestamp": "2026-03-18T16:15:00Z"}
```

**CloudWatch Logs Insights query** (example — no grep needed):
```
fields srr_id, mapping_rate_pct, star_runtime_sec
| filter stage = "alignment" and event = "alignment_complete"
| stats avg(mapping_rate_pct), p50(star_runtime_sec) by bin(1h)
```

### 12.2 Custom CloudWatch Metrics

Workers emit custom metrics via `put-metric-data` after each sample:

| Metric | Dimensions | Purpose |
|---|---|---|
| `SamplesProcessed` | `Tissue`, `Status` | Track progress per tissue |
| `MappingRatePct` | `Tissue`, `EarlyStopped` | Monitor data quality |
| `AlignmentRuntimeSec` | `InstanceType` | Detect performance regressions |
| `EBSUsedGB` | `Stage` | Catch EBS overflow risk early |
| `EarlyStopCount` | `Tissue` | Monitor quality filter effectiveness |

### 12.3 CloudWatch Dashboard

A single dashboard showing:
- SQS queue depth (remaining work) — rolling 1h
- Active Batch job counts per stage
- Success/low-quality/failed breakdown per tissue (from DynamoDB GSI query, emitted every 5 min by a scheduled Lambda)
- Average mapping rate (rolling 1h) with alarm threshold line at 40%
- Spot interruption events (from EC2 fleet events)
- EBS usage P95 across alignment workers

### 12.4 Alarms and Escalation

| Alarm | Threshold | Action |
|---|---|---|
| DLQ depth | > 10 messages | SNS → Slack/email |
| Average mapping rate | < 40% over 1h | SNS → team (data quality concern) |
| Alignment failure rate | > 10% of completions | SNS → team (systematic issue) |
| SQS queue empty but success < 7,000 | End of run | SNS → incomplete run |
| EFS throughput | > 80% of provisioned | SNS → consider throughput increase |

---

## 13. Testing Approach

Testing is structured in four layers, each independently executable.

### 13.1 Unit Tests (No AWS, No Docker)

Unit tests for every function that contains logic. Target: 80% code coverage on worker scripts.

**`test_download_worker.py`:**
```python
def test_idempotency_skips_existing(mock_s3, mock_dynamo):
    """Worker must exit 0 without downloading if DOWNLOADED status and S3 files exist."""
    mock_dynamo.set_status("SRR123", "DOWNLOADED")
    mock_s3.set_exists("samples/SRR123/fastq/SRR123_1.fastq.gz", True)
    result = download_worker.run("SRR123")
    assert result == 0
    assert mock_s3.upload_calls == []  # No upload happened

def test_marks_failed_on_prefetch_error(mock_s3, mock_dynamo, mock_subprocess):
    """Non-zero prefetch exit must mark DOWNLOAD_FAILED in DynamoDB."""
    mock_subprocess.set_returncode("prefetch", 1)
    download_worker.run("SRR456")
    assert mock_dynamo.get_status("SRR456") == "DOWNLOAD_FAILED"
```

**`test_align_worker.py`:**
```python
def test_early_stop_monitor_triggers_sigterm(tmp_path):
    """Monitor must send SIGTERM when mapping rate < threshold after 10% reads."""
    progress_file = write_progress_file(tmp_path, pct_done=15.0, mapped_pct=12.5)
    with mock.patch("os.kill") as mock_kill:
        early_stop_monitor.run(star_pid=99999, progress_file=str(progress_file),
                               srr_id="SRR789", min_rate=30.0, check_after_pct=10.0)
    mock_kill.assert_called_once_with(99999, signal.SIGTERM)

def test_parse_final_mapping_rate():
    """Parsing function must extract rate from STAR Log.final.out."""
    log_content = "Uniquely mapped reads % |\t84.73%\n"
    assert parse_final_mapping_rate_from_string(log_content) == 84.73
```

**`test_validate_reads_per_gene.py`:**
```python
def test_valid_star_output_passes():
    content = "N_unmapped\t100\t100\t100\nN_multimapping\t50\t50\t50\n..."
    validate_reads_per_gene_content(content)  # Should not raise

def test_missing_summary_rows_raises():
    content = "ENSG00000000001\t500\t400\t450\n"
    with pytest.raises(AssertionError, match="N_unmapped"):
        validate_reads_per_gene_content(content)
```

**`test_deseq2_normalizer.R`** (using `testthat`):
```R
test_that("read_star_counts reads unstranded column (column 2)", {
  counts <- read_star_counts("fixtures/SRR123_ReadsPerGene.out.tab")
  expect_equal(counts["ENSG00000000003", "count"], 1423)  # known value from fixture
  expect_equal(nrow(counts), 60650)
})

test_that("normalized output has no negative values and no NaN", {
  result <- run_deseq2_normalization("fixtures/counts_5sample/")
  expect_true(all(result >= 0))
  expect_false(anyNA(result))
})
```

### 13.2 Integration Test: Smoke Test (5 Samples)

Runs the complete pipeline end-to-end on 5 curated SRR IDs with known properties:

| SRR ID | Expected outcome | Purpose |
|---|---|---|
| Known-good liver, ~2 GB | `ALIGNED`, mapping rate ≥ 70% | Happy path |
| Known-good kidney, ~10 GB | `ALIGNED`, mapping rate ≥ 70% | Large file handling |
| Known-good brain, ~500 MB | `ALIGNED`, mapping rate ≥ 70% | Small file handling |
| Known non-human (mouse) | `LOW_QUALITY`, early stopped | Early stopping validation |
| Known single-cell library | `LOW_QUALITY`, early stopped | Early stopping validation |

```bash
# Deploy to dev environment
./scripts/smoke-test.sh --srr-ids SRR_A,SRR_B,SRR_C,SRR_D,SRR_E \
                        --env dev \
                        --max-workers 2

# Validate outputs
./scripts/validate-smoke-test.sh --run-id smoke-$(date +%Y%m%d)
```

Validation checks:
- [ ] `ReadsPerGene.out.tab` exists in S3 for the 3 good samples
- [ ] `ReadsPerGene.out.tab` schema passes `validate_reads_per_gene()` for all uploaded files
- [ ] DynamoDB status is `ALIGNED` for 3 samples, `LOW_QUALITY` for 2
- [ ] `alignment.log` JSON is valid and fields are populated
- [ ] DESeq2 runs successfully on 3-sample matrix (verifies R environment)
- [ ] `normalized_counts.tsv` has ≥ 20,000 rows and 3 columns
- [ ] CloudWatch receives custom metrics

**Expected runtime:** 30–60 minutes on 2 workers.

### 13.3 Integration Test: Single-Tissue Full Scale

Run one tissue (e.g., liver) at full scale (~400 candidate SRR IDs) before the full production run. This validates:
- Spot interruption handling at realistic scale (>50 workers)
- SQS throughput at hundreds of concurrent jobs
- EFS throughput under concurrent load (key uncertainty — see Self-Assessment)
- DESeq2 normalization with realistic sample count (~100–200 qualifying samples)
- Cost estimate accuracy (compare projected vs. actual)

**Expected cost:** ~$25–35. **Expected runtime:** ~2–4 hours.

### 13.4 Output Schema Regression Test

Run as a post-normalization automated check after every tissue completes:
```python
def validate_normalized_counts(tsv_path: str, metadata_path: str) -> None:
    df = pd.read_csv(tsv_path, sep="\t", index_col=0)
    meta = json.load(open(metadata_path))

    assert df.shape[0] >= 20000, f"Too few genes: {df.shape[0]}"
    assert df.shape[1] >= meta["sample_count"], "Column count mismatch with metadata"
    assert (df.values >= 0).all(), "Negative normalized counts detected"
    assert not df.isnull().any().any(), "NaN values in normalized counts"
    assert df.index.str.startswith("ENSG").all(), "Non-Ensembl gene IDs in index"
```

This test runs as a Step Functions state immediately after the normalization Batch job completes. Failure triggers a CloudWatch alarm and prevents the tissue from being marked `NORMALIZED`.

---

## 14. Cost Estimation

Based on Kica et al. (ICCS 2025): 7,216 files processed at $477 total with 50 r7a.2xlarge Spot instances. The breakdown below aligns with this validated figure.

### 14.1 Compute

| Stage | Instance | Count | Hours | Spot rate | Cost |
|---|---|---|---|---|---|
| Download | c6i.2xlarge Spot | ~200 peak | ~50 total hours | ~$0.09/hr | ~$50 |
| Alignment | r7a.2xlarge Spot | 50 | ~1,100 node-hours | ~$0.27/hr | ~$297 |
| Normalization | r7a.2xlarge On-demand | 20 | ~1 hr each | ~$0.50/hr | ~$10 |
| Index build | r6i.8xlarge On-demand | 1 | 4 hr | ~$2.50/hr | ~$10 |
| **Compute total** | | | | | **~$367** |

### 14.2 Storage

| Resource | Size | Duration | Rate | Cost |
|---|---|---|---|---|
| EFS One Zone (index) | 30 GB | 1 month | $0.16/GB-month | ~$5 |
| EBS (alignment scratch, ephemeral) | 550 GB × 50 workers × 22h / 720h | — | $0.08/GB-month | ~$68 |
| S3 (FASTQ, 30-day lifecycle) | ~50 TB peak-month | transient | $0.023/GB | ~$50 |
| S3 (count files, permanent) | ~15 GB | ongoing | $0.023/GB | ~$0.35/month |
| S3 (atlas outputs, permanent) | ~5 GB | ongoing | $0.023/GB | ~$0.12/month |
| **Storage total (run period)** | | | | **~$123** |

### 14.3 Auxiliary Services

| Service | Cost |
|---|---|
| Step Functions Express (per state transition at ~$1/million) | ~$1 |
| SQS (7,250 messages × ~20 API calls) | <$1 |
| DynamoDB (on-demand, 7,250 samples × write-heavy) | ~$5 |
| CloudWatch Logs + Metrics | ~$20 |
| Lambda (orchestration callbacks) | ~$1 |
| SNS | <$1 |
| **Auxiliary total** | **~$28** |

### 14.4 Summary

| Category | Cost |
|---|---|
| Compute | ~$367 |
| Storage | ~$123 |
| Auxiliary | ~$28 |
| **Grand total** | **~$518** |
| With aggressive Spot (70% discount on all compute) | **~$420–480** |

This aligns with the published benchmark of $477. Recommend budgeting **$600–700** to accommodate Spot price variability, retries for low-quality samples, and EFS throughput testing.

**Cost per sample:** ~$0.058–$0.072 — consistent with published results.

---

## 15. Coupling Analysis and Maintainability Risk Register

This section is the core of the maintainability lens: identifying where tight coupling exists, what it costs if not mitigated, and what the mitigation is.

### 15.1 Tightly Coupled Components

| Coupling | Risk without mitigation | Mitigation |
|---|---|---|
| **STAR version ↔ genome index** | Upgrading STAR requires rebuilding the index (4 hours, ~$10). Mismatched versions produce silent errors. | Encode both in the S3/EFS path (`star-2.7.10b-index/`). Upgrading requires: (1) build new index, (2) upload to new path, (3) update SSM parameter. Old index stays until new one is validated. |
| **`ReadsPerGene.out.tab` format ↔ DESeq2 reader** | A STAR minor version change could alter column order or add rows, silently breaking normalization. | Schema test (`validate_reads_per_gene()`) runs on every Stage 2 output before upload. Catches format changes before they reach Stage 3. |
| **Tissue name strings ↔ S3 paths and DynamoDB keys** | Renaming a tissue (e.g., "nervous cells" → "neuron") requires data migration across S3, DynamoDB, and manifests. | Treat tissue names as **immutable identifiers** throughout the pipeline. Use a separate display-name mapping (`tissues_display.json`) for human-readable labels. Changing display names does not affect pipeline data. |
| **SRR ID list ↔ genome version** | Re-running old SRR IDs against a new genome produces incomparable results. Without tracking, this is silent. | `run_metadata.json` per tissue records genome release. DynamoDB records `genome_release` per sample. Old and new results are distinguishable by `run_id`. |
| **FASTQ gzip encoding ↔ STAR `--readFilesCommand`** | If Stage 1 outputs uncompressed FASTQ, Stage 2's `zcat` command fails at runtime. | Stage 2 worker checks file magic bytes before invoking STAR. If FASTQ is not gzip-compressed, fail immediately with a clear error message — not a STAR error buried in `Log.out`. |
| **DESeq2 `design = ~ 1` assumption ↔ sample heterogeneity** | The `~ 1` design assumes no batch effects. Public SRA samples from different labs/protocols may violate this. Size factor estimates may be biologically questionable. | Document this assumption explicitly in `run_metadata.json`. Log a warning if sample diversity metrics (PCA spread) exceed a threshold. Future maintainers must know this is an assumption, not a validated guarantee. |

### 15.2 Problematic Patterns to Avoid (from HPC Reference Scripts)

The original SLURM scripts contain several patterns that would create costly coupling in the AWS pipeline:

| Pattern in HPC scripts | Why it's problematic | AWS replacement |
|---|---|---|
| `--soloType CB_UMI_Simple` in STAR invocation | This is a single-cell option incompatible with `--quantMode GeneCounts` for bulk RNA-seq. Using verbatim would silently produce wrong output. | Use `--quantMode GeneCounts` exclusively. Make this a documented constant, not a command-line argument that varies between runs. |
| `fastq-dump` instead of `fasterq-dump` | `fastq-dump` is single-threaded and significantly slower. Using 8 threads with `fasterq-dump` is critical for I/O efficiency. | Always use `fasterq-dump --threads 8`. |
| No idempotency checks | HPC scripts use `mkdir -p` and overwrite outputs. In a cloud environment with Spot interruptions, this causes double-processing. | DynamoDB status check + S3 existence check before every stage begins. |
| Hardcoded SLURM email notifications | Not portable to cloud environment. | SNS topic with configurable subscribers. Topic ARN in SSM. |
| 180 GB RAM allocation in SLURM scripts | Based on Ensembl Release 108 (85 GB index). Unnecessary with Release 111 (29.5 GB). | 64 GB (`r7a.2xlarge`) with Release 111 index. Document this decision explicitly in deployment guide. |

### 15.3 Future Change Scenarios and Their Impact

| Change scenario | Impact without this plan's patterns | Impact with this plan's patterns |
|---|---|---|
| Upgrade genome to Ensembl Release 112 | Edit index path in 3+ scripts, rebuild containers, re-test everything | Build new index to new EFS path, update 1 SSM parameter, run smoke test |
| Raise final mapping rate threshold from 60% to 70% | Edit scripts, rebuild containers, re-deploy | Update 1 SSM parameter; re-evaluate ALIGNED samples via DynamoDB scan |
| Add a MultiQC aggregate QC report stage | Modify alignment worker to generate MultiQC input; update deployment | Add 1 new Step Functions state, 1 new Batch job definition, 1 new container; zero changes to existing stages |
| Re-run normalization only (new DESeq2 version) | Manual; no tracking of which samples contributed | Query DynamoDB for `status=ALIGNED AND tissue=X`, submit normalization job with new container image tag |
| Process 2 additional tissue types | Edit hard-coded tissue lists in multiple scripts | Add 2 lines to `tissues_list.txt`, re-run `generate_manifest.py` |
| Upgrade STAR to 2.8.x | Unclear which results used which version | New container tag, new index path; DynamoDB `star_version` per sample; old and new results distinguishable |
| Debug why one tissue has lower sample counts | Parse CloudWatch Logs across 400 jobs | DynamoDB query: `tissue=X AND status=LOW_QUALITY`; scan `filter_reason` attribute |
| Reproduce historical atlas results | Unclear what parameters/versions were used | Manifest TSV + `run_metadata.json` + DynamoDB records contain full provenance |

---

## 16. Infrastructure as Code

All AWS resources are defined in Terraform for reproducibility and teardown.

### 16.1 Module Structure

```
terraform/
├── modules/
│   ├── compute/          # Batch compute environments, job queues, job definitions
│   ├── storage/          # S3 buckets, lifecycle policies, EFS filesystem
│   ├── orchestration/    # Step Functions, SQS, Lambda
│   ├── state/            # DynamoDB tables
│   ├── config/           # SSM Parameter Store defaults
│   ├── observability/    # CloudWatch dashboards, alarms, log groups
│   └── network/          # VPC, subnets, security groups, EFS mount targets
├── environments/
│   ├── dev/              # Development environment (small capacity limits)
│   └── prod/             # Production environment
└── main.tf
```

**Why separate modules:** Each module has a single responsibility and a defined interface (outputs). Updating the EFS throughput setting does not require understanding the Batch job definition structure. Adding a new CloudWatch alarm does not require modifying the S3 lifecycle rules.

### 16.2 Key Terraform Resources

```hcl
# Alignment job definition — container image is a variable, not hardcoded
resource "aws_batch_job_definition" "alignment" {
  name = "star-alignment-${var.git_sha}"
  type = "container"

  container_properties = jsonencode({
    image   = "${aws_ecr_repository.star_aligner.repository_url}:${var.git_sha}"
    vcpus   = 8
    memory  = 61440   # 60 GB (leave 4 GB for OS)

    mountPoints = [{
      sourceVolume  = "star-index"
      containerPath = "/mnt/efs/star-index"
      readOnly      = true
    }]

    volumes = [{
      name = "star-index"
      efsVolumeConfiguration = {
        fileSystemId      = aws_efs_file_system.star_index.id
        transitEncryption = "ENABLED"
        authorizationConfig = {
          accessPointId = aws_efs_access_point.star_index.id
        }
      }
    }]

    environment = [
      { name = "AWS_DEFAULT_REGION", value = var.aws_region },
      { name = "SSM_PREFIX",         value = "/pipeline" }
    ]
  })

  retry_strategy {
    attempts = 3
  }
}
```

**The container image tag (`var.git_sha`) is passed at `terraform apply` time**, not hard-coded in the module. Deploying a new container version is: `terraform apply -var="git_sha=abc123def456"` — a deliberate, auditable action.

---

## 17. Deployment Checklist

Before the production run, all of the following must pass:

**Infrastructure:**
- [ ] STAR index built from Ensembl Release 111 GRCh38 toplevel FASTA and uploaded to S3
- [ ] EFS populated from S3 index archive; test alignment completed against EFS index
- [ ] All three container images built and pushed to ECR with `${GIT_SHA}` tag
- [ ] Terraform applied to production environment (`terraform plan` reviewed first)
- [ ] SSM Parameter Store populated with all parameters from §7
- [ ] S3 bucket created with lifecycle policies applied
- [ ] DynamoDB tables created with GSIs
- [ ] EFS mount targets provisioned in all AZs (same AZ as Batch compute)
- [ ] Step Functions state machine deployed and validated in dev environment

**Testing:**
- [ ] Unit test suite passes (all four test modules)
- [ ] Smoke test (5 samples including 2 known-bad) passed in dev environment
- [ ] Schema validation test passes on smoke test outputs
- [ ] Single-tissue integration test (liver, ~400 candidates) completed and cost matches estimate ±30%

**Monitoring:**
- [ ] CloudWatch dashboard deployed and showing data from integration test
- [ ] All CloudWatch alarms active
- [ ] SNS topic configured with correct subscriber list
- [ ] Budget alert set in AWS Cost Explorer at $400 and $700

**Documentation:**
- [ ] `run_metadata.json` schema documented in project README
- [ ] DynamoDB status transitions documented
- [ ] SSM parameter catalog documented (§7 of this plan)
- [ ] `ReadsPerGene.out.tab` column selection (unstranded = column 2) decision documented with biological justification (requires domain expert sign-off)

---

## 18. Summary of Key Maintainability Decisions

| Decision | Choice | Maintainability rationale |
|---|---|---|
| Orchestration | Step Functions Express Workflow | Stage dependencies are explicit in state graph; adding a stage = adding one state |
| Stage communication | S3 only (no shared filesystems) | Each stage independently re-runnable; stage boundary is a defined S3 path |
| Configuration | SSM Parameter Store | Threshold changes require no code deployment; version history; reversible |
| State tracking | DynamoDB per-sample and per-tissue | Post-hoc analysis without log parsing; idempotent re-runs; audit trail |
| Index distribution | EFS (versioned path) + S3 canonical | Genome updates don't require AMI rebuilds; index version is path-encoded |
| Container images | One per stage, Git SHA tagged | Changes isolated to one container; no `latest` in production |
| Inter-stage contract | S3 paths + schema validation | Breaking changes caught before reaching downstream stage |
| Configuration coupling | `FASTQ_S3_PREFIX_TEMPLATE` constant | Single point of coupling between Stage 1 and Stage 2 |
| Tissue names | Immutable identifiers | Renaming doesn't require data migration |
| Provenance | `run_metadata.json` per tissue | Full audit trail for atlas reproducibility |

---

## Self-Assessment

### 1. Blind Spots

**a) Biology domain knowledge gaps:** This plan focuses on software architecture and maintainability patterns, and therefore under-specifies the biological domain decisions that cannot be automated away. The most critical: the selection of column 2 ("unstranded") from `ReadsPerGene.out.tab` assumes all SRA samples use unstranded library preparation. In practice, RNA-seq libraries can be stranded (forward or reverse), and selecting the wrong column produces systematically wrong expression values. Strandedness detection (e.g., via `RSeQC infer_experiment.py`) should precede column selection. This is a functional correctness issue, not an architectural one, but it is easily overlooked in a maintainability-focused plan.

**b) SRA data heterogeneity at scale:** Public SRA data from 20 tissue types spans many years of technology evolution, multiple library kits, and diverse experimental contexts. The `design = ~ 1` in DESeq2 ignores batch effects across labs, protocols, and collection dates. This plan documents this as an assumption but does not specify when the assumption breaks down or what to do when it does. Downstream users of the atlas may encounter systematic biases that are not visible in the pipeline outputs without additional metadata.

**c) Network topology and cost for EFS at 500 workers:** The plan recommends EFS One Zone for simplicity, but 500 concurrent alignment workers all reading a 29.5 GB index involves non-trivial EFS throughput. The plan notes this as a risk and recommends a load test, but does not provide a fallback design if EFS throughput is inadequate (e.g., S3 Express One Zone, or instance-level RAM disk via `tmpfs` with index pre-load).

### 2. Low Confidence Areas

**a) EFS throughput at full concurrency:** 500 STAR workers simultaneously reading a 29.5 GB index from EFS One Zone could saturate EFS throughput. EFS Elastic Throughput bursts to 3 GiB/s but baseline is ~0.2 GiB/s. Whether the burst capacity is sufficient for staggered loads across a 22-hour run is not validated. This is the highest-uncertainty technical decision in the plan.

**b) Cost estimate accuracy:** The $518 estimate extrapolates from a 1,000-file published benchmark. The file size distribution across all 20 tissue types may differ from the benchmark distribution, affecting both EBS usage and alignment runtime. ±30% variance is likely; ±50% is possible.

**c) Step Functions Express Workflow execution limits:** Express Workflows have a maximum execution duration of 5 minutes. The outer workflow (all 20 tissues) will likely exceed this. Standard Workflows support longer durations but cost more per state transition ($0.025 per 1,000 vs $1 per million for Express). This plan assumes Express Workflows for inner per-sample executions and a Standard Workflow for the outer tissue-level orchestration — but this boundary is not fully specified.

### 3. Suggestions for Other Analytical Perspectives

**For the performance reviewer:** The EFS throughput question is the highest-priority performance uncertainty. Also examine STAR's `--genomeLoad LoadAndKeep` shared-memory option (multiple STAR processes on the same instance sharing one in-memory index copy) as an alternative to per-job index loads from EFS — potentially enabling multiple alignment jobs per EC2 instance rather than one per instance.

**For the security reviewer:** This plan uses a single S3 bucket with prefix-based isolation. Examine whether download workers require write access to the `atlas/` prefix (they should not). IAM roles should be scoped per-stage: download workers should only write to `samples/*/fastq/`; alignment workers should only write to `samples/*/star/`; normalization workers should write only to `atlas/`. Also examine whether SRA metadata (which may contain sample donor information or disease status) requires data governance controls under applicable regulations.

**For the critical reviewer:** Challenge the choice of Step Functions over the simpler SQS+AutoScaling pattern validated in the published papers. The baseline architecture (SQS queue + AutoScaling EC2 worker pool) is battle-tested at this exact scale and avoids Step Functions complexity (state machine definition, Express vs Standard lifecycle, execution history limits). For a pipeline that runs once or twice per year, the operational overhead of Step Functions — debugging failed state machine executions, managing Express Workflow 5-minute limits, understanding the state machine ASL definition — may exceed its benefit of explicit stage dependency tracking.
