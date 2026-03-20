# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas

### 1. Architecture Overview

The pipeline migrates from SLURM-based HPC execution to AWS, processing ~7,250 RNA-seq samples across 20 human tissue types through three sequential stages: (1) SRA download & FASTQ conversion, (2) STAR alignment with gene counting, and (3) DESeq2 normalization per tissue. The architecture uses AWS Batch for compute orchestration, S3 for durable storage, and Step Functions for workflow coordination.

```
┌─────────────────────────────────────────────────────────────────┐
│                      AWS Step Functions                         │
│            (per-tissue state machine, 20 executions)            │
└─────┬──────────────────┬───────────────────────┬────────────────┘
      │                  │                       │
      ▼                  ▼                       ▼
┌───────────┐    ┌──────────────┐    ┌───────────────────────┐
│ Stage 1   │    │ Stage 2      │    │ Stage 3               │
│ Download  │───▶│ STAR Align   │───▶│ DESeq2 Normalize      │
│ & Convert │    │ & Count      │    │ (per tissue, 1 job)   │
│ (Batch)   │    │ (Batch)      │    │ (Batch or Lambda)     │
└───────────┘    └──────────────┘    └───────────────────────┘
      │                  │                       │
      ▼                  ▼                       ▼
┌─────────────────────────────────────────────────────────────┐
│                     Amazon S3                                │
│  s3://atlas-pipeline/fastq/  counts/  normalized/  logs/     │
└─────────────────────────────────────────────────────────────┘
```

---

### 2. Pipeline Orchestration

#### 2.1 Workflow Engine: AWS Step Functions

Each tissue type is an independent Step Functions state machine execution. Within each execution:

1. A **Map** state fans out over the sample list (up to 400 SRA accessions per tissue), launching parallel per-sample processing.
2. Each parallel branch runs Stage 1 → quality gate → Stage 2 sequentially via AWS Batch job submissions.
3. After all per-sample branches complete, a **single Stage 3** job aggregates gene counts for the tissue and runs DESeq2.

**Why Step Functions over Nextflow/Snakemake on Batch**: Step Functions is a managed service with built-in retry, error handling, and state persistence. It avoids running a persistent head node to host a workflow engine. The pipeline's structure (fan-out per sample, fan-in per tissue) maps naturally to Map states. For teams already skilled in Nextflow, running Nextflow with the AWS Batch executor is a viable alternative that is more portable but requires a persistent coordinator instance.

#### 2.2 Job Dependencies

```
Per sample:
  Stage 1 (download+convert) ──▶ Quality Gate ──▶ Stage 2 (STAR align)

Per tissue (after all samples complete):
  Stage 3 (DESeq2 normalization)
```

- Stage 2 depends on Stage 1 output (FASTQ files in S3).
- Stage 3 depends on all Stage 2 outputs for one tissue (gene count files in S3).
- There are no cross-tissue dependencies until final atlas assembly.

#### 2.3 Parallelism

- **Inter-tissue**: All 20 tissue types run concurrently (independent Step Functions executions).
- **Intra-tissue**: Up to 400 samples per tissue run in parallel, throttled by AWS Batch compute environment limits.
- **Recommended concurrency**: Start with 50–100 concurrent Batch jobs to avoid SRA download throttling. Scale up to 200–400 concurrent alignment jobs once downloads are cached.

---

### 3. Compute Resources and Instance Sizing

#### 3.1 Container Images

Three Docker images, one per stage, stored in Amazon ECR:

| Image | Base | Key packages | Notes |
|---|---|---|---|
| `atlas-sra` | Ubuntu 22.04 | SRA Toolkit 3.x (`prefetch`, `fasterq-dump`), `pigz`, `awscli` | Lightweight |
| `atlas-star` | Ubuntu 22.04 | STAR 2.7.11b, `samtools`, `awscli` | Must match index version |
| `atlas-deseq2` | `rocker/r-ver:4.3` | R, DESeq2, `tximport`, `readr`, `dplyr` | Single image for all tissues |

**Modularity note**: Each image has a single responsibility. Pin all tool versions in Dockerfiles. Tag images with semantic versions (e.g., `atlas-star:2.7.11b-v1`). This ensures reproducibility and allows upgrading one tool without rebuilding unrelated images.

#### 3.2 AWS Batch Compute Environments

| Stage | Instance family | vCPUs | Memory | Local storage | Rationale |
|---|---|---|---|---|---|
| Stage 1 (Download) | `c6i.xlarge` | 4 | 8 GB | 200 GB EBS gp3 | Network-bound; moderate temp disk for FASTQ conversion |
| Stage 2 (STAR Align) | `r6i.4xlarge` | 16 | 128 GB | 500 GB EBS gp3 | STAR needs ~32 GB RAM for genome index; 12 threads for alignment (matching original SLURM config); temp space for BAM sort |
| Stage 3 (DESeq2) | `r6i.xlarge` | 4 | 32 GB | 50 GB EBS gp3 | DESeq2 loads all count vectors for one tissue (~200 samples) into R |

Use **Spot Instances** for Stage 1 and Stage 2 (with Batch retry on interruption) to reduce costs by ~60–70%. Stage 3 can use on-demand since it runs only 20 times total.

#### 3.3 STAR Genome Index Build (One-Time Setup)

Based on the existing `star_index.slurm` (180 GB RAM, 8 threads):

- Run on `r6i.4xlarge` (128 GB) or `r6i.8xlarge` (256 GB) as a one-time Batch job.
- Input: `Homo_sapiens.GRCh38.dna.toplevel.fa` + Ensembl GTF (downloaded from Ensembl FTP).
- Output: ~30 GB genome index directory, uploaded to S3 (`s3://atlas-pipeline/reference/star-index/`).
- Command (adapted from existing script):
  ```bash
  STAR --runThreadN 8 \
       --runMode genomeGenerate \
       --genomeDir /tmp/star-index \
       --genomeFastaFiles /tmp/ref/Homo_sapiens.GRCh38.dna.toplevel.fa \
       --sjdbGTFfile /tmp/ref/Homo_sapiens.GRCh38.110.gtf \
       --limitGenomeGenerateRAM 120000000000
  ```
- The generated index is versioned in S3 and never regenerated unless the reference genome or STAR version changes.

---

### 4. Data Flow and Storage

#### 4.1 S3 Bucket Layout

```
s3://atlas-pipeline/
├── reference/
│   ├── star-index/              # ~30 GB, STAR genome index
│   ├── genome.fa                # Reference FASTA
│   └── annotations.gtf          # Ensembl GTF
├── manifests/
│   ├── adipose_tissue.csv       # SRA accession lists per tissue
│   └── ...                      # (20 files)
├── fastq/{tissue}/{SRR_ID}/     # Paired-end FASTQ files
│   ├── {SRR_ID}_1.fastq.gz
│   └── {SRR_ID}_2.fastq.gz
├── counts/{tissue}/{SRR_ID}/    # STAR gene count output
│   └── ReadsPerGene.out.tab
├── normalized/{tissue}/         # Final DESeq2 output
│   └── normalized_counts.tsv
├── logs/{tissue}/{SRR_ID}/      # Per-sample logs
│   ├── download.log
│   ├── star.log
│   └── star.final.log           # STAR's Log.final.out (mapping stats)
└── qc/{tissue}/
    └── sample_qc_summary.csv    # Aggregated QC metrics per tissue
```

#### 4.2 Per-Sample Data Flow

**Stage 1 (Download & Convert)**:
1. Container starts; `prefetch` downloads `.sra` file to local EBS (`/tmp/sra/`).
2. `fasterq-dump --split-files` converts to paired FASTQ on local disk.
3. `pigz` compresses FASTQs in parallel.
4. Upload compressed FASTQs to `s3://atlas-pipeline/fastq/{tissue}/{SRR_ID}/`.
5. Delete local files; log upload status.

**Stage 2 (STAR Alignment)**:
1. Container starts; download STAR index from S3 to local EBS (`/tmp/star-index/`, ~30 GB, takes ~3–5 min on `r6i.4xlarge`).
2. Download sample FASTQs from S3 to `/tmp/fastq/`.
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
5. **Do not retain BAM files** unless explicitly needed — they are large and not required for the atlas. This saves ~80% of Stage 2 storage costs.
6. Delete local files.

**Stage 3 (DESeq2 Normalization)**:
1. Download all `ReadsPerGene.out.tab` files for the tissue from S3.
2. Run R script that:
   - Reads STAR gene count files (column 2 = unstranded counts, or column 3/4 for stranded).
   - Constructs a count matrix (genes × samples).
   - Runs `DESeq2::estimateSizeFactors()` for normalization.
   - Exports `normalized_counts.tsv`.
3. Upload output to `s3://atlas-pipeline/normalized/{tissue}/`.

#### 4.3 Intermediate File Lifecycle and Cleanup

| Artifact | Retained? | Cleanup trigger |
|---|---|---|
| `.sra` files (prefetch cache) | No | Deleted after FASTQ conversion |
| FASTQ files in S3 | Yes, until alignment passes QC | S3 lifecycle rule: delete after 30 days, or on-demand after tissue completes |
| BAM files | No | Not uploaded to S3 |
| Gene count files | Yes (permanent) | Final output ingredient |
| Normalized matrices | Yes (permanent) | Final deliverable |

Use S3 Lifecycle policies to transition FASTQ files to S3 Glacier Deep Archive or delete them after normalization is confirmed successful.

---

### 5. STAR Genome Index Distribution

The STAR genome index (~30 GB) must be loaded into RAM by every alignment job. Distribution strategy:

**Primary approach: S3 download at job start.**
- Each Stage 2 container downloads the index from S3 to local EBS at startup.
- At ~500 MB/s network throughput on `r6i.4xlarge`, this takes ~60 seconds.
- The index download is amortized over the alignment time (20–60 min per sample), so the overhead is 2–5%.

**Alternative for higher concurrency: Amazon FSx for Lustre.**
- Create an FSx for Lustre filesystem linked to the S3 bucket containing the index.
- Mount it read-only in all Stage 2 containers via Batch launch templates.
- This eliminates repeated downloads and reduces startup latency, but adds ~$0.14/GB-month cost.
- **Recommended only if running >100 concurrent alignment jobs**, where S3 download parallelism could cause throttling.

**Alternative for cost optimization: EBS snapshot.**
- Create an EBS snapshot pre-loaded with the STAR index.
- Attach it as a volume to each Batch compute node via launch template.
- Instant availability; no download time. But snapshots are region-specific and less flexible.

**Recommendation**: Start with S3 download (simplest, no additional infrastructure). Switch to FSx for Lustre if startup latency becomes a bottleneck at high concurrency.

---

### 6. Quality Filtering

#### 6.1 Pre-alignment Quality Gate (Between Stage 1 and Stage 2)

After FASTQ conversion, perform a lightweight check:
- **File existence and size**: Both paired-end files must exist and be > 10 MB compressed.
- **Read count spot check**: Use `zcat | head -n 40000 | wc -l` to verify the file contains at least 10,000 reads (a trivially small file indicates a failed download or empty experiment).
- Samples failing this gate are logged and skipped (no Stage 2 job submitted).

#### 6.2 Post-alignment Quality Gate (After Stage 2)

Parse STAR's `Log.final.out` for:
- **Uniquely mapped reads %**: Must be ≥ 60% (standard threshold for bulk RNA-seq). Below this suggests non-human contamination, adapter contamination, or degraded samples.
- **Total mapped reads**: Must be ≥ 1,000,000. Samples with too few reads lack statistical power.
- **Multi-mapping rate**: Flag if > 30% (may indicate rRNA contamination or very short reads).

Samples failing post-alignment QC:
1. Their count files are **not** included in Stage 3 normalization.
2. Their QC metrics are logged to `s3://atlas-pipeline/qc/{tissue}/sample_qc_summary.csv`.
3. If fewer than 100 samples pass QC for a tissue, the pipeline flags it for manual review and potentially samples additional SRA accessions.

#### 6.3 Post-normalization Outlier Detection

Within the DESeq2 script:
- Use PCA on normalized counts. Samples more than 3 standard deviations from the centroid are flagged as outliers.
- Generate a QC report including PCA plots, mapping rate distributions, and total read count distributions.
- Export both the full normalized matrix and a filtered matrix excluding outliers.

---

### 7. Error Handling

#### 7.1 Stage 1 Errors (Download)

| Error | Detection | Response |
|---|---|---|
| SRA download timeout | `prefetch` exit code ≠ 0, or timeout after 30 min | Retry up to 3 times with exponential backoff (Batch retry strategy). SRA servers may be temporarily overloaded. |
| `fasterq-dump` failure | Non-zero exit code | Retry once. If persistent, log as failed and skip sample. |
| Disk full during conversion | Exit code / error message | Increase EBS volume size in compute environment config. This is a configuration error, not a per-sample error. |
| Corrupted SRA file | `fasterq-dump` produces empty or truncated FASTQ | Log and skip sample. Mark accession as invalid in manifest. |

#### 7.2 Stage 2 Errors (Alignment)

| Error | Detection | Response |
|---|---|---|
| STAR out-of-memory | Exit code 137 (OOM killed) | Should not occur on 128 GB instance. If it does, the sample likely has an unusually large file — log and skip. |
| STAR segfault or crash | Non-zero exit code | Retry once. If persistent, log and skip. |
| Low mapping rate | `Log.final.out` uniquely mapped < 60% | Do not retry; mark as QC-failed. Likely a data quality issue (non-human, contaminated). |
| Spot instance interruption | Batch detects interruption | Automatic retry on a new instance (AWS Batch built-in behavior with `attempts: 3`). |
| Index download failure | S3 download exit code ≠ 0 | Retry. If S3 is unavailable, the whole pipeline is blocked anyway. |

#### 7.3 Stage 3 Errors (Normalization)

| Error | Detection | Response |
|---|---|---|
| DESeq2 fails (too few samples) | R script exit code ≠ 0 | Requires ≥ 2 samples. If < 100 pass QC, flag tissue for review. |
| R out-of-memory | Exit code 137 | Scale up instance (e.g., `r6i.2xlarge` with 64 GB). Should not occur for ~200 samples. |

#### 7.4 Global Error Handling Patterns

- All Batch jobs wrap the main command in a shell script that:
  1. Captures exit codes.
  2. Uploads logs to S3 regardless of success/failure.
  3. Returns non-zero to Batch so retry logic engages.
- Step Functions catches Batch job failures and can route to a "handle failure" state that logs the error and continues with remaining samples (using `Catch` blocks with `ResultPath`).
- A **dead letter queue** (SQS) collects permanently failed sample IDs for manual review.

---

### 8. Cost Estimation

#### 8.1 Compute Costs

**Stage 1 — Download & Convert (7,250 samples)**:
- Instance: `c6i.xlarge` Spot (~$0.05/hr)
- Duration per sample: ~15 min average (download + conversion)
- Total: 7,250 × 0.25 hr × $0.05 = **~$91**

**Stage 2 — STAR Alignment (7,250 samples, ~5,800 passing pre-QC)**:
- Instance: `r6i.4xlarge` Spot (~$0.30/hr)
- Duration per sample: ~30–45 min (including index download)
- Total: 5,800 × 0.625 hr × $0.30 = **~$1,088**

**Stage 3 — DESeq2 Normalization (20 tissues)**:
- Instance: `r6i.xlarge` On-Demand (~$0.30/hr)
- Duration per tissue: ~15 min
- Total: 20 × 0.25 hr × $0.30 = **~$2** (negligible)

**STAR Index Build (once)**:
- Instance: `r6i.8xlarge` On-Demand (~$2.00/hr)
- Duration: ~2 hr
- Total: **~$4**

**Compute subtotal: ~$1,185**

#### 8.2 Storage Costs

| Data | Size | Duration | Monthly cost | Total |
|---|---|---|---|---|
| FASTQ files in S3 | ~50 TB (decompressed, then gzipped ~17 TB) | 2 months | $0.023/GB × 17,000 GB = $391/mo | ~$782 |
| Gene count files | ~1 GB total | Permanent | Negligible | — |
| STAR index in S3 | 30 GB | Permanent | ~$0.69/mo | — |
| Normalized matrices | < 1 GB | Permanent | Negligible | — |
| EBS volumes (ephemeral) | 500 GB per alignment job | Transient | ~$0.08/GB-mo prorated | ~$200 |

**Storage subtotal: ~$1,000**

#### 8.3 Other Costs

- **Data transfer**: SRA data is in us-east-1; run pipeline in us-east-1 to avoid cross-region charges. S3 ↔ EC2 in same region is free.
- **Step Functions**: $0.025 per 1,000 state transitions. ~100K transitions total = **~$3**.
- **ECR**: Image storage ~$1/mo.

#### 8.4 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (Spot + On-Demand) | ~$1,185 |
| Storage (S3 + EBS) | ~$1,000 |
| Other (networking, Step Functions) | ~$10 |
| **Total** | **~$2,200** |

With On-Demand instances instead of Spot for alignment, compute would be ~$3,400, bringing total to ~$4,400.

#### 8.5 Cost Optimization Levers

- **Delete FASTQs immediately after alignment**: Saves ~$400/mo in S3 if pipeline completes within 1 month. Trade-off: re-download required if re-processing needed.
- **Use Graviton (r7g) instances**: ~20% cheaper than Intel equivalents, but requires ARM-compatible Docker images.
- **Compress gene count files**: Negligible impact given their small size.

---

### 9. Testing Approach

#### 9.1 Unit Testing (Single Sample)

1. Select 1 small SRA file (e.g., `SRR13696760`, ~200 MB).
2. Run Stage 1 manually on a local machine or single EC2 instance to verify `prefetch` + `fasterq-dump` produces valid paired-end FASTQs.
3. Run Stage 2 with the STAR index on an `r6i.4xlarge` to verify alignment produces `ReadsPerGene.out.tab`.
4. Run Stage 3 with the single sample's counts (DESeq2 needs ≥ 2 samples, so use a synthetic second sample or two real samples).
5. Validate: correct file formats, non-empty outputs, reasonable mapping rate.

#### 9.2 Integration Testing (One Tissue, Subset)

1. Pick one tissue (e.g., "liver tissues") with 5–10 samples.
2. Deploy the full Step Functions state machine, Batch compute environments, and Docker images.
3. Execute the state machine with the 10-sample manifest.
4. Validate:
   - All 3 stages complete without manual intervention.
   - QC filtering correctly rejects samples with low mapping rates (inject one known-bad accession).
   - Retries work (kill a Spot instance mid-alignment to test Batch retry).
   - Final normalized matrix has expected dimensions (genes × passing samples).
   - Logs are present in S3 for every sample.

#### 9.3 Scale Testing (One Tissue, Full)

1. Run one tissue at full scale (~400 samples).
2. Validate:
   - Concurrency limits work as expected (no SRA throttling, no Batch queue saturation).
   - Total runtime is reasonable (~4–6 hours).
   - Costs match estimates.
   - Post-QC: 100–200 samples pass, normalized matrix is generated.

#### 9.4 Full Pipeline Validation

1. Run all 20 tissues.
2. Validate:
   - All 20 normalized matrices produced.
   - Cross-tissue sanity checks: housekeeping genes (e.g., GAPDH, ACTB) have high expression across all tissues; tissue-specific markers (e.g., albumin in liver) show expected patterns.
   - Total cost is within budget.

---

### 10. Maintainability Assessment

#### 10.1 Modularity Strengths

**Well-separated concerns**: The three-stage design (download → align → normalize) maps cleanly to three independent container images, three Batch job definitions, and three Step Functions states. Each stage can be:
- Developed and tested independently.
- Versioned independently (e.g., upgrade STAR without touching the SRA downloader).
- Replaced entirely (e.g., swap STAR for HISAT2, swap DESeq2 for edgeR) by changing one container image and its Batch job definition.

**Per-tissue independence**: Tissues are fully decoupled. Adding a 21st tissue requires only a new manifest file and a new Step Functions execution — no code changes.

**S3 as the integration boundary**: All inter-stage communication happens via well-defined S3 paths. No shared databases, no message queues between stages. This makes the system easy to debug (inspect S3 contents at any point) and easy to re-run (re-trigger a stage from its S3 inputs).

#### 10.2 Modularity Risks and Coupling Points

**Risk 1: STAR version ↔ index coupling.**
The STAR genome index is specific to the STAR version that built it. If the `atlas-star` Docker image is updated to a new STAR version, the index must be rebuilt. This is an implicit dependency — nothing in the system enforces version matching. **Mitigation**: Encode the STAR version in the S3 index path (e.g., `s3://atlas-pipeline/reference/star-index/2.7.11b/`) and in the Batch job definition as an environment variable. The alignment script should verify `STAR --version` matches the index metadata before proceeding.

**Risk 2: Hardcoded S3 paths.**
If S3 bucket names, prefixes, or path conventions are hardcoded in container scripts, renaming the bucket or reorganizing the layout requires modifying multiple scripts. **Mitigation**: Pass all S3 paths as environment variables through Batch job definitions. Define the path schema in one place (e.g., a Step Functions input parameter template or a shared config file in S3).

**Risk 3: QC thresholds embedded in scripts.**
Mapping rate thresholds (≥ 60%), minimum read counts (≥ 1M), and PCA outlier criteria are domain-specific parameters that will need tuning. If they are hardcoded in container scripts, changing them requires rebuilding Docker images. **Mitigation**: Pass QC thresholds as environment variables or read them from a configuration file in S3. The container script should log the thresholds it used for auditability.

**Risk 4: DESeq2 script assumes STAR output format.**
The R normalization script must parse STAR's `ReadsPerGene.out.tab` format (4-column TSV, selecting column 2 for unstranded data). If STAR's output format changes in a future version, or if stranded/unstranded selection needs to change, the R script breaks. **Mitigation**: Add a thin parsing layer in the R script that validates the input format and selects the count column via a configurable parameter. Consider a shared schema definition for the inter-stage data format.

**Risk 5: Step Functions state machine complexity.**
As error handling, retries, QC gates, and notifications are added, the Step Functions definition (ASL JSON) can become unwieldy. ASL is not a general-purpose programming language and lacks abstraction mechanisms. **Mitigation**: Use the AWS CDK or Terraform to define the state machine programmatically. Extract reusable patterns (e.g., "run Batch job with retry and error handling") into CDK constructs or Terraform modules.

#### 10.3 Reusability

- **Container images** can be reused for any RNA-seq dataset (not just this atlas) by changing the sample manifest.
- **Batch job definitions** are parameterized by sample ID and tissue — they are generic.
- **Step Functions state machine** is specific to this 3-stage pipeline but could be templated for similar multi-stage bioinformatics workflows.
- **QC logic** (mapping rate thresholds, read count minimums) is specific to human bulk RNA-seq and would need adjustment for other organisms or single-cell protocols.

#### 10.4 Analyzability and Observability

**Logging strategy**:
- Each container writes structured logs (JSON) to stdout/stderr, captured by CloudWatch Logs via Batch.
- Per-sample processing logs (timing, file sizes, mapping stats) are also written to S3 for offline analysis.
- A CloudWatch dashboard shows: jobs in progress, success/failure rates, queue depths.

**Traceability**:
- Every sample's journey is traceable: SRA accession → FASTQ path → count file path → inclusion/exclusion in normalized matrix.
- The QC summary CSV per tissue records why each sample was included or excluded.

**Debugging re-runs**:
- Because S3 holds all intermediate outputs, any single sample or stage can be re-run independently without re-processing the entire pipeline.
- A "re-run failed samples" Step Functions execution can read the dead letter queue and retry only failed accessions.

#### 10.5 Testability

- **Container-level testing**: Each Docker image can be tested locally with a single sample. No AWS infrastructure required (just local Docker + test data).
- **Integration testing**: A minimal deployment (1 tissue, 5 samples) validates end-to-end without significant cost.
- **Mocking**: S3 interactions can be tested with LocalStack. Batch jobs can be tested locally as Docker containers with environment variables simulating the Batch environment.
- **Regression testing**: After any change (new STAR version, new QC thresholds, new DESeq2 parameters), re-process a reference tissue and compare the normalized matrix to a known-good baseline using correlation analysis.

#### 10.6 Key Decisions That Would Be Expensive to Change Later

1. **AWS Batch as compute engine**: Migrating to Kubernetes (EKS) or a different cloud provider would require rewriting job definitions and compute environment configuration. Step Functions ↔ Batch integration would need to be replaced with Argo Workflows or similar.

2. **S3 path schema**: Once thousands of runs have deposited files, changing the path convention (e.g., reorganizing `{tissue}/{SRR_ID}` to `{SRR_ID}/{tissue}`) is costly. Define it carefully upfront.

3. **STAR over other aligners**: The entire pipeline is structured around STAR's resource profile (high RAM, specific index format, specific output format). Switching to a lighter aligner (e.g., Salmon for pseudo-alignment, as the existing `salmon/` scripts suggest was considered) would change instance sizing, index management, and the DESeq2 input format (Salmon uses `tximport`, STAR uses direct count ingestion).

4. **Gene count extraction method**: Using `--quantMode GeneCounts` couples the counting step tightly to the alignment step. An alternative (e.g., running `featureCounts` or `htseq-count` as a separate post-alignment step) would add a Stage 2b but increase flexibility.

---

### 11. Deployment and Infrastructure as Code

#### 11.1 Recommended IaC Approach

Use **AWS CDK (TypeScript or Python)** to define:
- ECR repositories for the 3 container images.
- Batch compute environments (Spot for Stage 1/2, On-Demand for Stage 3).
- Batch job queues and job definitions.
- Step Functions state machine.
- S3 bucket with lifecycle policies.
- IAM roles with least-privilege access.
- CloudWatch dashboards and alarms.

#### 11.2 Deployment Sequence

1. Deploy infrastructure via CDK.
2. Build and push Docker images to ECR.
3. Build STAR genome index (one-time Batch job).
4. Upload tissue manifests to S3.
5. Trigger Step Functions executions (one per tissue, or a parent state machine that triggers all 20).

#### 11.3 CI/CD

- Docker images are rebuilt on code changes via GitHub Actions or CodePipeline.
- CDK stack is deployed via `cdk deploy` in a CI pipeline.
- Integration tests (5-sample subset) run automatically after deployment to a staging environment.

---

### 12. Sample Manifest Format

Each tissue has a manifest CSV in S3:

```csv
srr_id,tissue,estimated_size_gb,source_study
SRR13696760,liver tissues,1.2,PRJNA694301
SRR13696761,liver tissues,0.8,PRJNA694301
...
```

Manifests are generated offline by querying the SRA metadata API (Entrez/E-utilities or BigQuery on the SRA metadata tables hosted in GCP) with filters:
- `organism: Homo sapiens`
- `platform: ILLUMINA`
- `library_layout: PAIRED`
- `tissue: {target tissue}`
- `file_size: 200MB–30GB`

Up to 400 accessions per tissue are sampled, expecting ~50% to pass QC, yielding 100–200 good samples per tissue.

---

### 13. Summary of Key Design Decisions

| Decision | Choice | Rationale | Alternative |
|---|---|---|---|
| Orchestration | AWS Step Functions + Batch | Managed, serverless orchestrator with native Batch integration | Nextflow on EC2 (more portable, needs head node) |
| Compute | EC2 Spot via Batch | Cost-effective for embarrassingly parallel workload | Fargate (simpler but no local EBS, limited memory options) |
| Index distribution | S3 download at job start | Simplest; adequate for <100 concurrent jobs | FSx for Lustre (lower latency at high concurrency) |
| Inter-stage storage | S3 | Durable, decoupled, inspectable | EFS (lower latency but more expensive, less durable) |
| BAM retention | Discard after counting | Saves ~80% storage; BAMs not needed for atlas | Retain for future re-analysis (expensive) |
| QC filtering | Post-alignment mapping rate threshold | Quality cannot be reliably assessed before alignment | Pre-alignment FastQC (adds a stage, limited value for this use case) |
| IaC | AWS CDK | Programmatic, composable, testable | Terraform (more portable, less AWS-integrated) |
| Region | us-east-1 | SRA data hosted here; zero data transfer cost | Any other region (adds transfer cost and latency) |
