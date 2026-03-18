# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Critical Review

> **Analytical stance**: This document acts as a systematic devil's advocate. Every major design decision is challenged, hidden risks are surfaced, and weak assumptions are named. Confirmation bias is actively resisted. The goal is not to reject the approach but to expose what will cause it to fail — scientifically, operationally, or financially — before a single dollar is spent in production. Where published literature (Kica et al. 2024, 2025) provides empirical data, those data are cited directly. Where it does not, the gap is stated explicitly.

---

## 0. A Hard Look at the HPC Reference Scripts Before We Begin

The `star_pipeline/` HPC scripts are described as reference implementations. Examining them reveals **four critical errors** that must not be carried into the AWS design.

### Error 1: Wrong STAR mode — STARsolo instead of bulk RNA-seq counting

`star/star.slurm` runs:
```bash
STAR --genomeDir "$INDEX" --readFilesIn "$DIR_DATA"/"$i"_2.fastq "$DIR_DATA"/"$i"_1.fastq \
  --soloCBwhitelist None \
  --soloType CB_UMI_Simple \
  --outSAMtype BAM SortedByCoordinate \
  --outSAMattributes CR UR CY UY CB UB \
  --outFileNamePrefix STAR_"$i"
```

`--soloType CB_UMI_Simple` is **STARsolo** — STAR's single-cell RNA-seq mode. It assumes the reads carry cell barcode and UMI tags. For bulk RNA-seq from SRA, this mode produces garbage output at best and silent miscounting at worst. The `--quantMode GeneCounts` flag, which the task description correctly specifies, is completely absent from the HPC scripts. **The HPC scripts are a misleading baseline. Following them verbatim produces scientifically invalid results.**

Additionally, `--outSAMtype BAM SortedByCoordinate` produces large sorted BAM files that are unnecessary for gene counting and would cost ~$1,600/month to store if not disabled.

### Error 2: Using `fastq-dump` instead of `fasterq-dump`

`sra/sra.slurm` runs `fastq-dump --split-files`. `fasterq-dump` (with `r` — note the different spelling) is the modern, multi-threaded replacement that is 4–6× faster and supports parallel writing. Using the legacy `fastq-dump` at 7,250-sample scale would add approximately 8–16 hours of unnecessary wall-clock time across the dataset.

### Error 3: Building the index from `toplevel.fa` — the wrong FASTA

`star/star_index.slurm` allocates `--limitGenomeGenerateRAM 168632691637` (168 GB) for index generation. This extreme RAM requirement is caused by using `Homo_sapiens.GRCh38.dna.toplevel.fa`, which includes unlocalized scaffolds, unplaced contigs, and alternate haplotypes, resulting in a STAR genome index of approximately **85–168 GB** depending on the Ensembl release.

The correct choice for bulk RNA-seq alignment to a standard reference is the **primary assembly** (`Homo_sapiens.GRCh38.dna.primary_assembly.fa`) with a specific Ensembl annotation GTF (e.g., Release 111). This produces a ~29.5 GB STAR index — more than 5× smaller — which fits comfortably in 64 GB RAM and avoids spurious mappings to redundant alternate loci.

**The HPC scripts' index would require instances with ≥180 GB RAM for alignment**, roughly 3× the memory cost of using the primary assembly.

### Error 4: DESeq2 script uses Salmon/tximport, not STAR counts

`DESeq2/salmon_deseq_tximport_export_atlas.R` uses `tximport()` to import Salmon `quant.sf` files:
```r
txi = tximport(files, type="salmon", tx2gene=tx2gene)
dds = DESeqDataSetFromTximport(txi, ...)
```

This is a completely different quantification tool (Salmon, not STAR). The atlas pipeline uses STAR `--quantMode GeneCounts`, which produces `ReadsPerGene.out.tab` files. The existing DESeq2 script **cannot read STAR output** and must be rewritten from scratch using `DESeqDataSetFromMatrix()`. This rewrite is a significant source of scientific error risk.

**Summary: all four HPC reference scripts require non-trivial corrections before any AWS implementation begins. They are research prototypes, not production-ready baselines.**

---

## 1. Architecture Overview

The recommended design, empirically validated in the published literature (Kica et al. 2024, 2025) for this exact pipeline at scale, follows this data path:

```
NCBI SRA (public S3, us-east-1)
  → prefetch + fasterq-dump → paired FASTQ
  → STAR 2.7.10b (--quantMode GeneCounts) → ReadsPerGene.out.tab
  → upload to S3
  → DESeq2 (R) → normalized_counts_{tissue}_grch38-r111.tsv
```

**AWS infrastructure components:**

| Component | Service | Role |
|---|---|---|
| Job queue | Amazon SQS Standard | Distributes SRR ID batches to alignment workers |
| Alignment workers | EC2 Spot AutoScaling Group (`r7a.2xlarge`) | Core compute: 3-stage pipeline per sample |
| Download workers | AWS Batch (`c6i.2xlarge` Spot) | I/O-bound FASTQ production |
| Index store | Amazon EFS One Zone | Serves 29.5 GB STAR index read-only to all workers |
| State tracking | DynamoDB | Per-sample lifecycle, deduplication, failure counts |
| Results | S3 | Count files, normalized matrices, logs, metadata |
| Orchestration | AWS Step Functions Express | Stage dependencies, quality gates, tissue completion |
| Monitoring | CloudWatch | Mapping rates, queue depth, disk saturation, cost |
| IaC | Terraform | Reproducible full-stack deployment |
| Normalization | AWS Batch (`m6i.xlarge` On-Demand) | Per-tissue DESeq2 job after quota met |

---

## 2. Pipeline Orchestration

### 2.1 Three Separate Stages with Distinct Compute Profiles

A central design choice: separate the pipeline into three stages with separate compute environments.

**Challenged assumption**: *"One stage per EC2 instance type is worth the operational complexity."*

**Defence**: The three stages have genuinely different resource profiles:

| Stage | Bottleneck | Instance | vCPU | RAM |
|---|---|---|---|---|
| Download/Convert | Network I/O, disk write | `c6i.2xlarge` Spot | 8 | 16 GB |
| Alignment | RAM (STAR index) + CPU | `r7a.2xlarge` Spot | 8 | 64 GB |
| Normalization | RAM (R/DESeq2 matrix) | `m6i.xlarge` On-Demand | 4 | 16 GB |

Combining download and alignment in a single worker wastes expensive memory-optimized `r7a.2xlarge` capacity during the 3–5 minute I/O-bound download phase. Over 7,250 samples, this waste adds approximately $40–60 in unnecessary compute.

**Risk the separation creates**: FASTQ files must transit S3 between Stage 1 and Stage 2. This adds ~$50 in transient storage and requires robust S3 lifecycle management to prevent accumulation.

### 2.2 Orchestration: AWS Step Functions + SQS

The top-level orchestrator is **AWS Step Functions Express Workflow** with one execution per tissue type. Step Functions is used for:

1. **Stage dependency enforcement**: Alignment state does not start until sufficient samples have completed download
2. **Quality-filter gate**: A Lambda between Stage 1 and Stage 2 checks a pre-alignment quality signal (file size, SRA metadata consistency) and routes suspect samples
3. **Tissue completion detection**: A Lambda fires when all samples in a tissue reach terminal status (`ALIGNED`, `LOW_QUALITY`, or `FAILED`), triggering DESeq2 normalization
4. **Parallelism tuning without redeployment**: `MaxConcurrency` stored in SSM Parameter Store

**Challenged assumption**: *"Step Functions adds necessary structure over raw SQS polling."*

**Counter-argument**: Step Functions adds latency and complexity. For pure fan-out (7,250 independent samples), SQS polling alone suffices operationally. Step Functions' value is in making stage dependencies explicit and auditable — for a one-time atlas run, that value may not justify the engineering cost of the state machine.

**Decision**: Use Step Functions. The quality-filter gate Lambda (between stages) is genuinely difficult to implement correctly in a pure SQS polling model without race conditions. Step Functions solves this cleanly. The 20-tissue concurrency is manageable.

### 2.3 SQS Visibility Timeout — A Critical Configuration Error

**The default 30-second SQS visibility timeout will cause catastrophic duplicate processing.**

- Worst-case sample (30 GB SRA file): prefetch ~90 minutes + fasterq-dump ~30 minutes + STAR alignment ~60 minutes = **~3.5–5 hours total**
- For a 15-sample batch: worst case ~9–10 hours
- With a 30-second (default) or even 12-hour visibility timeout, **any Spot interruption mid-processing re-queues the message**, causing redundant work on restart

**Resolution** (non-negotiable):
- Set initial visibility timeout to **12 hours** (43,200 seconds)
- Implement **heartbeat-based renewal**: worker calls `ChangeMessageVisibility` every 30 minutes, extending by 12 hours
- This correctly handles the long tail of large files without capping job duration

```python
# Heartbeat thread — runs in background throughout worker lifecycle
def sqs_heartbeat(queue_url, receipt_handle, interval=1800, extension=43200):
    while not stop_event.is_set():
        sqs.change_message_visibility(
            QueueUrl=queue_url,
            ReceiptHandle=receipt_handle,
            VisibilityTimeout=extension
        )
        time.sleep(interval)
```

### 2.4 Worker Job Granularity: 15 Samples per Container

**Trade-off: 1 sample per job vs. 15 samples per worker container**

Loading STAR's 29.5 GB genome index takes approximately 8 minutes. For 7,250 samples:
- 1 sample per job: 7,250 × 8 min index load = 967 hours of wasted compute
- 15 samples per worker: 484 × 8 min index load = 65 hours of wasted compute

**Recommendation**: Use **15 samples per worker container** with `--genomeLoad LoadAndKeep`. The index stays in RAM across all 15 samples, reducing per-sample overhead from ~8 minutes to ~32 seconds (amortized).

**Worker container lifecycle:**
```
[0:00]  Container starts
[0:01]  Mount EFS read-only → /mnt/efs/star-index/GRCh38/ensembl-r111/star-2.7.10b/
[0:04]  STAR --genomeLoad LoadAndKeep → loads 29.5 GB index into RAM (~3 min)
[0:07]  For each SRR_ID in batch of 15:
          [background] prefetch NEXT SRR while STAR aligns CURRENT → hides 3–5 min latency
          prefetch SRR_ID → /scratch/sra/
          fasterq-dump --split-files -e 8 → /scratch/fastq/
          infer_experiment.py (RSeQC) → strandedness
          STAR --quantMode GeneCounts --outSAMtype None → /scratch/star_out/
          validate_reads_per_gene(/scratch/star_out/ReadsPerGene.out.tab)
          upload ReadsPerGene.out.tab to S3 (verify ETag)
          write DynamoDB status = ALIGNED (conditional expression)
          rm -rf /scratch/fastq/ /scratch/sra/   ← cleanup immediately
[~5:30] All 15 samples done
[5:31]  STAR --genomeLoad Remove
[5:32]  Container exits; SQS message deleted
```

**Challenged assumption**: *"15 samples per container is the right batch size."*

**Risks**:
- If 1 of 15 samples causes a worker crash, all 15 must be retried (unless per-sample checkpointing is robust)
- A 30 GB file in a 15-sample batch makes the entire batch's SQS visibility timeout 9–10 hours
- If DynamoDB shows some samples in the batch already `ALIGNED` (from a prior partial run), the checkpoint skip logic must correctly identify and skip them

**Mitigation**: Per-sample checkpoint: before processing each SRR_ID in the batch, check DynamoDB + S3. If `status = ALIGNED` and the count file exists in S3, skip. This enables safe restart of partial batches.

**Docker shared memory requirement**: `--genomeLoad LoadAndKeep` requires Docker to be launched with `--shm-size 35g`. Docker's default `/dev/shm` is 64 MB — grossly insufficient. In AWS Batch job definitions: `linuxParameters.sharedMemorySize = 35840` (MiB). **This is the single most common silent failure mode for STAR on Docker and the most frequently missed configuration item in cloud deployments.**

---

## 3. Resource Management

### 3.1 Instance Selection: `r7a.2xlarge`

**Why not `r6i.2xlarge` (cheaper)?**

| Instance | Spot price | vCPU | Physical cores | RAM | STAR alignment (30M reads) |
|---|---|---|---|---|---|
| `r6i.2xlarge` | ~$0.13/hr | 8 (HT) | 4 physical | 64 GB | ~45 min |
| `r7a.2xlarge` | ~$0.27/hr | 8 | 8 physical (AMD EPYC) | 64 GB | ~35 min |

STAR is CPU-bound with 8 threads. Hyper-threading provides minimal benefit for CPU-intensive alignment. `r7a.2xlarge` offers 8 physical cores vs. 4 physical + HT on `r6i.2xlarge`, yielding ~1.3× faster alignment. Per-sample cost is comparable or lower despite the 2× higher hourly rate because the job completes proportionally faster.

**Challenged assumption**: *"r7a.2xlarge is empirically validated."*

This is confirmed by Kica et al. 2024 benchmarks for this exact workload (STAR on AWS). The validation is not merely theoretical.

**Alternative worth considering**: `r8g.2xlarge` (AWS Graviton 4, ARM). Graviton-based instances offer ~20% better price-performance for many bioinformatics tools. However, STAR binary compatibility on ARM must be verified — STAR provides pre-compiled x86_64 binaries only; an ARM build from source is required. For a first production run, the Graviton option introduces unnecessary complexity. Flag for the second atlas version.

### 3.2 EBS Scratch Volume Sizing

**700 GB GP3 at 500 MB/s per alignment worker.**

| Component | Median | Worst case |
|---|---|---|
| Compressed SRA file | 5 GB | 30 GB |
| FASTQ expansion (7.5× median, up to 17×) | ~38 GB | ~510 GB |
| fasterq-dump temp files (50% of FASTQ) | ~19 GB | ~255 GB |
| STAR working scratch | ~8 GB | ~8 GB |
| **Total** | **~70 GB** | **~803 GB** |

The 17× expansion factor is documented for libraries with high PCR duplication or specific preparation protocols. At 7,250 samples, even a 0.5% occurrence rate means ~36 samples trigger this — sufficient to cause disk-full failures on an undersized volume. **700 GB provides adequate margin for all but the most extreme edge cases.**

**Why 500 MB/s GP3 throughput (vs. default 125 MB/s)?** `fasterq-dump` writes the full decompressed FASTQ serially. At default 125 MB/s, writing a 510 GB FASTQ would take ~68 minutes — comparable to the STAR alignment time itself. At 500 MB/s provisioned throughput, the same write completes in ~17 minutes, reducing bottlenecks significantly.

**Challenged assumption**: *"700 GB is sufficient for all samples."*

The SRA selection criterion allows files up to 30 GB compressed. A 30 GB SRA file producing 510 GB FASTQ + 255 GB temp + 8 GB STAR scratch = 773 GB, which is within the 700 GB volume only if intermediate cleanup happens perfectly. **The worker must clean up fasterq-dump temp files before checking for available space, and STAR scratch must be isolated to a subdirectory with quota monitoring.** A CloudWatch disk usage alarm at 85% capacity (595 GB) should trigger an alert and, if space reaches 95%, the worker should abandon the current sample and mark it `FAILED_DISK`.

### 3.3 STAR Index Distribution: Amazon EFS One Zone

**Evaluated alternatives:**

| Option | Pros | Cons |
|---|---|---|
| **Amazon EFS One Zone** *(recommended)* | Managed, no SPOF, versioned mount path, read-only mounts | EFS throughput cost; must pin ASG to same AZ as EFS mount target |
| **NFS on EC2** (`c6in.xlarge`) | Potentially higher peak throughput | Single point of failure; cross-AZ data transfer costs; operational burden |
| **S3-direct copy at container start** | No persistent infra; no SPOF | ~90 seconds startup per new worker; bandwidth cost for frequent new launches |

**Recommendation**: **Amazon EFS One Zone.** Mount path encodes genome version and STAR version:

```
/mnt/efs/star-index/GRCh38/ensembl-r111/star-2.7.10b/
```

Workers mount read-only. The version-encoded path makes the genome reference explicit at the filesystem level. Running two atlas versions simultaneously (e.g., for a genome release upgrade) requires only adding a new path to EFS.

**If using NFS-on-EC2 instead**: Two mandatory mitigations:
1. **Soft-mount with timeout**: `mount -o soft,timeo=30,retrans=3`. A hard mount causes all workers to hang indefinitely on NFS server failure — potentially freezing 50+ concurrent alignment jobs simultaneously with no alerting.
2. **Same-AZ pinning**: Cross-AZ EC2-to-EC2 data transfer costs $0.01/GB. Loading the 29.5 GB STAR index from a cross-AZ NFS server costs $0.295 per worker. Across 300–500 workers over the full run: **$90–150 in avoidable cross-AZ charges**. Verify in AWS Cost Explorer after the smoke test that cross-AZ EC2 transfer = $0.

**Before production**: Benchmark S3-direct copy against EFS. If workers are long-lived (15 samples × 30 min alignment = ~7.5 hours each), the ~90-second S3 index copy startup cost is negligible (<0.3% of runtime). S3-direct may be simpler and more resilient. Test both during the pre-production pilot.

### 3.4 STAR Index: Use Primary Assembly, Not `toplevel.fa`

**This is a critical correction from the HPC reference scripts.**

The HPC `star_index.slurm` uses `Homo_sapiens.GRCh38.dna.toplevel.fa` and allocates 168 GB RAM. The `toplevel.fa` includes all alternate contigs, unplaced scaffolds, and patches — resulting in a STAR index of 85–168 GB depending on the STAR version and sjdbOverhang.

**Production pipeline must use**: `Homo_sapiens.GRCh38.dna.primary_assembly.fa` (Ensembl Release 111)

Resulting index size: **~29.5 GB** — fits in 64 GB RAM with headroom for STAR alignment working memory.

Index build command:
```bash
STAR \
  --runMode genomeGenerate \
  --runThreadN 16 \
  --genomeDir /data/star-index/GRCh38/ensembl-r111/star-2.7.10b/ \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.primary_assembly.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
  --sjdbOverhang 100
```

**Index build instance**: `r6i.8xlarge` (256 GB RAM, 32 vCPU) On-Demand. One-time cost ~$15. Build once, upload to EFS, never rebuild (unless STAR version or genome release changes).

---

## 4. Data Flow and Storage

### 4.1 S3 Path Contracts

All inter-stage communication uses S3 exclusively. Named path templates are the coupling contracts:

```python
FASTQ_S3_PREFIX    = "s3://{bucket}/fastq/{run_id}/{tissue}/{srr_id}/"
COUNTS_S3_PREFIX   = "s3://{bucket}/counts/{run_id}/{tissue}/{srr_id}/"
NORM_S3_PREFIX     = "s3://{bucket}/normalized/{run_id}/{tissue}/"
METADATA_S3_PREFIX = "s3://{bucket}/metadata/{run_id}/{tissue}/"
```

`run_id` (e.g., `atlas-v1-20260318`) scopes all outputs for a given atlas version. Running the pipeline twice with the same `run_id` is idempotent (existing outputs are detected and skipped). Using a new `run_id` produces a parallel, independently valid atlas version.

### 4.2 FASTQ Handling and Lifecycle

FASTQ files are written to S3 as Stage 1 output. They are **never the permanent artifact**; the count files are.

S3 lifecycle policy on `fastq/` prefix: **expire after 30 days**. This is an automated guard against FASTQ accumulation. Do not rely on manual cleanup.

**NCBI SRA S3-direct access** (mandatory, missing from HPC scripts):

```ini
# ~/.ncbi/user-settings.mkfg — baked into sra-downloader container image
/repository/remote/main/AWS/root = "s3://sra-pub-run-odp"
```

Without this configuration, `prefetch` downloads via NCBI HTTPS endpoints at a fraction of the throughput and is subject to NCBI rate limits (~10 Mbps per session vs. ~900 MB/s via S3). **This single configuration item can reduce download time by 90×.**

Before processing any SRR ID, verify it is available in the S3 mirror:
```bash
vdb-dump --info ${SRR_ID} | grep -i location
```
Files not mirrored to AWS S3 require significantly slower downloads and should be flagged in DynamoDB as `DOWNLOAD_SLOW_PATH` with an alert.

### 4.3 Strandedness: A Silent Error Source

**STAR `--quantMode GeneCounts` produces three count columns per gene:**

| Column | Meaning |
|---|---|
| Column 2 | Unstranded (sum of both strands) |
| Column 3 | Stranded forward |
| Column 4 | Stranded reverse |

Using the wrong column introduces systematic 10–30% count errors for genes overlapping antisense transcripts. The SRA metadata across 20 tissue types from hundreds of labs will contain a mix of library preparation protocols. **Assuming all samples are unstranded is incorrect and will bias the atlas.**

**Resolution**: Determine strandedness **per sample** using `RSeQC infer_experiment.py` on a 200,000-read subsample before the full alignment:

| Inference result | Column to use | Protocol |
|---|---|---|
| `"1++, 1--"` > 75% → unstranded | Column 2 | SMARTseq, unstranded TruSeq |
| `"1++"` > 75% → forward | Column 3 | Directional ligation |
| `"1+-"` > 75% → reverse | Column 4 | TruSeq Stranded dUTP |

Store the inferred value in DynamoDB as `strandedness`: `"unstranded"` / `"forward"` / `"reverse"`. The DESeq2 R script reads this value per sample to select the correct column.

### 4.4 Idempotent Cleanup Order

**Cleanup sequence order is mandatory** for safe checkpoint/restart:

1. STAR alignment completes → `ReadsPerGene.out.tab` exists on local EBS
2. `validate_reads_per_gene()` passes schema check
3. Upload count file to S3 → **verify upload via S3 ETag** before proceeding
4. Write `status = ALIGNED` to DynamoDB → **verify write success** before proceeding
5. Delete local FASTQ, SRA, STAR scratch files

If the process fails between steps 3 and 4 (upload succeeded, DynamoDB write failed), the next run finds the count file in S3, skips re-alignment, and retries only the DynamoDB write. This is safe because S3 is the authoritative output. **Never delete local scratch files before S3 upload and DynamoDB write are both confirmed.**

### 4.5 Schema Validation at Stage Boundaries

A `validate_reads_per_gene()` function runs before every DynamoDB write:

```python
def validate_reads_per_gene(path: str) -> None:
    """Fail fast if STAR output schema has changed unexpectedly.
    STAR minor version updates have historically changed output column ordering."""
    with open(path) as f:
        lines = f.readlines()
    assert len(lines) > 4, f"ReadsPerGene.out.tab too few rows: {len(lines)}"
    for i, prefix in enumerate(["N_unmapped", "N_multimapping", "N_noFeature", "N_ambiguous"]):
        assert lines[i].startswith(prefix), f"Row {i} expected '{prefix}', got: {lines[i][:30]}"
    data_line = lines[4].strip().split("\t")
    assert len(data_line) == 4, f"Expected 4 columns, got {len(data_line)}"
    assert data_line[0].startswith("ENSG"), f"Expected Ensembl gene ID, got: {data_line[0]}"
```

This protects against STAR format drift between minor versions (which has occurred historically).

### 4.6 DESeq2 Normalization Script Rewrite

**The HPC DESeq2 script must be completely rewritten.** It uses `tximport` for Salmon `quant.sf` files. The atlas pipeline produces STAR `ReadsPerGene.out.tab` files. These are incompatible inputs.

```r
# Correct DESeq2 normalization for STAR --quantMode GeneCounts output
read_star_counts <- function(srr_id, strandedness, counts_dir) {
  path <- file.path(counts_dir, srr_id, "ReadsPerGene.out.tab")
  col_index <- switch(strandedness,
    "unstranded" = 2,
    "forward"    = 3,
    "reverse"    = 4,
    stop(paste("Unknown strandedness:", strandedness))
  )
  tab <- read.table(path, header = FALSE, sep = "\t", skip = 4)
  setNames(tab[, col_index], tab[, 1])
}

# Build count matrix from all ALIGNED samples
sample_metadata <- fetch_dynamo_aligned_samples(tissue)  # reads strandedness per sample
count_list <- lapply(sample_metadata$srr_id, function(sid) {
  read_star_counts(sid, sample_metadata[sid, "strandedness"], counts_dir)
})
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- sample_metadata$srr_id

# Pre-DESeq2 quality filters (post-alignment)
keep <- colSums(count_matrix) >= 1e6 &          # minimum sequencing depth
        colSums(count_matrix > 0) >= 10000       # minimum gene complexity
count_matrix <- count_matrix[, keep]

# DESeq2 normalization — design ~ 1 (intercept only) for baseline atlas
dds <- DESeqDataSetFromMatrix(
  countData = count_matrix,
  colData   = DataFrame(row.names = colnames(count_matrix)),
  design    = ~ 1
)
dds <- estimateSizeFactors(dds)
vsd <- vst(dds, blind = TRUE)

write.table(assay(vsd),
  file = paste0(tissue, "_normalized_counts_grch38-r111.tsv"),
  sep = "\t", quote = FALSE, col.names = NA
)
```

**Challenged assumption**: *"Design formula `~ 1` is appropriate for a multi-lab atlas."*

`~ 1` corrects for sequencing depth only. It does NOT correct for batch effects from different labs, platforms, or preparation dates. Cross-tissue comparisons from 20 independent DESeq2 runs are **not on a common scale**. The atlas is appropriate for within-tissue comparisons and identifying tissue-specific markers but requires additional batch correction (e.g., ComBat-seq, limma::removeBatchEffect) before cross-tissue rank-order comparisons.

Document this limitation explicitly in `run_metadata.json`:
```json
{
  "warning": "design=~1 corrects sequencing depth only. Batch effects from multi-lab SRA data are not removed. Cross-tissue comparisons require additional batch correction."
}
```

---

## 5. Error Handling and Quality Filtering

### 5.1 DynamoDB State Machine

Two DynamoDB tables maintain all pipeline state:

**`rna-atlas-sample-status`**

| Attribute | Type | Description |
|---|---|---|
| `tissue` (PK) | String | Tissue identifier |
| `srr_id` (SK) | String | SRR accession number |
| `status` | String | `QUEUED → DOWNLOADING → DOWNLOADED → ALIGNING → ALIGNED / LOW_QUALITY / FAILED` |
| `failure_count` | Number | Retry counter (max 3) |
| `mapping_rate` | Number | STAR-reported mapping rate (populated after alignment) |
| `strandedness` | String | Inferred strandedness: `unstranded / forward / reverse` |
| `genome_release` | String | `ensembl-r111` |
| `star_version` | String | `2.7.10b` |
| `aligned_at` | String | ISO 8601 timestamp |

GSI on `status` enables O(1) tissue-level completion queries without full table scans.

**Idempotent writes**: All DynamoDB writes use conditional expressions:
```python
table.update_item(
    Key={"tissue": tissue, "srr_id": srr_id},
    UpdateExpression="SET #s = :new_status, mapping_rate = :rate, aligned_at = :ts",
    ConditionExpression="attribute_not_exists(#s) OR #s IN (:q, :dl, :al)",
    ExpressionAttributeNames={"#s": "status"},
    ExpressionAttributeValues={":new_status": "ALIGNED", ":rate": rate, ":ts": ts,
                                ":q": "QUEUED", ":dl": "DOWNLOADED", ":al": "ALIGNING"}
)
```

This prevents a re-queued job from overwriting `ALIGNED` with `ALIGNING`.

### 5.2 Quality Filtering Thresholds

Quality filtering occurs at **two points** — before and after alignment:

**Pre-alignment filter** (metadata-based, free): Applied during manifest construction
- File size: 200 MB–30 GB (SRA compressed). Files outside this range are skipped.
- Platform: Illumina only
- Library layout: PAIRED
- Organism: Homo sapiens

**Post-alignment filter** (from STAR logs, definitive):
```python
MAPPING_RATE_THRESHOLD = 0.70   # < 70% → LOW_QUALITY
MIN_UNIQUELY_MAPPED_READS = 5e6 # < 5M uniquely mapped reads → LOW_QUALITY
```

STAR `Log.final.out` provides both values. A sample is marked `LOW_QUALITY` in DynamoDB and its count file is NOT uploaded to S3. It is excluded from DESeq2 input automatically.

**Challenged assumption**: *"70% mapping rate threshold is correct."*

70% is a widely used heuristic but not universal. Considerations:
- Some valid tissues (e.g., microbiome-associated gut mucosa) have legitimately lower human mapping rates
- Non-human contamination (the SRA false-positive problem) typically produces <10% mapping rate
- Library-specific artifacts (rRNA contamination, adapter dimers) can produce 40–60% rates on otherwise valid samples

**Recommendation**: Set primary threshold at 60% (not 70%) and use a secondary `review` status for 60–70% samples. Flag these for manual review rather than automatic exclusion. For the full atlas run, inspect the distribution of mapping rates; a bimodal distribution (peak at >80% and peak at <30%) indicates the threshold is correctly separating signal from contamination.

### 5.3 Failure Handling by Failure Type

| Failure type | Detection | Response |
|---|---|---|
| Download failure (network timeout) | `prefetch` exit code ≠ 0 | Retry up to 3× with exponential backoff; then `FAILED` |
| SRA file not mirrored to S3 | `vdb-dump --info` | Flag `DOWNLOAD_SLOW_PATH`; use HTTPS fallback; alert |
| `fasterq-dump` failure (disk full) | Exit code ≠ 0 + disk usage > 95% | Mark `FAILED_DISK`; clean up; do not retry same worker |
| STAR alignment failure (OOM) | Exit code ≠ 0 + OOM kill | Mark `FAILED`; re-queue to larger instance type (if available) |
| Low mapping rate (<60%) | STAR `Log.final.out` | Mark `LOW_QUALITY`; exclude from normalization |
| Non-human data (false positive) | Mapping rate <10% | Mark `LOW_QUALITY`; log SRR ID for blacklist |
| Worker Spot interruption | SIGTERM | Save checkpoint state; SQS message re-queues automatically |
| DynamoDB write failure | `ConditionCheckFailedException` | Check existing status; retry if status is earlier state |
| Schema validation failure | `validate_reads_per_gene()` exception | Mark `FAILED`; alert (potential STAR version issue affecting all samples) |

**Dead Letter Queue**: SQS DLQ captures messages that fail processing 3 times. DLQ items trigger a CloudWatch alarm and are reviewed manually before reprocessing.

### 5.4 Spot Interruption Handling

AWS sends a SIGTERM 2 minutes before Spot reclamation. The worker must handle this:

```python
import signal, sys

def handle_sigterm(signum, frame):
    """AWS Spot interruption handler — 2-minute warning."""
    logger.warning(f"SIGTERM received — Spot interruption imminent for SRR {current_srr}")
    # Do NOT delete local scratch — let the OS clean up
    # Do NOT delete SQS message — let visibility timeout expire
    # Current sample will be re-processed by next worker (checkpoint logic handles it)
    sys.exit(1)

signal.signal(signal.SIGTERM, handle_sigterm)
```

The SQS message becomes visible again after the heartbeat stops refreshing. The next worker picks up the message and skips already-completed samples via S3+DynamoDB checkpoint. **No data is lost; at most one sample per batch requires re-alignment.**

---

## 6. Cost Analysis

### 6.1 Summary Range

| Scenario | Estimate |
|---|---|
| All On-Demand, no optimization | ~$2,200 |
| Spot baseline (well-configured) | **~$500–700 (target)** |
| Optimistic (Spot, same-AZ, S3 GW endpoint, no BAM) | ~$329 |
| Pessimistic (On-Demand, cross-AZ, BAM enabled, NAT gateway) | ~$3,483 |

The **10× range between optimistic and pessimistic is not theoretical** — it results from three specific, common configuration mistakes, described below.

### 6.2 Compute Cost Breakdown

| Component | Instance | Rate | Duration | Est. Cost |
|---|---|---|---|---|
| Index build (one-time) | `r6i.8xlarge` On-Demand | $2.02/hr | ~7 hours | ~$15 |
| Download/convert (7,250 samples) | `c6i.2xlarge` Spot | ~$0.08/hr | ~625 instance-hours | ~$50 |
| Alignment (7,250 ÷ 15 = 484 batches) | `r7a.2xlarge` Spot | ~$0.27/hr | ~1,100 instance-hours | ~$297 |
| Normalization (20 tissues) | `m6i.xlarge` On-Demand | ~$0.192/hr | ~50 instance-hours | ~$10 |
| **Compute subtotal** | | | | **~$372** |

**EBS scratch storage** (time-proportional):
700 GB × 50 concurrent workers × (22 hours / 730 hours/month) × $0.08/GB-month ≈ **$85**

**EFS index storage**: 29.5 GB × $0.16/GB-month × (1 month) ≈ **$5**

**S3 storage** (FASTQ: transient 30-day; counts: permanent ~500 GB total):
- FASTQ transient: 17 TB × $0.023/GB-month × (30/730) ≈ **$16**
- Count files (~500 GB) + normalized outputs (~5 GB): $0.023 × 505 GB ≈ **$12/month**

**Total estimated cost: ~$490; recommended budget: $600–700** to accommodate Spot price variability, failed samples requiring retries, and EFS provisioned throughput charges.

### 6.3 The Three Cost Catastrophes

These items are commonly omitted from estimates and each can individually dominate total spend.

#### Catastrophe 1: NAT Gateway for SRA Downloads (+$765)

Workers in private subnets accessing `s3://sra-pub-run-odp` (the NCBI public S3 bucket) without a VPC S3 Gateway Endpoint route through the NAT Gateway at **$0.045/GB × 17 TB = $765**.

**Mitigation** (Terraform one-liner, zero cost):
```hcl
resource "aws_vpc_endpoint" "s3" {
  vpc_id          = aws_vpc.main.id
  service_name    = "com.amazonaws.${var.region}.s3"
  route_table_ids = [aws_route_table.private.id]
}
```

This routes all S3 traffic — including SRA downloads — through the VPC endpoint at **$0**. Verify in AWS Cost Explorer after the smoke test that NAT Gateway data transfer charges are zero.

#### Catastrophe 2: Accidentally Enabling BAM Output (+$1,600/month)

BAM files for GRCh38 are typically 8–15 GB. If `--outSAMtype None` is omitted from any STAR invocation, 7,250 BAMs × 10 GB each = **72 TB** would accumulate in S3 Standard at $0.023/GB/month = **$1,657/month ongoing**.

**Mitigation** (non-negotiable): Every STAR invocation must include `--outSAMtype None`. Include this in:
1. Container entrypoint script (not as a variable — hardcoded)
2. Pre-production checklist item (verify BAM files are NOT produced in smoke test)
3. CloudWatch alarm on S3 bucket growth rate exceeding 1 TB/day (which BAMs would trigger)

#### Catastrophe 3: Cross-AZ Data Transfer (+$60–$90)

If the AutoScaling group spans multiple AZs and workers load the 29.5 GB STAR index from an EFS mount target or NFS server in a different AZ, each index load costs $0.01/GB × 29.5 GB = $0.295. Across 300 workers: **$88**.

**Mitigation**: Pin the ASG to the same AZ as the EFS mount target. Verify cross-AZ charges are $0 in Cost Explorer after smoke test.

### 6.4 Cost Controls

- **Spot price cap**: `max_price = "0.40"` in launch template prevents runaway costs during price spikes
- **EC2 Spot vCPU quota**: Default is 1,152 vCPUs in new accounts; competing workloads reduce effective availability. Request a quota increase to **800+ vCPUs** before production via AWS Service Quotas
- **Requester-pays verification**: Verify the requester-pays status of `sra-pub-run-odp` before production. At the time of publication (Kica et al. 2024), downloads were free to AWS requesters in the same region. This could change; a billing alert on unexpected S3 request charges is warranted
- **Daily cost budget**: Set an AWS Budget alert at $150/day — a daily budget breach indicates a runaway process (likely BAM output or NAT gateway misconfiguration)

---

## 7. Containerization and Reproducibility

### 7.1 Container Architecture: Three Images

**Challenged assumption**: *"One container image per stage is worth maintaining three separate images."*

**Defence**: Yes. The three stages have incompatible tool sets and different update cadences:

| Image | Tools | Registry | Reason for separation |
|---|---|---|---|
| `sra-downloader` | SRA Toolkit 3.1.1, AWS CLI, SRA S3 config | ECR | SRA toolkit releases independently |
| `star-aligner` | STAR 2.7.10b, Python worker, RSeQC | ECR | STAR and Python worker update together |
| `deseq2-normalizer` | R 4.3, DESeq2 1.42, BiocManager | ECR | Bioconductor release cycle is independent |

Updating DESeq2 requires rebuilding only `deseq2-normalizer` — not the STAR or download containers. A monolithic single image forces rebuilding and revalidating everything when any one tool changes.

### 7.2 Image Tagging and Versioning

```dockerfile
# star-aligner/Dockerfile
ARG STAR_VERSION=2.7.10b
ARG ENSEMBL_RELEASE=111
ARG SAMTOOLS_VERSION=1.18
ARG GIT_SHA=unknown

FROM ubuntu:22.04

LABEL org.opencontainers.image.revision="${GIT_SHA}" \
      pipeline.star.version="${STAR_VERSION}" \
      pipeline.genome.ensembl_release="${ENSEMBL_RELEASE}"

RUN wget -q https://github.com/alexdobin/STAR/releases/download/${STAR_VERSION}/STAR_${STAR_VERSION}.tar.gz \
    && tar -xzf STAR_${STAR_VERSION}.tar.gz \
    && mv STAR_${STAR_VERSION}/bin/Linux_x86_64_static/STAR /usr/local/bin/ \
    && rm -f STAR_${STAR_VERSION}.tar.gz

COPY scripts/worker.py /usr/local/bin/worker.py
ENTRYPOINT ["python3", "/usr/local/bin/worker.py"]
```

- Every image is tagged with `${GIT_SHA}` (40-character) and a semantic version on every merge to `main`
- The **`latest` tag is never used in production** — all Batch job definitions and ASG launch templates reference a specific `${GIT_SHA}`
- Production images receive a `prod-YYYYMMDD` tag that exempts them from ECR lifecycle deletion rules — preserving the exact image used to generate the published atlas

**SRA S3-direct configuration baked into container image**:
```dockerfile
RUN mkdir -p /root/.ncbi && cat > /root/.ncbi/user-settings.mkfg << 'EOF'
/repository/remote/main/AWS/root = "s3://sra-pub-run-odp"
EOF
```

### 7.3 Provenance: `run_metadata.json`

A first-class output artifact per tissue (not a log file):

```json
{
  "run_id": "atlas-v1-20260318",
  "tissue": "liver",
  "genome_release": "ensembl-r111",
  "fasta_source": "Homo_sapiens.GRCh38.dna.primary_assembly.fa",
  "fasta_md5": "<md5sum>",
  "gtf_source": "Homo_sapiens.GRCh38.111.gtf",
  "gtf_md5": "<md5sum>",
  "star_version": "2.7.10b",
  "deseq2_version": "1.42.0",
  "sample_count_aligned": 187,
  "sample_count_low_quality": 23,
  "sample_count_failed": 4,
  "normalization_method": "DESeq2-vst",
  "design_formula": "~ 1",
  "mapping_rate_threshold": 0.60,
  "warning": "design=~1 corrects sequencing depth only. Batch effects from multi-lab SRA data are NOT removed. Cross-tissue comparisons require additional batch correction (e.g., ComBat-seq)."
}
```

Output filenames embed the genome release version: `liver_normalized_counts_grch38-r111.tsv`. This ensures a genome release update produces a distinct set of files rather than silently overwriting the previous atlas.

---

## 8. Testing Approach

### 8.1 Stage 1: Local Docker Validation (<1 hour, ~$0)

Before any AWS resource allocation, validate all three containers locally against small SRA files (<1 GB).

**Critical smoke test checklist (items specific to common failure modes):**

- [ ] STAR runs in `--quantMode GeneCounts` mode — **NOT** `--soloType CB_UMI_Simple`
- [ ] `--outSAMtype None` confirmed — no BAM files produced (check output directory for .bam files)
- [ ] `--genomeLoad LoadAndKeep` succeeds with `--shm-size 35g` (will fail silently or crash with default 64 MB `/dev/shm`)
- [ ] `fasterq-dump` (not `fastq-dump`) is invoked
- [ ] SRA S3-direct config is active: `vdb-dump --info SRR_ID | grep Location` shows `s3://sra-pub-run-odp`
- [ ] `validate_reads_per_gene()` passes on STAR output
- [ ] Strandedness inference (`infer_experiment.py`) runs and returns a valid value
- [ ] Count file appears in S3 after successful alignment
- [ ] DynamoDB status transitions correctly: `QUEUED → ALIGNING → ALIGNED`
- [ ] Checkpoint skip logic correctly skips already-uploaded SRR IDs on re-run
- [ ] DESeq2 script reads STAR count columns — not Salmon quant.sf files

### 8.2 Stage 2: AWS Smoke Test (<1 day, <$20)

5 curated SRR IDs with known properties:

| SRR ID | Properties | Expected outcome |
|---|---|---|
| Known-good liver sample, ~2 GB | Forward-stranded | `ALIGNED`, mapping ≥ 70%, correct column 3 selected |
| Known-good kidney sample, ~10 GB | Reverse-stranded | `ALIGNED`, mapping ≥ 70%, correct column 4 selected |
| Known-good brain sample, ~500 MB | Unstranded | `ALIGNED`, mapping ≥ 70%, correct column 2 selected |
| Known non-human (mouse) SRR | SRA metadata says "human" | `LOW_QUALITY`, mapping < 10% |
| Truncated/corrupted SRR file | Simulated download failure | `FAILED` after 3 retries; appears in SQS DLQ |

**Additional infrastructure validations:**
- **Spot interruption simulation**: Manually terminate one alignment instance mid-job. Verify: (1) SIGTERM handler fires cleanly, (2) SQS message becomes re-processable, (3) checkpoint logic skips completed samples on restart
- **Cost anomaly check**: After smoke test, verify in AWS Cost Explorer: NAT Gateway charges = $0, cross-AZ transfer charges = $0
- **Disk saturation test**: Submit a sample with a known-large FASTQ expansion. Confirm CloudWatch disk alarm fires at 85% capacity

### 8.3 Stage 3: Per-Tissue Pilot (1 week, <$100)

Run 2 tissues end-to-end (liver and brain recommended):
- 30–40 samples per tissue through full pipeline
- DESeq2 normalization with the rewritten `DESeqDataSetFromMatrix()` script
- Scientific validation:

```r
mat <- read.table("liver_normalized_counts_grch38-r111.tsv", sep="\t", header=TRUE)
stopifnot(nrow(mat) > 50000)           # adequate gene count
stopifnot(ncol(mat) >= 25)             # adequate sample count
stopifnot(all(mat >= 0))               # no negative normalized counts
stopifnot(var(colSums(mat)) < 1e10)    # size factors applied (columns roughly equalized)
```

**Cross-reference with GTEx v10**: Pearson r > 0.80 on log2-transformed median expression vs. GTEx v10 median TPM for liver. r < 0.80 indicates a systematic error (wrong count column, wrong STAR parameters, GTF version mismatch, DESeq2 rewrite error).

**Tissue-specific marker validation**:
- Liver: ALB (ENSG00000163631), CYP3A4, APOB must be in top 100 expressed genes
- Brain: MBP, GFAP, SNAP25 must be highly expressed; liver markers must not rank highly

### 8.4 Stage 4: Scalability Test (2 days, <$200)

Run 5 tissues in parallel. Measure:
- Actual median alignment time per sample (update cost model)
- EBS throughput saturation (CloudWatch `VolumeWriteBytes` — if saturated, 500 MB/s may be insufficient)
- SQS heartbeat health — confirm `ChangeMessageVisibility` succeeds for 8+ hour jobs
- Spot interruption rate — if >10%, evaluate regional fallback or instance type diversity
- Actual per-tissue cost vs. estimate; scale projections before committing to full production

### 8.5 Stage 5: Full Production (20 tissues, ~$600)

Launch all 20 tissues concurrently. Monitor continuously:
- Step Functions execution dashboard (one execution per tissue)
- CloudWatch: mapping rate distribution, queue depth, disk utilization
- DynamoDB scans for stuck samples (no status update in >12 hours)
- AWS Cost Explorer daily (alert on NAT Gateway, cross-AZ, or storage anomalies)

---

## 9. Critical Risks Not Covered by Standard Plans

### Risk 1: SRA Metadata False Positives at Scale

The problem statement acknowledges that SRA metadata queries return false positives (non-human data labeled as human). At 7,250 samples, even a 2% false positive rate = **145 non-human alignments**. These consume compute and pollute the mapping rate distribution.

**Mitigation**: The post-alignment 60% mapping rate threshold catches most non-human samples (mapping rate typically <10% for mouse data against GRCh38). However, some primate samples (chimpanzee, gorilla) may achieve 85–95% mapping rates due to high sequence similarity. These will silently pass quality filters and contribute expression noise to the atlas.

**Recommendation**: Log all SRR IDs with mapping rates >80% but with unusual per-sample gene count distributions (e.g., fewer than 10,000 genes detected) for manual review. A human sample should detect 15,000–25,000 expressed genes. Fewer than 10,000 suggests either a failed preparation or a non-human sample with high genomic similarity.

### Risk 2: `toplevel.fa` vs. `primary_assembly.fa` — The STAR Version Sensitivity

STAR's index size for the same genome changes between STAR versions because `sjdbOverhang` and splice junction compression algorithms change. The HPC scripts' 168 GB index was built with STAR 2.7.8a using `toplevel.fa`. STAR 2.7.10b with `primary_assembly.fa` and `sjdbOverhang 100` produces a ~29.5 GB index that fits in 64 GB RAM.

**Risk**: If the wrong FASTA or an older STAR version is used for index construction, workers will run out of RAM during alignment with no clear error message (OOM is often silent in Docker without memory limit configuration).

**Mitigation**: Embed genome release and STAR version in the EFS mount path. Document the exact build command with `--limitGenomeGenerateRAM 60000000000` (60 GB limit) to force early failure if the index would exceed RAM rather than OOM silently.

### Risk 3: Single-Cell Libraries Mislabeled as Bulk in SRA

Some SRA entries labeled as bulk RNA-seq are actually single-cell or single-nucleus libraries. These will align to the reference genome (human genome is human genome) and achieve acceptable mapping rates, but the read depth per "cell" is extremely low, producing a count matrix that appears valid but is scientifically meaningless for bulk atlas purposes.

**Detection**: Single-cell libraries typically produce: (1) high number of reads per sample (>100M), but (2) count matrix with very high sparsity (>50% of genes have 0 counts), and (3) unusual library size factors (column sums vary by 10–100× across samples rather than 2–5×).

**Mitigation**: The DESeq2 pre-filter `colSums(count_matrix) >= 1e6` catches severely undersequenced samples. Add a gene complexity filter: `colSums(count_matrix > 0) >= 10000` (fewer than 10,000 expressed genes indicates a failed or misclassified sample). Flag samples failing this post-alignment filter for manual review before normalization.

### Risk 4: Ensembl Release Version Mismatch

The GTF file must match the Ensembl release version of the gene annotations. Using GTF Release 111 with FASTA Release 110 (or vice versa) produces alignment with slightly mismatched coordinates, causing some reads to fall outside annotated exons and producing systematic undercounting.

**Mitigation**: Both FASTA and GTF must be from the same Ensembl release. Record their MD5 checksums in `run_metadata.json`. The STAR index build command should explicitly specify both files; any change to either file invalidates the index and requires a rebuild.

### Risk 5: SQS Message Ordering and Duplicate Processing at Scale

SQS Standard guarantees at-least-once delivery, not exactly-once. Under high throughput, duplicate message delivery can occur even without Spot interruptions. Two workers could process the same SRR ID simultaneously.

**Mitigation**: DynamoDB conditional writes prevent duplicate status records. The worker must check DynamoDB status *before* starting alignment:
```python
if get_dynamo_status(srr_id) in ("ALIGNED", "LOW_QUALITY"):
    logger.info(f"Sample {srr_id} already processed; skipping")
    continue
```
This check is not fully atomic — a race condition exists between the check and the ALIGNING write. Use a DynamoDB conditional write to claim the sample:
```python
try:
    table.update_item(
        Key={"tissue": tissue, "srr_id": srr_id},
        UpdateExpression="SET #s = :aligning",
        ConditionExpression="#s = :queued",  # only one worker wins
        ...
    )
except ConditionalCheckFailedException:
    skip  # another worker claimed this sample
```

---

## 10. Infrastructure as Code: Terraform

All infrastructure is defined in Terraform. The deployment includes:

```hcl
module "vpc" {
  source = "./modules/vpc"
  # Single AZ — critical for cross-AZ cost control and EFS alignment
  availability_zones = ["us-east-1a"]
}

module "efs" {
  source = "./modules/efs"
  # One Zone EFS in same AZ as ASG
  availability_zone = "us-east-1a"
  # Provisioned throughput: 300 MB/s for concurrent index loads during worker surge
  throughput_mode = "provisioned"
  provisioned_throughput_in_mibps = 300
}

module "alignment_asg" {
  source = "./modules/asg"
  instance_type    = "r7a.2xlarge"
  spot_max_price   = "0.40"
  min_size         = 0
  max_size         = 100    # 100 × 8 vCPU = 800 vCPU (requires quota increase)
  subnets          = [module.vpc.private_subnet_ids["us-east-1a"]]
  ebs_volume_size  = 700
  ebs_throughput   = 500
  shm_size         = "35g"
}

resource "aws_vpc_endpoint" "s3" {
  vpc_id          = module.vpc.vpc_id
  service_name    = "com.amazonaws.us-east-1.s3"
  route_table_ids = [module.vpc.private_route_table_id]
}

resource "aws_sqs_queue" "alignment_queue" {
  visibility_timeout_seconds = 43200  # 12 hours — not the 30-second default
  message_retention_seconds  = 1209600  # 14 days
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.alignment_dlq.arn
    maxReceiveCount     = 3
  })
}
```

All tunable parameters (concurrency, thresholds, instance types) are stored in **SSM Parameter Store** and read at runtime — no Terraform redeployment required for operational tuning.

---

## 11. Pre-Production Deployment Checklist

**Infrastructure:**
- [ ] VPC S3 Gateway Endpoint deployed; NAT Gateway charges = $0 confirmed in smoke test
- [ ] ASG subnets pinned to single AZ (us-east-1a); cross-AZ transfer = $0 confirmed
- [ ] EC2 Spot vCPU quota requested: 800+ vCPUs via AWS Service Quotas console
- [ ] Spot price cap `max_price = "0.40"` set in launch template
- [ ] SQS visibility timeout: 43200 seconds (12 hours); DLQ configured with maxReceiveCount=3
- [ ] EBS volumes: 700 GB GP3 at 500 MB/s; CloudWatch alarm at 85% disk utilization
- [ ] EFS provisioned at 300 MB/s; EFS mount target in same AZ as ASG
- [ ] Docker `--shm-size 35g` (or `linuxParameters.sharedMemorySize = 35840`) in job definition
- [ ] AWS Budget alert configured at $150/day

**Pipeline correctness:**
- [ ] STAR configured with `--quantMode GeneCounts` and `--outSAMtype None` — verified in smoke test
- [ ] STAR NOT using `--soloType CB_UMI_Simple` (verify by checking STAR output directory for `_STARsolo/` folder — must not exist)
- [ ] STAR index built from `primary_assembly.fa` (not `toplevel.fa`); index size ~29.5 GB confirmed
- [ ] `fasterq-dump` used (not legacy `fastq-dump`) — verify by checking for `-e 8` parallelism
- [ ] Strandedness inference (`infer_experiment.py`) runs per sample; result stored in DynamoDB
- [ ] DESeq2 script uses `DESeqDataSetFromMatrix()` reading STAR `ReadsPerGene.out.tab` files — not `tximport` / Salmon
- [ ] `validate_reads_per_gene()` fires before every DynamoDB write
- [ ] SRA S3-direct config in `sra-downloader` image: `vdb-dump --info SRR_ID | grep Location` shows `s3://sra-pub-run-odp`
- [ ] SQS heartbeat thread renews visibility every 30 minutes

**Reproducibility:**
- [ ] Container images tagged with `${GIT_SHA}` — no `latest` in any job definition or ASG launch template
- [ ] Production images tagged `prod-YYYYMMDD` (exempt from ECR lifecycle deletion)
- [ ] `run_metadata.json` generated per tissue with FASTA and GTF MD5 checksums
- [ ] Output filenames include Ensembl release version (e.g., `_grch38-r111.tsv`)

**Scientific validation:**
- [ ] GTEx v10 Pearson correlation ≥ 0.80 for ≥ 3 pilot tissues
- [ ] Tissue-specific marker genes verified (liver: ALB, CYP3A4; brain: MBP, GFAP)
- [ ] Strandedness validated via `infer_experiment.py` — consistent within each pilot tissue
- [ ] No BAM files produced during smoke test (verify S3 bucket contents)
- [ ] Requester-pays status of `sra-pub-run-odp` verified before production run

---

## 12. What This Plan Does Not Solve (Known Limitations)

1. **Batch effects across labs**: `DESeq2 ~ 1` does not remove batch effects. The atlas is appropriate for within-tissue comparisons. Cross-tissue comparisons require additional batch correction (ComBat-seq, limma), which is outside the scope of this pipeline but must be documented prominently.

2. **SRA data provenance uncertainty**: NCBI SRA metadata is user-submitted and imperfect. ~2–5% of selected samples may be mislabeled by species, library type, or tissue. The pipeline mitigates this with mapping rate filtering and gene complexity checks but cannot achieve 100% purity without manual curation.

3. **GRCh38 alternate haplotype exclusion**: Using `primary_assembly.fa` excludes alternate haplotypes. For populations with significant divergence from the GRCh38 reference, this produces systematic mapping biases. For a general-purpose atlas, this is an acceptable trade-off; for population-specific analyses, the index should be rebuilt with HLA or other population-specific alt loci.

4. **Long-read RNA-seq incompatibility**: The pipeline assumes Illumina short-read data (confirmed by SRA metadata filtering). STAR can align PacBio/ONT long reads but requires different parameters (`--alignIntronMax` scaling). Any future inclusion of long-read data requires a separate pipeline configuration.

5. **Transcript-level resolution**: STAR `--quantMode GeneCounts` produces gene-level counts only. Transcript-level isoform quantification (required for splicing analysis) requires Salmon or STAR `--quantTranscriptome` mode, which is not covered here.
