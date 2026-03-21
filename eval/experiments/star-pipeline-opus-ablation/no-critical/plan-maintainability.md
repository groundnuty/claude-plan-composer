# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

---

## 1. Architecture Overview

The pipeline processes ~7,250 RNA-seq samples from NCBI SRA across 20 human tissue types through four phases: (0) one-time STAR genome index build, (1) SRA download and FASTQ conversion, (2) STAR alignment with gene counting, and (3) DESeq2 normalization per tissue. The architecture uses AWS Batch for compute orchestration, Amazon S3 for all persistent and intermediate storage, AWS Step Functions for workflow coordination, and Amazon DynamoDB for per-sample state tracking.

```
┌──────────────────────────────────────────────────────────────────────┐
│                      AWS Step Functions                              │
│  Orchestrator SM ──▶ 20 × Per-Tissue SM (parallel, max 5)           │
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
| **AWS Batch** | Managed compute for containerized jobs | Native Spot support, auto-scales to zero (no idle cost), no Lambda 15-min timeout or 10 GB limit — STAR needs 32+ GB RAM and long runtimes |
| **AWS Step Functions** | Workflow orchestration | Built-in retry, error routing, Map states for per-sample fan-out, visual debugging |
| **Amazon S3** | All persistent and intermediate storage | Zero cross-AZ transfer cost within us-east-1, durable, inspectable at any point |
| **Amazon ECR** | Container image registry | Tight integration with Batch job definitions |
| **Amazon DynamoDB** | Per-sample tracking table | Serverless, queryable by status, pay-per-request |
| **Amazon CloudWatch** | Centralized logging and dashboards | Native integration with Batch and Step Functions |
| **Amazon SNS** | Alerting | Failure notifications, pipeline completion |

All resources are deployed in **us-east-1** to co-locate with the NCBI SRA S3 archive, eliminating cross-region data transfer costs.

---

## 2. Pipeline Orchestration

### 2.1 State Machine Hierarchy

The orchestration uses a two-level state machine design that separates cross-tissue coordination from per-tissue sample processing:

**Orchestrator State Machine** (top-level):
```
Start
├── Phase 0: Build STAR index (if not exists) — single Batch job
└── Map (20 tissues, maxConcurrency: 5)
    └── Invoke Per-Tissue State Machine
        └── On complete → aggregate tissue results
End → SNS notification with summary report
```

**Per-Tissue State Machine**:
```
Start
├── Load manifest from S3 (Lambda)
├── Map (fan-out per sample, maxConcurrency: 100)
│   ├── Submit Phase 1 Batch job (download & convert)
│   ├── Pre-alignment quality gate (Lambda, ~100ms)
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

Dependencies are enforced at two independent levels:

1. **Orchestration level** (Step Functions): The Map state's sequential chaining ensures Phase 2 only runs after Phase 1 succeeds for a given sample. Phase 3 only executes after all per-sample branches complete and the tissue readiness gate passes.

2. **Data level** (container entrypoint scripts): Each container verifies required input files exist on S3 before proceeding, failing fast with a descriptive error if inputs are missing. This provides defense-in-depth — even if the orchestrator is bypassed (e.g., manual re-run), the job self-validates.

This separation means orchestration logic and compute logic are independently testable.

### 2.3 Parallelism Controls

| Dimension | Concurrency limit | Limiting factor |
|---|---|---|
| Inter-tissue | 5 concurrent tissues | Batch compute environment `maxvCpus` budget |
| Download jobs per tissue | Up to 100 | NCBI SRA rate limits (~100 concurrent connections) |
| Alignment jobs per tissue | Up to 50 | High-memory instance availability on Spot market |
| System-wide vCPUs | 4,000 max | Cost ceiling configured in Batch compute environment |
| DESeq2 jobs | 1 per tissue | Sequential per tissue, up to 5 concurrent across tissues |

---

## 3. Compute Resources and Instance Sizing

### 3.1 Container Images

Three Docker images stored in ECR, each with a single responsibility:

| Image | Base | Key packages | Purpose |
|---|---|---|---|
| `atlas-sra:1.0` | Ubuntu 22.04 | SRA Toolkit 3.1.x, `pigz`, `awscli v2` | Download and FASTQ conversion |
| `atlas-star:2.7.11b-v1` | Ubuntu 22.04 | STAR 2.7.11b, `samtools 1.19`, `awscli v2` | Alignment and gene counting |
| `atlas-deseq2:1.0` | `rocker/r-ver:4.3` | R 4.3, DESeq2, `readr`, `dplyr` | Count normalization |

**Version pinning**: All tool versions are pinned in Dockerfiles using exact version numbers. The primary tool version is encoded in the image tag (e.g., `atlas-star:2.7.11b-v1`). This ensures reproducibility and makes version mismatches immediately visible.

### 3.2 Batch Compute Environments and Job Definitions

| Phase | Instance type(s) | vCPUs | RAM | Local EBS (gp3) | Rationale |
|---|---|---|---|---|---|
| Phase 0 (Index build) | `r6i.8xlarge` | 32 | 256 GB | 200 GB | One-time job; index generation peaks ~160 GB RAM |
| Phase 1 (Download) | `c6i.xlarge` | 4 | 8 GB | 200 GB | Network-bound; disk for SRA→FASTQ conversion scratch |
| Phase 2 (Alignment) | `r6i.4xlarge`, `r5.4xlarge` | 16 | 128 GB | 500 GB | STAR loads ~32 GB index into RAM; 12 threads; BAM sort temp |
| Phase 3 (DESeq2) | `r6i.xlarge` | 4 | 32 GB | 50 GB | DESeq2 loads ~200 count vectors into R memory |

### 3.3 Spot vs. On-Demand Strategy

| Phase | Strategy | Rationale |
|---|---|---|
| Phase 0 (Index build) | **On-Demand** | One-time, 2-hour job; not worth interruption risk |
| Phase 1 (Download) | **Spot** with 3 retries | Idempotent; re-download is cheap (~15 min) |
| Phase 2 (Alignment) | **Spot** with 3 retries | Largest cost component (~90% of compute); 60–70% savings; alignment is restartable from scratch |
| Phase 3 (DESeq2) | **On-Demand** | Only 20 jobs total; negligible cost; avoids interruption risk on final output generation |

Batch compute environments specify multiple instance types within each family (e.g., `r6i.4xlarge`, `r5.4xlarge`, `r6a.4xlarge`) with `BEST_FIT_PROGRESSIVE` allocation strategy to maximize Spot availability across instance pools.

### 3.4 STAR Genome Index Build (Phase 0)

One-time setup job before any alignment can begin:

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
- **Versioning**: The STAR version is encoded in the S3 path. The index is never rebuilt unless the reference genome version or STAR version changes. The orchestrator state machine checks for index existence before proceeding.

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
│   ├── adipose_tissue.csv                 # SRA accession lists, one per tissue
│   ├── brain_cortex.csv
│   └── ...                                # (20 manifest files)
├── config/
│   └── pipeline_config.json               # QC thresholds, path templates, versions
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
│   └── star.final.log                     # STAR Log.final.out (mapping stats)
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
1. Container starts; download STAR index from S3 to local EBS (`/tmp/star-index/`, ~30 GB, takes ~60 seconds at ~500 MB/s).
2. Verify STAR version matches expected version from config (fail fast if mismatched).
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
6. **Discard BAM files** — not needed for the atlas. This saves ~80% of Phase 2 storage.
7. Delete all local files.

**Phase 3 — DESeq2 Normalization**:
1. Download all `ReadsPerGene.out.tab` files for the tissue from S3.
2. Run R script that:
   - Reads STAR gene count files (column selection configurable: col 2 for unstranded, col 3/4 for stranded).
   - Constructs a count matrix (genes × samples).
   - Applies `DESeq2::estimateSizeFactors()` for normalization.
   - Runs PCA for outlier detection (threshold from config).
   - Exports `normalized_counts.tsv` and `normalized_counts_filtered.tsv`.
3. Upload outputs to `s3://atlas-pipeline/normalized/{tissue}/`.

### 4.3 Intermediate File Lifecycle

| Artifact | Retained? | Cleanup strategy |
|---|---|---|
| `.sra` files (prefetch cache) | No | Deleted on local disk immediately after FASTQ conversion |
| FASTQ files in S3 | Temporary | S3 lifecycle rule: delete 30 days after creation |
| BAM files | No | Never uploaded to S3 — discarded locally after counting |
| Gene count files | Permanent | Final output ingredient; retained indefinitely |
| Normalized matrices | Permanent | Final deliverable |
| Logs | Permanent | S3 lifecycle rule transitions to Glacier after 90 days |

---

## 5. STAR Genome Index Distribution

The ~30 GB STAR genome index must be available in RAM on every Phase 2 alignment worker. Three approaches, ranked by operational simplicity:

### 5.1 Primary Approach: S3 Direct Download (Recommended)

- Each Phase 2 container downloads the full index from S3 to local EBS at startup.
- On `r6i.4xlarge` with ~10 Gbps network bandwidth, download completes in ~60 seconds.
- Amortized over the 20–60 minute alignment runtime, overhead is 2–5%.
- **No additional infrastructure** to provision or maintain.

### 5.2 Alternative: Pre-Loaded EBS Snapshot

- Create an EBS snapshot containing the pre-extracted STAR index.
- Attach as a secondary volume via Batch launch template.
- Near-instant availability (lazy loading from snapshot).
- Trade-off: Region-locked, requires snapshot recreation when the index changes, adds snapshot management overhead.

### 5.3 Alternative: Amazon FSx for Lustre

- FSx filesystem backed by the S3 reference bucket, mounted read-only.
- Eliminates per-job download; lazy-loaded from S3, cached on subsequent reads.
- Cost: ~$0.14/GB-month for the filesystem (~$4.20/month for a 30 GB index).
- Recommended only at >100 concurrent alignment jobs where parallel S3 downloads could encounter throttling.

**Decision**: Start with S3 direct download (simplest, zero additional infrastructure). The index source path is parameterized in `pipeline_config.json`, so switching strategies requires only a launch template or config change — no container modifications.

---

## 6. Quality Filtering

### 6.1 Pre-Alignment Quality Gate (Between Phase 1 and Phase 2)

Implemented as a lightweight Lambda function (~100 ms execution) invoked by Step Functions after Phase 1 succeeds:

- **File existence**: Both `{SRR_ID}_1.fastq.gz` and `{SRR_ID}_2.fastq.gz` must exist at the expected S3 path.
- **Minimum file size**: Each file must exceed 10 MB compressed (trivially small files indicate empty experiments or failed conversions).
- **Read count check**: Sample first 40,000 lines (~10,000 reads) to verify files are non-trivial.

Samples failing this gate are marked `DOWNLOAD_FAILED` in DynamoDB and skipped — no expensive Phase 2 alignment job is submitted.

### 6.2 Post-Alignment Quality Gate (After Phase 2)

Parse STAR's `Log.final.out` (uploaded to S3). All thresholds are read from `pipeline_config.json`:

| Metric | Threshold | Rationale |
|---|---|---|
| Uniquely mapped reads % | ≥ 60% | Below this suggests non-human contamination, adapter issues, or misannotated samples |
| Total mapped reads | ≥ 1,000,000 | Too few reads lack statistical power for expression quantification |
| Multi-mapping rate | Flag if > 30% | May indicate rRNA contamination or low-complexity library |

Samples failing post-alignment QC:
1. Count files are **excluded** from Phase 3 normalization input.
2. Status updated to `QC_FAILED` in DynamoDB with machine-readable reason codes.
3. Metrics are appended to `s3://atlas-pipeline/qc/{tissue}/sample_qc_summary.csv`.

### 6.3 Tissue-Level Readiness Check

After all per-sample Map branches complete, a Lambda queries DynamoDB:
- ≥ 100 samples with status `ALIGNED` → proceed to Phase 3.
- < 100 samples → send SNS alert with tissue name and count. Halt the tissue for manual review. The operator may need to expand the manifest with additional accessions and re-trigger.

### 6.4 Post-Normalization Outlier Detection

Within the DESeq2 R script (Phase 3):
- PCA on normalized counts; flag samples > 3 standard deviations from the tissue centroid.
- Generate QC report with PCA plots and per-sample mapping rate distributions.
- Export both the full normalized matrix and an outlier-filtered version.

---

## 7. Error Handling

### 7.1 Phase 1 Errors (Download & Convert)

| Error | Detection | Response |
|---|---|---|
| SRA download timeout | `prefetch` exit code ≠ 0 or wall-clock > 30 min | Retry up to 3× with exponential backoff (Batch `attempts: 3`) |
| `fasterq-dump` failure | Non-zero exit code | Retry once; if persistent, mark `DOWNLOAD_FAILED` in DynamoDB |
| Disk full during conversion | Exit code / dmesg error | Configuration issue — increase EBS size in launch template |
| Corrupted SRA file | `fasterq-dump` produces empty or truncated FASTQ | Log corruption details, mark accession as invalid, skip |
| NCBI rate limiting | HTTP 429 or connection refused | Batch retry with backoff handles this; concurrency cap at 100 prevents bulk triggering |

### 7.2 Phase 2 Errors (Alignment)

| Error | Detection | Response |
|---|---|---|
| STAR out of memory | Exit code 137 (OOM killer) | Should not occur on 128 GB instance; if it does, log and skip sample (likely very large input) |
| STAR crash / segfault | Non-zero exit code, no `Log.final.out` | Retry once; if persistent, log and skip sample |
| Low mapping rate | `Log.final.out` uniquely mapped < 60% | Do **not** retry — this is a data quality issue, not a transient error. Mark `QC_FAILED` |
| Spot instance interruption | Batch detects 2-minute warning | Automatic retry on a new instance (Batch `attempts: 3`). Job is restartable from scratch. |
| Index download failure | S3 CLI non-zero exit code | Retry download 3× with backoff; if persistent, likely S3 availability issue |
| STAR version mismatch | Entrypoint version check | Fail fast with descriptive error. Indicates deployment configuration error. |

### 7.3 Phase 3 Errors (Normalization)

| Error | Detection | Response |
|---|---|---|
| DESeq2 fails (too few samples) | R exit code ≠ 0 | DESeq2 requires ≥ 2 samples. If the tissue readiness gate passed (≥100), this indicates an R environment issue — escalate. |
| R out of memory | Exit code 137 | Scale up to `r6i.2xlarge` (64 GB). Only 20 tissues; cost is negligible. |
| Unexpected count file format | R parsing error | Validate header/structure before constructing count matrix. Log problematic file and exclude. |

### 7.4 Cross-Cutting Error Patterns

All container entrypoint scripts follow a common pattern:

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

**Step Functions error routing**: Each per-sample branch uses a `Catch` block that routes failures to an "update error status" state. This state updates DynamoDB with `ERROR` status and the error message, then continues — one sample's failure does not block other samples.

**Dead letter queue**: An SQS dead letter queue collects permanently failed sample IDs (those that exhausted all retry attempts) for batch manual review.

**Alerting**: CloudWatch alarms fire if the failure rate within a tissue exceeds 20%, indicating a systemic issue (e.g., NCBI outage, misconfigured container, index corruption).

---

## 8. Cost Estimation

### 8.1 Compute Costs

| Phase | Instance | Pricing (Spot where applicable) | Duration/sample | Samples | Total |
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

For comparison, running all compute On-Demand: ~$4,200 (alignment phase cost approximately 3× higher).

### 8.5 Cost Optimization Levers

- **Immediate FASTQ deletion after alignment**: Eliminate FASTQ retention entirely. Saves ~$400/mo in S3 costs. Trade-off: must re-download from SRA if reprocessing is needed.
- **Graviton instances** (`r7g` family): ~20% cheaper per hour. Requires building ARM-compatible Docker images (STAR and SRA Toolkit both support ARM).
- **S3 Intelligent-Tiering** for count files: Automatic cost optimization for infrequently accessed permanent data.
- **Reduced EBS provisioning**: If typical FASTQ sizes are smaller than worst-case, 300 GB EBS may suffice for Phase 2 instead of 500 GB.

---

## 9. Testing Approach

### 9.1 Level 1 — Local Container Testing (Single Sample)

1. Build each Docker image locally.
2. Run Phase 1 container with 1 small SRA file (~200 MB) against a local directory or LocalStack S3.
3. Run Phase 2 container with the STAR index and the resulting FASTQs (can use a minimal test index for speed if needed, but at least one test with the full index).
4. Run Phase 3 with 3 count files (DESeq2 requires ≥ 2 samples; 3 tests outlier detection logic).
5. Validate: correct output file formats, non-empty outputs, reasonable mapping rate, config loading works.

**No AWS infrastructure required.** All S3 interactions can be mocked with LocalStack or local filesystem.

### 9.2 Level 2 — Integration Testing (One Tissue, 5–10 Samples)

1. Deploy full infrastructure to a test AWS account using CDK.
2. Create a manifest with 5–10 samples for one tissue (e.g., liver).
3. Include 1 known-bad accession (non-human or very small) to validate QC filtering.
4. Execute the per-tissue Step Functions state machine.
5. Validate:
   - All 3 phases complete without manual intervention.
   - QC correctly rejects the bad sample.
   - DynamoDB records all sample statuses correctly.
   - Final normalized matrix has correct dimensions (genes × passing samples).
   - Logs present in S3 and CloudWatch.
6. **Spot interruption test**: Manually terminate a running Batch compute instance during Phase 2 to verify automatic retry and successful completion.

### 9.3 Level 3 — Scale Testing (One Tissue, Full ~400 Samples)

1. Run one tissue at full scale with the complete manifest.
2. Validate:
   - Concurrency limits prevent NCBI SRA download throttling.
   - Total runtime is ~4–6 hours for the tissue.
   - Costs match per-tissue estimate (~$60–80).
   - 100–200 samples pass QC; normalized matrix is generated successfully.
   - CloudWatch dashboard shows expected job progression curves.
   - DynamoDB table accurately reflects final state of every sample.

### 9.4 Level 4 — Full Pipeline (All 20 Tissues)

1. Run the orchestrator state machine with all 20 tissue manifests.
2. Validate:
   - All 20 normalized matrices are produced.
   - Housekeeping genes (GAPDH, ACTB) show consistently high expression across all tissues.
   - Tissue-specific markers show expected enrichment patterns (e.g., albumin enriched in liver, troponin in heart).
   - Total cost is within budget (~$2,100).

### 9.5 Regression Testing

After any change (STAR version upgrade, QC threshold adjustment, DESeq2 parameter change):
- Reprocess a reference tissue (e.g., liver, 10 samples with known-good outputs).
- Compare the new normalized matrix against the stored baseline using Pearson correlation.
- Flag for investigation if correlation drops below 0.99.

---

## 10. Maintainability Assessment

### 10.1 Modularity Strengths

**Three-container architecture**: Each pipeline phase is a self-contained Docker image with a single responsibility. Phases communicate exclusively via S3 paths — no shared state, no message passing, no direct coupling between containers. Consequences:
- Each container can be developed, tested, and versioned independently.
- Swapping STAR for a different aligner (e.g., HISAT2) requires changing only the `atlas-star` image and its Batch job definition, provided it produces compatible count output.
- Swapping DESeq2 for edgeR requires changing only the `atlas-deseq2` image.

**Per-tissue independence**: Tissues are fully decoupled from each other. Adding a 21st tissue requires only adding a new manifest CSV to S3 and triggering the orchestrator — no code changes, no infrastructure changes, no redeployment.

**S3 as the integration contract**: All inter-stage communication uses well-defined S3 paths. This makes debugging straightforward (inspect S3 at any pipeline stage), re-runs surgical (re-trigger a single phase for a single sample by submitting a Batch job directly), and testing simple (place mock files in S3).

### 10.2 Coupling Risks and Mitigations

**Risk 1: STAR version ↔ index binary incompatibility** (implicit, dangerous)

The STAR genome index is binary-incompatible across STAR major versions. Nothing in the basic setup enforces that the `atlas-star` container version matches the index files it loads. Using a mismatched index causes silent corruption or crashes.

*Mitigation*: Encode the STAR version in the S3 index path (`s3://atlas-pipeline/reference/star-index/2.7.11b/`) and in the Batch job definition as an environment variable. The alignment entrypoint script runs `STAR --version` and compares against the expected version from config before beginning alignment. Fail fast with a clear error message on mismatch. This is a critical coupling that must be enforced programmatically, not by convention.

**Risk 2: Hardcoded S3 paths scattered across artifacts**

If S3 bucket names, prefixes, or path conventions are duplicated across container scripts, Step Functions definitions, and Lambda code, reorganizing the storage layout requires coordinated changes across many artifacts.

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

Mapping rate thresholds, minimum read counts, PCA outlier criteria, and minimum sample counts are domain-specific parameters that bioinformaticians will need to tune iteratively. Embedding them in Docker images forces a rebuild-push-redeploy cycle for each parameter change.

*Mitigation*: All QC thresholds are read from `pipeline_config.json` at runtime (see above). Containers log the threshold values they applied for auditability. Threshold changes require only editing the config file — no container rebuilds, no redeployment.

**Risk 4: DESeq2 script assumes specific STAR output format**

The R normalization script must parse STAR's `ReadsPerGene.out.tab` (4-column TSV, selecting column 2 for unstranded or column 3/4 for stranded). If STAR's output format changes in a future version, or strandedness needs adjustment, the R script could break silently (reading the wrong column) or loudly.

*Mitigation*: The R script reads the count column index from `pipeline_config.json`. It validates the input file header structure before constructing the count matrix and fails with a clear error if the format is unexpected. This decouples the normalization script from the specific STAR output format.

**Risk 5: Step Functions ASL definition complexity growth**

As error handling branches, retry logic, QC gates, and notification steps accumulate, the Step Functions state machine definition (ASL JSON) becomes unwieldy. ASL lacks abstraction mechanisms — no functions, no loops, no variable scoping.

*Mitigation*: Define the state machine using AWS CDK (TypeScript), not hand-written ASL JSON. Extract reusable patterns (e.g., "submit Batch job → wait → update DynamoDB → handle error") into CDK constructs. The ASL JSON becomes a generated build artifact, not a hand-maintained source artifact.

### 10.3 Reusability Assessment

| Component | Reusable for | Changes needed |
|---|---|---|
| `atlas-sra` container | Any SRA-hosted dataset (mouse, plant, etc.) | New manifest only |
| `atlas-star` container | Any STAR-based RNA-seq alignment | Different genome index, possibly different STAR params |
| `atlas-deseq2` container | Any gene count normalization task | Adjust count column, potentially swap for tximport if using Salmon |
| Step Functions template | Similar embarrassingly-parallel bioinformatics pipelines | Modify phase definitions and parameters |
| QC thresholds in config | Human bulk RNA-seq only | Must retune for other organisms, single-cell, or different protocols |

### 10.4 Analyzability and Observability

**Structured logging**: Each container emits JSON-structured log lines to stdout/stderr, captured by CloudWatch Logs via Batch. Standard fields: `timestamp`, `srr_id`, `tissue`, `phase`, `event`, `duration_sec`, `exit_code`, `error_message`.

**DynamoDB tracking table**: Schema:
- **Partition key**: `srr_id`
- **Sort key**: `tissue`
- **Attributes**: `status` (enum: `QUEUED`, `DOWNLOADING`, `DOWNLOADED`, `ALIGNING`, `ALIGNED`, `QC_FAILED`, `NORMALIZING`, `DONE`, `ERROR`), `mapping_rate`, `total_reads`, `uniquely_mapped_pct`, `error_reason`, `phase1_start`, `phase1_end`, `phase2_start`, `phase2_end`, `batch_job_id`

This table enables:
- Real-time progress queries: `SELECT COUNT(*) WHERE tissue='liver' AND status='ALIGNED'`
- Failure analysis: `SELECT * WHERE status='QC_FAILED' AND error_reason LIKE '%low_mapping%'`
- Re-run targeting: `SELECT srr_id WHERE status='ERROR'`

**CloudWatch dashboard**: Widgets for jobs in progress per phase, success/failure rates over time, queue depths, estimated time remaining, and cumulative cost.

**Full traceability**: Every sample's processing journey is traceable end-to-end: SRA accession → FASTQ S3 path → count file S3 path → inclusion/exclusion reason in the QC summary CSV → row (or absence) in the final normalized matrix. The QC summary CSV per tissue documents why each sample was included or excluded.

**Surgical re-runs**: Because S3 holds all intermediate outputs at deterministic paths, any individual sample can be re-processed at any phase without affecting other samples. A "retry failed samples" workflow can query DynamoDB for `ERROR` status records and re-submit only those.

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

1. **AWS Batch as the compute engine**: Migrating to EKS, AWS Fargate, or another cloud provider's equivalent requires rewriting all job definitions, compute environment configs, and the Step Functions → Batch integration layer. The container images themselves are portable, but the orchestration glue is not.

2. **S3 path schema**: Once thousands of samples have deposited files at `{tissue}/{SRR_ID}/` paths, changing the hierarchy (e.g., to `{SRR_ID}/{tissue}/`) requires a data migration script and updates to every consumer of those paths. The schema should be treated as a versioned contract, defined once in `pipeline_config.json`, and changed only with explicit migration planning.

3. **STAR over alternative aligners**: The pipeline's resource profile, instance sizing, and index management are all shaped by STAR's characteristics (32 GB RAM for index, specific index format, 12-thread parallelism, `ReadsPerGene.out.tab` output format). Switching to Salmon (pseudo-alignment, ~4 GB RAM, different output format requiring `tximport`) would be a significant redesign across compute sizing, index management, and DESeq2 input handling — not a drop-in replacement.

4. **Gene counting via `--quantMode GeneCounts`**: Coupling counting to alignment means re-counting with different annotation versions requires re-running the full alignment. Separating counting into a Phase 2b (using `featureCounts` or `htseq-count`) would increase flexibility but add pipeline complexity. This is a deliberate simplicity-over-flexibility trade-off.

5. **Per-tissue normalization scope**: DESeq2 normalizes within each tissue independently. If cross-tissue normalization or cross-tissue differential expression analysis is needed later, the normalization strategy must be fundamentally redesigned to process all tissues together in a single DESeq2 run, requiring a different Phase 3 architecture with much higher memory requirements.

---

## 11. Infrastructure as Code and Deployment

### 11.1 IaC Tool: AWS CDK (TypeScript)

Define all infrastructure programmatically in a single CDK application:
- ECR repositories (3 images)
- Batch compute environments (Spot for Phase 1/2, On-Demand for Phase 0/3)
- Batch job queues with priority ordering
- Batch job definitions (parameterized per phase: CPU, memory, container image, environment variables)
- Step Functions state machines (orchestrator + per-tissue, generated from CDK constructs)
- S3 bucket with lifecycle policies (FASTQ expiration, log archival)
- DynamoDB table with on-demand billing
- IAM roles with least-privilege policies (separate roles per phase)
- CloudWatch dashboards, log groups, and metric alarms
- SNS topics for failure and completion notifications
- SQS dead letter queue for permanently failed samples

### 11.2 Deployment Sequence

```
1. cdk deploy                              # Creates all AWS resources
2. docker build && docker push             # Build and push 3 images to ECR
3. aws s3 cp pipeline_config.json s3://...  # Upload pipeline configuration
4. Trigger Phase 0 Batch job               # One-time STAR index build (~2 hours)
5. aws s3 cp manifests/ s3://...           # Upload 20 tissue manifests
6. Start orchestrator Step Functions       # Begins full pipeline execution
```

### 11.3 CI/CD Pipeline

- **On container code change**: Rebuild the affected Docker image, push to ECR with a new tag, update the corresponding Batch job definition to reference the new image.
- **On infrastructure change**: Run `cdk diff` to preview, then `cdk deploy`.
- **Post-deploy gate**: Automatically run integration test (1 tissue, 5 samples) in a staging account before promoting to production.
- **Config changes**: Editing `pipeline_config.json` requires no deployment — just upload the new file to S3. All running containers will pick up changes on their next invocation.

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

Manifests are generated offline by querying SRA metadata using Entrez E-utilities or the BigQuery SRA metadata tables with filters:
- `organism: Homo sapiens`
- `platform: ILLUMINA`
- `library_layout: PAIRED`
- `tissue: {target tissue term}`
- `file_size: 200 MB – 30 GB`

Up to 400 accessions per tissue are sampled, expecting ~50% to pass all quality filters, yielding the target of 100–200 good samples per tissue.

---

## 13. Summary of Key Design Decisions

| Decision | Choice | Rationale | Alternative considered |
|---|---|---|---|
| Orchestration | Step Functions + Batch | Managed, serverless, native retry and error routing | Nextflow on EC2 (portable but requires persistent head node) |
| Compute | EC2 Spot via Batch | Cost-effective for embarrassingly parallel, restartable workload | Fargate (simpler but no local EBS, limited max RAM) |
| Index distribution | S3 download at job start | Simplest; ~60s overhead on 10 Gbps network; zero additional infra | FSx for Lustre (lower latency at very high concurrency) |
| Inter-stage storage | S3 with defined path schema | Durable, decoupled, inspectable, zero within-region transfer cost | EFS (lower latency but significantly more expensive) |
| BAM retention | Discard after gene counting | ~80% storage savings; BAMs not needed for gene expression atlas | Retain for potential future re-analysis at additional cost |
| QC filtering point | Post-alignment (mapping rate) | Input quality cannot be reliably assessed before alignment | Pre-alignment FastQC (adds pipeline stage with limited value) |
| Configuration | Centralized JSON in S3 | Single source of truth for paths and thresholds; no rebuild for changes | Environment variables (scattered across job definitions, harder to audit) |
| IaC | AWS CDK (TypeScript) | Programmatic, composable constructs, testable | Terraform (more cloud-portable, less AWS-native integration) |
| Region | us-east-1 | SRA data hosted here; zero cross-region transfer cost | Other regions would add latency and egress charges |
| State tracking | DynamoDB per-sample table | Queryable, serverless, pay-per-request, supports re-run targeting | S3 marker files (simpler but very difficult to query in aggregate) |
