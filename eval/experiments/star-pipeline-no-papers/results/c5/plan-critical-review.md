# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Critical Review

> **Analytical stance**: This document is an adversarial review. Every design decision is stress-tested, hidden failure modes are surfaced, and weak assumptions are named. Where the HPC reference scripts contain errors, those errors are identified precisely. Where the proposed AWS design has vulnerabilities, they are described with enough specificity to actually fix them. The goal is to prevent expensive mistakes before a single dollar is spent in production.

---

## 0. Autopsy of the HPC Reference Scripts

The `star_pipeline/` SLURM scripts are described as reference implementations. A careful reading reveals four fundamental errors that must not survive into the AWS design.

### Error 1: `star.slurm` runs STARsolo — single-cell mode — on bulk RNA-seq data

```bash
STAR --genomeDir "$INDEX" --readFilesIn "$DIR_DATA"/"$i"_2.fastq "$DIR_DATA"/"$i"_1.fastq \
  --soloCBwhitelist None \
  --soloType CB_UMI_Simple \
  --outSAMtype BAM SortedByCoordinate \
  --outSAMattributes CR UR CY UY CB UB \
  --outFileNamePrefix STAR_"$i"
```

`--soloType CB_UMI_Simple` activates STARsolo — STAR's single-cell RNA-seq module. It expects reads carrying cell barcodes and UMIs. Bulk RNA-seq reads from the SRA carry no such tags. The `--quantMode GeneCounts` option (correctly specified in the task description) is entirely absent. The `--outSAMattributes CR UR CY UY CB UB` flags produce CB/UB fields that will be null for bulk data. **This script produces scientifically invalid output for its stated purpose.** Following it produces a sorted BAM and no gene counts, not the `ReadsPerGene.out.tab` files the atlas requires.

Additionally, `--outSAMtype BAM SortedByCoordinate` is catastrophically expensive at atlas scale: 7,250 samples × ~10 GB per BAM = 72 TB in S3 Standard = **$1,657/month in ongoing storage costs** from a single missed flag. The AWS pipeline must hard-code `--outSAMtype None`.

### Error 2: `sra.slurm` uses the legacy `fastq-dump`

```bash
fastq-dump --split-files  -v "$i"
```

`fastq-dump` is the legacy serial FASTQ extractor. `fasterq-dump` (note the extra `r`) is the modern multi-threaded replacement with 4–6× throughput improvement. For 7,250 samples with a median 38 GB FASTQ output per sample, the aggregate time cost of the wrong tool is approximately 10–20 additional wall-clock hours across the full dataset.

### Error 3: `star_index.slurm` uses `toplevel.fa`, requiring 168+ GB RAM

```bash
STAR --runThreadN 8 --runMode genomeGenerate --genomeDir "$INDEX" \
  --genomeFastaFiles "$REF"/Homo_sapiens.GRCh38.dna.toplevel.fa \
  --limitGenomeGenerateRAM 168632691637
```

`Homo_sapiens.GRCh38.dna.toplevel.fa` includes every unplaced scaffold, unlocalized contig, and alternate haplotype. The resulting STAR index is 85–168 GB depending on the STAR version. This requires alignment workers with ≥180 GB RAM — a memory-optimized EC2 instance costing approximately $0.85/hr at Spot prices vs. ~$0.27/hr for an instance that handles the 29.5 GB primary assembly index.

The correct reference is **`Homo_sapiens.GRCh38.dna.primary_assembly.fa` (Ensembl Release 111)**. The primary assembly contains all chromosomes and standard unplaced scaffolds without redundant alternate haplotypes. STAR index size: ~29.5 GB. Fits in 64 GB RAM with ample headroom. **Using `toplevel.fa` in production would inflate compute costs by approximately 3× on memory-optimized instances.**

### Error 4: The DESeq2 script is incompatible with STAR output

```r
txi = tximport(files, type="salmon", tx2gene=tx2gene)
dds = DESeqDataSetFromTximport(txi, ...)
```

The R script reads Salmon `quant.sf` files via `tximport`. STAR `--quantMode GeneCounts` produces `ReadsPerGene.out.tab` files — a completely different format from a completely different quantification tool. The existing script **cannot process STAR output**. It must be rewritten from scratch using `DESeqDataSetFromMatrix()`. This is not a minor fix; it is a complete reimplementation of the downstream normalization step.

**Summary**: All four reference scripts contain errors that would produce incorrect results or unacceptable costs if followed. They are exploratory research prototypes, not production-ready baselines.

---

## 1. Architecture: Core Design and What Could Kill It

### 1.1 Proposed AWS Architecture

```
NCBI SRA (public S3, us-east-1: s3://sra-pub-run-odp)
  ↓
[Stage 1: Download + Convert — AWS Batch, c6i.2xlarge Spot]
  prefetch + fasterq-dump → paired FASTQ → S3
  ↓
[Stage 2: Alignment — EC2 Spot ASG, r7a.2xlarge]
  STAR 2.7.10b (--quantMode GeneCounts --outSAMtype None)
  + RSeQC infer_experiment.py (strandedness detection)
  → ReadsPerGene.out.tab → S3
  ↓
[Stage 3: Normalization — AWS Batch, m6i.xlarge On-Demand]
  DESeq2 (R) → normalized_counts_{tissue}_grch38-r111.tsv → S3
```

**Infrastructure layer:**

| Component | AWS Service | Justification |
|---|---|---|
| Job routing | SQS Standard queues (per tissue) | Simple, reliable, proven at scale |
| Stage dependencies | AWS Step Functions Express | Makes quality gates and tissue completion explicit |
| State persistence | DynamoDB | Per-sample status, idempotent writes, retry tracking |
| STAR index | Amazon EFS One Zone (same AZ as ASG) | Managed, versioned, read-only mounts |
| Scratch storage | EBS GP3 700 GB at 500 MB/s | Per-sample I/O bound by fasterq-dump |
| S3 access | VPC Gateway Endpoint | Avoids $765 NAT Gateway charge |
| IaC | Terraform | Reproducibility, state management |
| Monitoring | CloudWatch alarms | Mapping rates, disk saturation, cost |

### 1.2 The Strongest Argument Against This Architecture

**Challenging assumption**: *"This 3-stage AWS architecture is the right tool for a one-time atlas run."*

Here is the steel-man counter-argument for a **simpler single-stage design**:

- 7,250 samples is not actually a large workload. At 15 samples per worker and 50 concurrent workers, the entire alignment completes in under 24 hours.
- Step Functions adds approximately 40 hours of engineering time to design, implement, and debug. For a one-time run that completes in 24 hours, the complexity/benefit ratio is poor.
- A simpler design: one EC2 instance type (`r7a.2xlarge`), one SQS queue, workers that do download + alignment in a single step. STAR memory is always reserved; download is fast enough (S3 direct access) that idle time per sample is 3–5 minutes out of 30–90 minutes total.
- The main argument for stage separation — "waste expensive RAM during download" — is worth ~$40–60 across the full run. That buys approximately 30 minutes of an engineer's time.

**Decision**: Despite the above argument, the 3-stage design is retained. The rationale is not cost efficiency but **operational correctness**: the quality-gate Lambda between Stage 1 and Stage 2 (checking strandedness, file integrity) is genuinely hard to implement correctly in a single-stage worker without race conditions on Spot interruption. Stage separation makes the checkpoint/resume logic cleaner at the cost of S3 transit for FASTQ files (~$50 extra). Accept the trade.

**If pressed for simplicity**: Use the single-stage design with per-sample checkpointing in DynamoDB. The pipeline still requires exactly the same DynamoDB state machine; it just runs in one worker type instead of two.

### 1.3 Why Step Functions Specifically?

**Challenging assumption**: *"Step Functions is better than Apache Airflow or a purpose-built pipeline manager (Nextflow, Snakemake)."*

| Option | Setup time | Operational burden | Audit trail | AWS-native |
|---|---|---|---|---|
| **Step Functions Express** | 4–8 hours | Minimal (serverless) | CloudTrail | Yes |
| Nextflow on AWS Batch | 8–16 hours | Moderate | Nextflow Tower logs | Partial |
| Apache Airflow (MWAA) | 16–24 hours | High | Airflow UI | MWAA managed |
| AWS Batch + Lambda (custom) | 8–12 hours | Low | Custom logs | Yes |

Nextflow is arguably the better scientific choice: it has native SRA download support (`nf-core/fetchngs`), an established RNA-seq pipeline (`nf-core/rnaseq`) that handles strandedness inference and STAR alignment with proven parameter handling, and a strong bioinformatics community maintaining it. The counter-argument is that nf-core/rnaseq includes many steps not needed for an atlas (MultiQC, trimming, bigwig generation), adding latency and complexity for marginal benefit. **For a clean custom pipeline, Step Functions + SQS is appropriate. For a pipeline that needs to be maintained and extended long-term, invest in Nextflow.**

---

## 2. Pipeline Orchestration

### 2.1 SQS Configuration: The Default Timeout Will Cause Silent Data Duplication

**This is the single most common SQS configuration error at scale.**

The default SQS visibility timeout is 30 seconds. A realistic worst-case sample processes as follows:
- prefetch 30 GB SRA file: ~90 minutes (at ~5 MB/s sustained via HTTPS fallback)
- fasterq-dump to FASTQ: ~25 minutes
- STAR alignment: ~90 minutes (STAR with 30 GB library + 8 threads on r7a.2xlarge)
- **Total: ~3.5–5 hours per sample, up to 9–10 hours for a 15-sample batch**

With a 30-second visibility timeout, the SQS message becomes visible again 30 seconds after receipt, causing a second worker to pick up the same batch while the first is still running. Result: duplicated compute, duplicated DynamoDB writes (some will fail), and duplicated S3 uploads. The DynamoDB conditional expressions prevent actual data corruption, but wasted compute is real.

**Required configuration** (non-negotiable):
- Initial visibility timeout: **43,200 seconds (12 hours)**
- SQS receive message wait time: 20 seconds (long polling)
- Worker heartbeat: renew visibility every 30 minutes from a background thread

```python
import threading, time, boto3

def sqs_heartbeat(sqs_client, queue_url, receipt_handle,
                  interval: int = 1800, extension: int = 43200,
                  stop_event: threading.Event = None):
    """Renews SQS message visibility every 30 minutes.
    Called in a daemon thread from the main worker process."""
    while not stop_event.is_set():
        time.sleep(interval)
        if stop_event.is_set():
            break
        try:
            sqs_client.change_message_visibility(
                QueueUrl=queue_url,
                ReceiptHandle=receipt_handle,
                VisibilityTimeout=extension
            )
        except sqs_client.exceptions.MessageNotInflight:
            break  # message already deleted or expired — stop heartbeat
```

### 2.2 Worker Batch Granularity: 15 Samples per Container

**Trade-off analysis:**

Loading STAR's 29.5 GB genome index takes approximately 8 minutes (`--genomeLoad LoadAndKeep`).

| Granularity | Index loads | Wasted compute (8 min/load) | Risk |
|---|---|---|---|
| 1 sample/job | 7,250 | 967 hours | Clean failure isolation |
| 5 samples/job | 1,450 | 193 hours | Acceptable risk |
| **15 samples/job** | **484** | **65 hours** | **Spot interruption re-runs up to 14 samples** |
| 50 samples/job | 145 | 19 hours | One 30 GB sample stalls the batch for hours |

**Recommendation: 15 samples per container.** This is the same conclusion reached empirically in the published literature for this workload.

**Critical risk**: If one sample in a 15-sample batch causes a container crash (e.g., STAR OOM, disk full), up to 14 previously aligned samples in that batch must be re-aligned. Per-sample checkpointing (DynamoDB + S3 check before processing each SRR ID) ensures the re-run only reprocesses the failed sample — the 14 completed ones are skipped. This checkpoint logic is **mandatory** and must be tested explicitly.

**Docker shared memory — the most commonly missed configuration item for STAR on containers:**

`--genomeLoad LoadAndKeep` requires STAR to write its genome index to `/dev/shm` (shared memory). Docker's default `/dev/shm` is 64 MB. A 29.5 GB index requires at minimum 30 GB of shared memory. Without this configuration, STAR will either crash with an obscure mmap error or silently fall back to loading the index from disk on every alignment.

AWS Batch job definition (required):
```json
{
  "linuxParameters": {
    "sharedMemorySize": 35840
  }
}
```

(35840 MiB = 35 GB; provides margin above the 29.5 GB index size.)

**This single missing parameter is the most common silent failure mode for STAR in Docker. It will not appear in STAR logs as a clear error — it will manifest as anomalously long alignment times or crashes.**

### 2.3 Worker Lifecycle with Prefetch Pipelining

```
[T=0:00]   Container starts
[T=0:01]   Mount EFS read-only → /mnt/efs/star-index/GRCh38/ensembl-r111/star-2.7.10b/
[T=0:04]   STAR --genomeLoad LoadAndKeep → loads 29.5 GB index into shared memory (~8 min)

[T=0:12]   Begin processing batch of 15 SRR IDs:

  For sample N (while STAR is aligning sample N-1):
    [background] prefetch SRR_{N+1} → /scratch/sra/   ← overlap I/O with CPU
    fasterq-dump --split-files -e 8 SRR_N → /scratch/fastq/
    infer_experiment.py (RSeQC, 200k read subsample) → strandedness
    STAR --genomeDir /mnt/efs/... --readFilesIn ... \
         --quantMode GeneCounts \
         --outSAMtype None \
         --outFileNamePrefix /scratch/star_out/SRR_N \
         --runThreadN 8 \
         --outReadsUnmapped None
    validate_reads_per_gene(/scratch/star_out/SRR_N/ReadsPerGene.out.tab)
    aws s3 cp ReadsPerGene.out.tab s3://{bucket}/counts/{run_id}/{tissue}/{SRR_N}/
    verify S3 ETag matches local MD5
    dynamo.put_item(SRR_N, status=ALIGNED, mapping_rate=..., strandedness=...)
    rm -rf /scratch/fastq/{SRR_N}/ /scratch/sra/{SRR_N}.sra

[T=~5:30]  All 15 samples done
[T=5:31]   STAR --genomeLoad Remove
[T=5:32]   Container exits; delete SQS message
```

### 2.4 Stage Dependency: When Does DESeq2 Fire?

DESeq2 normalization requires a minimum sample count to be scientifically valid. The `estimateSizeFactors()` function with `~ 1` design is stable with as few as 5–10 samples, but the atlas target is 100–200 good-quality samples per tissue.

**Trigger logic**: A Lambda polls DynamoDB every 15 minutes (EventBridge rule) per tissue. It fires DESeq2 only when:
1. All queued/processing samples for the tissue have reached a terminal status (`ALIGNED`, `LOW_QUALITY`, `FAILED`), OR
2. The count of `ALIGNED` samples exceeds 150 (early trigger to avoid waiting for long-tail processing)

The second trigger ensures that tissues with heavy quality filtering (many `LOW_QUALITY` samples) don't stall indefinitely waiting for samples that will never complete to specification.

---

## 3. Resource Management

### 3.1 Instance Selection

| Stage | Instance | vCPU | RAM | Spot price | Justification |
|---|---|---|---|---|---|
| Download/Convert | `c6i.2xlarge` | 8 | 16 GB | ~$0.08/hr | Network I/O bound; minimal RAM needed |
| Alignment | `r7a.2xlarge` | 8 | 64 GB | ~$0.27/hr | 29.5 GB index + 8 physical cores (AMD EPYC) |
| Normalization | `m6i.xlarge` | 4 | 16 GB | On-Demand $0.192/hr | DESeq2 matrix for ~200 samples × 60k genes ≈ 1 GB; predictable workload |

**Challenge to `r7a.2xlarge` over `r6i.2xlarge`:**

The `r6i.2xlarge` has 8 vCPUs via hyper-threading (4 physical cores) at ~$0.13/hr Spot. The `r7a.2xlarge` has 8 physical AMD EPYC cores at ~$0.27/hr. STAR alignment is CPU-intensive and benefits from physical core count over hyper-threaded count. With `--runThreadN 8`, the 7a runs approximately 30–40% faster, giving a per-sample cost that is roughly equivalent. The recommendation for `r7a.2xlarge` over `r6i.2xlarge` holds.

**Alternative worth flagging for future atlas versions**: `r8g.2xlarge` (Graviton 4, ARM, 8 physical cores, 64 GB, ~$0.18/hr Spot). The ARM advantage is real but requires building STAR from source — STAR ships x86_64 binaries only. For a first production run, the added complexity of an ARM build is unjustified. Document this as a cost optimization target for atlas v2.

**Spot availability risk**: `r7a.2xlarge` is a memory-optimized instance in a single family. If Spot capacity runs low, the AutoScaling group stalls. **Mitigation**: Add a second instance type (`r6i.2xlarge` as fallback) in the launch template's Spot instance diversification list. Allow up to 20% of capacity from the fallback type.

### 3.2 EBS Scratch Storage

**Required size per alignment worker: 700 GB GP3 at 500 MB/s provisioned throughput.**

| Component | Median | Worst case (30 GB SRA, 17× expansion) |
|---|---|---|
| Compressed SRA | 5 GB | 30 GB |
| FASTQ (7.5× median, 17× worst) | ~38 GB | ~510 GB |
| fasterq-dump temp files (~50% of FASTQ) | ~19 GB | ~255 GB |
| STAR working scratch | ~8 GB | ~8 GB |
| **Total** | **~70 GB** | **~803 GB** |

The 17× expansion factor occurs in high-PCR-duplication libraries. At 7,250 samples, a 0.5% occurrence rate = 36 samples that can cause disk-full failures on an undersized volume. 700 GB handles the 99th percentile without hitting the 803 GB worst case (the FASTQ and temp files for worst-case samples partially overlap in timing).

**Why 500 MB/s GP3?** `fasterq-dump` writes FASTQ serially. At the default 125 MB/s GP3 throughput, writing a 510 GB FASTQ takes 68 minutes — comparable to the STAR alignment time itself. At 500 MB/s, the same write takes 17 minutes. The incremental cost is $0.04/GB-month × 700 GB × (provisioned above baseline) ≈ small but throughput impact is substantial.

**CloudWatch disk alarm at 85% (595 GB)**: alert on disk saturation. If usage hits 95% (665 GB), the worker abandons the current sample, marks it `FAILED_DISK` in DynamoDB, and continues with the next sample in the batch.

### 3.3 STAR Genome Index: Build Once, Distribute via EFS

**Index build (one-time, run before production):**

```bash
STAR \
  --runMode genomeGenerate \
  --runThreadN 16 \
  --genomeDir /data/star-index/GRCh38/ensembl-r111/star-2.7.10b/ \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.primary_assembly.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
  --sjdbOverhang 100
```

Instance for index build: `r6i.8xlarge` On-Demand (256 GB RAM, 32 vCPU). Duration: ~7 hours. Cost: ~$15. Run once; upload to EFS at the version-encoded path below.

**EFS mount path encodes all version-determining parameters:**
```
/mnt/efs/star-index/GRCh38/ensembl-r111/star-2.7.10b/
```

Workers mount EFS read-only. This path design makes the reference explicit: the EFS contains exactly what genome, annotation, and STAR version were used. If a second atlas version uses GRCh38 + Ensembl r113, it mounts a different EFS path without touching the original.

**EFS vs. S3-direct copy trade-off:**

For 15-sample worker batches (runtime ~7.5 hours), the one-time 90-second S3 index copy startup cost is <0.3% of total runtime. S3-direct is simpler and more resilient (no AZ pinning required, no SPOF). EFS is recommended for its read-many semantics and managed throughput, but if the EFS mount shows reliability issues during the pilot, switch to S3-direct copy at container start.

**AZ pinning is mandatory for EFS**: EFS One Zone costs $0.16/GB-month vs. EFS Standard $0.30/GB-month. One Zone has one AZ — the ASG must be pinned to the same AZ. If the ASG spans multiple AZs, cross-AZ EFS access costs $0.01/GB × 29.5 GB/load × N loads. Verify AZ pinning in Terraform: `aws_autoscaling_group.availability_zones = [var.efs_az]`.

---

## 4. Data Flow and Storage

### 4.1 S3 Path Contracts

All inter-stage communication uses S3. Path templates are the coupling contracts between stages:

```
s3://{bucket}/fastq/{run_id}/{tissue}/{srr_id}_{1,2}.fastq.gz
s3://{bucket}/counts/{run_id}/{tissue}/{srr_id}/ReadsPerGene.out.tab
s3://{bucket}/normalized/{run_id}/{tissue}/normalized_counts_grch38-r111.tsv
s3://{bucket}/logs/{run_id}/{tissue}/{srr_id}/STAR_Log.final.out
s3://{bucket}/metadata/{run_id}/run_metadata.json
```

`run_id` (e.g., `atlas-v1-20260318`) scopes all outputs. Rerunning with the same `run_id` is idempotent; new `run_id` produces a parallel atlas version.

**Critical**: FASTQ files are intermediates, not outputs. Apply S3 lifecycle rules:
- `fastq/` prefix: expire objects after 30 days
- `counts/` prefix: retain indefinitely (small files, ~50 MB per tissue total)
- `normalized/` prefix: retain indefinitely

**Automation**: Encode lifecycle rules in Terraform. Do not rely on manual cleanup.

### 4.2 NCBI SRA S3-Direct Access — The 90× Throughput Difference

By default, `prefetch` downloads from NCBI HTTPS endpoints at ~5–10 MB/s per connection, subject to NCBI rate limits. The NCBI SRA is mirrored to AWS S3 (`s3://sra-pub-run-odp`, us-east-1) with unrestricted free access for in-region requesters.

**Required configuration (must be baked into the container image):**

```ini
# ~/.ncbi/user-settings.mkfg
/repository/remote/main/AWS/root = "s3://sra-pub-run-odp"
/repository/remote/main/AWS/region = "us-east-1"
```

Without this, workers in us-east-1 downloading from NCBI HTTPS achieve ~5 MB/s. With S3-direct, the same workers achieve ~200–900 MB/s (EBS and network-bound). For 17 TB of SRA data, this difference is measured in days of wall-clock time.

**Pre-run check**: Not all SRR IDs in the target manifest are available in the S3 mirror. Some older or newly deposited files may only be accessible via NCBI HTTPS. Check availability:
```bash
vdb-dump --info ${SRR_ID} 2>&1 | grep -i "AWS\|s3"
```
Files not in S3 are marked `DOWNLOAD_SLOW_PATH` in DynamoDB. The worker falls back to HTTPS with a CloudWatch alarm to track the count of slow-path downloads.

### 4.3 Strandedness Detection: A Silent Atlas Contamination Risk

**This is the most frequently overlooked source of systematic error in public RNA-seq reprocessing.**

STAR `--quantMode GeneCounts` outputs three count columns per gene:
- Column 2: Unstranded (sum of both strands)
- Column 3: Stranded, forward
- Column 4: Stranded, reverse

Using the wrong column produces systematic count biases: genes overlapping antisense transcripts in the wrong orientation accumulate spurious counts; genes on the opposite strand of the library preparation lose counts. Biases of 10–30% are well-documented in the literature.

Across 7,250 samples from 20 tissue types collected from dozens of labs over years, library preparation protocols will vary substantially. The SRA metadata `library_strategy` field is unreliable for determining strandedness.

**Resolution: per-sample strandedness inference using `RSeQC infer_experiment.py`**

Run `infer_experiment.py` on a 200,000-read subsample before full alignment. Decision rule:

| `infer_experiment.py` result | Column to use | Protocol class |
|---|---|---|
| Neither strand >75% → ambiguous | Column 2 (unstranded) | Unstranded TruSeq, SMARTseq |
| `"1++, 1--"` > 75% forward | Column 3 | Directional ligation kits |
| `"1+-, 1-+"` > 75% reverse | Column 4 | TruSeq Stranded dUTP |

Store the inferred strandedness per sample in DynamoDB. The DESeq2 R script reads this value per sample to select the correct column when building the count matrix.

**Challenging assumption**: *"infer_experiment.py is reliable on all SRA samples."*

The inference can fail or be ambiguous for:
- Very low-read samples (< 1M reads — not enough to subsample 200k uniquely mapping reads)
- Contaminated samples with mixed human + non-human reads (the subsample may not produce enough mappable reads)
- Unusual library chemistries (BGISEQ, older SOLiD color-space data mislabeled as Illumina)

**Resolution**: If `infer_experiment.py` returns an ambiguous result (neither strand >60%), default to Column 2 (unstranded) and flag the sample as `STRANDEDNESS_AMBIGUOUS` in DynamoDB for manual review. Do not fail the sample — ambiguous strandedness with unstranded fallback is better than excluding the sample entirely.

### 4.4 Idempotent Write Order

**The write sequence must never be permuted:**

```
1. STAR alignment completes → ReadsPerGene.out.tab exists on EBS
2. validate_reads_per_gene() passes schema check
3. aws s3 cp → S3  [verify upload via ETag against local MD5]
4. dynamo.update_item(status=ALIGNED)  [conditional expression prevents overwrite]
5. rm -rf /scratch/fastq/ /scratch/sra/  ← only after steps 3+4 confirmed
```

**What happens on crash between steps 3 and 4**: S3 upload succeeded; DynamoDB write did not. On restart, the worker finds `status != ALIGNED` in DynamoDB but `ReadsPerGene.out.tab` present in S3. The worker skips re-alignment and retries only the DynamoDB write. This is safe.

**What must never happen**: deleting local scratch files before S3 upload is confirmed. If S3 upload is interrupted (network drop, EBS failure), the local data is gone and the sample must be re-aligned from scratch.

### 4.5 STAR Output Schema Validation

Before any DynamoDB write, validate the `ReadsPerGene.out.tab` schema:

```python
def validate_reads_per_gene(path: str) -> None:
    """
    STAR minor version updates have historically changed output column ordering
    and summary statistics row labels. Fail fast if schema has drifted.
    """
    with open(path) as f:
        lines = f.readlines()

    # Exactly 4 summary rows before data
    expected_prefixes = ["N_unmapped", "N_multimapping", "N_noFeature", "N_ambiguous"]
    for i, prefix in enumerate(expected_prefixes):
        assert lines[i].startswith(prefix), \
            f"Row {i}: expected '{prefix}', got '{lines[i][:40]}'"

    # Data rows must be Ensembl gene IDs with 4 columns
    data_line = lines[4].strip().split("\t")
    assert len(data_line) == 4, f"Expected 4 columns, got {len(data_line)}: {data_line}"
    assert data_line[0].startswith("ENSG"), \
        f"Expected Ensembl gene ID, got: {data_line[0]}"
    assert all(c.isdigit() for c in data_line[1:]), \
        f"Non-numeric count values: {data_line[1:]}"
```

A schema validation failure should trigger a **CloudWatch alarm** — if it occurs consistently, it signals a STAR version mismatch affecting all samples in the current batch.

---

## 5. Error Handling and Quality Filtering

### 5.1 DynamoDB State Machine

**Table: `rna-atlas-sample-status`**

| Attribute | Type | Description |
|---|---|---|
| `tissue` (PK) | String | Tissue identifier (e.g., `liver_tissues`) |
| `srr_id` (SK) | String | SRA run accession |
| `status` | String | `QUEUED → DOWNLOADING → DOWNLOADED → ALIGNING → ALIGNED / LOW_QUALITY / FAILED` |
| `failure_count` | Number | Retry counter; max 3 before `FAILED` |
| `mapping_rate` | Number | From STAR `Log.final.out` (populated post-alignment) |
| `strandedness` | String | `unstranded / forward / reverse / ambiguous` |
| `genome_release` | String | `ensembl-r111` |
| `star_version` | String | `2.7.10b` |
| `download_path` | String | `s3` or `https` (slow path indicator) |
| `aligned_at` | String | ISO 8601 timestamp |
| `worker_instance_id` | String | EC2 instance that processed this sample (for debugging) |

GSI on `status` attribute enables O(1) count queries per tissue without full table scans.

**Idempotent state transitions (conditional expressions required):**

```python
table.update_item(
    Key={"tissue": tissue, "srr_id": srr_id},
    UpdateExpression="""
        SET #s = :new_status,
            mapping_rate = :rate,
            strandedness = :strand,
            aligned_at = :ts,
            star_version = :ver
    """,
    ConditionExpression=(
        "attribute_not_exists(#s) OR "
        "#s IN (:queued, :downloading, :aligning)"
    ),
    ExpressionAttributeNames={"#s": "status"},
    ExpressionAttributeValues={
        ":new_status": "ALIGNED",
        ":rate": mapping_rate,
        ":strand": strandedness,
        ":ts": datetime.utcnow().isoformat(),
        ":ver": "2.7.10b",
        ":queued": "QUEUED",
        ":downloading": "DOWNLOADING",
        ":aligning": "ALIGNING"
    }
)
```

The `ConditionExpression` prevents a re-queued job from overwriting `ALIGNED` with `ALIGNING`. If the condition fails (status is already `ALIGNED`), this is treated as idempotent success — the sample was already processed.

### 5.2 Quality Filter Thresholds: Challenging the Conventional Numbers

**Pre-alignment filter** (applied during manifest construction, zero compute cost):
- SRA compressed size: 200 MB – 30 GB
- Illumina platform only
- PAIRED library layout
- Homo sapiens taxonomy

**Post-alignment filter** (from STAR logs, applied after full alignment):

| Metric | Threshold | Status |
|---|---|---|
| Unique mapping rate | < 60% | `LOW_QUALITY` |
| Unique mapping rate | 60–70% | `LOW_QUALITY_REVIEW` (manual review before exclusion) |
| Uniquely mapped reads | < 5,000,000 | `LOW_QUALITY` |

**Challenging the 70% threshold:**

A 70% threshold is a commonly cited heuristic but has no universal biological basis:
- Samples from gut-associated tissues may have 10–20% non-human (microbial) reads — legitimately valid human samples with 80% mapping rates after excluding microbial reads
- Samples with rRNA contamination may map at 50–65% but still provide valid expression data for coding genes
- True contamination (non-human samples mislabeled in SRA metadata) typically produces <10% mapping rates — a clear binary signal, not a 70% threshold issue

The real discrimination problem is between 30–65% mapping rates: these could be contaminated samples OR valid human samples with unusual library characteristics.

**Recommendation**: Use 60% as the primary exclusion threshold (not 70%). Create a `LOW_QUALITY_REVIEW` bucket for 60–70% samples. After the full run, inspect the distribution:
- Bimodal distribution (>80% peak and <30% peak) → threshold is correctly positioned
- Uniform distribution → threshold is arbitrary; reconsider
- Unimodal broad distribution → unusual sample characteristics; tissue-specific thresholds may be needed

For the atlas, err toward **inclusion over exclusion**: a sample with 65% mapping rate that contributes real human gene expression data is more valuable than a missing sample. The atlas already over-selects (400 samples per tissue to get 100–200 good ones); the quality filter is a secondary gate, not the primary selection mechanism.

### 5.3 Failure Classification and Response

| Failure | Detection | Response |
|---|---|---|
| Download failure (prefetch exit ≠ 0) | Exit code | Retry 3× with exponential backoff; then `FAILED` |
| SRA not in S3 mirror | vdb-dump check | Fall back to HTTPS; mark `DOWNLOAD_SLOW_PATH`; alarm |
| Disk full during fasterq-dump | Exit code + df check | Mark `FAILED_DISK`; clean scratch; continue batch |
| STAR OOM kill | Exit code 137 + /proc check | Mark `FAILED`; re-queue to larger instance if available |
| STAR alignment failure (exit ≠ 0) | Exit code | Retry once; then `FAILED` |
| Low mapping rate (< 60%) | STAR Log.final.out | Mark `LOW_QUALITY`; do not upload to S3 |
| Non-human contamination (< 10% mapping) | STAR Log.final.out | Mark `LOW_QUALITY`; log SRR ID for blacklist |
| Schema validation failure | validate_reads_per_gene() exception | Mark `FAILED`; CloudWatch alarm if >3 failures in 1 hour |
| Spot interruption | SIGTERM | Let SQS visibility expire; next worker resumes via checkpoint |
| DynamoDB conditional check fails | ConditionalCheckFailedException | Sample already `ALIGNED`; skip; continue |

**Dead Letter Queue**: SQS DLQ captures messages with 3+ failed processing attempts. DLQ size alarm → CloudWatch → SNS notification → engineer review.

### 5.4 Spot Interruption Handler

```python
import signal, sys, threading

current_srr_id = None  # updated by main processing loop

def handle_sigterm(signum, frame):
    """
    AWS Spot reclamation gives a 2-minute warning via SIGTERM.
    Safe to exit: SQS heartbeat thread will stop, message becomes visible
    again after heartbeat expiry. Next worker picks up the batch and uses
    DynamoDB checkpoint to skip already-completed samples.
    """
    logger.warning(
        f"SIGTERM received — Spot interruption. Current sample: {current_srr_id}. "
        "Exiting without deleting SQS message."
    )
    # Do NOT delete SQS message (will re-queue automatically)
    # Do NOT clean up scratch (incomplete FASTQ/SRA files will be orphaned,
    # but EBS is instance-local and will be terminated with the instance)
    sys.exit(1)  # non-zero: triggers Spot interruption metric in CloudWatch

signal.signal(signal.SIGTERM, handle_sigterm)
```

---

## 6. Index Distribution: EFS vs. Alternatives

### 6.1 Options Evaluated

| Option | Startup latency | Cost | Resilience | AZ constraint |
|---|---|---|---|---|
| **EFS One Zone (recommended)** | ~8 min (first load via `--genomeLoad`) | $0.16/GB-month | Managed HA within AZ | Must pin ASG to EFS AZ |
| S3-direct copy at container start | ~90 sec (copy 29.5 GB) | $0 storage; free S3 GET | No SPOF | No constraint |
| NFS on EC2 (self-managed) | ~2–3 min | Cheapest storage, highest ops | Single SPOF | Cross-AZ transfer cost |

**Recommendation: EFS One Zone for the primary deployment.** Mount path:
```
/mnt/efs/star-index/GRCh38/ensembl-r111/star-2.7.10b/
```

**Pilot test S3-direct copy before committing to EFS.** If workers are long-lived (15 samples × median 35 min each = ~8.75 hours), a one-time 90-second S3 copy at container start is <0.3% of total runtime. S3-direct avoids EFS cost, AZ pinning, and mount management. The two approaches are roughly equivalent in operational complexity; EFS wins on concurrent-access throughput, S3-direct wins on simplicity.

**EFS performance tuning**: Set EFS to Elastic Throughput mode (auto-scales with burst). Do not use Provisioned Throughput — the STAR index is read once per worker startup, not continuously. Provisioned throughput for a one-time sequential read wastes money.

---

## 7. DESeq2 Normalization: Scientific Correctness

### 7.1 The Required DESeq2 Rewrite

The HPC R script (`salmon_deseq_tximport_export_atlas.R`) reads Salmon `quant.sf` files. The atlas pipeline produces STAR `ReadsPerGene.out.tab` files. These are incompatible. The script must be rewritten.

**Correct DESeq2 script for STAR --quantMode GeneCounts output:**

```r
library(DESeq2)
library(dplyr)

# Fetch aligned sample metadata from DynamoDB
# (wrapper reads tissue's ALIGNED samples with strandedness annotations)
sample_metadata <- fetch_atlas_metadata(tissue = TISSUE, status = "ALIGNED")
counts_dir <- file.path(INPUT_DIR, "counts", RUN_ID, TISSUE)

# Read STAR counts, selecting correct column per strandedness
read_star_counts <- function(srr_id, strandedness, counts_dir) {
  path <- file.path(counts_dir, srr_id, "ReadsPerGene.out.tab")
  if (!file.exists(path)) {
    stop(paste("Missing count file for", srr_id))
  }
  col_index <- switch(strandedness,
    "unstranded" = 2,
    "forward"    = 3,
    "reverse"    = 4,
    stop(paste("Unknown strandedness:", strandedness))
  )
  tab <- read.table(path, header = FALSE, sep = "\t",
                    skip = 4, stringsAsFactors = FALSE)
  counts <- tab[, col_index]
  names(counts) <- tab[, 1]
  counts
}

count_list <- lapply(seq_len(nrow(sample_metadata)), function(i) {
  read_star_counts(sample_metadata$srr_id[i],
                   sample_metadata$strandedness[i],
                   counts_dir)
})
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- sample_metadata$srr_id

# Post-alignment quality filters within R
keep_samples <- colSums(count_matrix) >= 1e6 &          # minimum depth
                colSums(count_matrix > 0) >= 10000       # minimum gene complexity
if (sum(keep_samples) < 20) {
  stop(paste("Too few samples pass quality filter for", TISSUE,
             "— got", sum(keep_samples), ", expected >= 20"))
}
count_matrix <- count_matrix[, keep_samples]

# DESeq2 normalization
dds <- DESeqDataSetFromMatrix(
  countData = round(count_matrix),  # must be integer
  colData   = DataFrame(row.names = colnames(count_matrix)),
  design    = ~ 1   # intercept-only: baseline atlas, no treatment comparison
)
dds <- estimateSizeFactors(dds)
vsd <- vst(dds, blind = TRUE)   # variance-stabilizing transformation

write.table(
  assay(vsd),
  file = paste0(TISSUE, "_normalized_counts_grch38-r111.tsv"),
  sep = "\t", quote = FALSE, col.names = NA
)

# Write run metadata
run_metadata <- list(
  tissue = TISSUE,
  run_id = RUN_ID,
  genome = "GRCh38",
  annotation = "Ensembl-r111",
  star_version = "2.7.10b",
  deseq2_version = as.character(packageVersion("DESeq2")),
  n_samples_aligned = nrow(sample_metadata),
  n_samples_normalized = sum(keep_samples),
  samples_excluded = sample_metadata$srr_id[!keep_samples],
  normalization_method = "VST (DESeq2, design=~1)",
  warning = paste(
    "design=~1 corrects for sequencing depth only.",
    "Batch effects from multi-lab SRA data are NOT removed.",
    "Cross-tissue comparisons require additional batch correction",
    "(e.g., ComBat-seq, limma::removeBatchEffect) before use."
  ),
  generated_at = Sys.time()
)
jsonlite::write_json(run_metadata, paste0(TISSUE, "_run_metadata.json"),
                     pretty = TRUE)
```

### 7.2 Design Formula `~ 1`: What It Corrects and What It Doesn't

**What `~ 1` (intercept-only) corrects:**
- Sequencing depth differences between samples (size factor estimation via `estimateSizeFactors()`)
- Library size bias

**What `~ 1` does NOT correct:**
- Batch effects from different labs, extraction dates, Illumina platforms, or RNA extraction kits
- rRNA depletion efficiency differences
- Sex-biased tissue composition (e.g., mixed-sex prostate vs. female breast)
- Disease state heterogeneity in the "healthy" label (SRA "healthy" labels are not verified by independent histology)

**Challenging assumption**: *"DESeq2 VST normalization produces a valid cross-sample expression atlas."*

For within-tissue comparisons (identifying highly expressed genes in liver vs. less expressed in liver), the VST output is appropriate. For cross-tissue comparisons, batch effects from multi-lab data will confound any rank-order comparison. An atlas user comparing liver expression to kidney expression is comparing 200 samples from Lab A processed in 2018 against 200 samples from Lab B processed in 2022 with a different kit. The DESeq2 normalization does not and cannot fix this.

**Recommended documentation requirement**: The atlas metadata must explicitly document this limitation. Applications in pharmacogenomics and clinical diagnostics must account for batch effects before drawing cross-tissue conclusions.

---

## 8. Cost Analysis

### 8.1 Summary

| Scenario | Estimate |
|---|---|
| Well-configured (Spot, S3 GW endpoint, no BAM) | **$490–650** |
| Pessimistic (On-Demand, NAT GW, BAM enabled first month) | **$2,500–3,500** |

The 5–7× range between scenarios is not theoretical — it comes from three specific, common configuration errors.

### 8.2 Compute Cost Breakdown

| Component | Instance | Rate | Est. Duration | Est. Cost |
|---|---|---|---|---|
| Index build (one-time) | `r6i.8xlarge` On-Demand | $2.02/hr | ~7 hr | ~$15 |
| Download/convert (7,250 samples) | `c6i.2xlarge` Spot | ~$0.08/hr | ~625 instance-hr | ~$50 |
| Alignment (484 batches × 15 samples) | `r7a.2xlarge` Spot | ~$0.27/hr | ~1,100 instance-hr | ~$297 |
| Normalization (20 tissues) | `m6i.xlarge` On-Demand | ~$0.192/hr | ~50 instance-hr | ~$10 |
| **Compute subtotal** | | | | **~$372** |

**EBS scratch**: 700 GB × 50 concurrent workers × ~22 hours total wall-clock / 730 hours/month × $0.08/GB-month ≈ **$85**

**EFS index**: 29.5 GB × $0.16/GB-month × 1 month ≈ **$5**

**S3 storage**:
- FASTQ (transient, 30-day expiry): 17 TB × $0.023/GB × (30/730) ≈ **$16**
- Count files (permanent, ~500 GB total): $0.023 × 500 GB ≈ **$12/month**

**Total estimated: ~$490; budget $650 for Spot price variability and retries.**

### 8.3 The Three Configuration Errors That Double or Triple Cost

#### Error 1: NAT Gateway for SRA Downloads (+$765)

Workers in private subnets accessing `s3://sra-pub-run-odp` without a VPC S3 Gateway Endpoint route through the NAT Gateway. Cost: $0.045/GB × 17 TB = **$765**.

**Fix (Terraform, one resource, zero cost):**
```hcl
resource "aws_vpc_endpoint" "s3" {
  vpc_id          = aws_vpc.main.id
  service_name    = "com.amazonaws.${var.region}.s3"
  route_table_ids = [aws_route_table.private.id]
}
```

Verify: after smoke test, NAT Gateway data transfer cost should be $0.

#### Error 2: BAM Output (+$1,657/month)

If `--outSAMtype None` is missing from any STAR invocation, 7,250 BAMs × 10 GB each = 72 TB in S3 Standard = **$1,657/month ongoing**.

**Fix**: Hard-code `--outSAMtype None` in the container entrypoint. Verify in the smoke test that no BAM files appear in S3. Set a CloudWatch alarm on S3 bucket growth exceeding 500 GB/day (BAMs would trigger this immediately).

#### Error 3: Cross-AZ Data Transfer (+$60–150)

EFS mount target or NFS server in a different AZ than the AutoScaling group: $0.01/GB × 29.5 GB × 300–500 workers = **$88–150** in avoidable cross-AZ transfer charges.

**Fix**: Pin ASG to the same AZ as the EFS mount target in Terraform.

### 8.4 Cost Controls

- **Spot price cap**: `max_price = "0.40"` per hour in launch template. Above this, workers fall back to On-Demand (alert before switching).
- **EC2 Spot vCPU quota**: Default new account quota is 1,152 vCPUs. Request an increase to 800+ vCPUs dedicated for this workload before production.
- **AWS Budget alert**: $150/day budget. A daily breach indicates a runaway process.
- **SRA requester-pays status**: Verify `sra-pub-run-odp` remains free-access before production run. Set a billing alarm on S3 request charges.

---

## 9. Testing Approach

### 9.1 Phase 1: Smoke Test (5–10 samples, 2 tissues)

**Purpose**: Verify the complete pipeline end-to-end before committing to any production cost.

**Selection criteria**: Choose 2 diverse tissues (e.g., liver and brain) with 5 samples each from the full manifest. Select samples that include:
- One large file (~15 GB compressed)
- One small file (~500 MB compressed)
- One known forward-stranded sample (verify strandedness inference)
- One known reverse-stranded sample

**Validations to run:**
1. `prefetch` downloads from S3 (not HTTPS) → check `vdb-dump --info` before and after
2. `fasterq-dump` produces paired FASTQ files with matching read counts
3. `infer_experiment.py` correctly identifies strandedness (compare against known protocol from SRA metadata)
4. STAR produces `ReadsPerGene.out.tab` (not BAM files)
5. Mapping rate > 70% for known-good human samples
6. `validate_reads_per_gene()` passes for all outputs
7. S3 upload succeeds and ETag matches
8. DynamoDB `status = ALIGNED` for all 10 samples
9. DESeq2 script completes without error (will have small matrices, but should not crash)
10. NAT Gateway data transfer cost = $0 in Cost Explorer (verifies S3 Gateway Endpoint)
11. No BAM files in S3 (verifies `--outSAMtype None`)

**If any of steps 10–11 fail, halt. Do not proceed to Phase 2.**

### 9.2 Phase 2: Pilot (100 samples, 5 tissues)

**Purpose**: Validate at-scale behavior — Spot availability, SQS heartbeat under long jobs, DynamoDB checkpoint on Spot interruption, DESeq2 with real sample counts.

**Validations:**
1. Manually terminate one worker mid-processing → verify the batch re-queues and completes correctly
2. Inject one non-human sample (use a known non-human SRR ID) → verify `LOW_QUALITY` classification
3. Check DynamoDB for correct state transitions across all samples
4. Verify Spot interruption handler fires correctly on SIGTERM
5. Run DESeq2 on the 5 pilot tissues → verify normalized output dimensions and gene ID format
6. Compare total cost against estimate (expect Phase 2 to cost $15–25; budget $40)

### 9.3 Phase 3: Production (7,250 samples, 20 tissues)

**Preconditions (gates before launch):**
- [ ] All Phase 1 and Phase 2 validations pass
- [ ] STAR index built from primary assembly (not `toplevel.fa`) and verified
- [ ] S3 Gateway Endpoint confirmed (NAT cost = $0 in pilot)
- [ ] No BAM files in S3 from pilot
- [ ] Spot vCPU quota confirmed at 800+ vCPUs
- [ ] CloudWatch alarms active: disk usage, mapping rate distribution, cost
- [ ] SQS visibility timeout = 43,200 seconds
- [ ] Docker `--shm-size 35g` (linuxParameters.sharedMemorySize = 35840 in Batch)
- [ ] DESeq2 R script reads STAR counts, NOT Salmon counts

**Monitoring during production:**
- CloudWatch dashboard: queue depth per tissue, mapping rate histogram, EC2 Spot interruption rate, DynamoDB write throughput
- Alarm on mapping rate < 50% for > 5 consecutive samples (potential manifest contamination)
- Alarm on S3 bucket growth > 500 GB/day (potential BAM generation)
- DynamoDB scan at 6-hour intervals: how many samples ALIGNED vs. FAILED vs. LOW_QUALITY

---

## 10. Risks Not Adequately Addressed by the Conventional Approach

### Risk 1: SRA Sample Representativeness

**The manifest construction problem is harder than the pipeline problem.**

The task description acknowledges that "SRA metadata queries may return false positives." But this understates the issue. SRA metadata quality varies enormously by era and submitter:
- Tissue labels are free-text before 2019 ("liver", "liver tissue", "Liver", "hepatic tissue", "HCC control" — all labeled "liver" by some queries)
- "Healthy" labels in SRA metadata are not verified by independent pathology
- Tissue of origin is not always the tissue of sequencing (e.g., a liver sample that was actually sequenced from a cell line culture)

**No amount of pipeline sophistication fixes a bad manifest.** Before production, spend engineering effort on manifest curation: cross-reference SRA metadata against GEO metadata for the same GSE accession, use the NCBI Taxonomy API to verify organism taxonomy IDs, and spot-check a random sample of 20 accessions per tissue against their original publications.

### Risk 2: Batch Effects Are the Real Scientific Threat

The atlas aggregates samples from hundreds of labs over potentially 15+ years of SRA data. Technology drift (Illumina HiSeq 2000 vs. NovaSeq 6000), kit differences (TruSeq vs. KAPA HyperPrep), RNA integrity differences, and extraction protocol differences create batch effects that are likely larger than the biological signal for many tissue-specific genes.

`~ 1` design in DESeq2 corrects depth only. The atlas user who compares liver DESeq2-normalized values against kidney DESeq2-normalized values is making a comparison across batch effects that were not corrected at normalization time. **This is a scientific limitation that should be front-page in the atlas documentation, not a footnote.**

Recommended addition to atlas outputs: a per-sample QC table including `sequencing_platform`, `sequencing_year`, `bioproject_id`, and inferred `library_kit_type` (where determinable from SRA metadata). This enables atlas users to apply post-hoc batch correction.

### Risk 3: DESeq2 VST Can Fail on Highly Heterogeneous Matrices

DESeq2's `vst()` assumes count data that follows a negative binomial distribution. Mixing samples with very different library types (rRNA depleted vs. polyA selected vs. total RNA) in a single normalization matrix violates this assumption. The normalization will complete without an error but will produce biased size factors for outlier libraries.

**Detection**: After normalization, compute per-sample `sizeFactors`. A bimodal distribution of size factors (one cluster near 1.0, another cluster near 5.0+) is a red flag indicating systematic library type heterogeneity. Flag samples with size factors > 3× the tissue median for manual review.

### Risk 4: NCBI SRA S3 Mirror Is Not Guaranteed

The `sra-pub-run-odp` S3 bucket is an NCBI public resource that has been available since 2021. It is not covered by AWS SLA. If NCBI restructures its AWS agreements (a realistic possibility given the 2025 NIH funding environment), the bucket could become unavailable, change access policies, or become requester-pays.

**Mitigation**: Build the pipeline to detect slow-path downloads (HTTPS fallback) and alarm on them. If S3 access becomes unavailable, the pipeline can still run — just 90× slower. Design the download stage to tolerate HTTPS fallback so the pipeline does not completely fail if S3 access disappears mid-run.

### Risk 5: `--genomeLoad LoadAndKeep` Inter-Sample Interaction

When STAR loads the genome index into shared memory with `--genomeLoad LoadAndKeep`, all subsequent alignments on the same worker use the cached index. This is the desired behavior. However, STAR's shared memory implementation on Linux can leave stale shared memory segments if the worker crashes:

```bash
# Check for stale STAR shared memory segments
ipcs -m | grep star

# If stale segments exist, alignment fails with obscure mmap errors
# Cleanup:
STAR --genomeLoad Remove --genomeDir /mnt/efs/star-index/...
```

The container startup script must run `ipcs -m` and clean up any stale STAR shared memory segments before loading the index. This is a known issue for STAR-in-Docker workflows that crash and restart on the same node.

---

## 11. Implementation Timeline

| Phase | Activities | Duration |
|---|---|---|
| **Week 1** | Terraform infrastructure; Docker images; manifest curation (spot-check 20 SRR IDs per tissue); index build | 5 days |
| **Week 2** | Worker code (download + alignment + checkpoint); DynamoDB state machine; SQS configuration | 5 days |
| **Week 3** | DESeq2 R script rewrite; Step Functions state machine; CloudWatch alarms | 3 days |
| **Week 3** (cont.) | Phase 1 smoke test (10 samples); fix issues | 2 days |
| **Week 4** | Phase 2 pilot (100 samples, 5 tissues); validate cost estimate | 3 days |
| **Week 4** (cont.) | Phase 3 production launch; monitor; post-processing | 2 days |

**Critical path**: The genome index build must complete before any alignment testing. Reserve the `r6i.8xlarge` On-Demand instance for the full ~7-hour index build in Week 1, do not share it with other workloads.

---

## 12. Frequently Underspecified Implementation Details

These items are rarely covered in architecture plans but cause failures in production:

1. **SRA toolkit version pinning**: Pin `sra-toolkit` to a specific version in the Docker image. NCBI has made breaking changes to `fasterq-dump` output format between minor versions. Pin `sra-toolkit=3.1.1` (current stable) in the Dockerfile.

2. **STAR version pinning**: Pin `STAR=2.7.10b`. STAR's `ReadsPerGene.out.tab` format has changed between minor versions. The `validate_reads_per_gene()` schema check enforces this but only catches format drift; a new STAR version must be re-validated before replacing the pinned version.

3. **GTF annotation version consistency**: The STAR index must be built with the same GTF that is used for counting. Ensembl Release 111 only. If Ensembl releases r112 mid-run, do not switch. Use a consistent annotation for all 7,250 samples; the atlas value comes from uniformity.

4. **fasterq-dump temp directory**: `fasterq-dump` by default writes temp files to the current directory. Explicitly set `--temp /scratch/fasterq-tmp/` to a high-throughput scratch location. Without this, temp files may end up on a slow or small mount.

5. **R package version pinning for DESeq2**: Pin `DESeq2` and all Bioconductor packages using `renv.lock`. DESeq2 behavior (especially VST) has changed between versions. The atlas normalization must be reproducible: the same input counts must produce the same output values regardless of when the R script is run.

6. **DynamoDB capacity mode**: Use **On-Demand capacity** for the DynamoDB table (not provisioned). Production peak writes during alignment will be bursty (50+ concurrent workers each writing several items per minute). Provisioned capacity requires capacity planning for peak; On-Demand auto-scales at slightly higher per-unit cost but eliminates throttling risk.

7. **SQS queue per tissue (not one global queue)**: Separate SQS queues per tissue allow tissue-specific concurrency control (e.g., processing liver and kidney simultaneously without tissue interleaving), independent DLQ monitoring, and clean tissue-level queue depth metrics in CloudWatch.

---

## Self-Assessment

### 1. Blind Spots

The adversarial analytical stance caused me to de-emphasize the following three aspects:

**a) Manifest curation and sample selection strategy.** The critical review focuses heavily on pipeline mechanics (STAR configuration, SQS timeouts, Docker shm). However, the scientific quality of the atlas depends more on *which* samples are selected than on how precisely they are processed. The approach for constructing the SRR ID manifest from SRA metadata queries — including how to handle conflicting tissue labels, how to sample representative accessions across BioProjects (not just sequential SRR IDs from the same lab), and how to ensure sex, age, and tissue compartment diversity — received minimal attention.

**b) Post-normalization atlas usability and downstream applications.** The plan ends at normalized TSV output. It does not address how the atlas outputs will be delivered to end users (API, S3 public access, HDF5 conversion for efficient random access), how to handle atlas versioning as new samples are added, or how to validate the atlas scientifically (e.g., by checking that known tissue-specific marker genes rank appropriately in the expected tissues).

**c) Operational runbook and failure recovery procedures.** The plan describes what should happen during normal operation and what happens in anticipated failure modes. It does not provide a runbook for *unanticipated* failures: what to do if 30% of samples in a tissue fail alignment (likely manifest contamination, not pipeline error), how to partially re-run a single tissue without disrupting the other 19, or how to roll back a DESeq2 normalization if an upstream error is discovered after the fact.

### 2. Low-Confidence Recommendations

**a) Spot price and availability assumptions.** The cost estimate is based on Spot prices from early 2026 for `r7a.2xlarge` in us-east-1. Spot prices fluctuate. During ML training spikes or AWS infrastructure events, memory-optimized instances can temporarily become scarce or expensive. The estimate has ±40% uncertainty from Spot pricing alone. The recommendation to use `r6i.2xlarge` as a fallback mitigates availability risk but not cost risk if both instance types spike simultaneously.

**b) Strandedness inference reliability.** The recommendation to use `infer_experiment.py` on a 200,000-read subsample is reasonable but the reliability on all SRA data types is uncertain. For samples with <5% mappable reads in the subsample (common for true contamination), the inference will be unreliable. The fallback to unstranded (Column 2) for ambiguous cases is a pragmatic choice but may introduce systematic bias in tissues with unusual strandedness distributions.

**c) DESeq2 VST vs. alternative normalization methods.** The recommendation to use VST normalization with `~ 1` design is standard for atlas production but not necessarily optimal. Alternatives (TMM normalization via edgeR, scran pooling-based normalization, or median-of-ratios with explicit batch covariates) may be more appropriate for highly heterogeneous multi-lab datasets. The choice of DESeq2 VST is justified primarily by convention and familiarity, not by demonstrated superiority for multi-lab normalization scenarios.

### 3. Suggestions for Other Perspectives

**For the performance perspective**: Benchmark the 15-samples-per-worker batch size empirically. The index load time (~8 minutes) and amortization argument is theoretical; actual performance depends on EFS throughput behavior under concurrent reads from many workers simultaneously. If 50 workers all start within the same minute (common after SQS queue becomes non-empty), 50 simultaneous 29.5 GB reads from EFS One Zone may saturate EFS burst throughput and cause all workers to wait. Benchmark the EFS read performance under concurrent load during the pilot.

**For the maintainability perspective**: Address the long-term operational model. Who maintains this pipeline after the initial atlas is produced? The SRA is continuously growing; the atlas may need quarterly updates. Step Functions state machines, Docker images with pinned tool versions, and Terraform IaC need ongoing maintenance. Assess the total cost of ownership beyond the initial run, including documentation, version upgrade procedures, and incident response.

**For the security perspective**: The pipeline handles publicly available data so data privacy is not the primary concern. However, the pipeline code itself is a target: compromised EC2 workers downloading arbitrary SRA files could be used as a vector for cryptomining or other abuse. Examine IAM role scoping (workers should have read-only access to `sra-pub-run-odp`, write access only to specific S3 prefixes), VPC isolation, and container security hardening in detail.
