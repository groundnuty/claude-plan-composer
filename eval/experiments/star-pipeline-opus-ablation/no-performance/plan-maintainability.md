# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

---

## 1. Architecture Overview

The pipeline processes ~7,250 RNA-seq samples from NCBI SRA across 20 human tissue types through four phases: (0) one-time STAR index build, (1) SRA download & FASTQ conversion, (2) STAR alignment with gene counting, and (3) DESeq2 normalization per tissue. The architecture uses AWS Batch for compute, S3 for all persistent storage, Step Functions for orchestration, and DynamoDB for sample-level tracking.

```
┌───────────────────────────────────────────────────────────────────┐
│                     AWS Step Functions                             │
│  Orchestrator SM ──▶ 20 × Per-Tissue SM (parallel)                │
└────┬────────────────────┬──────────────────────┬──────────────────┘
     │                    │                      │
     ▼                    ▼                      ▼
┌──────────┐      ┌─────────────┐      ┌──────────────────┐
│ Phase 1  │      │ Phase 2     │      │ Phase 3          │
│ Download │─────▶│ STAR Align  │─────▶│ DESeq2 Normalize │
│ & Convert│      │ & Count     │      │ (1 job/tissue)   │
│ (Batch)  │      │ (Batch)     │      │ (Batch)          │
└──────────┘      └─────────────┘      └──────────────────┘
     │                    │                      │
     ▼                    ▼                      ▼
┌───────────────────────────────────────────────────────────────────┐
│                        Amazon S3 (us-east-1)                       │
│  fastq/ → counts/ → normalized/    reference/   logs/   manifests/ │
└───────────────────────────────────────────────────────────────────┘
```

### AWS Services

| Service | Role |
|---|---|
| **AWS Batch** | Managed compute for containerized jobs with Spot integration and auto-scaling to zero |
| **AWS Step Functions** | Workflow orchestration with retry, error routing, and Map states for fan-out |
| **Amazon S3** | All persistent and intermediate data storage |
| **Amazon ECR** | Docker image registry for three pipeline containers |
| **Amazon DynamoDB** | Per-sample tracking table (status, metrics, error reasons) |
| **Amazon CloudWatch** | Centralized logging, dashboards, cost alarms |

### Why AWS Batch

- Native job queues with priority ordering and dependency chains
- Managed compute environments auto-scale to zero — no idle cost
- First-class Spot instance support with automatic retry on interruption
- Heterogeneous instance selection per job definition (different memory/CPU per phase)
- No 15-minute timeout or 10 GB storage limits (unlike Lambda) — STAR requires 32+ GB RAM and large local disk

---

## 2. Pipeline Orchestration

### 2.1 Step Functions State Machine Hierarchy

Two levels of state machines provide clean separation between cross-tissue coordination and per-tissue processing:

**Orchestrator State Machine** (top-level):
```
Start
└── Map (20 tissues, maxConcurrency: 5)
    └── Invoke Per-Tissue State Machine
        └── On complete → aggregate results
End → SNS notification with summary
```

**Per-Tissue State Machine**:
```
Start
├── Read manifest from S3 (Lambda)
├── Map (fan-out per sample, maxConcurrency: 100)
│   ├── Submit Phase 1 Batch job (download & convert)
│   ├── Pre-alignment quality gate (Lambda)
│   │   ├── PASS → Submit Phase 2 Batch job (STAR align)
│   │   │         └── Post-alignment quality gate (Lambda)
│   │   │             ├── PASS → Update DynamoDB: ALIGNED
│   │   │             └── FAIL → Update DynamoDB: QC_FAILED
│   │   └── FAIL → Update DynamoDB: DOWNLOAD_FAILED
│   └── Catch → Update DynamoDB: ERROR, continue
├── Check tissue readiness: ≥100 samples passed? (Lambda)
│   ├── YES → Submit Phase 3 Batch job (DESeq2)
│   └── NO → SNS alert, halt tissue
├── Cleanup: tag intermediates for S3 lifecycle deletion
└── End
```

### 2.2 Job Dependencies

Dependencies are enforced at two independent levels:

1. **Orchestration level** (Step Functions): Map state sequencing ensures Phase 2 only runs after Phase 1 succeeds for each sample, and Phase 3 runs only after all per-sample branches complete.
2. **Data level** (container scripts): Each container verifies its input files exist on S3 before proceeding, failing fast with a descriptive error if inputs are missing.

This separation means orchestration logic and compute logic are independently testable.

### 2.3 Parallelism Controls

| Dimension | Concurrency | Limiting factor |
|---|---|---|
| Inter-tissue | 5 concurrent tissues | Batch compute environment `maxvCpus` budget |
| Download jobs per tissue | Up to 100 | NCBI SRA rate limits |
| Alignment jobs per tissue | Up to 50 | High-memory instance availability |
| System-wide vCPUs | 4,000 max | Cost ceiling via Batch compute environment |
| DESeq2 jobs | 1 per tissue | Sequential per tissue, up to 5 concurrent |

---

## 3. Compute Resources and Instance Sizing

### 3.1 Container Images

Three Docker images stored in ECR, each with a single responsibility:

| Image | Base | Key packages | Notes |
|---|---|---|---|
| `atlas-sra:1.0` | Ubuntu 22.04 | SRA Toolkit 3.1.x, `pigz`, `awscli v2` | Lightweight, network-bound |
| `atlas-star:2.7.11b-v1` | Ubuntu 22.04 | STAR 2.7.11b, `samtools 1.19`, `awscli v2` | Version in tag must match index |
| `atlas-deseq2:1.0` | `rocker/r-ver:4.3` | R 4.3, DESeq2, `readr`, `dplyr` | Single image for all tissues |

**Version pinning**: All tool versions are pinned in Dockerfiles using exact version numbers. Image tags encode the primary tool version (e.g., `atlas-star:2.7.11b-v1`). This ensures reproducibility and enables independent upgrades.

### 3.2 Batch Compute Environments

| Phase | Instance type | vCPUs | RAM | EBS (gp3) | Rationale |
|---|---|---|---|---|---|
| Phase 0 (Index build) | `r6i.8xlarge` | 32 | 256 GB | 200 GB | One-time; index generation peaks ~160 GB RAM |
| Phase 1 (Download) | `c6i.xlarge` | 4 | 8 GB | 200 GB | Network-bound; moderate disk for FASTQ conversion |
| Phase 2 (Alignment) | `r6i.4xlarge` | 16 | 128 GB | 500 GB | STAR loads ~32 GB index into RAM; 12 threads; temp space for BAM sort |
| Phase 3 (DESeq2) | `r6i.xlarge` | 4 | 32 GB | 50 GB | DESeq2 loads ~200 count vectors into R |

### 3.3 Spot vs. On-Demand

| Phase | Strategy | Rationale |
|---|---|---|
| Phase 1 (Download) | **Spot** with 3 retries | Idempotent; re-download is cheap |
| Phase 2 (Alignment) | **Spot** with 3 retries | Largest cost component; ~60-70% savings; alignment is restartable |
| Phase 3 (DESeq2) | **On-Demand** | Only 20 jobs total; negligible cost; avoids interruption risk on final output |

Batch compute environments specify multiple instance types per family (e.g., `r6i.4xlarge`, `r6i.2xlarge`, `r5.4xlarge`) with `BEST_FIT_PROGRESSIVE` allocation to maximize Spot availability.

### 3.4 STAR Genome Index Build (Phase 0)

One-time setup job:

```bash
STAR --runThreadN 16 \
     --runMode genomeGenerate \
     --genomeDir /tmp/star-index \
     --genomeFastaFiles /tmp/ref/Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile /tmp/ref/Homo_sapiens.GRCh38.110.gtf \
     --limitGenomeGenerateRAM 200000000000
```

- Input: Reference FASTA + Ensembl GTF (downloaded from Ensembl FTP)
- Output: ~30 GB genome index uploaded to `s3://atlas-pipeline/reference/star-index/2.7.11b/`
- The STAR version is encoded in the S3 path. The index is never rebuilt unless the reference genome or STAR version changes.

---

## 4. Data Flow and Storage

### 4.1 S3 Bucket Layout

```
s3://atlas-pipeline/
├── reference/
│   ├── star-index/{star_version}/     # ~30 GB, precomputed genome index
│   ├── genome.fa                       # Reference FASTA
│   └── annotations.gtf                 # Ensembl GTF
├── manifests/
│   ├── adipose_tissue.csv              # SRA accession lists, one per tissue
│   └── ...                             # (20 manifest files)
├── config/
│   └── pipeline_config.json            # QC thresholds, path templates, version info
├── fastq/{tissue}/{SRR_ID}/
│   ├── {SRR_ID}_1.fastq.gz
│   └── {SRR_ID}_2.fastq.gz
├── counts/{tissue}/{SRR_ID}/
│   └── ReadsPerGene.out.tab
├── normalized/{tissue}/
│   ├── normalized_counts.tsv           # Final DESeq2 output
│   └── normalized_counts_filtered.tsv  # Outlier-excluded version
├── logs/{tissue}/{SRR_ID}/
│   ├── download.log
│   ├── star.log
│   └── star.final.log                  # STAR Log.final.out (mapping stats)
└── qc/{tissue}/
    └── sample_qc_summary.csv           # Per-tissue QC metrics table
```

### 4.2 Per-Sample Data Flow

**Phase 1 (Download & Convert)**:
1. Container starts; reads pipeline config from S3 (paths, parameters).
2. `prefetch` downloads `.sra` file to local EBS (`/tmp/sra/`).
3. `fasterq-dump --split-files --threads 4` converts to paired FASTQ on local disk.
4. `pigz -p 4` compresses FASTQs in parallel.
5. Upload compressed FASTQs to `s3://atlas-pipeline/fastq/{tissue}/{SRR_ID}/`.
6. Delete all local files; upload download log to S3.

**Phase 2 (STAR Alignment)**:
1. Container starts; download STAR index from S3 to local EBS (`/tmp/star-index/`, ~30 GB, ~60 seconds at ~500 MB/s).
2. Download paired FASTQs from S3 to `/tmp/fastq/`.
3. Run STAR alignment:
   ```bash
   STAR --genomeDir /tmp/star-index \
        --readFilesIn /tmp/fastq/{SRR_ID}_1.fastq.gz /tmp/fastq/{SRR_ID}_2.fastq.gz \
        --readFilesCommand zcat \
        --runThreadN 12 \
        --outSAMtype BAM SortedByCoordinate \
        --quantMode GeneCounts \
        --outFileNamePrefix /tmp/star-out/{SRR_ID}_
   ```
4. Upload `ReadsPerGene.out.tab` and `Log.final.out` to S3.
5. **Discard BAM files** — not needed for the atlas. This saves ~80% of Phase 2 storage.
6. Delete all local files.

**Phase 3 (DESeq2 Normalization)**:
1. Download all `ReadsPerGene.out.tab` files for the tissue from S3.
2. Run R script that:
   - Reads STAR gene count files (configurable column selection: col 2 for unstranded, col 3/4 for stranded).
   - Constructs a count matrix (genes × samples).
   - Applies `DESeq2::estimateSizeFactors()` for normalization.
   - Runs PCA for outlier detection.
   - Exports `normalized_counts.tsv` and `normalized_counts_filtered.tsv`.
3. Upload outputs to `s3://atlas-pipeline/normalized/{tissue}/`.

### 4.3 Intermediate File Lifecycle

| Artifact | Retained? | Cleanup strategy |
|---|---|---|
| `.sra` files (prefetch cache) | No | Deleted immediately after FASTQ conversion |
| FASTQ files in S3 | Temporary | S3 lifecycle rule: delete 30 days after creation |
| BAM files | No | Never uploaded to S3 |
| Gene count files | Permanent | Final output ingredient |
| Normalized matrices | Permanent | Final deliverable |
| Logs | Permanent | Compressed via S3 lifecycle to Glacier after 90 days |

---

## 5. STAR Genome Index Distribution

The ~30 GB STAR genome index must be loaded into RAM by every Phase 2 alignment job. Three options ranked by operational simplicity:

### 5.1 Primary: S3 Direct Download (Recommended)

- Each Phase 2 container downloads the index from S3 to local EBS at startup.
- On `r6i.4xlarge` with ~10 Gbps network, download takes ~60 seconds.
- Amortized over 20–60 min alignment time, overhead is 2–5%.
- No additional infrastructure to manage.

### 5.2 Alternative: Pre-loaded EBS Snapshot

- Create an EBS snapshot containing the STAR index.
- Attach as a volume to Batch compute nodes via launch template.
- Instant availability, no download latency.
- Trade-off: Region-locked, requires snapshot management when index changes.

### 5.3 Alternative: Amazon FSx for Lustre

- FSx filesystem backed by the S3 reference bucket, mounted read-only by all Phase 2 containers.
- Eliminates per-job download; first read is lazy-loaded from S3, subsequent reads served from cache.
- Cost: ~$0.14/GB-month for the filesystem.
- Recommended only at >100 concurrent alignment jobs where S3 download parallelism could cause throttling.

**Decision**: Start with S3 direct download (simplest, zero additional infrastructure). The index download path is parameterized so switching strategies requires only a launch template change, not container changes.

---

## 6. Quality Filtering

### 6.1 Pre-Alignment Quality Gate (Between Phase 1 and Phase 2)

Implemented as a lightweight Lambda function invoked by Step Functions after Phase 1 completes:

- **File existence**: Both `{SRR_ID}_1.fastq.gz` and `{SRR_ID}_2.fastq.gz` must exist in S3.
- **Minimum file size**: Each file must be > 10 MB compressed (trivially small files indicate empty experiments or failed downloads).
- **Read count spot check**: Sample first 40,000 lines (~10,000 reads) to verify the file is non-trivial.

Samples failing this gate are marked `DOWNLOAD_FAILED` in DynamoDB and skipped — no Phase 2 job is submitted.

### 6.2 Post-Alignment Quality Gate (After Phase 2)

Parse STAR's `Log.final.out` (uploaded to S3). Thresholds are read from `pipeline_config.json`:

| Metric | Threshold | Rationale |
|---|---|---|
| Uniquely mapped reads % | ≥ 60% | Below this suggests non-human contamination or adapter issues |
| Total mapped reads | ≥ 1,000,000 | Too few reads lack statistical power |
| Multi-mapping rate | Flag if > 30% | May indicate rRNA contamination |

Samples failing post-alignment QC:
1. Count files are **excluded** from Phase 3 normalization.
2. Status set to `QC_FAILED` in DynamoDB with reason codes.
3. Metrics logged to `s3://atlas-pipeline/qc/{tissue}/sample_qc_summary.csv`.

### 6.3 Tissue-Level Readiness Check

After all per-sample branches complete, a Lambda function queries DynamoDB:
- If ≥ 100 samples have status `ALIGNED` → proceed to Phase 3.
- If < 100 → send SNS alert, halt tissue for manual review. Additional accessions may need to be added to the manifest.

### 6.4 Post-Normalization Outlier Detection

Within the DESeq2 R script:
- PCA on normalized counts; flag samples > 3 SD from the tissue centroid.
- Generate QC report with PCA plots and mapping rate distributions.
- Export both full and outlier-filtered normalized matrices.

---

## 7. Error Handling

### 7.1 Phase 1 Errors (Download & Convert)

| Error | Detection | Response |
|---|---|---|
| SRA download timeout | `prefetch` exit code ≠ 0 or timeout > 30 min | Retry up to 3× with exponential backoff (Batch retry strategy) |
| `fasterq-dump` failure | Non-zero exit code | Retry once; if persistent, mark `DOWNLOAD_FAILED` |
| Disk full | Exit code / error message | Configuration error — increase EBS in launch template |
| Corrupted SRA file | `fasterq-dump` produces empty FASTQ | Log and skip; mark accession as invalid |

### 7.2 Phase 2 Errors (Alignment)

| Error | Detection | Response |
|---|---|---|
| STAR OOM | Exit code 137 | Should not occur on 128 GB; log, skip sample |
| STAR crash/segfault | Non-zero exit code | Retry once; if persistent, log and skip |
| Low mapping rate | `Log.final.out` unique mapped < 60% | Do not retry; mark `QC_FAILED` (data quality issue) |
| Spot interruption | Batch detects interruption | Automatic retry on new instance (Batch `attempts: 3`) |
| Index download failure | S3 download exit code ≠ 0 | Retry with backoff |

### 7.3 Phase 3 Errors (Normalization)

| Error | Detection | Response |
|---|---|---|
| DESeq2 fails (too few samples) | R exit code ≠ 0 | Requires ≥ 2 samples; if < 100 passed QC, flag for review |
| R OOM | Exit code 137 | Scale up instance to `r6i.2xlarge` (64 GB) |

### 7.4 Cross-Cutting Error Patterns

All Batch job container entrypoints follow a common pattern:

```bash
#!/bin/bash
set -euo pipefail

# 1. Download inputs
# 2. Run tool
# 3. Upload outputs

# Always upload logs, even on failure
trap 'aws s3 cp /tmp/logs/ s3://atlas-pipeline/logs/${TISSUE}/${SRR_ID}/ --recursive' EXIT
```

- Step Functions `Catch` blocks route failures to a "handle error" state that updates DynamoDB and continues with remaining samples.
- An SQS dead letter queue collects permanently failed sample IDs for manual review.
- CloudWatch alarms trigger if failure rate exceeds 20% within a tissue.

---

## 8. Cost Estimation

### 8.1 Compute Costs

| Phase | Instance | Pricing | Duration/sample | Samples | Total |
|---|---|---|---|---|---|
| Phase 0 (Index build) | `r6i.8xlarge` On-Demand | ~$2.00/hr | 2 hr (once) | 1 | **$4** |
| Phase 1 (Download) | `c6i.xlarge` Spot | ~$0.05/hr | ~15 min | 7,250 | **$91** |
| Phase 2 (Alignment) | `r6i.4xlarge` Spot | ~$0.30/hr | ~35 min | ~5,800 | **$1,015** |
| Phase 3 (DESeq2) | `r6i.xlarge` On-Demand | ~$0.30/hr | ~15 min | 20 | **$2** |

**Compute subtotal: ~$1,112**

### 8.2 Storage Costs

| Data | Size | Duration | Cost |
|---|---|---|---|
| FASTQ files in S3 | ~17 TB compressed | ~2 months | ~$782 |
| Gene count files | ~1 GB | Permanent | Negligible |
| STAR index | 30 GB | Permanent | ~$0.69/mo |
| Normalized matrices | < 1 GB | Permanent | Negligible |
| EBS volumes (transient) | 500 GB/alignment job | Prorated | ~$200 |

**Storage subtotal: ~$1,000**

### 8.3 Other Costs

| Service | Estimate |
|---|---|
| Step Functions (~100K transitions) | ~$3 |
| DynamoDB (on-demand, ~100K writes) | ~$1 |
| CloudWatch Logs | ~$5 |
| ECR image storage | ~$1/mo |
| Data transfer (all within us-east-1) | $0 |

### 8.4 Total

| Category | Cost |
|---|---|
| Compute (Spot + On-Demand) | ~$1,112 |
| Storage (S3 + EBS) | ~$1,000 |
| Other | ~$10 |
| **Total** | **~$2,120** |

With On-Demand for all phases: ~$4,200 (alignment cost ~3× higher).

### 8.5 Cost Optimization Levers

- **Delete FASTQs immediately after alignment**: Saves ~$400/mo; trade-off is re-download on reprocessing.
- **Graviton instances** (`r7g` family): ~20% cheaper; requires ARM-compatible Docker images.
- **S3 Intelligent-Tiering** for count files: Automatic cost optimization for infrequently accessed data.

---

## 9. Testing Approach

### 9.1 Level 1: Local Container Testing (Single Sample)

1. Build each Docker image locally.
2. Run Phase 1 container with 1 small SRA file (~200 MB) against a local directory (or LocalStack S3).
3. Run Phase 2 container with the STAR index and the resulting FASTQs.
4. Run Phase 3 with 2–3 count files (DESeq2 needs ≥ 2 samples).
5. Validate: correct file formats, non-empty outputs, reasonable mapping rate.

**No AWS infrastructure required.** All S3 interactions can be mocked with LocalStack or local directories.

### 9.2 Level 2: Integration Testing (One Tissue, 5–10 Samples)

1. Deploy full infrastructure (CDK/Terraform) to a test account.
2. Create a manifest with 5–10 samples for one tissue (e.g., liver).
3. Include 1 known-bad accession (non-human or very small) to validate QC filtering.
4. Execute the per-tissue Step Functions state machine.
5. Validate:
   - All 3 phases complete without manual intervention.
   - QC correctly rejects the bad sample.
   - DynamoDB tracks all sample statuses.
   - Final normalized matrix has correct dimensions.
   - Logs present in S3 and CloudWatch.
6. **Spot interruption test**: Manually terminate a Batch instance during Phase 2 to verify retry.

### 9.3 Level 3: Scale Testing (One Tissue, Full ~400 Samples)

1. Run one tissue at full scale.
2. Validate:
   - Concurrency limits prevent SRA throttling.
   - Total runtime ~4–6 hours.
   - Costs match estimates (~$60–80 for one tissue).
   - 100–200 samples pass QC; normalized matrix is generated.
   - CloudWatch dashboard shows expected job progression.

### 9.4 Level 4: Full Pipeline (All 20 Tissues)

1. Run the orchestrator state machine.
2. Validate:
   - All 20 normalized matrices produced.
   - Housekeeping genes (GAPDH, ACTB) show high expression across all tissues.
   - Tissue-specific markers show expected patterns (e.g., albumin in liver).
   - Total cost within budget.

### 9.5 Regression Testing

After any change (STAR version, QC thresholds, DESeq2 parameters):
- Reprocess a reference tissue (e.g., liver, 10 samples).
- Compare normalized matrix against a known-good baseline using Pearson correlation.
- Flag if correlation < 0.99 for investigation.

---

## 10. Maintainability Assessment

### 10.1 Modularity Strengths

**Three-container architecture**: Each pipeline phase is a self-contained Docker image with a single responsibility. Phases communicate exclusively via S3 paths — no shared databases, no message passing, no direct coupling between containers. This means:
- Each container can be developed, tested, and versioned independently.
- Swapping STAR for HISAT2 requires changing only the `atlas-star` image and its Batch job definition.
- Swapping DESeq2 for edgeR requires changing only the `atlas-deseq2` image.

**Per-tissue independence**: Tissues are fully decoupled from each other. Adding a 21st tissue requires only a new manifest CSV in S3 — no code changes, no infrastructure changes.

**S3 as the integration contract**: All inter-stage communication is via well-defined S3 paths. This makes debugging trivial (inspect S3 at any point), re-runs surgical (re-trigger a single phase for a single sample), and testing straightforward (mock inputs by placing files in S3).

### 10.2 Coupling Risks and Mitigation

**Risk 1: STAR version ↔ index coupling** (implicit, dangerous)

The STAR genome index is binary-incompatible across STAR versions. Nothing in the system enforces that the `atlas-star` container version matches the index it loads.

*Mitigation*: Encode the STAR version in the S3 index path (`s3://atlas-pipeline/reference/star-index/2.7.11b/`) and as an environment variable in the Batch job definition. The alignment entrypoint script must verify `STAR --version` output matches the expected version before alignment begins. Fail fast with a clear error message if mismatched.

**Risk 2: Hardcoded S3 paths across scripts**

If S3 bucket names, prefixes, or path conventions are duplicated across container scripts and Step Functions definitions, reorganizing the layout requires coordinated changes across multiple artifacts.

*Mitigation*: Define all path templates in a single `pipeline_config.json` stored in S3. Containers read this config at startup. Step Functions passes the config S3 URI as input to every state. Example:
```json
{
  "bucket": "atlas-pipeline",
  "paths": {
    "fastq": "fastq/{tissue}/{srr_id}/",
    "counts": "counts/{tissue}/{srr_id}/",
    "normalized": "normalized/{tissue}/",
    "index": "reference/star-index/{star_version}/"
  },
  "qc": {
    "min_mapping_rate": 0.60,
    "min_total_reads": 1000000,
    "max_multimapping_rate": 0.30,
    "pca_outlier_sd": 3.0
  }
}
```

**Risk 3: QC thresholds hardcoded in containers**

Mapping rate thresholds, minimum read counts, and PCA outlier criteria are domain-specific parameters that biologists will want to tune. Hardcoding them in Docker images forces a rebuild-and-push cycle for parameter changes.

*Mitigation*: All QC thresholds are read from `pipeline_config.json` (see above). The container logs the thresholds it used for auditability. Threshold changes require only editing the config file — no container rebuilds.

**Risk 4: DESeq2 script assumes STAR output format**

The R normalization script must parse STAR's `ReadsPerGene.out.tab` (4-column TSV, selecting column 2 for unstranded or column 3/4 for stranded). If STAR's format changes or strandedness needs adjustment, the R script breaks silently.

*Mitigation*: The R script accepts the count column index as a parameter (from `pipeline_config.json`). It validates the input file header before parsing and fails with a clear error if the format is unexpected.

**Risk 5: Step Functions ASL complexity growth**

As error handling, retries, QC gates, and notifications accumulate, the Step Functions state machine definition (ASL JSON) becomes unwieldy. ASL lacks abstraction mechanisms.

*Mitigation*: Define the state machine using AWS CDK (TypeScript) or Terraform, not hand-written JSON. Extract reusable patterns ("submit Batch job with retry and DynamoDB status update") into CDK constructs or Terraform modules. The ASL JSON is a build artifact, not a source artifact.

### 10.3 Reusability

| Component | Reusable for | Changes needed |
|---|---|---|
| `atlas-sra` container | Any SRA dataset (mouse, plant, etc.) | New manifest only |
| `atlas-star` container | Any STAR-aligned RNA-seq | Different genome index |
| `atlas-deseq2` container | Any gene count normalization | Adjust column selection |
| Step Functions template | Similar 3-stage bioinformatics pipelines | Modify states/parameters |
| QC thresholds | Human bulk RNA-seq only | Retune for other organisms/protocols |

### 10.4 Analyzability and Observability

**Structured logging**: Each container writes JSON-structured logs to stdout/stderr, captured by CloudWatch Logs via Batch. Example fields: `timestamp`, `srr_id`, `tissue`, `phase`, `event`, `duration_sec`, `exit_code`.

**DynamoDB tracking table**: Every sample has a record with: `srr_id` (PK), `tissue` (SK), `status` (QUEUED/DOWNLOADING/DOWNLOADED/ALIGNING/ALIGNED/QC_FAILED/NORMALIZING/DONE/ERROR), `mapping_rate`, `total_reads`, `error_reason`, `timestamps`.

**CloudWatch dashboard**: Jobs in progress per phase, success/failure rates, queue depths, estimated time remaining, cumulative cost.

**Full traceability**: Every sample's journey is traceable: SRA accession → FASTQ S3 path → count file S3 path → inclusion/exclusion reason in QC summary → row in normalized matrix. The QC summary CSV per tissue documents why each sample was included or excluded.

**Surgical re-runs**: Because S3 holds all intermediate outputs with deterministic paths, any single sample or phase can be re-run independently. A "re-run failed samples" Step Functions execution can query the DynamoDB dead letter records and retry only failed accessions.

### 10.5 Testability

| Level | What | Infrastructure needed | Cost |
|---|---|---|---|
| Container unit test | Single sample, single phase | Local Docker + LocalStack | $0 |
| Integration test | 5–10 samples, one tissue, full pipeline | AWS test account | ~$5–10 |
| Scale test | 400 samples, one tissue | AWS test account | ~$60–80 |
| Regression test | 10 samples, compare to baseline | AWS test account | ~$5 |

### 10.6 Decisions That Would Be Expensive to Change Later

1. **AWS Batch as compute engine**: Migrating to EKS or another cloud requires rewriting all job definitions and compute environment configuration. Step Functions ↔ Batch integration would be replaced entirely.

2. **S3 path schema**: Once thousands of samples have deposited files, reorganizing paths (e.g., `{tissue}/{SRR_ID}` → `{SRR_ID}/{tissue}`) requires a migration script and downstream path updates. Define the schema carefully upfront and treat it as a versioned contract.

3. **STAR over alternative aligners**: The entire pipeline is structured around STAR's resource profile (high RAM, specific index format, specific output format). Switching to Salmon (pseudo-alignment) would change instance sizing (4 GB vs. 32 GB), index management, and the DESeq2 input format (`tximport` vs. direct count ingestion). This would be a redesign, not a configuration change.

4. **Gene counting via `--quantMode GeneCounts`**: This couples counting to alignment. Using `featureCounts` or `htseq-count` as a separate post-alignment step would require adding a Phase 2b, but increases flexibility (e.g., re-counting with different annotation versions without re-aligning).

5. **Normalization scope (per-tissue)**: DESeq2 normalizes within each tissue independently. If cross-tissue normalization is later needed (e.g., for cross-tissue differential expression), the normalization strategy must be redesigned to process all tissues together, requiring a different Phase 3 architecture.

---

## 11. Infrastructure as Code and Deployment

### 11.1 IaC Tool: AWS CDK (TypeScript)

Define all infrastructure programmatically:
- ECR repositories for 3 container images
- Batch compute environments (Spot for Phase 1/2, On-Demand for Phase 3)
- Batch job queues and job definitions (parameterized)
- Step Functions state machines (orchestrator + per-tissue)
- S3 bucket with lifecycle policies
- DynamoDB table with on-demand billing
- IAM roles with least-privilege policies
- CloudWatch dashboards and alarms
- SNS topics for notifications

### 11.2 Deployment Sequence

```
1. cdk deploy (creates all AWS resources)
2. docker build + push (3 images to ECR)
3. Upload pipeline_config.json to S3
4. Run Phase 0: STAR index build (one-time Batch job)
5. Upload tissue manifests to S3
6. Start orchestrator Step Functions execution
```

### 11.3 CI/CD Pipeline

- **On container code change**: Rebuild affected Docker image, push to ECR with new tag, update Batch job definition.
- **On infrastructure change**: `cdk diff` → `cdk deploy`.
- **Post-deploy gate**: Automatically run integration test (1 tissue, 5 samples) in staging before promoting to production.

---

## 12. Sample Manifest Format

Each tissue has a manifest CSV in S3 (`s3://atlas-pipeline/manifests/{tissue}.csv`):

```csv
srr_id,tissue,estimated_size_gb,source_study
SRR13696760,liver_tissues,1.2,PRJNA694301
SRR13696761,liver_tissues,0.8,PRJNA694301
...
```

Manifests are generated offline by querying SRA metadata (Entrez/E-utilities or BigQuery on SRA metadata tables) with filters:
- `organism: Homo sapiens`
- `platform: ILLUMINA`
- `library_layout: PAIRED`
- `tissue: {target tissue}`
- `file_size: 200 MB–30 GB`

Up to 400 accessions per tissue are sampled, expecting ~50% to pass QC, yielding 100–200 good samples per tissue.

---

## 13. Summary of Key Design Decisions

| Decision | Choice | Rationale | Alternative considered |
|---|---|---|---|
| Orchestration | Step Functions + Batch | Managed, serverless, native retry/error handling | Nextflow on EC2 (portable, needs head node) |
| Compute | EC2 Spot via Batch | Cost-effective for embarrassingly parallel workload | Fargate (simpler but no local EBS, limited RAM) |
| Index distribution | S3 download at job start | Simplest; ~60s overhead on 10Gbps network | FSx for Lustre (lower latency at high concurrency) |
| Inter-stage storage | S3 with defined path schema | Durable, decoupled, inspectable, zero transfer cost | EFS (lower latency, more expensive) |
| BAM retention | Discard after counting | ~80% storage savings; BAMs not needed for atlas | Retain for future re-analysis |
| QC filtering | Post-alignment mapping rate threshold | Quality cannot be reliably assessed pre-alignment | Pre-alignment FastQC (adds stage, limited value) |
| Configuration | Centralized JSON in S3 | Single source of truth for paths and thresholds | Environment variables (scattered, harder to audit) |
| IaC | AWS CDK (TypeScript) | Programmatic, composable, testable | Terraform (more portable, less AWS-native) |
| Region | us-east-1 | SRA data hosted here; zero cross-region transfer cost | Other regions (adds latency and cost) |
| Tracking | DynamoDB per-sample table | Queryable, serverless, pay-per-request | S3 marker files (simpler, harder to query) |
