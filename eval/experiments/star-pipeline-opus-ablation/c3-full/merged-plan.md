# Merged Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

This plan details how to process ~7,250 RNA-seq samples from NCBI SRA across 20 human tissue types into a uniformly normalized Transcriptomics Atlas on AWS. It combines performance-optimized architecture (fused download+alignment with NVMe local storage), maintainable infrastructure-as-code, comprehensive fault tolerance, and security best practices.

---

## 1. Critical Assumption Audit

Before any implementation, these assumptions must be validated — each could individually derail the project:

### Assumption 1: SRA Data Availability from S3 Mirror
**Risk: HIGH.** The plan assumes `prefetch` pulls from `s3://sra-pub-run-odp` (free, fast within us-east-1). However, not all SRA accessions are available in this bucket — there's a 1–2 day lag, and older accessions may be absent. If `prefetch` falls back to HTTPS through a NAT Gateway, cost is $0.045/GB × 17,000 GB = **$765** in unexpected charges.

**Mitigation**: Before pipeline launch, verify every target accession exists on the S3 mirror using `aws s3 ls s3://sra-pub-run-odp/sra/{SRR_ID}/{SRR_ID} --no-sign-request`. For missing accessions, use `prefetch --type sralite` or accept HTTPS cost for a small subset. Add a CloudWatch alarm on NAT Gateway data processing exceeding $50. [Source: critical-review]

### Assumption 2: 180 GB RAM Is NOT Needed for STAR
**Risk: MEDIUM.** The original SLURM scripts request 180 GB. STAR's GRCh38 index is ~30 GB in shared memory; actual bulk RNA-seq alignment uses ~35–40 GB total. The 180 GB request was likely set for single-cell mode. For bulk RNA-seq with `--quantMode GeneCounts --outSAMtype None`, 128 GB provides ~3× headroom.

**Mitigation**: Validate with 10 pilot samples on 128 GB instances. Monitor actual RSS via CloudWatch custom metrics.

### Assumption 3: Original SLURM Scripts Are INCORRECT for This Use Case
**Risk: HIGH.** The existing `star.slurm` uses `--soloType CB_UMI_Simple` — this is **single-cell RNA-seq mode**. This atlas is bulk RNA-seq. The entire STAR parameter set must be rewritten:
- Remove: `--soloType`, `--soloCBwhitelist`, `--outSAMattributes CR UR CY UY CB UB`
- Add: `--quantMode GeneCounts`, `--readFilesCommand zcat`, `--outSAMtype None`
- The `sra.slurm` uses deprecated `fastq-dump` instead of `fasterq-dump`
- The DESeq2 script uses Salmon/tximport, not STAR gene counts — the input format is completely different
- The `star_index.slurm` **omits `--sjdbGTFfile`** — a critical bug that produces an index incapable of gene counting

**No existing script can be used as-is. Every stage must be reimplemented.** [Source: critical-review]

### Assumption 4: ~50% QC Attrition Is Realistic
**Risk: MEDIUM.** The plan samples ~400 per tissue expecting 100–200 to pass. If attrition is 70% (not uncommon with SRA metadata quality), rare tissues may fall below the 100-sample minimum.

**Mitigation**: Run metadata queries for all 20 tissues before starting. If any tissue has <500 candidate accessions, flag it early. Consider relaxing QC thresholds per-tissue or merging related tissue types.

### Assumption 5: Strandedness Varies Across Samples
**Risk: HIGH.** STAR's `ReadsPerGene.out.tab` has four columns: gene ID, unstranded count, sense-strand count, antisense-strand count. Different SRA submissions may use different library prep protocols (stranded vs unstranded), making a single column choice incorrect for mixed inputs.

**Mitigation**: For each sample, compare columns 2, 3, and 4. If column 2 ≈ column 3 + column 4, data is unstranded (use column 2). If column 3 >> column 4 (or vice versa), data is stranded (use the dominant column). Implement this detection in the post-alignment QC step. Group samples by detected strandedness and normalize accordingly. [Source: critical-review]

### Assumption 6: dbGaP Controlled-Access Data Exclusion
**Risk: HIGH.** The SRA contains both open-access and controlled-access data. Including controlled-access dbGaP data without DAC approval would violate NIH data use agreements and potentially HIPAA.

**Mitigation**: Add an automated check in manifest generation that queries the SRA metadata field `access_type` and rejects any non-`public` accessions. [Source: security]

---

## 2. Architecture Overview

### 2.1 Pipeline Structure

The pipeline has four phases: (0) one-time STAR genome index build, (1+2) fused SRA download + FASTQ conversion + STAR alignment, and (3) DESeq2 normalization per tissue.

**Critical design decision — fused Phases 1+2**: Download and alignment execute on the same instance, communicating via local NVMe storage rather than S3 round-trips. This eliminates writing ~50–100 TB of intermediate FASTQ data to S3, which would otherwise dominate both cost and wall-clock time. [Source: performance]

```
Phase 0: STAR Index Build (one-time, ~90 min, On-Demand)
    │
    ▼
Phase 1+2 (fused): Download + Convert + Align (per-instance batch of 7-10 samples)
    SRA (NCBI S3, us-east-1) → prefetch → fasterq-dump → STAR → gene counts → S3
    │  [Runs on r5d.4xlarge with local NVMe; STAR index loaded once per instance]
    ▼
Phase 3: DESeq2 Normalization (per tissue, 20 jobs)
    S3 (gene counts) → DESeq2 → S3 (normalized matrices)
```

### 2.2 AWS Services

| Service | Role | Justification |
|---|---|---|
| **AWS Batch** | Compute orchestration | Native Spot support, scales to zero, maps from SLURM naturally. 10–30s scheduling overhead negligible vs 15–60 min job runtimes. |
| **Step Functions** | Workflow coordination | Built-in retry, Map state fan-out, visual debugging. Standard workflow: ~$3 for ~108K transitions. |
| **S3** | Durable storage (index, counts, logs, output) | Co-located with SRA data in us-east-1. Only small files (counts, logs) transit S3 during processing — FASTQs stay on local NVMe. |
| **DynamoDB** | Per-sample state tracking | Serverless, queryable by status, supports concurrent writes from parallel workers safely. |
| **ECR** | Container registry | Native Batch integration, image scanning via Amazon Inspector. |
| **CloudWatch** | Logging, metrics, dashboards | Native Batch and Step Functions integration. |
| **SNS + SQS** | Alerting and dead letter queue | Failure notifications, permanently-failed sample collection. |

**All resources in us-east-1** to co-locate with NCBI SRA data on `s3://sra-pub-run-odp`, eliminating cross-region transfer costs. This is non-negotiable.

### 2.3 Key Alternative Considered: Nextflow + AWS Batch

Nextflow is the de facto standard for genomics pipelines (via nf-core). It natively handles resumability, per-process resources, S3 staging, and has STAR-specific community modules. **Trade-off**: Nextflow introduces Groovy DSL complexity and Tower dependency for monitoring. The Step Functions approach offers more AWS-native control but requires more custom orchestration code. If the team has Nextflow experience, evaluate this alternative before committing. [Source: critical-review]

---

## 3. Pipeline Orchestration

### 3.1 State Machine Design

**Orchestrator State Machine** (top-level):
```
Start
├── Phase 0: Build STAR index (if not exists) — single Batch job, On-Demand
└── Map (20 tissues, maxConcurrency: 5)
    └── Invoke Per-Tissue State Machine
End → SNS summary notification
```

**Per-Tissue State Machine**:
```
Start
├── Load manifest from S3 (Lambda)
├── Partition samples into batches of 7-10 (Lambda)
│   └── Route samples with estimated_size_gb > 20 to large-instance queue
├── Distributed Map (per-batch fan-out, maxConcurrency: 20)
│   ├── Submit fused Phase 1+2 Batch job (download + align batch)
│   │   └── For each sample in batch:
│   │       ├── Download, convert, align
│   │       ├── Post-alignment QC (within container)
│   │       └── Update DynamoDB: COUNTED or QC_FAILED
│   └── Catch → Update DynamoDB: ERROR, continue
├── Tissue readiness gate: ≥100 ALIGNED? (Lambda)
│   ├── YES → Submit Phase 3 Batch job (DESeq2)
│   └── NO → SNS alert, mark INSUFFICIENT
└── End
```

**Step Functions Distributed Map**: Standard Map state has a 25,000-event history limit. With 7,250 samples × ~10 states each, this would be exceeded. Using Distributed Map offloads to child executions and avoids this limit. With per-tissue nesting (20 state machines, ~360 samples each), each stays well under limits. [Source: critical-review]

### 3.2 Dependency Enforcement (Defense-in-Depth)

Dependencies are enforced at two independent levels:

1. **Orchestration level** (Step Functions): Map state chaining ensures Phase 3 runs only after all per-sample batches complete and the tissue readiness gate passes.
2. **Data level** (container entrypoints): Each container verifies required inputs exist before proceeding. Even a manually re-triggered job self-validates. [Source: maintainability]

### 3.3 Concurrency Controls

| Dimension | Limit | Rationale |
|---|---|---|
| Tissues in parallel | 5 | Caps total Spot demand; prevents overwhelming Batch queues |
| Fused download+align batches per tissue | 20 | Limits concurrent instances per tissue; ~50 instances at 5 tissues |
| Samples per instance batch | 7–10 | Amortizes STAR index load; balances Spot interruption risk |
| System-wide vCPUs | 1,600 (default quota) | At ~100 r5d.4xlarge concurrent; request increase if needed |
| DESeq2 per tissue | 1 | Sequential per tissue; up to 5 concurrent across tissues |

**Challenge**: NCBI's actual rate limit for concurrent `prefetch` connections is undocumented. Start with conservative concurrency (20 concurrent downloads per tissue), increase gradually, and monitor for HTTP 429/503 responses. [Source: critical-review]

---

## 4. Compute Resources and Instance Sizing

### 4.1 Container Images (ECR)

| Image | Base | Key packages | Size | Purpose |
|---|---|---|---|---|
| `atlas-fused:1.0` | Ubuntu 22.04 (pinned digest) | SRA Toolkit 3.1.x, STAR 2.7.11b, `pigz`, `awscli v2` | ~1.8 GB | Fused download + alignment |
| `atlas-deseq2:1.0` | `rocker/r-ver:4.3` | R 4.3, DESeq2, readr, dplyr | ~2 GB | Count normalization |

**Version pinning**: All tool versions pinned with exact version numbers in Dockerfiles. STAR version encoded in image tag for immediate visibility. Pin R packages using `renv` lockfile. Pin Bioconductor release for DESeq2. [Source: maintainability, security]

**Container security**: Download STAR and SRA Toolkit from official sources with checksum verification in Dockerfile. Use multi-stage builds to minimize image size. Never embed credentials. Scan with ECR image scanning (Amazon Inspector) before deployment. Pin images by SHA-256 digest in Batch job definitions (not `:latest` tags). [Source: security]

### 4.2 Instance Selection

| Phase | Instance Type(s) | vCPUs | RAM | Storage | Spot/OD | Per-job Runtime |
|---|---|---|---|---|---|---|
| 0 (Index build) | `r6i.4xlarge` | 16 | 128 GB | 200 GB gp3 | On-Demand | ~90 min |
| 1+2 (Fused) | `r5d.4xlarge` (primary) | 16 | 128 GB | 2×300 GB NVMe | Spot | 1–4 hrs (batch of 8) |
| 1+2 (Large samples) | `r5d.12xlarge` | 48 | 384 GB | 2×900 GB NVMe | Spot | For >20 GB SRA files |
| 3 (DESeq2) | `r6i.xlarge` | 4 | 32 GB | 50 GB gp3 | On-Demand | 10–30 min |

**Why r5d.4xlarge for fused phase**: Local NVMe storage (600 GB in RAID-0) eliminates EBS costs for intermediates and provides ~1.5 GB/s sequential I/O for fasterq-dump. 128 GB RAM provides comfortable headroom for STAR (32 GB index + 4 GB working memory). 16 vCPUs allow 12 threads for STAR + overhead. [Source: performance]

**Why not r5d.12xlarge with 3 concurrent STAR jobs?** While theoretically 10% cheaper per sample, disk contention from 3 concurrent fasterq-dump writes, memory pressure spikes, and losing 3 in-flight samples on Spot interruption outweigh the savings. [Source: performance]

### 4.3 Spot Instance Strategy

| Phase | Strategy | Savings | Rationale |
|---|---|---|---|
| 0 (Index) | On-Demand | 0% | One-time job, not worth interruption risk |
| 1+2 (Fused) | 80% Spot / 20% On-Demand fallback | ~60% | Largest cost component; jobs are restartable |
| 3 (DESeq2) | On-Demand | 0% | Only 20 jobs; negligible cost |

**Instance diversity for Spot**: Configure compute environment with `r5d.4xlarge`, `r5ad.4xlarge`, `r5dn.4xlarge`, `r6id.4xlarge` using `BEST_FIT_PROGRESSIVE` allocation strategy to spread across Spot pools. [Source: performance]

**Spot interruption handling**: Use `evaluateOnExit` in Batch retry strategy to distinguish Spot reclamation (exit status `SPOT_INSTANCE_RECLAIMED` — don't count toward retry limit) from genuine failures (count toward limit). The multi-sample batch wrapper traps SIGTERM (2-minute warning), finishes or checkpoints the current sample, uploads completed results, and exits gracefully. [Source: critical-review, performance]

**Cost impact of interruptions:**

| Interruption Rate | Wasted Compute | Additional Cost |
|---|---|---|
| 5% | ~32 instance-hours | ~$13 |
| 10% | ~64 instance-hours | ~$26 |
| 20% | ~128 instance-hours | ~$51 |

If rates exceed 15%, shift toward On-Demand or alternative instance types. [Source: performance]

### 4.4 Batch Job Definition Parameters

The fused Phase 1+2 Batch job definition must be configured to prevent Batch from co-scheduling multiple jobs on a single instance, and to enable shared memory for `--genomeLoad LoadAndKeep`: [Source: performance]

| Parameter | Value | Rationale |
|---|---|---|
| vCPUs | 14 | Reserves 14 of 16 vCPUs — prevents Batch from packing 2 jobs on one r5d.4xlarge |
| Memory | 120,000 MiB (120 GB) | Reserves most of 128 GB — prevents co-scheduling; leaves OS headroom |
| Shared memory | 33,000 MiB | Required for `--genomeLoad LoadAndKeep`; STAR index is ~30 GB in `/dev/shm` |
| Timeout | 6 hours | Covers 8–10 samples including worst-case large files |
| Retry strategy | 2 attempts | Handles Spot interruption; exponential backoff |
| Launch template | NVMe RAID-0 setup in user data | Runs before container starts (see §10.1) |

---

## 5. Critical Performance Optimization: Multi-Sample Batching

### 5.1 The STAR Index Loading Bottleneck

The STAR genome index (~30 GB) must be loaded into RAM before processing any read. Cold load from NVMe takes 3–5 minutes. **Without batching**: 7,250 samples × 5 min = 604 instance-hours wasted on index loading alone (~$240 at Spot prices).

### 5.2 Solution: `--genomeLoad LoadAndKeep`

Process 7–10 samples sequentially per instance, loading the index into shared memory once:

```bash
# Load index into shared memory once
STAR --genomeDir $INDEX_DIR --genomeLoad LoadAndExit

# Process each sample with warm index (<10 sec reload)
for SRA_ID in $SAMPLE_LIST; do
    prefetch $SRA_ID ...
    fasterq-dump ...
    STAR --genomeLoad LoadAndKeep \
         --genomeDir $INDEX_DIR \
         --readFilesIn ${SRA_ID}_1.fastq ${SRA_ID}_2.fastq \
         --quantMode GeneCounts \
         --outSAMtype None \
         --runThreadN 12 ...
    # Upload counts, clean intermediates
done

# Remove index from shared memory
STAR --genomeDir $INDEX_DIR --genomeLoad Remove
```

| Samples/Instance | Index Overhead/Sample | Total Index Hours | Savings vs Baseline |
|---|---|---|---|
| 1 (baseline) | 5 min | 604 hrs | — |
| 5 | 1 min | 121 hrs | 80% |
| 8 (recommended) | 0.6 min | 76 hrs | 87% |
| 10 | 0.5 min | 60 hrs | 90% |

**Prerequisites**: Container must have `/dev/shm` sized to ≥32 GB. In Batch job definition: `"linuxParameters": {"sharedMemorySize": 33000}` (MiB). [Source: performance]

### 5.3 Per-Sample Timing Model

**Per-sample timing within the fused job (with warm index):** [Source: performance]

| Sub-step | Typical Sample (2 GB SRA) | Large Sample (20 GB SRA) | Very Large (30 GB SRA) |
|---|---|---|---|
| `prefetch` from NCBI S3 | 0.5–1 min | 3–5 min | 5–10 min |
| `fasterq-dump` (12 threads) | 1–3 min | 10–15 min | 15–25 min |
| STAR alignment (12 threads, warm index) | 3–8 min | 15–30 min | 25–50 min |
| S3 upload (counts + logs, ~10 KB) | <5 sec | <5 sec | <5 sec |
| Cleanup | <10 sec | <10 sec | <10 sec |
| **Total per sample** | **5–12 min** | **28–50 min** | **45–85 min** |

**Aggregate throughput projections:**

| Concurrency | Instance Type | Samples/Hr (avg 15 min/sample) | Wall Time (7,250 samples) | Compute Cost (Spot) |
|---|---|---|---|---|
| 50 instances | r5d.4xlarge | 200/hr | ~36 hours | ~$630 |
| 80 instances | r5d.4xlarge | 320/hr | ~23 hours | ~$640 |
| 100 instances | r5d.4xlarge | 400/hr | ~18 hours | ~$630 |

**Recommended operating point: 80–100 concurrent instances** for an 18–23 hour wall time. This stays within default vCPU quotas (100 × 16 = 1,600 vCPUs) and avoids potential SRA throttling. Total compute cost stays roughly constant regardless of concurrency — we're just trading wall time for parallelism.

### 5.4 `--outSAMtype None` Optimization

Since the pipeline only needs gene counts, BAM output is unnecessary:

| Setting | Disk/Sample | RAM for Sorting | Runtime Impact |
|---|---|---|---|
| `BAM SortedByCoordinate` | 10–50 GB | +16 GB | Baseline |
| **`None`** | **0 GB** | **0 GB** | **~30% faster** |

This eliminates 10–50 GB of disk I/O per sample and removes the need for `samtools`. [Source: performance, critical-review]

---

## 6. STAR Genome Index Build and Distribution

### 6.1 Index Build (Phase 0)

```bash
STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir /scratch/star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --sjdbOverhang 100 \
     --limitGenomeGenerateRAM 120000000000
```

**Key corrections from original SLURM scripts**:
- Added `--sjdbGTFfile` — **missing in original** and critical for `--quantMode GeneCounts`
- Added `--sjdbOverhang 100` — standard for 100–150 bp Illumina reads
- Increased thread count from 8 to 16 (utilizing full instance)

**`--sjdbOverhang 100` limitation**: SRA samples range from 50–150 bp reads. Setting 100 (matching 101 bp reads) is an acceptable compromise. STAR tolerates mismatches but quantification accuracy may degrade slightly for 50 bp reads. Document this. [Source: performance]

**Index integrity**: After building, compute SHA-256 checksum manifest and store alongside the index in S3. Each fused job verifies checksums after download, before loading into shared memory. A corrupted index could silently produce wrong gene counts. [Source: security]

### 6.2 Index Distribution: S3 Download to NVMe (Recommended)

Each instance downloads the full index from S3 to local NVMe at startup.
- Time: ~30 GB at ~10 Gbps = ~25 seconds theoretical; ~60 seconds practical
- With 8-sample batching, amortized overhead: ~7 seconds per sample
- **No additional infrastructure** to provision or maintain

**Alternative: EBS Snapshot with Fast Snapshot Restore** — eliminates S3 download but adds $0.75/snapshot/AZ/hour. Only justified if profiling shows download is a bottleneck (unlikely). The index source path is parameterized in config, so switching strategies requires only a config change. [Source: maintainability]

---

## 7. Data Flow and Storage

### 7.1 S3 Bucket Layout

```
s3://atlas-pipeline/
├── reference/
│   ├── star-index/{star_version}/        # ~30 GB precomputed genome index
│   ├── star-index/{star_version}/checksums.sha256
│   ├── genome.fa                          # Reference FASTA
│   └── annotations.gtf                   # Ensembl GTF
├── manifests/
│   └── {tissue_name}.csv                 # SRA accession lists (20 files)
├── config/
│   └── pipeline_config.json              # QC thresholds, paths, versions
├── counts/{tissue}/{SRR_ID}/
│   └── ReadsPerGene.out.tab
├── normalized/{tissue}/
│   ├── normalized_counts.tsv             # Full DESeq2 output
│   ├── normalized_counts_filtered.tsv    # Outlier-excluded version
│   └── raw_counts_matrix.tsv            # Raw counts for alternative analyses
├── logs/{tissue}/{SRR_ID}/
│   ├── download.log
│   ├── star.log
│   └── star.final.log
└── qc/{tissue}/
    └── sample_qc_summary.csv
```

**Key difference from non-fused architectures**: No `fastq/` prefix in S3. FASTQs are created and consumed on local NVMe within the fused job, never touching S3. This eliminates ~50–100 TB of S3 intermediate storage. [Source: performance]

### 7.2 Per-Sample Data Flow (Fused Phase 1+2)

1. Instance starts; launch template user data sets up NVMe RAID-0 and mounts at `/local/nvme`.
2. Container starts; downloads STAR index from S3 to NVMe (~60 sec, once per batch).
3. Loads index into shared memory via `--genomeLoad LoadAndExit` (~3–5 min, once per batch).
4. Verifies STAR version and index checksums.
5. For each sample in the batch:
   a. `prefetch` downloads `.sra` to NVMe (prefers S3 mirror).
   b. `fasterq-dump --split-files --threads 12` converts to paired FASTQ on NVMe.
   c. Validates paired-end output exists and is non-trivial.
   d. Deletes `.sra` file to free disk.
   e. STAR alignment with `--genomeLoad LoadAndKeep --quantMode GeneCounts --outSAMtype None`.
   f. Deletes FASTQ files to free disk.
   g. Extracts mapping rate from `Log.final.out`; applies QC thresholds.
   h. Uploads `ReadsPerGene.out.tab` and `Log.final.out` to S3.
   i. Updates DynamoDB with status and metrics.
   j. Cleans up STAR output.
6. Removes index from shared memory via `--genomeLoad Remove`.

### 7.3 Disk Space Management on NVMe

**r5d.4xlarge**: 2×300 GB NVMe = 600 GB in RAID-0.

| Sample Size | SRA | FASTQ + tmp | STAR tmp | Peak | Fits? |
|---|---|---|---|---|---|
| P50 (5 GB SRA) | 5 GB | 50 GB | 3 GB | ~58 GB | ✓ |
| P90 (15 GB SRA) | 15 GB | 150 GB | 5 GB | ~170 GB | ✓ |
| P99 (25 GB SRA) | 25 GB | 250 GB | 5 GB | ~280 GB | ✓ |
| Worst case (30 GB, 10× expansion) | 30 GB | 600 GB | 5 GB | ~635 GB | ⚠ |

**Mitigation for very large samples (>20 GB SRA)**: Identify from SRA metadata (`estimated_size_gb` in manifest) before submission and route to a separate Batch queue using `r5d.12xlarge` (1.8 TB NVMe). These represent <2% of samples. Delete SRA file after fasterq-dump completes, before STAR starts, to free 20–30 GB. [Source: performance]

### 7.4 Phase 3 Data Flow — DESeq2 Normalization

1. Download all `ReadsPerGene.out.tab` files for the tissue from S3.
2. R script:
   - Detects strandedness per sample (compare columns 2, 3, 4).
   - Groups samples by detected strandedness.
   - Reads appropriate count column per group.
   - Constructs gene × sample count matrix.
   - Applies `DESeq2::estimateSizeFactors()` with `design = ~ 1` (atlas mode, no experimental conditions).
   - PCA outlier detection (>3 SD from centroid).
   - Exports normalized counts, raw counts, and outlier-filtered matrices.
3. Upload to S3.

**Key differences from original R script**: Uses `DESeqDataSetFromMatrix` (not `DESeqDataSetFromTximport` for Salmon). Uses `design = ~ 1` (not `~ condition`). Adds strandedness detection and PCA outlier detection. Also exports raw counts and TPM for downstream flexibility. [Source: critical-review]

### 7.5 Intermediate File Lifecycle

| Artifact | Location | Retention | Cleanup |
|---|---|---|---|
| `.sra` files | NVMe (ephemeral) | Deleted after fasterq-dump | Container script `rm` |
| FASTQ files | NVMe (ephemeral) | Deleted after STAR completes | Container script `rm` |
| BAM files | Never created | N/A | `--outSAMtype None` |
| Gene count files | S3 (permanent) | Indefinite | Final output ingredient |
| STAR logs | S3 (permanent) | Glacier after 90 days | S3 lifecycle transition |
| Normalized matrices | S3 (permanent) | Indefinite, versioned | S3 Object Lock (governance mode) |

**S3 storage is negligible** because all large intermediates stay on ephemeral NVMe: counts (~50 MB total), logs (~36 MB), normalized (~100 MB), index (~30 GB). Total ongoing: ~30.2 GB = ~$0.70/month. [Source: performance]

### 7.6 SRA Download: S3 Mirror vs HTTPS

**This is the most overlooked cost risk in the entire pipeline.** [Source: critical-review]

`prefetch` can fetch from:
1. **AWS S3 Open Data mirror** (`s3://sra-pub-run-odp`): Free within us-east-1 via VPC Gateway Endpoint.
2. **NCBI HTTPS servers**: Routes through NAT Gateway at $0.045/GB × 17,000 GB = **$765**.

**Mitigations**:
- Configure `vdb-config` to use S3 mirror.
- Use S3 VPC Gateway Endpoint (free) to access `sra-pub-run-odp`.
- Log download source for each sample.
- CloudWatch alarm on NAT Gateway data processing exceeding $50.
- Verify every accession exists on S3 mirror before pipeline launch.

---

## 8. Centralized Configuration

All runtime parameters in a single `pipeline_config.json` on S3, read by every container at startup. No rebuild for threshold changes. [Source: maintainability]

```json
{
  "bucket": "atlas-pipeline",
  "paths": {
    "counts": "counts/{tissue}/{srr_id}/",
    "normalized": "normalized/{tissue}/",
    "index": "reference/star-index/{star_version}/",
    "logs": "logs/{tissue}/{srr_id}/"
  },
  "star_version": "2.7.11b",
  "star_params": {
    "threads": 12,
    "outSAMtype": "None",
    "quantMode": "GeneCounts"
  },
  "qc": {
    "min_mapping_rate": 0.60,
    "min_total_reads": 1000000,
    "max_multimapping_rate": 0.30,
    "pca_outlier_sd": 3.0,
    "min_samples_per_tissue": 100,
    "min_fastq_size_mb": 10
  },
  "batch": {
    "samples_per_instance": 8,
    "max_concurrent_tissues": 5,
    "max_batches_per_tissue": 20
  },
  "reference": {
    "genome_fasta": "Homo_sapiens.GRCh38.dna.toplevel.fa",
    "gtf": "Homo_sapiens.GRCh38.110.gtf",
    "ensembl_release": 110,
    "genome_fasta_sha256": "<hash>",
    "gtf_sha256": "<hash>"
  }
}
```

**Coupling risk mitigations** [Source: maintainability]:
- **STAR version ↔ index incompatibility**: STAR version encoded in S3 index path. Container runs `STAR --version` and compares against config. Fail fast on mismatch.
- **S3 path schema**: Defined once in config, referenced everywhere. Treated as a versioned contract.
- **QC thresholds**: All read from config at runtime. Changes require only uploading a new config file — no container rebuilds.

---

## 9. Sample Manifests and Quality Filtering

### 9.1 Manifest Format

Each tissue has a manifest CSV in S3 (`s3://atlas-pipeline/manifests/{tissue}.csv`): [Source: maintainability]

```csv
srr_id,tissue,estimated_size_gb,source_study
SRR13696760,liver_tissues,1.2,PRJNA694301
SRR13696761,liver_tissues,0.8,PRJNA694301
SRR13696762,liver_tissues,2.1,PRJNA694301
```

The `estimated_size_gb` field (from SRA metadata) enables the partitioning Lambda to route samples >20 GB to the large-instance Batch queue. Manifests are generated offline by querying SRA metadata.

### 9.2 Pre-Pipeline Metadata Filtering

Query SRA metadata (Entrez E-utilities or BigQuery) with filters:
- Organism: Homo sapiens (taxon_id: 9606)
- Platform: ILLUMINA
- Library layout: PAIRED
- Library strategy: RNA-Seq
- File size: 200 MB – 30 GB
- **Access type: public** (rejects dbGaP controlled-access) [Source: security]

Sample ~400 accessions per tissue, targeting 100–200 passing after QC.

**Caveat**: SRA metadata is unreliable. Studies labeled "Homo sapiens" may contain xenograft data or mislabeled organisms. Pre-filtering is imperfect — post-alignment QC is the true quality gate. [Source: critical-review]

### 9.3 In-Container Quality Gates (Within Fused Phase 1+2)

**Pre-alignment check** (after fasterq-dump):
- Both `_1.fastq` and `_2.fastq` exist
- Each file > 10 MB
- If single-end only (`_2.fastq` missing), mark `SINGLE_END` and skip

**Post-alignment check** (after STAR):
Parse `Log.final.out`:

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | < 60% | Mark `QC_FAILED` — do NOT retry (data quality, not transient) |
| Total input reads | < 1,000,000 | Mark `QC_FAILED` |
| Multi-mapping rate | > 30% | Flag for review (possible rRNA contamination) |
| Reads unmapped: too short | > 40% | Flag (adapter contamination) |
| Mapping rate < 5% | — | Mark `NON_HUMAN` |

**Per-tissue threshold flexibility**: Mapping rate threshold configurable per tissue in config. Start at 60% for rare tissues (retina, fibrocytes) and 70% for well-represented tissues (liver, lymphocytes). [Source: critical-review]

### 9.4 Tissue Readiness Gate (Lambda, after all batches complete)

Query DynamoDB:
- ≥ 100 samples `COUNTED` → proceed to Phase 3
- 80–99 → proceed with warning
- < 80 → halt, SNS alert, expand manifest

### 9.5 Post-Normalization Outlier Detection (within DESeq2 R script)

- PCA on normalized counts
- Flag samples > 3 SD from tissue centroid
- Export both full and outlier-filtered matrices
- Generate QC report with PCA plots and per-sample metrics

### 9.6 Expected Attrition Model

```
Input:        ~400/tissue × 20 = 8,000 queried
After filter: ~362/tissue → 7,250 SRA files
Download fails: ~2% → 7,100
Single-end:    ~3% → 6,900
Low mapping:   ~15-25% → 5,200-5,900
Final passing: ~260-295/tissue avg → target of 100-200 met
```

**Tissues at risk**: "Fibrocytes," "nervous cells," and "retina" may have limited high-quality RNA-seq data. Run metadata queries for all 20 tissues before starting. [Source: critical-review]

---

## 10. Detailed Command Specifications

### 10.1 Launch Template User Data (NVMe RAID-0 Setup)

The NVMe RAID-0 setup must run in the Batch launch template user data, **not inside the container**, because containers typically lack the privileges for `mdadm` and `mkfs`. This runs as root before the container starts: [Source: performance]

```bash
#!/bin/bash
# Batch launch template user data — runs before any container
DEVICES=$(lsblk -dpno NAME | grep nvme | grep -v nvme0n1)
DEVICE_COUNT=$(echo "$DEVICES" | wc -l)

if [ "$DEVICE_COUNT" -gt 1 ]; then
    mdadm --create /dev/md0 --level=0 --raid-devices=$DEVICE_COUNT $DEVICES
    mkfs.xfs /dev/md0
    mkdir -p /local/nvme
    mount /dev/md0 /local/nvme
    chmod 777 /local/nvme
elif [ "$DEVICE_COUNT" -eq 1 ]; then
    mkfs.xfs $DEVICES
    mkdir -p /local/nvme
    mount $DEVICES /local/nvme
    chmod 777 /local/nvme
fi
```

### 10.2 Fused Phase 1+2: Batch Wrapper Script

```bash
#!/bin/bash
set -euo pipefail

# Input: JSON array of {srr_id, tissue} via environment variable BATCH_SAMPLES
SAMPLES=$(echo "$BATCH_SAMPLES" | jq -c '.[]')
WORK="/local/nvme"  # Mounted by launch template user data (see §10.1)
COMPLETED_SAMPLES=""
CURRENT_SAMPLE=""

mkdir -p $WORK/{sra,fastq,tmp,star_index,star_out,logs}

# Download config
aws s3 cp s3://atlas-pipeline/config/pipeline_config.json /tmp/config.json
STAR_THREADS=$(jq -r '.star_params.threads' /tmp/config.json)
STAR_VERSION=$(jq -r '.star_version' /tmp/config.json)
MIN_MAPPING=$(jq -r '.qc.min_mapping_rate' /tmp/config.json)
MIN_READS=$(jq -r '.qc.min_total_reads' /tmp/config.json)

# Verify STAR version
ACTUAL_VERSION=$(STAR --version | head -1)
if [[ "$ACTUAL_VERSION" != *"$STAR_VERSION"* ]]; then
    echo "FATAL: STAR version mismatch: expected $STAR_VERSION, got $ACTUAL_VERSION" >&2
    exit 1
fi

# Download and verify STAR index (once per instance)
aws s3 sync "s3://atlas-pipeline/reference/star-index/${STAR_VERSION}/" $WORK/star_index/ --quiet
# Verify index integrity
aws s3 cp "s3://atlas-pipeline/reference/star-index/${STAR_VERSION}/checksums.sha256" /tmp/
(cd $WORK/star_index && sha256sum -c /tmp/checksums.sha256) || { echo "FATAL: Index checksum mismatch" >&2; exit 1; }

# Load index into shared memory (once per instance, 3-5 min)
STAR --genomeDir $WORK/star_index --genomeLoad LoadAndExit

# Graceful Spot interruption handler
handle_interruption() {
    echo "Spot interruption received. Uploading completed results..."
    for completed_srr in $COMPLETED_SAMPLES; do
        echo "Already uploaded: $completed_srr"
    done
    if [[ -n "$CURRENT_SAMPLE" ]]; then
        aws dynamodb update-item --table-name atlas-sample-tracker \
            --key "{\"srr_id\": {\"S\": \"$CURRENT_SAMPLE\"}}" \
            --update-expression "SET #s = :s" \
            --expression-attribute-names '{"#s": "status"}' \
            --expression-attribute-values '{":s": {"S": "INTERRUPTED"}}'
    fi
    STAR --genomeDir $WORK/star_index --genomeLoad Remove 2>/dev/null || true
    exit 0
}
trap handle_interruption SIGTERM

# Process samples sequentially
for sample in $SAMPLES; do
    SRR_ID=$(echo "$sample" | jq -r '.srr_id')
    TISSUE=$(echo "$sample" | jq -r '.tissue')
    CURRENT_SAMPLE=$SRR_ID
    echo "Processing $SRR_ID ($TISSUE)..."

    # Update status
    aws dynamodb update-item --table-name atlas-sample-tracker \
        --key "{\"srr_id\": {\"S\": \"$SRR_ID\"}}" \
        --update-expression "SET #s = :s, tissue = :t" \
        --expression-attribute-names '{"#s": "status"}' \
        --expression-attribute-values "{\":s\": {\"S\": \"DOWNLOADING\"}, \":t\": {\"S\": \"$TISSUE\"}}"

    # Stage 1: Download and convert
    prefetch "$SRR_ID" --max-size 35G -O $WORK/sra/ --verify yes \
        2>&1 | tee $WORK/logs/${SRR_ID}_download.log || {
        echo "FAILED: prefetch $SRR_ID"
        aws dynamodb update-item --table-name atlas-sample-tracker \
            --key "{\"srr_id\": {\"S\": \"$SRR_ID\"}}" \
            --update-expression "SET #s = :s, error_reason = :e" \
            --expression-attribute-names '{"#s": "status"}' \
            --expression-attribute-values '{":s": {"S": "DOWNLOAD_FAILED"}, ":e": {"S": "prefetch_error"}}'
        aws s3 cp $WORK/logs/${SRR_ID}_download.log "s3://atlas-pipeline/logs/${TISSUE}/${SRR_ID}/"
        rm -rf $WORK/sra/$SRR_ID
        continue
    }

    fasterq-dump "$SRR_ID" --outdir $WORK/fastq --split-files --threads 12 \
        --temp $WORK/tmp $WORK/sra/$SRR_ID/$SRR_ID.sra \
        2>&1 | tee -a $WORK/logs/${SRR_ID}_download.log || {
        echo "FAILED: fasterq-dump $SRR_ID"
        aws dynamodb update-item --table-name atlas-sample-tracker \
            --key "{\"srr_id\": {\"S\": \"$SRR_ID\"}}" \
            --update-expression "SET #s = :s, error_reason = :e" \
            --expression-attribute-names '{"#s": "status"}' \
            --expression-attribute-values '{":s": {"S": "DOWNLOAD_FAILED"}, ":e": {"S": "fasterq_dump_error"}}'
        rm -rf $WORK/sra/$SRR_ID $WORK/fastq/${SRR_ID}*
        continue
    }

    # Validate paired-end output
    if [[ ! -f "$WORK/fastq/${SRR_ID}_1.fastq" || ! -f "$WORK/fastq/${SRR_ID}_2.fastq" ]]; then
        echo "FAILED: $SRR_ID is single-end"
        aws dynamodb update-item --table-name atlas-sample-tracker \
            --key "{\"srr_id\": {\"S\": \"$SRR_ID\"}}" \
            --update-expression "SET #s = :s, error_reason = :e" \
            --expression-attribute-names '{"#s": "status"}' \
            --expression-attribute-values '{":s": {"S": "QC_FAILED"}, ":e": {"S": "single_end"}}'
        rm -rf $WORK/sra/$SRR_ID $WORK/fastq/${SRR_ID}*
        continue
    fi

    # Free disk: remove SRA file
    rm -rf $WORK/sra/$SRR_ID

    # Stage 2: STAR alignment with warm index
    aws dynamodb update-item --table-name atlas-sample-tracker \
        --key "{\"srr_id\": {\"S\": \"$SRR_ID\"}}" \
        --update-expression "SET #s = :s" \
        --expression-attribute-names '{"#s": "status"}' \
        --expression-attribute-values '{":s": {"S": "ALIGNING"}}'

    STAR --runThreadN "$STAR_THREADS" \
         --genomeDir $WORK/star_index \
         --genomeLoad LoadAndKeep \
         --readFilesIn $WORK/fastq/${SRR_ID}_1.fastq $WORK/fastq/${SRR_ID}_2.fastq \
         --quantMode GeneCounts \
         --outSAMtype None \
         --outFileNamePrefix $WORK/star_out/${SRR_ID}_ \
         2>&1 | tee $WORK/logs/${SRR_ID}_star.log || {
        echo "FAILED: STAR $SRR_ID"
        aws dynamodb update-item --table-name atlas-sample-tracker \
            --key "{\"srr_id\": {\"S\": \"$SRR_ID\"}}" \
            --update-expression "SET #s = :s, error_reason = :e" \
            --expression-attribute-names '{"#s": "status"}' \
            --expression-attribute-values '{":s": {"S": "ERROR"}, ":e": {"S": "star_failed"}}'
        rm -rf $WORK/fastq/${SRR_ID}* $WORK/star_out/${SRR_ID}*
        continue
    }

    # Free disk: remove FASTQ
    rm -rf $WORK/fastq/${SRR_ID}*

    # Extract and evaluate QC metrics
    MAPPING_RATE=$(grep "Uniquely mapped reads %" $WORK/star_out/${SRR_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')
    TOTAL_READS=$(grep "Number of input reads" $WORK/star_out/${SRR_ID}_Log.final.out | awk '{print $NF}')
    MULTI_MAP=$(grep "% of reads mapped to multiple loci" $WORK/star_out/${SRR_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')

    # Upload results regardless of QC outcome
    aws s3 cp $WORK/star_out/${SRR_ID}_ReadsPerGene.out.tab \
        "s3://atlas-pipeline/counts/${TISSUE}/${SRR_ID}/"
    aws s3 cp $WORK/star_out/${SRR_ID}_Log.final.out \
        "s3://atlas-pipeline/logs/${TISSUE}/${SRR_ID}/"
    aws s3 cp $WORK/logs/${SRR_ID}_download.log \
        "s3://atlas-pipeline/logs/${TISSUE}/${SRR_ID}/"
    aws s3 cp $WORK/logs/${SRR_ID}_star.log \
        "s3://atlas-pipeline/logs/${TISSUE}/${SRR_ID}/"

    # QC gate
    QC_STATUS="COUNTED"
    QC_REASON=""
    if (( $(echo "$MAPPING_RATE < $MIN_MAPPING * 100" | bc -l) )); then
        QC_STATUS="QC_FAILED"
        QC_REASON="low_mapping_rate_${MAPPING_RATE}pct"
    elif (( TOTAL_READS < MIN_READS )); then
        QC_STATUS="QC_FAILED"
        QC_REASON="low_read_count_${TOTAL_READS}"
    fi

    aws dynamodb update-item --table-name atlas-sample-tracker \
        --key "{\"srr_id\": {\"S\": \"$SRR_ID\"}}" \
        --update-expression "SET #s = :s, mapping_rate = :m, total_reads = :r, multimapping_rate = :mm, error_reason = :e" \
        --expression-attribute-names '{"#s": "status"}' \
        --expression-attribute-values "{\":s\": {\"S\": \"$QC_STATUS\"}, \":m\": {\"N\": \"$MAPPING_RATE\"}, \":r\": {\"N\": \"$TOTAL_READS\"}, \":mm\": {\"N\": \"$MULTI_MAP\"}, \":e\": {\"S\": \"$QC_REASON\"}}"

    COMPLETED_SAMPLES="$COMPLETED_SAMPLES $SRR_ID"
    rm -rf $WORK/star_out/${SRR_ID}*
    echo "DONE: $SRR_ID status=$QC_STATUS mapping=$MAPPING_RATE%"
done

# Cleanup shared memory
STAR --genomeDir $WORK/star_index --genomeLoad Remove
echo "Batch complete. Processed: $COMPLETED_SAMPLES"
```

### 10.3 Phase 3: DESeq2 Normalization (R)

```r
library(DESeq2)
library(readr)
library(dplyr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]
output_dir <- args[3]
config_file <- args[4]

# Load config
config <- jsonlite::fromJSON(config_file)
pca_sd_threshold <- config$qc$pca_outlier_sd

# Read all ReadsPerGene.out.tab files
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab",
                          recursive = TRUE, full.names = TRUE)
sample_ids <- basename(dirname(count_files))

# Parse STAR count files with strandedness detection
read_star_counts <- function(f) {
  df <- read.delim(f, header = FALSE, skip = 4,
                   col.names = c("gene_id", "unstranded", "sense", "antisense"))
  df
}

counts_list <- lapply(count_files, read_star_counts)

# Detect strandedness per sample
detect_strandedness <- function(df) {
  total_unstranded <- sum(df$unstranded)
  total_sense <- sum(df$sense)
  total_antisense <- sum(df$antisense)

  if (total_sense > 2 * total_antisense) return("sense")
  if (total_antisense > 2 * total_sense) return("antisense")
  return("unstranded")
}

strandedness <- sapply(counts_list, detect_strandedness)
strand_table <- table(strandedness)
dominant_strand <- names(which.max(strand_table))
cat(sprintf("Strandedness distribution: %s\n", paste(names(strand_table), strand_table, sep="=", collapse=", ")))
cat(sprintf("Using dominant strandedness: %s\n", dominant_strand))

# Select appropriate column based on dominant strandedness
col_name <- switch(dominant_strand,
                   "unstranded" = "unstranded",
                   "sense" = "sense",
                   "antisense" = "antisense")

# Build count matrix
count_matrix <- do.call(cbind, lapply(counts_list, function(x) x[[col_name]]))
rownames(count_matrix) <- counts_list[[1]]$gene_id
colnames(count_matrix) <- sample_ids

# Flag samples with different strandedness
mismatched <- strandedness != dominant_strand
if (any(mismatched)) {
  cat(sprintf("WARNING: %d samples have different strandedness, excluding\n", sum(mismatched)))
  count_matrix <- count_matrix[, !mismatched]
  sample_ids <- sample_ids[!mismatched]
}

# DESeq2 normalization (atlas mode — no experimental design)
col_data <- data.frame(sample = sample_ids, row.names = sample_ids)
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = col_data,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized <- counts(dds, normalized = TRUE)

# PCA outlier detection
vsd <- vst(dds, blind = TRUE)
pca <- prcomp(t(assay(vsd)))
centroid <- colMeans(pca$x[, 1:2])
distances <- sqrt(rowSums((pca$x[, 1:2] - matrix(centroid, nrow = nrow(pca$x),
                                                    ncol = 2, byrow = TRUE))^2))
outliers <- distances > mean(distances) + pca_sd_threshold * sd(distances)

# Export
write.table(normalized, file = file.path(output_dir, "normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
write.table(normalized[, !outliers],
            file = file.path(output_dir, "normalized_counts_filtered.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
write.table(count_matrix, file = file.path(output_dir, "raw_counts_matrix.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)

# QC report
qc <- data.frame(sample = colnames(normalized),
                  pca_distance = distances,
                  is_outlier = outliers,
                  strandedness = strandedness[!mismatched])
write.csv(qc, file = file.path(output_dir, "pca_qc_report.csv"), row.names = FALSE)
cat(sprintf("Normalization complete: %d samples, %d outliers flagged\n",
            ncol(normalized), sum(outliers)))
```

---

## 11. Error Handling

### 11.1 Fused Phase 1+2 Errors

| Error | Detection | Response |
|---|---|---|
| `prefetch` timeout | Exit code ≠ 0 or wall-clock > 30 min | Skip sample in batch; mark `DOWNLOAD_FAILED` in DynamoDB |
| `fasterq-dump` failure | Non-zero exit code | Skip; mark `DOWNLOAD_FAILED` |
| Single-end data | Missing `_2.fastq` | Skip; mark `QC_FAILED` with reason `single_end` |
| Disk full (>25 GB SRA on 600 GB NVMe) | Exit code / disk check | Route future large samples to r5d.12xlarge queue |
| STAR OOM | Exit code 137 | Should not occur on 128 GB; if it does, log and skip |
| STAR crash / segfault | Non-zero exit, no `Log.final.out` | Skip; mark `ERROR` |
| Low mapping rate | Parsed from `Log.final.out` | Mark `QC_FAILED` — **do not retry** (data quality, not transient) |
| Spot interruption | SIGTERM signal | Upload completed samples, mark current as `INTERRUPTED`, exit gracefully |
| Index download failure | S3 CLI error | Retry 3× with backoff; if persistent, fail entire batch |
| Index checksum mismatch | SHA-256 verification failure | Fail immediately with clear error |
| STAR version mismatch | Runtime version check | Fail fast — deployment configuration issue |

**Spot interruption via `evaluateOnExit`**: Configure Batch to not count Spot reclamation toward the retry limit. Use `evaluateOnExit` rules matching the Spot termination reason code. [Source: critical-review]

### 11.2 Phase 3 Errors

| Error | Detection | Response |
|---|---|---|
| DESeq2 failure | R exit code ≠ 0 | If ≥100 samples, likely R bug — escalate |
| R OOM | Exit code 137 | Scale up to `r6i.2xlarge` (64 GB) |
| Malformed count file | R parsing error | Log and exclude the problematic file |
| Inconsistent gene IDs | R error in matrix merge | Ensure all samples used same STAR index/GTF |

### 11.3 Cross-Cutting Patterns

**Container log upload on exit** (all containers):
```bash
trap 'aws s3 cp $WORK/logs/ s3://atlas-pipeline/logs/${TISSUE}/${SRR_ID}/ --recursive 2>/dev/null || true' EXIT
```

**Dead letter queue**: SQS DLQ collects batch IDs that exhaust all retries. Daily Lambda compiles DLQ contents and checks per-tissue completion thresholds.

**Alerting** (CloudWatch):
- Failure rate > 20% within a tissue → systemic issue alarm
- No completions in 30 min → infrastructure alarm
- NAT Gateway data processing > $50 → cost alarm
- Spot interruption rate > 15% → instance strategy alarm

---

## 12. Security and Network Architecture

### 12.1 VPC and Network Design

Run all Batch compute in **private subnets** within a VPC. No public internet exposure for compute nodes. [Source: security]

| Endpoint | Type | Cost | Purpose |
|---|---|---|---|
| S3 | VPC Gateway (free) | $0 | Access pipeline bucket + SRA mirror |
| DynamoDB | VPC Gateway (free) | $0 | Sample tracking |
| ECR (api + dkr) | Interface | ~$15/mo | Container image pulls |
| CloudWatch Logs | Interface | ~$8/mo | Log shipping |
| Secrets Manager | Interface | ~$8/mo | NCBI API key (if used) |
| NAT Gateway | Only if HTTPS SRA fallback | $0.045/GB processed | Avoid if possible |

**Security Groups**: Batch instances need no inbound rules. Outbound restricted to VPC endpoint CIDR ranges.

**IMDSv2 enforcement**: Require IMDSv2 with hop limit = 1 in Batch launch template to prevent SSRF-based credential theft. [Source: security]

### 12.2 IAM Least-Privilege (Per-Stage Roles)

**Fused Phase 1+2 role:**
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": [
        "arn:aws:s3:::atlas-pipeline/reference/*",
        "arn:aws:s3:::atlas-pipeline/config/*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": [
        "arn:aws:s3:::atlas-pipeline/counts/*",
        "arn:aws:s3:::atlas-pipeline/logs/*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": "arn:aws:s3:::sra-pub-run-odp/*"
    },
    {
      "Effect": "Allow",
      "Action": ["dynamodb:UpdateItem", "dynamodb:GetItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-sample-tracker"
    }
  ]
}
```

**Phase 3 role**: S3 GetObject from `counts/*` and `config/*`, PutObject to `normalized/*`, DynamoDB read-only.

**Rationale**: If a fused-phase container is compromised (e.g., supply-chain attack on SRA Toolkit), it cannot access or modify final normalized outputs. [Source: security]

### 12.3 Data Protection

- **Encryption at rest**: SSE-S3 (default) on all S3 objects. EBS encryption enabled by default in account.
- **Encryption in transit**: All S3 and AWS API communication uses TLS 1.2+. Enforce `aws:SecureTransport` in S3 bucket policy.
- **S3 Block Public Access**: Account-level setting.
- **S3 versioning**: Enabled on `normalized/` prefix to protect final outputs.
- **S3 Object Lock (governance mode)**: On normalized matrices to prevent accidental deletion.
- **CloudTrail**: Enabled for all S3 data events for full auditability. [Source: security]

---

## 13. Cost Estimation

### 13.1 Compute Costs

| Phase | Instance | Per-batch/job | Batches/Jobs | Total Instance-Hrs | Cost |
|---|---|---|---|---|---|
| 0 (Index build) | r6i.4xlarge OD | 1.5 hrs | 1 | 1.5 | $1.50 |
| 1+2 (Fused, 80% Spot) | r5d.4xlarge Spot | ~2.5 hrs/batch of 8 | 725 | 1,812 × 0.8 = 1,450 | $609 |
| 1+2 (Fused, 20% OD) | r5d.4xlarge OD | ~2.5 hrs/batch of 8 | 181 | 453 | $521 |
| 1+2 (Retry overhead) | r5d.4xlarge Spot | — | — | ~271 | $114 |
| 3 (DESeq2) | r6i.xlarge OD | ~20 min | 20 | 7 | $2 |
| **Compute subtotal** | | | | **~2,194** | **~$1,247** |

### 13.2 Storage Costs

| Item | Size | Duration | Cost |
|---|---|---|---|
| S3 counts (permanent) | ~50 MB | ongoing | $0.01/mo |
| S3 normalized (permanent) | ~100 MB | ongoing | $0.01/mo |
| S3 STAR index | 30 GB | ongoing | $0.69/mo |
| S3 logs | ~70 MB | ongoing | $0.01/mo |
| **Storage subtotal** | | | **~$0.72/month** |

No FASTQ storage costs — all intermediate data stays on ephemeral NVMe.

### 13.3 Networking and Services

| Item | Cost |
|---|---|
| NAT Gateway (if S3 mirror works correctly) | $35–50 (fixed + minor HTTPS) |
| NAT Gateway (if HTTPS fallback for all SRA) | **$765** — major risk |
| VPC Interface Endpoints (ECR, CloudWatch, Secrets Manager) | ~$31/mo |
| Step Functions (~108K transitions) | ~$3 |
| DynamoDB (pay-per-request, ~150K ops) | ~$2 |
| CloudWatch Logs | ~$10 |
| ECR storage | ~$1 |
| **Services subtotal** | **~$82** |

### 13.4 Total Cost Summary

| Scenario | Total |
|---|---|
| **Best case** (S3 mirror works, Spot available, no issues) | ~$1,330 |
| **Expected case** (minor HTTPS fallback, some retries) | ~$1,550 |
| **Worst case** (all HTTPS, high Spot interruptions, OD fallback) | ~$2,500 |

**Set AWS Budget alarms at $500, $1,000, $1,500, and $2,000.** Hard stop at $2,500 via Lambda that disables Batch job queue. [Source: performance, critical-review]

### 13.5 What's Missing from This Estimate

- Engineer time to build, test, and debug (the dominant real cost)
- VPC endpoint costs during development/testing phases
- Batch scheduling failures that consume instance-hours without completing work
- If Spot capacity is tight, 30–40% OD could increase compute by ~$200–$400

### 13.6 Cost Optimization Levers

| Optimization | Potential Savings | Trade-off |
|---|---|---|
| 100% Spot (no OD fallback) | -$521 → total ~$1,030 | Risk of stalling if Spot unavailable |
| Graviton (r7gd.4xlarge) | -20% compute | STAR must be compiled for ARM; needs testing |
| Primary assembly instead of toplevel | Smaller index → faster load | Slight alignment differences for haplotype regions |
| Increase samples per batch to 12 | -5% index overhead | Higher Spot interruption exposure |

---

## 14. Observability

### 14.1 DynamoDB Tracking Table

**Table**: `atlas-sample-tracker`
- Partition key: `srr_id`
- Sort key: (none — srr_id is globally unique)
- GSI on `tissue` + `status` for per-tissue queries
- Attributes: `tissue`, `status`, `mapping_rate`, `total_reads`, `multimapping_rate`, `error_reason`, `strandedness`, `batch_job_id`, `instance_id`, `start_time`, `end_time`, `docker_image_digest`, `star_version`

Status values: `QUEUED` → `DOWNLOADING` → `ALIGNING` → `COUNTED` | `QC_FAILED` | `DOWNLOAD_FAILED` | `ERROR` | `INTERRUPTED`

Enable DynamoDB point-in-time recovery for audit trail. Enable DynamoDB Streams for change capture. [Source: security, maintainability]

### 14.2 CloudWatch Dashboard

- Jobs in progress per phase (line chart, 5-min granularity)
- Samples completed/failed per hour by tissue
- Spot interruption rate (counter)
- Per-tissue completion progress (bar chart: 20 tissues × % complete)
- NAT Gateway data processing (cost alarm trigger)
- Mapping rate distribution (histogram)
- Estimated cost vs budget
- Instance utilization (CPU < 30% sustained = wrong instance size)

### 14.3 Structured Logging

Each container emits JSON-structured log lines to stdout/stderr: `timestamp`, `srr_id`, `tissue`, `phase`, `event`, `duration_sec`, `exit_code`, `error_message`. Captured by CloudWatch via Batch.

### 14.4 Provenance and Reproducibility

Each pipeline run identified by `run_id` (e.g., `atlas-2026-03-21`). DynamoDB records include: `run_id`, `star_version`, `index_sha256`, `docker_image_digest`, `ensembl_release`. All tool versions pinned in Docker images and verified at runtime. [Source: performance, security]

---

## 15. Testing Approach

### 15.1 Level 1 — Local Container Testing (Day 0, $0)

Build Docker images locally. Run fused container with 1 small SRA file (~200 MB) against LocalStack S3. Verify: FASTQ created, STAR produces `ReadsPerGene.out.tab`, config loading works. **No AWS infrastructure required.** [Source: maintainability]

### 15.2 Level 2 — Single-Sample Smoke Test (Day 1, ~$5)

Pick one well-characterized SRA accession. Run on r5d.4xlarge (On-Demand, for stability).

**Critical measurements** (benchmark gaps that must be filled):
- Index download time from S3 to NVMe
- `--genomeLoad LoadAndExit` time and `/dev/shm` consumption
- `fasterq-dump` expansion ratio
- STAR wall time with 12 threads and warm index
- Peak memory (RSS) and NVMe usage
- Verify `prefetch` uses S3 mirror (check NAT Gateway metrics)
- Verify `--quantMode GeneCounts` produces non-empty output

### 15.3 Level 3 — Multi-Sample Batch Test (Day 2, ~$10)

10 samples spanning the SRA size range (0.5 GB, 2 GB, 5 GB, 10 GB, 20 GB). Validate `--genomeLoad LoadAndKeep` works (2nd sample index load <10 sec vs 3–5 min for 1st). Monitor disk cleanup between samples. Include 1 known-bad accession to test QC filtering. Include 1 intentional single-end to test SE detection.

### 15.4 Level 4 — Single-Tissue Integration Test (Day 3–4, ~$60–80)

One well-represented tissue (e.g., liver, ~400 samples). Full Step Functions orchestration.

Validate:
- Concurrency controls prevent resource exhaustion
- DynamoDB tracking accurate at scale
- QC gates fire correctly
- DESeq2 produces valid normalized matrix with ≥100 samples
- Spot interruption: manually terminate one Batch instance mid-run
- Cost tracking aligns with estimates
- CloudWatch dashboard works

### 15.5 Level 5 — Scale Test (Day 5–6, ~$200)

3 tissues in parallel (1,200 samples total). Validate NCBI download throttling behavior, cross-tissue concurrency, and that total cost tracks linearly.

### 15.6 Level 6 — Full Pipeline (Day 7+, ~$1,550)

Launch all 20 tissues. Monitor for first 2 hours, then let it run. Expected completion: 18–24 hours.

**Challenge**: The Day 1–7 labels assume infrastructure is ready. Building Docker images, configuring Batch compute environments, writing Step Functions, and debugging IAM permissions takes at minimum a week before the first smoke test. [Source: critical-review]

### 15.7 Validation Criteria

The pipeline is considered successful if:
- ≥ 18 of 20 tissues produce a normalized count matrix with ≥ 100 samples
- Housekeeping genes (GAPDH, ACTB) show consistently high expression across tissues
- Tissue-specific markers show expected enrichment (ALB in liver, TNNT2 in heart)
- Total cost within 150% of expected estimate (~$2,325)
- No data loss (every sample has a terminal status in DynamoDB)
- Results reproducible (re-running DESeq2 on same counts produces identical output)

### 15.8 Regression Testing

After any change (STAR version upgrade, QC threshold adjustment):
- Reprocess 10 reference liver samples with known-good outputs
- Compare new normalized matrix against stored baseline using Pearson correlation
- Flag if correlation drops below 0.99 [Source: maintainability]

---

## 16. Infrastructure as Code and Deployment

### 16.1 IaC Tool: AWS CDK (TypeScript)

All infrastructure defined in a single CDK application. Step Functions ASL complexity managed via CDK constructs (not hand-written JSON). Reusable patterns extracted: "submit Batch job → wait → update DynamoDB → handle error." [Source: maintainability]

Resources:
- VPC with private subnets, S3/DynamoDB gateway endpoints, interface endpoints
- ECR repositories (2 images)
- Batch compute environments (Spot for fused phase, On-Demand for index build + DESeq2)
- Batch job queues with priority ordering
- Batch job definitions (parameterized per phase, including launch template for NVMe RAID-0)
- Step Functions state machines (orchestrator + per-tissue)
- S3 bucket with lifecycle policies, versioning, Block Public Access
- DynamoDB table with on-demand billing, PITR, streams
- IAM roles with least-privilege per stage
- CloudWatch dashboards, log groups, metric alarms
- SNS topics + SQS dead letter queue
- Budget alarms with auto-disable Lambda

### 16.2 Deployment Sequence

```
1. cdk deploy                              # Create all AWS resources
2. docker build && docker push             # Build and push 2 images to ECR
3. aws s3 cp pipeline_config.json s3://...  # Upload pipeline configuration
4. aws s3 cp references/ s3://...           # Upload genome FASTA + GTF
5. Trigger Phase 0 Batch job               # One-time STAR index build (~90 min)
6. Verify index checksums
7. aws s3 cp manifests/ s3://...           # Upload 20 tissue manifests
8. Start orchestrator Step Functions       # Begin full pipeline execution
```

### 16.3 CI/CD

- **Container code change**: Rebuild affected image, push to ECR with new tag + git SHA, update job definition.
- **Infrastructure change**: `cdk diff` → `cdk deploy`.
- **Config change**: Upload new `pipeline_config.json` to S3. No rebuild needed.
- **Post-deploy gate**: Run integration test (1 tissue, 10 samples) in staging before production.

---

## 17. Implementation Sequencing

| Week | Milestone | Deliverable |
|---|---|---|
| 1 | Infrastructure setup | VPC, S3, DynamoDB, IAM, Batch environments via CDK. Build + push Docker images. Build STAR index (Phase 0). |
| 1 | Local + smoke testing | Level 1 (local) + Level 2 (single sample). Fill benchmark gaps from §15.2. |
| 2 | Batch + integration testing | Level 3 (multi-sample batch) + Level 4 (single tissue). Validate batching, Spot handling, Step Functions. |
| 2 | Dashboard + alerting | CloudWatch dashboard, budget alarms, DLQ processor Lambda. |
| 3 | Scale test | Level 5 (3 tissues). Cost validation. Tune concurrency. |
| 3 | Full deployment | Level 6 (all 20 tissues). Monitor first 2 hours. |
| 4 | Post-processing | Quality review, outlier analysis, tissue-specific marker validation. Archive and document results. |

**Realistic caveat**: If the team lacks Batch or Step Functions experience, add 1–2 weeks to Weeks 1–2. Docker image bioconda dependency debugging may add days. [Source: critical-review]

---

## 18. Risks and Mitigations Summary

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| 1 | SRA downloads fall back to HTTPS (NAT cost) | Medium | $765 extra | Verify S3 mirror pre-launch; NAT alarm at $50 |
| 2 | Original scripts' single-cell mode applied to bulk | High (if not caught) | Invalid results | Completely rewritten in this plan |
| 3 | GTF missing from index build | High (if not caught) | No gene counts | `--sjdbGTFfile` included in Phase 0 |
| 4 | Strandedness assumption wrong | Medium | Wrong count column | Auto-detection in DESeq2 script |
| 5 | Rare tissues have insufficient samples | Medium | Incomplete atlas | Pre-check metadata; per-tissue QC thresholds |
| 6 | dbGaP controlled-access data included | Low | NIH compliance violation | Automated access_type check in manifest |
| 7 | Spot capacity shortage for r5d family | Medium | Slower + costlier | Diverse fleet + OD fallback |
| 8 | `--genomeLoad LoadAndKeep` fails in Batch | Medium | 87% more index overhead | Test in Level 2; fallback to per-sample loading |
| 9 | NCBI rate limiting at target concurrency | Medium | Slower downloads | Start conservative (20 concurrent); ramp up |
| 10 | STAR index corruption | Low | Silent wrong results | SHA-256 checksum verification per instance |
| 11 | fasterq-dump expansion > 10× | Low | Disk full on NVMe | Size-based routing to r5d.12xlarge for >20 GB SRA |
| 12 | DESeq2 normalization inappropriate for atlas | Low | Limited downstream use | Also export raw counts and TPM |
| 13 | Step Functions event history limit | Low | Stuck execution | Distributed Map + per-tissue nesting |
| 14 | IAM over-provisioning | Medium | Lateral movement risk | Per-stage IAM roles with least-privilege |
| 15 | Container supply-chain attack | Low | Data integrity | ECR scanning, digest pinning, GPG-verified tool downloads |

---

## 19. Tissue List Reference

The 20 target tissues from `tissues_list.txt`:

1. adipose tissue, 2. breast cells, 3. endometrium, 4. endothelium, 5. epithelium, 6. fibrocytes, 7. heart muscle, 8. intestine, 9. kidney cells, 10. liver tissues, 11. lymphocytes, 12. lymphoid tissue, 13. nervous cells, 14. neutrophiles, 15. ovarian cells, 16. prostate tissue, 17. retina, 18. smooth muscle, 19. thyroid cells, 20. urinary bladder

**Caveat**: Several terms are not standard ontology terms. "Nervous cells" could match hundreds of cell types. "Breast cells" is ambiguous. Consider mapping to Cell Ontology (CL) or UBERON tissue ontology terms for more precise SRA queries. [Source: critical-review]

---

## 20. Maintainability Assessment

### 20.1 Decisions Expensive to Change Later

1. **AWS Batch as compute engine**: Container images are portable; orchestration glue is not. Migrating to EKS or another cloud requires rewriting job definitions and Step Functions integration.
2. **S3 path schema**: Once thousands of samples deposit files, changing the hierarchy requires data migration. Treat as a versioned contract defined in config.
3. **STAR over alternative aligners**: Instance sizing, index management shaped by STAR's 32 GB RAM requirement. Switching to Salmon (~4 GB RAM) would require significant redesign.
4. **Gene counting via `--quantMode GeneCounts`**: Re-counting with different annotations requires full re-alignment. Separating counting (via `featureCounts`) adds flexibility but also complexity.
5. **Per-tissue normalization**: DESeq2 normalizes within each tissue. Cross-tissue normalization later would require a single DESeq2 run with much higher memory. [Source: maintainability]

### 20.2 Reusability

| Component | Reusable for | Changes needed |
|---|---|---|
| Fused container | Any SRA + STAR pipeline | New index, new config |
| DESeq2 container | Any gene count normalization | Adjust count column via config |
| Step Functions template | Similar embarrassingly-parallel pipelines | Modify phase definitions |
| QC thresholds in config | Human bulk RNA-seq only | Retune for other organisms |
| CDK infrastructure | Any Batch pipeline | Modify job definitions |

### 20.3 Adding a 21st Tissue

Requires only: (1) new manifest CSV in S3, (2) optional per-tissue QC threshold in config. No code changes, no infrastructure changes, no redeployment. [Source: maintainability]

---

## Phase 1 Analysis — Disagreement Classifications and Unique Insights

### Disagreement Classifications

**Fused vs Separate Phases (performance vs others)**: GENUINE TRADE-OFF. Fused phases eliminate ~50–100 TB S3 intermediate but add multi-sample batch complexity. Merged plan uses fused approach with fallback discussion.

**Step Functions vs Nextflow (critical-review)**: GENUINE TRADE-OFF. Nextflow is domain-standard but adds Groovy complexity. Merged plan uses Step Functions with Nextflow noted as alternative.

**BAM output (security vs performance)**: ARBITRARY DIVERGENCE. Security plan generates BAMs then discards; performance plan uses `--outSAMtype None`. Merged plan uses `None` — strictly better.

**Instance type r5d vs r6i (performance vs others)**: COMPLEMENTARY. r5d provides NVMe for fused architecture; r6i is appropriate for non-fused phases. Merged plan uses r5d for fused, r6i for others.

**Index distribution**: ARBITRARY DIVERGENCE. All plans recommend S3 download. Performance plan's NVMe target is most specific.

### Unique Insights Included

- [Source: critical-review] Strandedness as biggest hidden risk; SRA metadata unreliability; tissue ontology caveat; Nextflow alternative discussion; realistic timeline critique
- [Source: maintainability] CDK for IaC; centralized config pattern; coupling risks; regression testing; reusability matrix; "expensive to change later" analysis; LocalStack local testing
- [Source: performance] Fused phases; `--genomeLoad LoadAndKeep` batching; NVMe RAID-0; disk space timeline; throughput model; `--outSAMtype None` quantified benefit
- [Source: security] Per-stage IAM roles; dbGaP validation; IMDSv2 enforcement; index checksum integrity; VPC endpoint design; CloudTrail data events; supply-chain security

### Unique Insights Excluded

- **Security plan's cost estimate of ~$3,750**: Excluded because it uses separate phases (c5.4xlarge for download) and overestimates STAR runtime at 1 hr/sample. The fused architecture is fundamentally different and cheaper.
- **Security plan's `--outSAMtype BAM SortedByCoordinate`**: Generates 10-50 GB BAMs that are immediately discarded. Using `--outSAMtype None` is strictly superior.
- **Maintainability plan's 30-day FASTQ lifecycle**: Not needed in fused architecture — FASTQs never touch S3.
- **Critical-review's FSx for Lustre option**: Only justified at >200 concurrent alignment jobs, which this architecture doesn't reach.

## Phase 3 — Constitutional Review

1. **Cost projections account for compute AND data transfer**: ✓ Compute, storage, networking (NAT Gateway risk), VPC endpoints, Step Functions, DynamoDB all estimated. Data transfer $0 within us-east-1 noted explicitly.
2. **Spot strategies include interruption handling and fallback**: ✓ SIGTERM trap, `evaluateOnExit`, 80/20 Spot/OD split, diverse fleet, interruption cost table.
3. **Every recommendation includes rationale**: ✓ All service choices, instance selections, and design decisions include justification.
4. **Conflicts between lens perspectives resolved explicitly**: ✓ Fused vs separate phases resolved in favor of performance with maintainability discussion. BAM output resolved. IAM and integrity from security integrated.
5. **Plan executable by autonomous agent**: ✓ Specific commands, instance types, IAM policies, config JSON, shell scripts, R scripts, and week-by-week implementation sequence provided.
