# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas — Maintainability Focus

---

## 1. Architecture Overview

The pipeline processes ~7,250 paired-end RNA-seq samples from NCBI SRA across 20 human tissue types through four phases: (0) one-time STAR genome index build, (1) SRA download and FASTQ conversion, (2) STAR alignment with gene counting, and (3) per-tissue DESeq2 normalization. AWS Batch provides managed compute, S3 serves as the sole inter-stage storage medium, and AWS Step Functions orchestrate workflow logic including retries, quality gates, and fan-out parallelism. DynamoDB tracks per-sample state for observability and re-run targeting.

```
┌──────────────────────────────────────────────────────────────────────┐
│                      AWS Step Functions                               │
│  Orchestrator SM ──▶ 20 × Per-Tissue SM (parallel, maxConcurrency 5) │
└──────┬──────────────────┬───────────────────────┬────────────────────┘
       │                  │                       │
       ▼                  ▼                       ▼
┌────────────┐    ┌──────────────┐    ┌─────────────────────┐
│ Phase 1    │    │ Phase 2      │    │ Phase 3             │
│ Download & │───▶│ STAR Align   │───▶│ DESeq2 Normalize    │
│ Convert    │    │ & GeneCounts │    │ (1 job per tissue)  │
│ (Batch)    │    │ (Batch)      │    │ (Batch)             │
└────────────┘    └──────────────┘    └─────────────────────┘
       │                  │                       │
       ▼                  ▼                       ▼
┌──────────────────────────────────────────────────────────────────────┐
│                       Amazon S3 (us-east-1)                          │
│  fastq/ → counts/ → normalized/   reference/   logs/   manifests/   │
└──────────────────────────────────────────────────────────────────────┘
```

### Service Selection Rationale

| Service | Role | Why this over alternatives |
|---|---|---|
| **AWS Batch** | Managed compute for containerized jobs | Native Spot support, auto-scales to zero, no Lambda 15-min limit — STAR needs 32+ GB RAM and runs 20–60 min |
| **AWS Step Functions** | Workflow orchestration | Built-in retry, error routing, Map state for per-sample fan-out, visual execution history |
| **Amazon S3** | All persistent and intermediate storage | Zero intra-region transfer cost in us-east-1, durable, inspectable at any pipeline stage |
| **Amazon ECR** | Container image registry | Tight integration with Batch job definitions |
| **Amazon DynamoDB** | Per-sample state tracking | Serverless, queryable by status, pay-per-request |
| **Amazon CloudWatch** | Logging and dashboards | Native Batch and Step Functions integration |
| **Amazon SNS** | Alerting | Failure notifications, pipeline completion alerts |

All resources deployed in **us-east-1** to co-locate with the NCBI SRA S3 archive and eliminate cross-region data transfer costs.

---

## 2. Pipeline Orchestration

### 2.1 State Machine Hierarchy

A two-level state machine design separates cross-tissue coordination from per-tissue sample processing:

**Orchestrator State Machine** (top-level):
```
Start
├── Phase 0: Build STAR index (if not already present) — single Batch job
└── Map (20 tissues, maxConcurrency: 5)
    └── Invoke Per-Tissue State Machine
        └── On complete → aggregate results
End → SNS notification with summary report
```

**Per-Tissue State Machine**:
```
Start
├── Load manifest from S3 (Lambda)
├── Map (fan-out per sample, maxConcurrency: 100)
│   ├── Submit Phase 1 Batch job (download & convert)
│   ├── Pre-alignment quality gate (Lambda, ~100 ms)
│   │   ├── PASS → Submit Phase 2 Batch job (alignment)
│   │   │         └── Post-alignment quality gate (Lambda)
│   │   │             ├── PASS → Update DynamoDB: ALIGNED
│   │   │             └── FAIL → Update DynamoDB: QC_FAILED
│   │   └── FAIL → Update DynamoDB: DOWNLOAD_FAILED
│   └── Catch → Update DynamoDB: ERROR, continue to next sample
├── Tissue readiness gate: ≥100 ALIGNED samples? (Lambda)
│   ├── YES → Submit Phase 3 Batch job (DESeq2)
│   └── NO → SNS alert, mark tissue INSUFFICIENT
├── Tag intermediate S3 objects for lifecycle cleanup
└── End
```

### 2.2 Dependency Enforcement

Dependencies are enforced at two independent levels for defense-in-depth:

1. **Orchestration level** (Step Functions): Map state chaining ensures Phase 2 runs only after Phase 1 succeeds for a given sample. Phase 3 executes only after all per-sample branches complete and the tissue readiness gate passes.

2. **Data level** (container entrypoints): Each container verifies that required input files exist on S3 before proceeding. This means even a manually re-triggered job self-validates — orchestration and compute logic are independently testable.

### 2.3 Parallelism Controls

| Dimension | Concurrency limit | Limiting factor |
|---|---|---|
| Inter-tissue | 5 concurrent tissues | Batch `maxvCpus` budget |
| Download jobs per tissue | Up to 100 | NCBI SRA rate limits (~100 concurrent connections) |
| Alignment jobs per tissue | Up to 50 | High-memory Spot instance availability |
| System-wide vCPUs | 4,000 max | Cost ceiling in Batch compute environment |
| DESeq2 jobs | 1 per tissue | Sequential per tissue; up to 5 concurrent across tissues |

---

## 3. Compute Resources and Instance Sizing

### 3.1 Container Images

Three Docker images stored in ECR, each with a single responsibility:

| Image | Base | Key packages | Purpose |
|---|---|---|---|
| `atlas-sra:1.0` | Ubuntu 22.04 | SRA Toolkit 3.1.x, `pigz`, `awscli v2` | Download and FASTQ conversion |
| `atlas-star:2.7.11b-v1` | Ubuntu 22.04 | STAR 2.7.11b, `samtools 1.19`, `awscli v2` | Alignment and gene counting |
| `atlas-deseq2:1.0` | `rocker/r-ver:4.3` | R 4.3, DESeq2, `readr`, `dplyr` | Count normalization |

**Version pinning**: All tool versions pinned with exact version numbers in Dockerfiles. The primary tool version is encoded in the image tag (e.g., `atlas-star:2.7.11b-v1`) for immediate visibility of version mismatches.

### 3.2 Batch Compute Environments and Job Definitions

| Phase | Instance type(s) | vCPUs | RAM | Local EBS (gp3) | Rationale |
|---|---|---|---|---|---|
| Phase 0 (Index build) | `r6i.8xlarge` | 32 | 256 GB | 200 GB | One-time; index generation peaks ~160 GB RAM |
| Phase 1 (Download) | `c6i.xlarge` | 4 | 8 GB | 200 GB | Network-bound; disk for SRA→FASTQ scratch |
| Phase 2 (Alignment) | `r6i.4xlarge`, `r5.4xlarge`, `r6a.4xlarge` | 16 | 128 GB | 500 GB | STAR loads ~32 GB index in RAM; 12 alignment threads; BAM sort temp |
| Phase 3 (DESeq2) | `r6i.xlarge` | 4 | 32 GB | 50 GB | DESeq2 loads ~200 count vectors into R memory |

### 3.3 Spot vs. On-Demand Strategy

| Phase | Strategy | Rationale |
|---|---|---|
| Phase 0 (Index build) | **On-Demand** | One-time 2-hour job; not worth interruption risk |
| Phase 1 (Download) | **Spot** with 3 retries | Idempotent; re-download is cheap (~15 min) |
| Phase 2 (Alignment) | **Spot** with 3 retries | Largest cost component (~90%); 60–70% savings; restartable from scratch |
| Phase 3 (DESeq2) | **On-Demand** | Only 20 jobs; negligible cost; avoids interruption risk on final outputs |

Batch compute environments specify multiple instance types within each family with `BEST_FIT_PROGRESSIVE` allocation strategy to maximize Spot availability across instance pools.

### 3.4 STAR Genome Index Build (Phase 0)

One-time setup before any alignment:

```bash
STAR --runThreadN 16 \
     --runMode genomeGenerate \
     --genomeDir /tmp/star-index \
     --genomeFastaFiles /tmp/ref/Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile /tmp/ref/Homo_sapiens.GRCh38.110.gtf \
     --limitGenomeGenerateRAM 200000000000
```

- **Input**: Reference FASTA and Ensembl GTF (downloaded from Ensembl FTP to S3 during setup)
- **Output**: ~30 GB genome index uploaded to `s3://atlas-pipeline/reference/star-index/2.7.11b/`
- **Versioning**: STAR version encoded in the S3 path. Index is never rebuilt unless reference genome or STAR version changes. Orchestrator checks for index existence before proceeding.

---

## 4. Data Flow and Storage

### 4.1 S3 Bucket Layout

```
s3://atlas-pipeline/
├── reference/
│   ├── star-index/{star_version}/        # ~30 GB precomputed genome index
│   ├── genome.fa                          # Reference FASTA
│   └── annotations.gtf                   # Ensembl GTF
├── manifests/
│   ├── adipose_tissue.csv                 # SRA accession lists per tissue
│   ├── brain_cortex.csv
│   └── ...                                # (20 manifest files)
├── config/
│   └── pipeline_config.json               # QC thresholds, paths, versions
├── fastq/{tissue}/{SRR_ID}/
│   ├── {SRR_ID}_1.fastq.gz
│   └── {SRR_ID}_2.fastq.gz
├── counts/{tissue}/{SRR_ID}/
│   └── ReadsPerGene.out.tab
├── normalized/{tissue}/
│   ├── normalized_counts.tsv              # Full DESeq2 output
│   └── normalized_counts_filtered.tsv     # Outlier-excluded version
├── logs/{tissue}/{SRR_ID}/
│   ├── download.log
│   ├── star.log
│   └── star.final.log                     # STAR Log.final.out
└── qc/{tissue}/
    └── sample_qc_summary.csv              # Per-tissue QC metrics table
```

### 4.2 Per-Sample Data Flow

**Phase 1 — Download & Convert**:
1. Container starts; reads `pipeline_config.json` from S3 for paths and parameters.
2. `prefetch` downloads `.sra` file to local EBS (`/tmp/sra/`).
3. `fasterq-dump --split-files --threads 4` converts to paired FASTQ on local disk.
4. `pigz -p 4` compresses FASTQs in parallel.
5. Upload compressed FASTQs to `s3://atlas-pipeline/fastq/{tissue}/{SRR_ID}/`.
6. Delete all local files; upload download log to S3.

**Phase 2 — STAR Alignment**:
1. Container starts; download STAR index from S3 to local EBS (`/tmp/star-index/`, ~30 GB, ~60 seconds at ~500 MB/s).
2. Verify STAR version matches expected version from config (fail fast on mismatch).
3. Download paired FASTQs from S3 to `/tmp/fastq/`.
4. Run STAR alignment:
   ```bash
   STAR --genomeDir /tmp/star-index \
        --readFilesIn /tmp/fastq/{SRR_ID}_1.fastq.gz /tmp/fastq/{SRR_ID}_2.fastq.gz \
        --readFilesCommand zcat \
        --runThreadN 12 \
        --outSAMtype BAM SortedByCoordinate \
        --quantMode GeneCounts \
        --outFileNamePrefix /tmp/star-out/{SRR_ID}_
   ```
5. Upload `ReadsPerGene.out.tab` and `Log.final.out` to S3.
6. **Discard BAM files** — not needed for expression atlas. Saves ~80% of Phase 2 storage.
7. Delete all local files.

**Phase 3 — DESeq2 Normalization**:
1. Download all `ReadsPerGene.out.tab` files for the tissue from S3.
2. Run R script that:
   - Reads count files (column selection from config: col 2 unstranded, col 3/4 stranded).
   - Constructs count matrix (genes x samples).
   - Applies `DESeq2::estimateSizeFactors()` for normalization.
   - Runs PCA for outlier detection (threshold from config).
   - Exports `normalized_counts.tsv` and `normalized_counts_filtered.tsv`.
3. Upload outputs to `s3://atlas-pipeline/normalized/{tissue}/`.

### 4.3 Intermediate File Lifecycle

| Artifact | Retained? | Cleanup strategy |
|---|---|---|
| `.sra` files (prefetch cache) | No | Deleted locally immediately after FASTQ conversion |
| FASTQ files in S3 | Temporary | S3 lifecycle rule: delete 30 days after creation |
| BAM files | No | Never uploaded — discarded locally after counting |
| Gene count files | Permanent | Final output ingredient; retained indefinitely |
| Normalized matrices | Permanent | Final deliverable |
| Logs | Permanent | S3 lifecycle transitions to Glacier after 90 days |

---

## 5. STAR Genome Index Distribution

The ~30 GB STAR genome index must be loaded into RAM on every Phase 2 alignment worker.

### 5.1 Primary Approach: S3 Direct Download (Recommended)

- Each Phase 2 container downloads the full index from S3 to local EBS at startup.
- On `r6i.4xlarge` with ~10 Gbps network, download completes in ~60 seconds.
- Amortized over the 20–60 minute alignment, overhead is 2–5%.
- **No additional infrastructure** to provision or maintain.

### 5.2 Alternative: Pre-Loaded EBS Snapshot

- Create an EBS snapshot containing the pre-extracted index.
- Attach as secondary volume via Batch launch template.
- Near-instant availability (lazy loading from snapshot).
- Trade-off: region-locked, requires snapshot recreation when index changes, snapshot management overhead.

### 5.3 Alternative: Amazon FSx for Lustre

- FSx filesystem backed by the S3 reference bucket, mounted read-only.
- Eliminates per-job download; lazy-loaded, cached on reads.
- Cost: ~$0.14/GB-month (~$4.20/month for 30 GB index).
- Justified only at >100 concurrent alignment jobs where parallel S3 downloads may throttle.

**Decision**: Start with S3 direct download. The index source path is parameterized in `pipeline_config.json`, so switching strategies requires only a config or launch template change — no container modifications.

---

## 6. Quality Filtering

### 6.1 Pre-Alignment Quality Gate (Between Phase 1 and Phase 2)

Lightweight Lambda (~100 ms) invoked by Step Functions after Phase 1:

- **File existence**: Both `{SRR_ID}_1.fastq.gz` and `{SRR_ID}_2.fastq.gz` must exist at expected S3 path.
- **Minimum file size**: Each file must exceed 10 MB compressed (small files indicate empty experiments or failed conversions).
- **Read count spot-check**: Sample first 40,000 lines (~10,000 reads) to verify non-trivial content.

Samples failing → `DOWNLOAD_FAILED` in DynamoDB; no Phase 2 alignment submitted.

### 6.2 Post-Alignment Quality Gate (After Phase 2)

Parse STAR's `Log.final.out` (uploaded to S3). All thresholds read from `pipeline_config.json`:

| Metric | Threshold | Rationale |
|---|---|---|
| Uniquely mapped reads % | >= 60% | Below suggests non-human contamination, adapter issues, or misannotation |
| Total mapped reads | >= 1,000,000 | Too few reads lack statistical power for quantification |
| Multi-mapping rate | Flag if > 30% | May indicate rRNA contamination or low-complexity library |

Samples failing post-alignment QC:
1. Count files **excluded** from Phase 3 normalization input.
2. Status → `QC_FAILED` in DynamoDB with machine-readable reason codes.
3. Metrics appended to `s3://atlas-pipeline/qc/{tissue}/sample_qc_summary.csv`.

### 6.3 Tissue-Level Readiness Check

After all per-sample branches complete, Lambda queries DynamoDB:
- >= 100 samples with status `ALIGNED` → proceed to Phase 3.
- < 100 → SNS alert; halt tissue for manual review. Operator may expand manifest with additional accessions and re-trigger.

### 6.4 Post-Normalization Outlier Detection

Within the DESeq2 R script (Phase 3):
- PCA on normalized counts; flag samples > 3 standard deviations from tissue centroid.
- Generate QC report with PCA plots and per-sample mapping rate distributions.
- Export both full normalized matrix and outlier-filtered version.

---

## 7. Error Handling

### 7.1 Phase 1 Errors (Download & Convert)

| Error | Detection | Response |
|---|---|---|
| SRA download timeout | `prefetch` exit code != 0 or wall-clock > 30 min | Retry up to 3x with exponential backoff (Batch `attempts: 3`) |
| `fasterq-dump` failure | Non-zero exit code | Retry once; if persistent, mark `DOWNLOAD_FAILED` |
| Disk full during conversion | Exit code / dmesg error | Configuration issue — increase EBS size in launch template |
| Corrupted SRA file | `fasterq-dump` produces empty/truncated FASTQ | Log corruption, mark accession invalid, skip |
| NCBI rate limiting | HTTP 429 or connection refused | Batch retry with backoff; concurrency cap at 100 prevents bulk triggering |

### 7.2 Phase 2 Errors (Alignment)

| Error | Detection | Response |
|---|---|---|
| STAR out of memory | Exit code 137 (OOM killer) | Should not occur on 128 GB; if it does, log and skip (likely very large input) |
| STAR crash / segfault | Non-zero exit, no `Log.final.out` | Retry once; if persistent, skip |
| Low mapping rate | `Log.final.out` uniquely mapped < 60% | Do **not** retry — data quality issue. Mark `QC_FAILED` |
| Spot interruption | Batch detects 2-minute warning | Automatic retry on new instance (Batch `attempts: 3`). Restartable from scratch. |
| Index download failure | S3 CLI non-zero exit | Retry download 3x with backoff; likely transient S3 availability |
| STAR version mismatch | Entrypoint version check | Fail fast with descriptive error. Indicates deployment configuration issue. |

### 7.3 Phase 3 Errors (Normalization)

| Error | Detection | Response |
|---|---|---|
| DESeq2 fails (too few samples) | R exit code != 0 | Should not occur if readiness gate passed (>=100). Indicates R environment issue — escalate. |
| R out of memory | Exit code 137 | Scale up to `r6i.2xlarge` (64 GB). Only 20 tissues; negligible cost. |
| Unexpected count file format | R parsing error | Validate header before matrix construction. Log and exclude problematic file. |

### 7.4 Cross-Cutting Error Patterns

All container entrypoints follow a common pattern:

```bash
#!/bin/bash
set -euo pipefail

# Load config
aws s3 cp s3://atlas-pipeline/config/pipeline_config.json /tmp/config.json

# 1. Download inputs
# 2. Run tool
# 3. Upload outputs

# Always upload logs, even on failure
trap 'aws s3 cp /tmp/logs/ s3://atlas-pipeline/logs/${TISSUE}/${SRR_ID}/ --recursive' EXIT
```

**Step Functions error routing**: Each per-sample branch uses a `Catch` block that routes failures to an "update error status" state. This updates DynamoDB with `ERROR` status and error message, then continues — one sample's failure does not block others.

**Dead letter queue**: An SQS dead letter queue collects permanently failed sample IDs (exhausted all retries) for batch manual review.

**Alerting**: CloudWatch alarms fire if the failure rate within a tissue exceeds 20%, indicating a systemic issue (e.g., NCBI outage, misconfigured container, index corruption).

---

## 8. Cost Estimation

### 8.1 Compute Costs

| Phase | Instance | Pricing (Spot where used) | Duration/sample | Samples | Total |
|---|---|---|---|---|---|
| Phase 0 (Index build) | `r6i.8xlarge` On-Demand | ~$2.00/hr | 2 hr (once) | 1 | **$4** |
| Phase 1 (Download) | `c6i.xlarge` Spot | ~$0.05/hr | ~15 min | 7,250 | **$91** |
| Phase 2 (Alignment) | `r6i.4xlarge` Spot | ~$0.30/hr | ~35 min | ~5,800 (post-QC) | **$1,015** |
| Phase 3 (DESeq2) | `r6i.xlarge` On-Demand | ~$0.30/hr | ~15 min | 20 | **$2** |

**Compute subtotal: ~$1,112**

### 8.2 Storage Costs

| Data | Size | Duration | Cost |
|---|---|---|---|
| FASTQ files in S3 | ~17 TB compressed | ~2 months (lifecycle-deleted) | ~$782 |
| Gene count files | ~1 GB total | Permanent | Negligible |
| STAR index in S3 | 30 GB | Permanent | ~$0.69/mo |
| Normalized matrices | < 1 GB total | Permanent | Negligible |
| Transient EBS volumes | 500 GB/alignment job (prorated) | Job duration only | ~$200 |

**Storage subtotal: ~$1,000**

### 8.3 Other Services

| Service | Estimate |
|---|---|
| Step Functions (~100K state transitions) | ~$3 |
| DynamoDB (on-demand, ~100K writes) | ~$1 |
| CloudWatch Logs | ~$5 |
| ECR image storage | ~$1/mo |
| Data transfer (all within us-east-1) | $0 |

### 8.4 Total Cost Summary

| Category | Cost |
|---|---|
| Compute (Spot + On-Demand) | ~$1,112 |
| Storage (S3 + EBS) | ~$1,000 |
| Other AWS services | ~$10 |
| **Total** | **~$2,120** |

On-Demand comparison: ~$4,200 (alignment phase ~3x higher).

### 8.5 Cost Optimization Levers

- **Immediate FASTQ deletion after alignment**: Eliminates FASTQ retention, saves ~$400/mo S3 costs. Trade-off: must re-download from SRA to reprocess.
- **Graviton instances** (`r7g` family): ~20% cheaper per hour. Requires ARM-compatible Docker images (STAR and SRA Toolkit both support ARM).
- **S3 Intelligent-Tiering** for count files: Automatic tiering for infrequently accessed permanent data.
- **Reduced EBS**: If typical FASTQs are smaller than worst-case, 300 GB may suffice for Phase 2.

---

## 9. Testing Approach

### 9.1 Level 1 — Local Container Testing (Single Sample)

1. Build each Docker image locally.
2. Run Phase 1 container with 1 small SRA file (~200 MB) against local directory or LocalStack S3.
3. Run Phase 2 with STAR index and resulting FASTQs (at least one test with the full index).
4. Run Phase 3 with 3 count files (DESeq2 requires >= 2; 3 tests outlier detection).
5. Validate: correct output formats, non-empty outputs, reasonable mapping rate, config loading.

**No AWS infrastructure required.** S3 interactions can be mocked with LocalStack.

### 9.2 Level 2 — Integration Testing (One Tissue, 5–10 Samples)

1. Deploy full infrastructure to a test AWS account via CDK.
2. Create manifest with 5–10 samples for one tissue (e.g., liver).
3. Include 1 known-bad accession (non-human or very small) to validate QC filtering.
4. Execute per-tissue Step Functions state machine.
5. Validate:
   - All 3 phases complete without manual intervention.
   - QC correctly rejects the bad sample.
   - DynamoDB records all statuses correctly.
   - Normalized matrix has correct dimensions (genes x passing samples).
   - Logs present in S3 and CloudWatch.
6. **Spot interruption test**: Manually terminate a running Batch instance during Phase 2 to verify automatic retry.

### 9.3 Level 3 — Scale Testing (One Tissue, ~400 Samples)

1. Run one tissue at full scale.
2. Validate:
   - Concurrency limits prevent NCBI download throttling.
   - Total runtime ~4–6 hours for the tissue.
   - Costs match per-tissue estimate (~$60–80).
   - 100–200 samples pass QC; normalized matrix generated.
   - CloudWatch dashboard shows expected job progression.
   - DynamoDB accurately reflects final state of every sample.

### 9.4 Level 4 — Full Pipeline (All 20 Tissues)

1. Run orchestrator with all 20 tissue manifests.
2. Validate:
   - All 20 normalized matrices produced.
   - Housekeeping genes (GAPDH, ACTB) show consistently high expression across tissues.
   - Tissue-specific markers show expected enrichment (albumin in liver, troponin in heart).
   - Total cost within budget (~$2,100).

### 9.5 Regression Testing

After any change (STAR version upgrade, QC threshold adjustment, DESeq2 parameter change):
- Reprocess a reference tissue (e.g., liver, 10 samples with known-good outputs).
- Compare new normalized matrix against stored baseline using Pearson correlation.
- Flag for investigation if correlation drops below 0.99.

---

## 10. Maintainability Assessment

### 10.1 Modularity Strengths

**Three-container architecture**: Each pipeline phase is a self-contained Docker image with a single responsibility. Phases communicate exclusively via S3 paths — no shared state, no message passing, no direct coupling between containers. Consequences:
- Each container can be developed, tested, and versioned independently.
- Swapping STAR for a different aligner (e.g., HISAT2) requires changing only the `atlas-star` image and its Batch job definition, provided it produces compatible count output.
- Swapping DESeq2 for edgeR requires changing only the `atlas-deseq2` image.

**Per-tissue independence**: Tissues are fully decoupled. Adding a 21st tissue requires only a new manifest CSV in S3 — no code changes, no infrastructure changes, no redeployment.

**S3 as the integration contract**: All inter-stage communication uses well-defined S3 paths. This makes debugging straightforward (inspect S3 at any stage), re-runs surgical (re-trigger a single phase for a single sample), and testing simple (place mock files in S3).

### 10.2 Coupling Risks and Mitigations

**Risk 1: STAR version ↔ index binary incompatibility** (implicit, dangerous)

The STAR genome index is binary-incompatible across STAR major versions. Nothing in the basic setup enforces that the `atlas-star` container version matches the index it loads. A mismatch causes silent corruption or crashes.

*Mitigation*: Encode the STAR version in the S3 index path (`reference/star-index/2.7.11b/`) and as a Batch job environment variable. The alignment entrypoint runs `STAR --version` and compares against the expected version from config before beginning work. Fail fast with a clear error on mismatch. This coupling must be enforced programmatically, not by convention.

**Risk 2: Hardcoded S3 paths scattered across artifacts**

If bucket names and path conventions are duplicated across container scripts, Step Functions definitions, and Lambda code, reorganizing storage requires coordinated changes across many artifacts.

*Mitigation*: Define all path templates in a single `pipeline_config.json` in S3. Containers read this config at startup. Step Functions passes the config S3 URI as input to every state. Example:

```json
{
  "bucket": "atlas-pipeline",
  "paths": {
    "fastq": "fastq/{tissue}/{srr_id}/",
    "counts": "counts/{tissue}/{srr_id}/",
    "normalized": "normalized/{tissue}/",
    "index": "reference/star-index/{star_version}/"
  },
  "star_version": "2.7.11b",
  "qc": {
    "min_mapping_rate": 0.60,
    "min_total_reads": 1000000,
    "max_multimapping_rate": 0.30,
    "pca_outlier_sd": 3.0,
    "min_fastq_size_mb": 10,
    "min_samples_per_tissue": 100
  },
  "star_params": {
    "threads": 12,
    "count_column": 2
  }
}
```

**Risk 3: QC thresholds hardcoded in containers**

Mapping rate thresholds, minimum read counts, and PCA outlier criteria are domain-specific parameters that bioinformaticians tune iteratively. Embedding them in Docker images forces a rebuild-push-redeploy cycle for each change.

*Mitigation*: All QC thresholds read from `pipeline_config.json` at runtime. Containers log the applied thresholds for auditability. Changes require only editing the config — no container rebuilds.

**Risk 4: DESeq2 script assumes specific STAR output format**

The R script must parse STAR's `ReadsPerGene.out.tab` (4-column TSV, column selection for strandedness). If STAR's output format changes or strandedness needs adjustment, the script could break silently or loudly.

*Mitigation*: The R script reads the count column index from config. It validates the input file header structure before constructing the count matrix, failing with a clear error if the format is unexpected.

**Risk 5: Step Functions ASL complexity growth**

As error handling, retry logic, QC gates, and notifications accumulate, the ASL JSON becomes unwieldy. ASL lacks abstraction mechanisms.

*Mitigation*: Define the state machine using AWS CDK (TypeScript), not hand-written ASL JSON. Extract reusable patterns (e.g., "submit Batch job → wait → update DynamoDB → handle error") into CDK constructs. The ASL JSON becomes a generated build artifact.

### 10.3 Reusability Assessment

| Component | Reusable for | Changes needed |
|---|---|---|
| `atlas-sra` container | Any SRA-hosted dataset (mouse, plant, etc.) | New manifest only |
| `atlas-star` container | Any STAR-based RNA-seq alignment | Different genome index, possibly different STAR params |
| `atlas-deseq2` container | Any gene count normalization task | Adjust count column; potentially swap for tximport if using Salmon |
| Step Functions template | Similar embarrassingly-parallel bioinformatics pipelines | Modify phase definitions and parameters |
| QC thresholds in config | Human bulk RNA-seq only | Must retune for other organisms, single-cell, or different protocols |

### 10.4 Analyzability and Observability

**Structured logging**: Each container emits JSON-structured log lines to stdout/stderr, captured by CloudWatch via Batch. Standard fields: `timestamp`, `srr_id`, `tissue`, `phase`, `event`, `duration_sec`, `exit_code`, `error_message`.

**DynamoDB tracking table**: Schema:
- **Partition key**: `srr_id`
- **Sort key**: `tissue`
- **Attributes**: `status` (enum: `QUEUED`, `DOWNLOADING`, `DOWNLOADED`, `ALIGNING`, `ALIGNED`, `QC_FAILED`, `NORMALIZING`, `DONE`, `ERROR`), `mapping_rate`, `total_reads`, `uniquely_mapped_pct`, `error_reason`, `phase1_start`, `phase1_end`, `phase2_start`, `phase2_end`, `batch_job_id`

This enables:
- Progress queries: `SELECT COUNT(*) WHERE tissue='liver' AND status='ALIGNED'`
- Failure analysis: `SELECT * WHERE status='QC_FAILED' AND error_reason LIKE '%low_mapping%'`
- Re-run targeting: `SELECT srr_id WHERE status='ERROR'`

**CloudWatch dashboard**: Widgets for jobs in progress per phase, success/failure rates, queue depths, estimated time remaining, cumulative cost.

**Full traceability**: Every sample's processing journey is traceable end-to-end: SRA accession → FASTQ S3 path → count file → inclusion/exclusion reason in QC summary CSV → row (or absence) in normalized matrix.

**Surgical re-runs**: S3 holds all intermediate outputs at deterministic paths. Any sample can be re-processed at any phase without affecting others. A "retry failed samples" workflow queries DynamoDB for `ERROR` status and re-submits only those.

### 10.5 Testability

| Level | Scope | Infrastructure needed | Estimated cost |
|---|---|---|---|
| Container unit test | Single sample, single phase | Local Docker + LocalStack | $0 |
| Integration test | 5–10 samples, one tissue, full pipeline | AWS test account | ~$5–10 |
| Scale test | 400 samples, one tissue | AWS test account | ~$60–80 |
| Regression test | 10 samples, compare to baseline | AWS test account | ~$5 |

Key testability enablers:
- Containers are pure functions of their inputs (S3 files + config). No hidden state.
- Deterministic S3 paths make it easy to stage mock inputs and verify outputs.
- Step Functions provides visual execution history for debugging workflow logic.

### 10.6 Decisions That Would Be Expensive to Change Later

1. **AWS Batch as the compute engine**: Migrating to EKS, Fargate, or another cloud requires rewriting all job definitions, compute environment configs, and Step Functions → Batch integration. Container images are portable; orchestration glue is not.

2. **S3 path schema**: Once thousands of samples have deposited files at `{tissue}/{SRR_ID}/` paths, changing the hierarchy requires a data migration and updates to every consumer. The schema should be treated as a versioned contract, defined once in config, changed only with explicit migration planning.

3. **STAR over alternative aligners**: Resource profiles, instance sizing, and index management are shaped by STAR's characteristics (32 GB RAM for index, specific binary format, `ReadsPerGene.out.tab` output). Switching to Salmon (~4 GB RAM, different output via tximport) would require significant redesign across compute sizing, index management, and DESeq2 input handling.

4. **Gene counting via `--quantMode GeneCounts`**: Coupling counting to alignment means re-counting with different annotations requires re-running full alignment. Separating counting into Phase 2b (via `featureCounts` or `htseq-count`) would increase flexibility but add complexity. This is a deliberate simplicity-over-flexibility trade-off.

5. **Per-tissue normalization scope**: DESeq2 normalizes within each tissue independently. If cross-tissue normalization or differential expression is needed later, the strategy must be redesigned to process all tissues in a single DESeq2 run with much higher memory requirements.

---

## 11. Infrastructure as Code and Deployment

### 11.1 IaC Tool: AWS CDK (TypeScript)

All infrastructure defined in a single CDK application:
- ECR repositories (3 images)
- Batch compute environments (Spot for Phase 1/2, On-Demand for Phase 0/3)
- Batch job queues with priority ordering
- Batch job definitions (parameterized per phase: CPU, memory, container, env vars)
- Step Functions state machines (orchestrator + per-tissue, generated from CDK constructs)
- S3 bucket with lifecycle policies (FASTQ expiration, log archival)
- DynamoDB table with on-demand billing
- IAM roles with least-privilege policies (separate roles per phase)
- CloudWatch dashboards, log groups, metric alarms
- SNS topics for failure and completion notifications
- SQS dead letter queue for permanently failed samples

### 11.2 Deployment Sequence

```
1. cdk deploy                              # Create all AWS resources
2. docker build && docker push             # Build and push 3 images to ECR
3. aws s3 cp pipeline_config.json s3://...  # Upload pipeline configuration
4. Trigger Phase 0 Batch job               # One-time STAR index build (~2 hours)
5. aws s3 cp manifests/ s3://...           # Upload 20 tissue manifests
6. Start orchestrator Step Functions       # Begin full pipeline execution
```

### 11.3 CI/CD Pipeline

- **On container code change**: Rebuild affected Docker image, push to ECR with new tag, update corresponding Batch job definition.
- **On infrastructure change**: `cdk diff` to preview, then `cdk deploy`.
- **Post-deploy gate**: Automatically run integration test (1 tissue, 5 samples) in staging before promoting to production.
- **Config changes**: Editing `pipeline_config.json` requires no deployment — upload new file to S3. Running containers pick up changes on next invocation.

---

## 12. Sample Manifest Format

Each tissue has a manifest CSV in S3 (`s3://atlas-pipeline/manifests/{tissue}.csv`):

```csv
srr_id,tissue,estimated_size_gb,source_study
SRR13696760,liver,1.2,PRJNA694301
SRR13696761,liver,0.8,PRJNA694301
SRR13696762,liver,2.1,PRJNA694301
...
```

Manifests generated offline by querying SRA metadata using Entrez E-utilities or BigQuery SRA metadata tables with filters:
- `organism: Homo sapiens`
- `platform: ILLUMINA`
- `library_layout: PAIRED`
- `tissue: {target tissue term}`
- `file_size: 200 MB – 30 GB`

Up to 400 accessions per tissue sampled, expecting ~50% to pass all quality filters, yielding the target of 100–200 good samples per tissue.

---

## 13. Summary of Key Design Decisions

| Decision | Choice | Rationale | Alternative considered |
|---|---|---|---|
| Orchestration | Step Functions + Batch | Managed, serverless, native retry and error routing | Nextflow on EC2 (portable but requires persistent head node) |
| Compute | EC2 Spot via Batch | Cost-effective for embarrassingly parallel, restartable workload | Fargate (simpler but no local EBS, limited max RAM) |
| Index distribution | S3 download at job start | Simplest; ~60s overhead on 10 Gbps; zero additional infra | FSx for Lustre (lower latency at very high concurrency) |
| Inter-stage storage | S3 with defined path schema | Durable, decoupled, inspectable, zero intra-region transfer | EFS (lower latency but significantly more expensive) |
| BAM retention | Discard after gene counting | ~80% storage savings; BAMs not needed for expression atlas | Retain for future re-analysis at additional cost |
| QC filtering point | Post-alignment (mapping rate) | Input quality cannot be reliably assessed before alignment | Pre-alignment FastQC (adds stage with limited value) |
| Configuration | Centralized JSON in S3 | Single source of truth; no rebuild for threshold changes | Env vars (scattered, harder to audit) |
| IaC | AWS CDK (TypeScript) | Programmatic, composable, testable constructs | Terraform (more portable, less AWS-native) |
| Region | us-east-1 | SRA data hosted here; zero cross-region transfer | Other regions add latency and egress |
| State tracking | DynamoDB per-sample table | Queryable, serverless, pay-per-request, re-run targeting | S3 marker files (simpler but very difficult to query) |
