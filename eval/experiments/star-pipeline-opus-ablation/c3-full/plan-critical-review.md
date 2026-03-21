# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas — Critical Review Edition

This plan details how to process ~7,250 RNA-seq samples from NCBI SRA across 20 human tissue types into a uniformly normalized Transcriptomics Atlas on AWS. It takes a devil's advocate stance throughout: every design choice is challenged, hidden risks are surfaced, and the weakest arguments are called out explicitly.

---

## 1. Architecture Overview

### 1.1 Proposed Architecture

The pipeline has four phases: (0) one-time STAR genome index build, (1) SRA download and FASTQ conversion, (2) STAR alignment with gene counting, (3) DESeq2 normalization per tissue. The architecture uses AWS Batch for compute, S3 for storage, and AWS Step Functions for orchestration.

```
┌─────────────────────────────────────────────────────────────┐
│                 AWS Step Functions (us-east-1)               │
│  Orchestrator SM ──▶ 20 × Per-Tissue SM (max 5 concurrent) │
└─────┬──────────────────┬──────────────────┬─────────────────┘
      │                  │                  │
      ▼                  ▼                  ▼
┌──────────┐     ┌──────────────┐    ┌──────────────┐
│ Phase 1  │     │ Phase 2      │    │ Phase 3      │
│ Download │────▶│ STAR Align   │───▶│ DESeq2       │
│ & Convert│     │ & GeneCounts │    │ Normalize    │
│ (Batch)  │     │ (Batch)      │    │ (Batch)      │
└──────────┘     └──────────────┘    └──────────────┘
      │                  │                  │
      ▼                  ▼                  ▼
┌─────────────────────────────────────────────────────────────┐
│                     Amazon S3 (us-east-1)                    │
│   fastq/ → counts/ → normalized/   reference/   logs/       │
└─────────────────────────────────────────────────────────────┘
```

### 1.2 Service Choices — and Why They Might Be Wrong

| Service | Role | Justification | Devil's Advocate Challenge |
|---|---|---|---|
| **AWS Batch** | Compute orchestration | Native Spot, scales to zero, maps from SLURM naturally, no Lambda 15-min/10GB limits | Batch queue scheduling delays (1–5 min per job) add up across 7,250 samples. Nextflow on EC2 or Cromwell on Google Batch are domain-standard and have RNA-seq-specific optimizations. Why not use them? |
| **Step Functions** | Workflow coordination | Built-in retry, Map state fan-out, visual debugging | Step Functions Express workflows cap at 5 min; Standard workflows cap at 1 year but cost $0.025/1000 state transitions. With 7,250 samples × ~8 states each ≈ 58,000 transitions × 3 retries worst-case ≈ $4.35 — cheap, but debugging a 7,250-branch Map state is painful. Consider: Nextflow or Snakemake natively handle bioinformatics DAGs better. |
| **S3** | All intermediate and final storage | Co-located with SRA data, durable, zero cross-AZ cost | Correct choice. No real alternative within AWS for this use case. |
| **DynamoDB** | Per-sample tracking | Serverless, queryable | Arguably overkill — a CSV or SQLite file in S3 updated by a Lambda would suffice for 7,250 rows. Counter-argument: concurrent writes from parallel workers make DynamoDB safer. |
| **ECR** | Container registry | Native Batch integration | No challenge — obvious choice. |

**Key alternative not explored: Nextflow + AWS Batch.** Nextflow is the de facto standard for genomics pipelines on AWS (via the nf-core framework). It natively handles: resumability (no re-downloading on failure), per-process resource requirements, S3 staging, and STAR-specific community modules. The Step Functions approach reinvents much of what Nextflow provides out of the box. **Counter-argument**: Nextflow introduces its own complexity (Groovy DSL, tower.nf dependency for monitoring), and the team may not have Nextflow expertise. But this is a strong alternative that should be evaluated.

**All resources in us-east-1** to co-locate with NCBI SRA data on AWS Open Data (`s3://sra-pub-run-odp`), eliminating cross-region transfer costs. This is non-negotiable.

---

## 2. Critical Assumption Audit

Before proceeding, here are assumptions baked into this plan that could individually derail the project:

### Assumption 1: SRA data is available from the S3 Open Data mirror
**Risk level: HIGH.** The plan assumes `prefetch` will pull from `s3://sra-pub-run-odp` (free, fast). However, not all SRA accessions are immediately available in this bucket — there's a 1–2 day lag, and some older accessions may not be present. If `prefetch` falls back to HTTPS from NCBI servers, you'll route 17 TB through a NAT Gateway at $0.045/GB = **$765** in data processing fees alone. This cost is invisible until the bill arrives.
**Mitigation**: Before starting, verify that every target accession exists in the S3 mirror. Use `aws s3 ls s3://sra-pub-run-odp/sra/{SRR_ID}/{SRR_ID} --no-sign-request` for each accession. For missing ones, use `prefetch --type sralite` or accept the HTTPS/NAT cost for a subset.

### Assumption 2: 180 GB RAM is actually needed for STAR
**Risk level: MEDIUM.** The original SLURM script requests 180 GB. STAR's GRCh38 index is ~30 GB in shared memory; actual alignment uses ~35–40 GB total. The 180 GB request was likely cargo-culted or set for single-cell mode (`--soloType CB_UMI_Simple`) which is far more memory-hungry. For bulk RNA-seq with `--quantMode GeneCounts --outSAMtype None`, 64 GB is likely sufficient, and 128 GB provides 3× headroom. Using `r6i.4xlarge` (128 GB) instead of `r6i.8xlarge` (256 GB) saves ~50% on alignment compute.
**Mitigation**: Test with 10 samples on 64 GB and 128 GB instances. Monitor actual RSS. Set 128 GB as default with automatic escalation to 256 GB on OOM (exit code 137).

### Assumption 3: The original SLURM scripts represent correct tool invocations
**Risk level: HIGH.** The existing `star.slurm` uses `--soloType CB_UMI_Simple`, which is **single-cell RNA-seq mode**. This atlas is bulk RNA-seq. The entire STAR parameter set must be rewritten:
- Remove: `--soloType`, `--soloCBwhitelist`, `--outSAMattributes CR UR CY UY CB UB`
- Add: `--quantMode GeneCounts`, `--readFilesCommand zcat` (for compressed input), `--outSAMtype None` (skip BAM output)
- The `sra.slurm` uses deprecated `fastq-dump` instead of `fasterq-dump`
- The DESeq2 script uses Salmon/tximport, not STAR gene counts — the input format is completely different

**This means no existing script can be used as-is.** Every stage must be reimplemented.

### Assumption 4: ~50% attrition from QC is accurate
**Risk level: MEDIUM.** The plan samples 400 per tissue expecting 100–200 to pass. If attrition is 70% (not uncommon with SRA metadata quality), some tissues may fall below the 100-sample minimum. Tissues like "retina," "urinary bladder," or "fibrocytes" may have limited high-quality RNA-seq data in SRA to begin with.
**Mitigation**: Run metadata queries for all 20 tissues first. If any tissue has <500 candidate accessions, flag it early. Consider relaxing QC thresholds per-tissue or merging related tissue types.

### Assumption 5: DESeq2 normalization is appropriate for atlas construction
**Risk level: LOW-MEDIUM.** DESeq2's size factor estimation assumes most genes are not differentially expressed — true within a tissue type. But DESeq2 was designed for differential expression, not atlas construction. Alternatives like TPM (Transcripts Per Million) or TMM (edgeR) are commonly used for cross-sample comparisons. The choice of DESeq2 normalization may limit downstream use cases.
**Mitigation**: Also output raw counts and TPM values alongside DESeq2-normalized values. Let downstream users choose.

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
├── Map (per-sample fan-out, maxConcurrency: 100)
│   ├── Submit Phase 1 Batch job (download & convert)
│   ├── Pre-alignment QC gate (Lambda, ~100 ms)
│   │   ├── PASS → Submit Phase 2 Batch job (alignment)
│   │   │         └── Post-alignment QC gate (Lambda)
│   │   │             ├── PASS → Update DynamoDB: ALIGNED
│   │   │             └── FAIL → Update DynamoDB: QC_FAILED
│   │   └── FAIL → Update DynamoDB: DOWNLOAD_FAILED
│   └── Catch → Update DynamoDB: ERROR, continue
├── Tissue readiness gate: ≥100 ALIGNED? (Lambda)
│   ├── YES → Submit Phase 3 Batch job (DESeq2)
│   └── NO → SNS alert, mark INSUFFICIENT
└── End
```

### 3.2 Why This Could Fail

**Step Functions Map state limits**: A Map state can have up to 40,000 iterations, and each standard-mode execution can have up to 25,000 events in its execution history. With 400 samples per tissue × ~10 states per sample = 4,000 events per tissue — this fits, but barely. If retries add events, you could hit the 25,000-event limit on problem tissues. **Mitigation**: Use Distributed Map (Step Functions Distributed Map), which offloads to child executions and avoids the event history limit.

**Batch scheduling latency**: AWS Batch can take 1–5 minutes to schedule a job after submission, especially when scaling from zero or requesting Spot instances. With 7,250 samples, if each experiences even 2 minutes of scheduling overhead, that's 242 cumulative hours of idle waiting (though parallel, so wall-clock impact is less). **Mitigation**: Pre-warm compute environments with `minvCpus > 0` during peak processing, accepting the idle cost.

**Step Functions cost**: Standard workflows charge $0.025 per 1,000 state transitions. Estimate: 7,250 samples × 10 transitions × 1.5 (retries) ≈ 108,750 transitions ≈ $2.72. Negligible.

### 3.3 Concurrency Controls

| Dimension | Limit | Rationale |
|---|---|---|
| Tissues in parallel | 5 | Caps total Spot demand; prevents overwhelming Batch queues |
| Download jobs per tissue | 100 | NCBI rate limits (~100 concurrent connections) |
| Alignment jobs per tissue | 50 | High-memory Spot availability is finite |
| System-wide vCPUs | 4,000 | Cost ceiling in Batch compute environment |
| DESeq2 per tissue | 1 | Sequential; only 20 total |

**Challenge**: These limits are guesses. NCBI's actual rate limit behavior is undocumented and may change. If NCBI throttles at 20 concurrent connections instead of 100, the download phase takes 5× longer. **Mitigation**: Start with 20 concurrent downloads, increase gradually, and monitor for HTTP 429/503 responses.

---

## 4. Compute Resources and Instance Sizing

### 4.1 Container Images (ECR)

| Image | Base | Key packages | Size |
|---|---|---|---|
| `atlas-sra:1.0` | `ubuntu:22.04` (pinned digest) | SRA Toolkit 3.1.x, `pigz`, `awscli v2` | ~1.5 GB |
| `atlas-star:2.7.11b` | `ubuntu:22.04` (pinned digest) | STAR 2.7.11b, `awscli v2` | ~300 MB |
| `atlas-deseq2:1.0` | `rocker/r-ver:4.3` | R 4.3, DESeq2, readr, dplyr | ~2 GB |

**Challenge**: Docker image pull time for a 2 GB image over Batch's networking can take 30–60 seconds. For 7,250 job launches, this adds up. **Mitigation**: Use ECR cache, keep images minimal, and consider multi-stage builds to strip build dependencies.

### 4.2 Instance Sizing

| Phase | Instance | vCPUs | RAM | EBS (gp3) | Spot/OD | Per-job runtime |
|---|---|---|---|---|---|---|
| 0 (Index) | `r6i.4xlarge` | 16 | 128 GB | 100 GB | On-Demand | ~1.5 hours |
| 1 (Download) | `c6i.xlarge` | 4 | 8 GB | 200 GB | Spot | 10–30 min |
| 2 (Alignment) | `r6i.4xlarge` | 16 (12 for STAR) | 128 GB | 200 GB | Spot | 15–45 min |
| 3 (DESeq2) | `r6i.xlarge` | 4 | 32 GB | 50 GB | On-Demand | 10–30 min |

**Why 200 GB EBS for download?** The worst-case sample is 30 GB compressed SRA expanding to ~120 GB paired FASTQ (4× expansion). With SRA file, FASTQ output, and temp space, 200 GB covers it. The median sample (2–3 GB compressed) uses only ~30 GB.

**Challenge to the 128 GB alignment choice**: If any sample is unexpectedly large (e.g., deep-sequenced whole transcriptome with 500M reads), STAR may use 50–60 GB for read storage alone, plus 32 GB for the index. The 128 GB ceiling could be tight. **Mitigation**: `evaluateOnExit` in Batch retry strategy detects exit code 137 (OOM) and resubmits to a fallback compute environment with `r6i.8xlarge` (256 GB). Cost impact is minimal since <5% of samples should need this.

**Challenge to EBS vs instance store**: `r6i.4xlarge` has no instance store. All I/O goes through EBS. For STAR, which reads the entire genome index into RAM, EBS read performance matters at startup. A gp3 volume at 3,000 IOPS baseline may take 3–8 minutes to load 30 GB. **Mitigation**: Request gp3 with 6,000 provisioned IOPS ($0.005/IOPS-month, adding ~$30/month). Or use `r5d.4xlarge` which has local NVMe SSD. Counter-argument: once the index is in RAM, EBS performance is irrelevant — the 3–8 minute penalty is a one-time cost per job.

### 4.3 Spot Instance Strategy

| Phase | Spot/On-Demand | Savings | Interruption tolerance |
|---|---|---|---|
| 0 (Index) | On-Demand | 0% | One-time job, not worth the risk |
| 1 (Download) | 100% Spot | ~70% | Fully idempotent: re-download is 15 min |
| 2 (Alignment) | Spot with OD fallback | ~65% | Restartable from scratch; STAR has no checkpointing |
| 3 (DESeq2) | On-Demand | 0% | Only 20 jobs total; cost is trivial |

**Spot pricing (r6i.4xlarge us-east-1)**: ~$0.29/hr Spot vs $1.01/hr On-Demand. For Phase 2: 7,250 samples × 0.5 hrs × $0.29 = ~$1,050 Spot vs ~$3,660 On-Demand.

**Challenge**: Spot interruption rates for r6i.4xlarge in us-east-1 can spike to 15–20% during peak demand. Each interruption wastes the partial alignment work (STAR has no checkpoint/restart). With 3 retry attempts and a 15% interruption rate per attempt, the probability of all 3 failing is 0.15³ = 0.3% — about 22 samples. These would need On-Demand fallback.

**Mitigation**: Use a diverse fleet — `r6i.4xlarge`, `r5.4xlarge`, `r6a.4xlarge`, `r5a.4xlarge` — with `BEST_FIT_PROGRESSIVE` allocation to spread across pools. Use `evaluateOnExit` to distinguish Spot reclamation (don't count toward retry limit) from genuine failures.

---

## 5. STAR Genome Index Distribution

The ~30 GB STAR genome index must be available on every Phase 2 worker. This is the single most consequential infrastructure decision for alignment throughput.

### 5.1 Option A: S3 Download Per Worker (Recommended for simplicity)

Each container downloads the full index from S3 to local EBS at startup.
- Time: ~30 GB ÷ ~10 Gbps network = ~24 seconds theoretical; ~60 seconds practical
- Amortized over 15–45 min alignment: 2–7% overhead
- No additional infrastructure to maintain

**Challenge**: With 50 concurrent alignment jobs downloading 30 GB each, you push 1.5 TB of S3 egress in parallel. S3 handles this fine (partitioned by prefix), but if the index is a single large file, you may hit per-object throughput limits (5,500 GET/s per prefix). **Mitigation**: The index is many files in a directory, so parallel `aws s3 sync` distributes requests across prefixes.

### 5.2 Option B: Pre-Loaded EBS Snapshot

Create an EBS snapshot with the extracted STAR index. Attach as a secondary volume via Batch launch template.
- Eliminates per-worker S3 download overhead
- **Caveat**: Cold EBS snapshots have degraded first-read performance (lazy loading from S3 behind the scenes). Without EBS Fast Snapshot Restore (FSR), the first read of the full index could take several minutes anyway — negating the benefit.
- FSR costs $0.75/snapshot/AZ/hour. At 3 AZs × $0.75 × 24 hours × 3 days processing = $162. Modest cost for guaranteed performance.

### 5.3 Option C: Amazon FSx for Lustre

Lustre filesystem backed by S3, mounted read-only by all workers.
- Eliminates per-job download; cached after first read.
- Minimum provisioned capacity: 1.2 TB (Lustre minimum) at $0.14/GB-month = $168/month. Vastly over-provisioned for a 30 GB index.
- **Only justified at >200 concurrent alignment jobs** where repeated S3 downloads become wasteful.

### 5.4 Recommendation

**Use Option A (S3 download) for initial deployment.** It requires no additional infrastructure and the overhead is acceptable. Switch to Option B (EBS snapshot + FSR) only if profiling shows that index download is a bottleneck (unlikely given the 15–45 min alignment runtime).

**Challenge to this recommendation**: If you process multiple samples on the same instance (Batch multi-node or sequential array jobs), the index is re-downloaded each time with Option A. STAR's `--genomeLoad LoadAndKeep` allows sharing the index in shared memory across sequential runs on the same host. This optimization is worth implementing if batch-processing 2–3 samples per instance.

---

## 6. Data Flow and Storage

### 6.1 S3 Bucket Layout

```
s3://atlas-pipeline/
├── reference/
│   ├── star-index/{star_version}/    # ~30 GB precomputed genome index
│   ├── genome.fa                      # Reference FASTA
│   └── annotations.gtf               # Ensembl GTF
├── manifests/
│   └── {tissue_name}.csv             # SRA accession lists (20 files)
├── config/
│   └── pipeline_config.json          # QC thresholds, paths, versions
├── fastq/{tissue}/{SRR_ID}/
│   ├── {SRR_ID}_1.fastq.gz
│   └── {SRR_ID}_2.fastq.gz
├── counts/{tissue}/{SRR_ID}/
│   ├── ReadsPerGene.out.tab
│   └── Log.final.out
├── normalized/{tissue}/
│   ├── normalized_counts.tsv
│   └── raw_counts_matrix.tsv         # Also export raw counts
├── logs/{tissue}/{SRR_ID}/
│   ├── download.log
│   └── star.log
└── qc/{tissue}/
    └── sample_qc_summary.csv
```

### 6.2 Per-Sample Data Flow

**Phase 1 — Download & Convert**:
1. Container reads `pipeline_config.json` from S3.
2. `prefetch` downloads `.sra` to local `/scratch/sra/` (configured to use AWS S3 mirror via `vdb-config`).
3. `fasterq-dump --split-files --threads 4` converts to paired FASTQ.
4. `pigz -p 4` compresses FASTQs in parallel.
5. Upload compressed FASTQs to `s3://atlas-pipeline/fastq/{tissue}/{SRR_ID}/`.
6. Delete local files; upload log.

**Phase 2 — STAR Alignment**:
1. Download STAR index from S3 to local EBS (~60 seconds).
2. Download paired FASTQs from S3.
3. Run STAR:
   ```bash
   STAR --runThreadN 12 \
        --genomeDir /scratch/star_index \
        --readFilesIn {SRR_ID}_1.fastq.gz {SRR_ID}_2.fastq.gz \
        --readFilesCommand zcat \
        --outSAMtype None \
        --quantMode GeneCounts \
        --outFileNamePrefix /scratch/star_out/{SRR_ID}_
   ```
4. Upload `ReadsPerGene.out.tab` and `Log.final.out` to S3.
5. Delete local files.
6. Delete FASTQ from S3 staging (cleanup intermediate).

**Critical: `--outSAMtype None`** — We only need gene counts, not aligned reads (BAM). Skipping BAM output eliminates 10–50 GB of disk I/O per sample and removes the need for `samtools`. This is the single biggest efficiency gain versus the original SLURM scripts.

**Critical: `--sjdbGTFfile` is required** — The STAR index must be built with GTF annotations (or supplied at alignment time) for `--quantMode GeneCounts` to work. The original SLURM `star_index.slurm` script **omits this parameter entirely**, which would produce an index incapable of gene counting. This is a bug in the original scripts.

**Phase 3 — DESeq2 Normalization**:
1. Download all `ReadsPerGene.out.tab` files for the tissue.
2. R script:
   - Reads STAR count files (column 2 for unstranded data — this must be verified per tissue).
   - Constructs gene × sample count matrix.
   - Applies `DESeq2::estimateSizeFactors()`.
   - PCA outlier detection (>3 SD from centroid).
   - Exports normalized and raw count matrices.
3. Upload to `s3://atlas-pipeline/normalized/{tissue}/`.

**Challenge to the R script**: The existing DESeq2 script (`salmon_deseq_tximport_export_atlas.R`) uses Salmon quantification with tximport, not STAR gene counts. The import code (`DESeqDataSetFromTximport`) must be replaced with `DESeqDataSetFromMatrix` using the STAR count files directly. This is a complete rewrite of the normalization script. Additionally, the original script uses a `design = ~ condition` formula comparing stimulus vs. control — but an atlas has no experimental conditions. The design formula should be `~ 1` (intercept only) for simple normalization.

### 6.3 Intermediate File Lifecycle

| Artifact | Retention | Cleanup mechanism |
|---|---|---|
| `.sra` files | Deleted immediately | Container script `rm` after conversion |
| FASTQ in S3 | 7 days max | Deleted by Phase 2 container after alignment; S3 lifecycle rule as safety net |
| BAM files | Never created | `--outSAMtype None` |
| Gene count files | Permanent | Final output ingredient |
| Normalized matrices | Permanent | Protected by S3 versioning |
| Logs | Permanent (Glacier after 90 days) | S3 lifecycle transition |

**Peak S3 storage**: With streaming cleanup (FASTQ deleted after each alignment), peak is ~(concurrent downloads × avg FASTQ size) ≈ 200 × 3.5 GB = 700 GB. Without cleanup, peak would be ~25 TB (all FASTQs coexisting). **The cleanup logic in Phase 2 is therefore critical to cost control.**

**Challenge**: If Phase 2 fails after downloading FASTQ but before deleting it, the FASTQ persists on S3. With 15–25% failure rates, orphaned FASTQs could accumulate to ~5 TB. The 7-day lifecycle rule catches these, but during a multi-day pipeline run, storage costs accrue. **Mitigation**: Acceptable — 5 TB × 7 days × $0.023/GB-month ≈ $2.70. Negligible.

### 6.4 SRA Download: S3 Mirror vs HTTPS

**This is the most overlooked cost risk in the entire pipeline.**

`prefetch` can fetch from two sources:
1. **AWS S3 Open Data mirror** (`s3://sra-pub-run-odp`): Free within us-east-1 via VPC Gateway Endpoint. No NAT Gateway.
2. **NCBI HTTPS servers**: Routes through NAT Gateway. Cost: $0.045/GB × 17,000 GB = **$765**.

The SRA Toolkit's `vdb-config` determines which source is used. If misconfigured, or if specific accessions aren't on the S3 mirror, traffic silently falls back to HTTPS.

**Mitigation**: Configure `vdb-config --set /repository/user/main/public/root=/scratch/sra` and verify the toolkit resolves to S3. Log the download source for each sample. Add a CloudWatch alarm on NAT Gateway data processing metrics exceeding $50.

---

## 7. Quality Filtering

### 7.1 Pre-Pipeline Metadata Filtering

Query SRA metadata (via Entrez E-utilities or BigQuery) with filters:
- Organism: Homo sapiens (taxon_id: 9606)
- Platform: ILLUMINA
- Library layout: PAIRED
- Library strategy: RNA-Seq
- File size: 200 MB – 30 GB

Sample ~400 accessions per tissue, targeting 100–200 passing after QC.

**Challenge**: SRA metadata is notoriously unreliable. Studies labeled "Homo sapiens" may contain mouse xenograft data, mixed-species libraries, or mislabeled organisms. The 200 MB minimum excludes small but valid pilot studies; the 30 GB maximum excludes deeply sequenced clinical samples that might be the highest quality. These cutoffs are arbitrary.
**Mitigation**: Accept that pre-filtering is imperfect. The post-alignment QC (mapping rate) is the true quality gate.

### 7.2 Pre-Alignment Quality Gate (Lambda, between Phase 1 and 2)

- Both `_1.fastq.gz` and `_2.fastq.gz` exist on S3
- Each file > 10 MB compressed
- Prevents wasting a $0.15–$0.50 alignment job on empty or trivially small files

### 7.3 Post-Alignment Quality Gate (Lambda, after Phase 2)

Parse STAR's `Log.final.out`:

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | < 60% | Mark `QC_FAILED` — likely non-human, adapter contamination, or degraded library |
| Total input reads | < 1,000,000 | Mark `QC_FAILED` — insufficient depth |
| Multi-mapping rate | > 30% | Flag for review (possible rRNA contamination) |
| Reads unmapped: too short | > 40% | Flag (adapter contamination) |
| Mapping rate < 5% | — | Mark `NON_HUMAN` — definitive non-human sample |

**Challenge**: A 60% mapping rate threshold is aggressive. Well-prepared human RNA-seq typically achieves 80–95%. Setting it at 60% admits lower-quality samples that may add noise to the atlas. However, setting it at 80% could reject too many samples for rare tissues.
**Mitigation**: Make the threshold configurable per tissue in `pipeline_config.json`. Start at 60% for rare tissues (retina, fibrocytes) and 70% for well-represented tissues (liver, lymphocytes).

### 7.4 Tissue Readiness Gate

After all samples complete:
- ≥ 100 ALIGNED → proceed to DESeq2
- 80–99 → proceed with warning
- < 80 → halt, expand manifest

### 7.5 Post-Normalization Outlier Detection

Within DESeq2 R script:
- PCA on normalized counts
- Flag samples > 3 SD from tissue centroid
- Export both full and outlier-filtered matrices

### 7.6 Expected Attrition Model

```
Input:    400 queried/tissue × 20 = 8,000
After metadata filter:  ~362/tissue → 7,250 SRA files
Download failures:      ~2% → 7,100
Low mapping (<60%):     ~15–25% → ~5,500–6,000
Final passing:          ~275–300/tissue average → target of 100–200 met
```

**Challenge**: This model is optimistic. Some tissues will have much worse attrition:
- "Fibrocytes" — limited RNA-seq data in SRA, possibly <200 total accessions available
- "Endothelium" — often mixed with other cell types in SRA metadata
- "Nervous cells" — extremely broad category; may include brain, spinal cord, peripheral neurons with incompatible expression profiles

**Mitigation**: Run the metadata query for all 20 tissues before starting the pipeline. For tissues with <400 candidates, either broaden the search terms or accept lower sample counts.

---

## 8. Error Handling

### 8.1 Phase 1 Errors

| Error | Detection | Response |
|---|---|---|
| `prefetch` timeout | Exit code ≠ 0 or wall-clock > 30 min | Retry 3× with backoff |
| `fasterq-dump` failure | Non-zero exit | Retry once; if persistent, mark `DOWNLOAD_FAILED` |
| Disk full | Exit code / dmesg | Increase EBS in launch template |
| NCBI rate limiting | HTTP 429/503 | Batch retry with backoff; concurrency cap prevents bulk triggering |
| Spot interruption | Instance termination | Batch re-queues (idempotent) |

### 8.2 Phase 2 Errors

| Error | Detection | Response |
|---|---|---|
| STAR OOM | Exit code 137 | Resubmit to 256 GB fallback compute environment |
| STAR crash | Non-zero exit, no `Log.final.out` | Retry once; skip if persistent |
| Low mapping rate | `Log.final.out` < 60% mapped | Mark `QC_FAILED` — **do not retry** (data quality, not transient) |
| Spot interruption | Batch 2-min warning | Auto-retry; use `evaluateOnExit` to not count against retry limit |
| Index download failure | S3 CLI error | Retry 3× with backoff |

### 8.3 Phase 3 Errors

| Error | Detection | Response |
|---|---|---|
| DESeq2 failure | R exit code ≠ 0 | If ≥100 samples, likely R bug — escalate |
| R OOM | Exit code 137 | Scale up to `r6i.2xlarge` (64 GB) |
| Malformed count file | R parsing error | Log and exclude the problematic file |

### 8.4 Cross-Cutting Patterns

All containers:
```bash
#!/bin/bash
set -euo pipefail
trap 'aws s3 cp /tmp/logs/ s3://atlas-pipeline/logs/${TISSUE}/${SRR_ID}/ --recursive' EXIT
```

Step Functions: Each sample branch has a `Catch` block routing to DynamoDB error update. One sample's failure never blocks another.

**Dead letter queue**: SQS DLQ collects samples exhausting all retries. Daily Lambda compiles DLQ contents and checks per-tissue thresholds.

**Alerting** (CloudWatch):
- Failure rate > 20% within a tissue → systemic issue alarm
- No completions in 30 min → infrastructure alarm
- NAT Gateway data processing > $50 → cost alarm

---

## 9. Detailed Command Specifications

### 9.1 Phase 0: STAR Index Build

```bash
STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir /scratch/star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --sjdbOverhang 100 \
     --limitGenomeGenerateRAM 120000000000
```

**Key differences from original SLURM scripts**:
- Added `--sjdbGTFfile` (missing in original — **critical bug**, without it `--quantMode GeneCounts` produces no output)
- Added `--sjdbOverhang 100` (standard for 100–150 bp Illumina reads)
- Increased thread count from 8 to 16 (utilizing full `r6i.4xlarge`)

### 9.2 Phase 1: Download & Convert

```bash
#!/bin/bash
set -euo pipefail
SRR_ID="$1"; TISSUE="$2"

aws s3 cp s3://atlas-pipeline/config/pipeline_config.json /tmp/config.json
mkdir -p /scratch/sra /scratch/fastq /scratch/tmp /tmp/logs
trap 'aws s3 cp /tmp/logs/ s3://atlas-pipeline/logs/${TISSUE}/${SRR_ID}/ --recursive' EXIT

# Download SRA file (prefers S3 mirror if configured)
prefetch "$SRR_ID" --output-directory /scratch/sra --max-size 35G \
  2>&1 | tee /tmp/logs/download.log

# Convert to paired FASTQ (fasterq-dump replaces deprecated fastq-dump)
fasterq-dump "$SRR_ID" \
  --outdir /scratch/fastq \
  --split-files \
  --threads 4 \
  --temp /scratch/tmp \
  /scratch/sra/$SRR_ID/$SRR_ID.sra

# Compress
pigz -p 4 /scratch/fastq/${SRR_ID}_1.fastq
pigz -p 4 /scratch/fastq/${SRR_ID}_2.fastq

# Validate
for f in /scratch/fastq/${SRR_ID}_{1,2}.fastq.gz; do
  size=$(stat -c%s "$f")
  [ "$size" -lt 1048576 ] && { echo "ERROR: $f is $size bytes" >&2; exit 1; }
done

# Upload
aws s3 cp /scratch/fastq/${SRR_ID}_1.fastq.gz "s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}/"
aws s3 cp /scratch/fastq/${SRR_ID}_2.fastq.gz "s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}/"

rm -rf /scratch/sra/$SRR_ID /scratch/fastq/${SRR_ID}*
echo "SUCCESS: ${SRR_ID}"
```

### 9.3 Phase 2: STAR Alignment

```bash
#!/bin/bash
set -euo pipefail
SRR_ID="$1"; TISSUE="$2"

aws s3 cp s3://atlas-pipeline/config/pipeline_config.json /tmp/config.json
STAR_THREADS=$(jq -r '.star_params.threads' /tmp/config.json)
mkdir -p /scratch/star_index /scratch/fastq /scratch/star_out /tmp/logs
trap 'aws s3 cp /tmp/logs/ s3://atlas-pipeline/logs/${TISSUE}/${SRR_ID}/ --recursive' EXIT

# Download index
aws s3 sync "s3://atlas-pipeline/reference/star-index/2.7.11b/" /scratch/star_index/ --quiet

# Download FASTQ
aws s3 cp "s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz" /scratch/fastq/
aws s3 cp "s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_2.fastq.gz" /scratch/fastq/

# Align
STAR --runThreadN "$STAR_THREADS" \
     --genomeDir /scratch/star_index \
     --readFilesIn /scratch/fastq/${SRR_ID}_1.fastq.gz /scratch/fastq/${SRR_ID}_2.fastq.gz \
     --readFilesCommand zcat \
     --outSAMtype None \
     --quantMode GeneCounts \
     --outFileNamePrefix /scratch/star_out/${SRR_ID}_ \
     2>&1 | tee /tmp/logs/star.log

# Upload results
aws s3 cp /scratch/star_out/${SRR_ID}_ReadsPerGene.out.tab \
  "s3://atlas-pipeline/counts/${TISSUE}/${SRR_ID}/"
aws s3 cp /scratch/star_out/${SRR_ID}_Log.final.out \
  "s3://atlas-pipeline/counts/${TISSUE}/${SRR_ID}/"

# Cleanup intermediate FASTQ from S3
aws s3 rm "s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}/" --recursive

rm -rf /scratch/*
echo "SUCCESS: ${SRR_ID}"
```

### 9.4 Phase 3: DESeq2 Normalization (R)

```r
library(DESeq2)
library(readr)
library(dplyr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]  # Local directory with downloaded count files
output_dir <- args[3]

# Read all ReadsPerGene.out.tab files
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab",
                          recursive = TRUE, full.names = TRUE)

# Parse STAR count files — column 2 is unstranded
read_star_counts <- function(f) {
  df <- read.delim(f, header = FALSE, skip = 4,
                   col.names = c("gene_id", "unstranded", "sense", "antisense"))
  df[, c("gene_id", "unstranded")]
}

counts_list <- lapply(count_files, read_star_counts)
sample_ids <- basename(dirname(count_files))

# Build count matrix
count_matrix <- do.call(cbind, lapply(counts_list, function(x) x$unstranded))
rownames(count_matrix) <- counts_list[[1]]$gene_id
colnames(count_matrix) <- sample_ids

# DESeq2 normalization (no experimental design — atlas mode)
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
outliers <- distances > mean(distances) + 3 * sd(distances)

# Export
write.table(normalized, file = file.path(output_dir, "normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
write.table(normalized[, !outliers],
            file = file.path(output_dir, "normalized_counts_filtered.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
write.table(count_matrix, file = file.path(output_dir, "raw_counts_matrix.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)

# QC report
qc <- data.frame(sample = sample_ids,
                  pca_distance = distances,
                  is_outlier = outliers)
write.csv(qc, file = file.path(output_dir, "pca_qc_report.csv"), row.names = FALSE)
```

**Key differences from original R script**:
- Uses `DESeqDataSetFromMatrix` instead of `DESeqDataSetFromTximport` (STAR counts, not Salmon)
- `design = ~ 1` instead of `~ condition` (atlas, not DE analysis)
- Adds PCA outlier detection
- Exports raw counts alongside normalized

---

## 10. Cost Estimation

### 10.1 Compute Costs

| Phase | Instances | Per-job cost (Spot) | Jobs | Total |
|---|---|---|---|---|
| 0 (Index build) | 1 × r6i.4xlarge × 1.5 hr | $1.51 (On-Demand) | 1 | $1.51 |
| 1 (Download) | c6i.xlarge × 0.33 hr | $0.02 | 7,250 | $145 |
| 2 (Alignment) | r6i.4xlarge × 0.5 hr | $0.15 | 7,250 | $1,088 |
| 3 (DESeq2) | r6i.xlarge × 0.33 hr | $0.11 (On-Demand) | 20 | $2.20 |
| **Subtotal** | | | | **~$1,237** |

### 10.2 Storage Costs

| Item | Size | Duration | Cost |
|---|---|---|---|
| S3 FASTQ (transient) | ~700 GB peak | ~3 days | $1.50 |
| S3 counts (permanent) | ~15 GB | 1 month | $0.35 |
| S3 normalized (permanent) | ~2 GB | 1 month | $0.05 |
| S3 STAR index | 30 GB | 1 month | $0.69 |
| S3 logs | ~5 GB | 1 month | $0.12 |
| EBS volumes (transient, gp3) | ~200 GB/instance | billed per second | ~$200 (aggregated) |
| **Subtotal** | | | **~$203** |

### 10.3 Networking and Services

| Item | Cost |
|---|---|
| NAT Gateway (if S3 mirror used correctly) | $35–50 (fixed + minor HTTPS traffic) |
| NAT Gateway (if HTTPS fallback for all SRA) | **$765** — major risk |
| Step Functions transitions | ~$3 |
| DynamoDB (pay-per-request) | ~$5 |
| CloudWatch Logs | ~$10 |
| ECR storage | ~$1 |
| **Subtotal** | **$50–$785** |

### 10.4 Total Estimate

| Scenario | Total |
|---|---|
| **Best case** (S3 mirror works, Spot available) | ~$1,490 |
| **Expected case** (minor HTTPS fallback, some Spot interruptions) | ~$1,700 |
| **Worst case** (all HTTPS, high Spot interruptions, retries) | ~$2,500 |

**Set AWS Budget alarm at $2,500.**

### 10.5 Challenge to Cost Estimates

**What's missing from this estimate:**
- EBS snapshot costs if using Option B for index distribution
- Data transfer out if downloading results to on-premises (negligible for TSV files)
- Engineer time to build, test, and debug the pipeline (the dominant real cost)
- VPC endpoint costs: Interface endpoints (ECR, CloudWatch) cost $0.01/hr each. 3 endpoints × $0.01 × 24 × 7 = $5/week.
- Batch job scheduling failures that consume instance-hours without completing work

**The cost estimate assumes 100% Spot availability.** In reality, if Spot capacity is tight for r-family instances, you may run 20–30% of Phase 2 on On-Demand, increasing compute cost by ~$400.

---

## 11. Testing Approach

### 11.1 Phase 1: Single-Sample Smoke Test (Day 1)

Pick one well-characterized SRA accession per tissue (20 total). Run end-to-end:
1. Verify `prefetch` uses S3 mirror (check NAT Gateway metrics)
2. Verify `fasterq-dump` produces valid paired FASTQ
3. Verify STAR produces `ReadsPerGene.out.tab` and `Log.final.out`
4. Verify DESeq2 runs (on a synthetic 20-sample count matrix)
5. Measure: download time, alignment time, peak memory, EBS usage

**Expected outcome**: Identify parameter errors, missing GTF in index, wrong STAR mode, incorrect file paths.

### 11.2 Phase 2: Single-Tissue Integration Test (Day 2–3)

Pick one well-represented tissue (e.g., "liver tissues" — abundant in SRA). Run 50 samples end-to-end through the full Step Functions orchestration.

Validate:
- Step Functions state transitions work correctly
- DynamoDB tracking updates at each stage
- QC gates fire correctly (include some intentionally bad accessions)
- Cleanup logic deletes FASTQs after alignment
- DESeq2 produces a valid normalized matrix
- Error handling: kill one Batch job mid-alignment to simulate Spot interruption
- Monitor: Spot interruption rate, actual vs estimated costs

### 11.3 Phase 3: Scale Test (Day 4–5)

Run 3 tissues in parallel (150 samples each = 450 total).

Validate:
- Concurrency controls prevent resource exhaustion
- NCBI doesn't rate-limit at target concurrency
- Batch scheduling latency is acceptable
- CloudWatch dashboard works
- Cost tracking aligns with estimates

### 11.4 Phase 4: Full Deployment (Day 6+)

Launch all 20 tissues. Monitor for the first 2 hours, then let it run.

**Challenge to this testing timeline**: This is optimistic. Building three Docker images, configuring Batch compute environments, writing Step Functions state machines, and debugging IAM permissions will take at minimum a week before the first smoke test. The "Day 1" label should be "Day 1 of pipeline execution" after infrastructure is ready.

### 11.5 Validation Criteria

The pipeline is considered successful if:
- ≥ 18 of 20 tissues produce a normalized count matrix with ≥ 100 samples
- Total cost is within 150% of the expected estimate (~$2,550)
- No data loss (every sample has a terminal status in DynamoDB)
- Results are reproducible (re-running DESeq2 on the same counts produces identical output)

---

## 12. Observability

### 12.1 DynamoDB Tracking Table

**Table**: `atlas_sample_tracking`
- Partition key: `tissue`
- Sort key: `srr_id`
- Attributes: `status`, `mapping_rate`, `total_reads`, `error_reason`, `phase1_duration`, `phase2_duration`, `batch_job_id`, `counts_s3_path`

Status values: `QUEUED` → `DOWNLOADING` → `DOWNLOADED` → `ALIGNING` → `ALIGNED` → `DONE` | `QC_FAILED` | `ERROR` | `DEAD_LETTER`

### 12.2 CloudWatch Dashboard

- Jobs in progress per phase
- Success/failure rates over time
- Spot interruption rate
- Per-tissue completion progress (bar chart: 20 tissues × % complete)
- NAT Gateway data processing (cost alarm trigger)
- Estimated time remaining

---

## 13. Risks and Mitigations Summary

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| 1 | SRA downloads fall back to HTTPS (NAT cost) | Medium | $765 extra | Verify S3 mirror availability pre-launch; alarm on NAT data |
| 2 | STAR OOM on large samples | Low | Lost job cost | Auto-escalate to 256 GB; <5% of samples |
| 3 | Rare tissues have insufficient samples | Medium | Incomplete atlas | Pre-check metadata availability; relax QC per tissue |
| 4 | Spot capacity shortage for r-family | Medium | Slower + costlier | Diverse fleet; OD fallback |
| 5 | NCBI rate limiting at target concurrency | Medium | Slower downloads | Start conservative (20 concurrent); ramp up |
| 6 | Original scripts' single-cell mode applied to bulk | High (if not caught) | Invalid results | Completely rewrite STAR params — addressed in this plan |
| 7 | GTF missing from index build | High (if not caught) | No gene counts | Add `--sjdbGTFfile` — addressed in this plan |
| 8 | Step Functions event history limit | Low | Stuck execution | Use Distributed Map |
| 9 | Strandedness assumption wrong | Medium | Wrong count column | Verify with test samples; make column configurable |
| 10 | DESeq2 normalization inappropriate for atlas | Low | Limited downstream use | Also export raw counts and TPM |

### 13.1 The Biggest Risk Nobody Talks About

**Strandedness.** STAR's `ReadsPerGene.out.tab` has four columns: gene ID, unstranded count, sense-strand count, antisense-strand count. The plan assumes column 2 (unstranded). But if the libraries are stranded (increasingly common), column 2 will show approximately half the true counts, and column 3 or 4 should be used instead. Worse, different SRA submissions for the same tissue may use different library prep protocols (stranded vs unstranded), making a single column choice incorrect for mixed inputs.

**Mitigation**: For each sample, compare columns 2, 3, and 4. If column 2 ≈ column 3 + column 4, the data is unstranded and column 2 is correct. If column 3 >> column 4 (or vice versa), the data is stranded and the dominant column should be used. Implement this logic in the post-alignment QC Lambda. Group samples by detected strandedness and normalize separately if needed.

---

## 14. Implementation Sequencing

### Week 1: Infrastructure
1. Create VPC with private subnets, NAT Gateway, S3 VPC endpoint
2. Create S3 bucket with lifecycle rules
3. Build and push 3 Docker images to ECR
4. Create Batch compute environments (download, alignment-spot, alignment-OD-fallback, deseq2)
5. Create Batch job definitions
6. Create DynamoDB tracking table
7. Build STAR genome index (Phase 0)

### Week 2: Orchestration & Testing
8. Write Step Functions state machine definitions (orchestrator + per-tissue)
9. Write Lambda functions (QC gates, tissue readiness, DLQ processor)
10. Single-sample smoke test (20 samples)
11. Fix issues identified in smoke test

### Week 3: Integration Testing
12. Single-tissue integration test (50 samples, liver)
13. Scale test (3 tissues, 450 samples)
14. Cost validation against estimates

### Week 4: Full Run
15. Launch all 20 tissues
16. Monitor and resolve issues
17. Validate output matrices
18. Archive intermediates, document results

**Challenge**: This 4-week timeline assumes one experienced AWS/bioinformatics engineer working full-time. If the team lacks Batch or Step Functions experience, add 1–2 weeks. If the Docker images need bioconda dependency debugging, add days.

---

## 15. Alternatives Considered and Rejected

### 15.1 Nextflow + AWS Batch (Strong Alternative)

**Pros**: Industry-standard for genomics pipelines; nf-core has pre-built RNA-seq modules; built-in resumability; simpler than Step Functions for DAG execution.
**Cons**: Groovy DSL learning curve; Nextflow Tower for monitoring costs extra; less control over Spot handling than raw Batch.
**Verdict**: If the team has Nextflow experience, this is likely the better choice. The Step Functions approach offers more control but requires more custom code.

### 15.2 AWS ParallelCluster (SLURM on AWS)

**Pros**: Minimal code changes from existing SLURM scripts; familiar to HPC users.
**Cons**: Head node runs 24/7 (~$70/month); cluster management overhead; less native Spot integration than Batch; doesn't scale to zero.
**Verdict**: Fastest path if the goal is "same pipeline, just on AWS" rather than "cloud-native pipeline."

### 15.3 Cromwell + WDL

**Pros**: Workflow Description Language is standardized; Cromwell handles Batch integration.
**Cons**: JVM-based; complex server setup; overkill for a linear 3-step pipeline.
**Verdict**: Better for complex branching workflows; unnecessary here.

### 15.4 Lambda-Only (No Batch)

**Pros**: Truly serverless, no instance management.
**Cons**: 15-min timeout (STAR runs 15–45 min), 10 GB memory limit (STAR needs 32+ GB), 10 GB /tmp. Fundamentally incompatible with STAR alignment.
**Verdict**: Impossible for Phase 2.

---

## 16. Tissue List Reference

The 20 target tissues from `tissues_list.txt`:

1. adipose tissue
2. breast cells
3. endometrium
4. endothelium
5. epithelium
6. fibrocytes
7. heart muscle
8. intestine
9. kidney cells
10. liver tissues
11. lymphocytes
12. lymphoid tissue
13. nervous cells
14. neutrophiles
15. ovarian cells
16. prostate tissue
17. retina
18. smooth muscle
19. thyroid cells
20. urinary bladder

**Challenge**: Several of these are not standard ontology terms. "Nervous cells" could match hundreds of cell types. "Breast cells" is ambiguous (epithelial? stromal? tumor?). SRA metadata searches for these terms will return heterogeneous samples that may not be biologically comparable. Consider mapping to Cell Ontology (CL) or UBERON tissue ontology terms for more precise queries.
