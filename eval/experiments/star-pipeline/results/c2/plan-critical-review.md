# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Critical Implementation Review

> **Analytical stance**: This plan acts as a systematic devil's advocate. Every proposed design decision is challenged, hidden risks are surfaced, and weak assumptions named. Confirmation bias is actively resisted. The goal is not to reject the approach but to expose what could cause it to fail — scientifically, operationally, or financially — before a single dollar is spent in production. Where the published literature (Kica et al. 2024, 2025) provides empirical data, those data are cited directly. Where it does not, the gap is stated explicitly.

---

## 1. Architecture Overview

The pipeline architecture validated by the published literature (Kica et al. 2024, 2025) follows this data path:

```
NCBI SRA (us-east-1 S3)
  → prefetch → SRA files (local EBS)
  → fasterq-dump → FASTQ pairs (local EBS)
  → STAR 2.7.10b (--quantMode GeneCounts) → ReadsPerGene.out.tab
  → upload to S3
  → DESeq2 (R) → normalized TSV per tissue type
```

**AWS infrastructure components (as validated at scale):**

| Component | Service | Role |
|---|---|---|
| Job queue | Amazon SQS | Distributes SRA IDs to workers |
| Workers | EC2 Spot r7a.2xlarge (AutoScaling group) | Runs the 3-stage pipeline per sample |
| Index server | EC2 c6in.xlarge | Serves 29.5 GiB STAR index via NFS |
| State tracking | DynamoDB | Deduplication, failure counts, per-sample status |
| Results | S3 | STAR count files, normalized matrices, logs |
| Monitoring | CloudWatch | Mapping rates, CPU, disk, queue depth |
| IaC | Terraform | Full infrastructure deployment |
| Normalization | EC2 (R/DESeq2) | Per-tissue batch job, after tissue quota reached |

This architecture is not speculative. Kica et al. (2025) ran it at full scale: **7,216 SRA files, 17.9 TB compressed, 130 TB of FASTQ processed, 50 spot r7a.2xlarge workers, total cost $477**. That empirical baseline is the plan's most important anchor — and also its most important caveat (discussed in §12).

---

## 2. Scripted Reality Check: What the Existing HPC Code Actually Does

Before adapting anything to AWS, the `star_pipeline/` scripts must be read critically. Three discrepancies undermine the HPC baseline as a direct reference.

### 2.1 The `star.slurm` script is for single-cell data, not bulk RNA-seq

```bash
STAR --genomeDir "$INDEX" \
     --readFilesIn "$DIR_DATA"/"$i"_2.fastq "$DIR_DATA"/"$i"_1.fastq \
     --soloCBwhitelist None \
     --soloType CB_UMI_Simple \   # ← STARsolo: single-cell mode
     --outSAMtype BAM SortedByCoordinate \
     --outSAMattributes CR UR CY UY CB UB \
     --outFileNamePrefix STAR_"$i"
```

`--soloType CB_UMI_Simple` invokes STARsolo — single-cell RNA-seq mode. This is fundamentally different from `--quantMode GeneCounts` (bulk RNA-seq). The prompt describes a bulk RNA-seq pipeline; the HPC script implements single-cell alignment. **The HPC scripts are not a reliable reference for the bulk pipeline described in the prompt.** Confirmed by the papers, which consistently use `--quantMode GeneCounts` with STAR 2.7.10b.

**Risk**: Any AWS pipeline that lifts-and-shifts these SLURM scripts will produce single-cell output (per-cell barcode counts) rather than bulk gene counts. The resulting DESeq2 normalization would operate on meaningless data.

**Action**: Use the published papers as the authoritative specification, not the SLURM scripts. The scripts are a navigational hazard.

### 2.2 The DESeq2 script uses Salmon, not STAR counts, and contains syntax errors

```r
txi = tximport(files, type="salmon", tx2gene=tx2gene)
# ...
dds = estimate        # ← SYNTAX ERROR: line break mid-call
SizeFactors(dds)
# ...
dir = "C:/Users/sabin/.../genes"   # ← hardcoded Windows path
```

The normalization script is written for Salmon pseudo-alignment output (`quant.sf` files), not STAR's `ReadsPerGene.out.tab`. It uses `DESeqDataSetFromTximport()`, which requires Salmon-format transcript-level abundances. For STAR output, the correct entry point is `DESeqDataSetFromMatrix()`. Additionally, there is a broken function call (`estimate\nSizeFactors`) and a hardcoded Windows path, confirming this script was written for a different experiment entirely.

**Action**: The DESeq2 normalization script must be rewritten from scratch. The correct R code for STAR-based atlas normalization is:

```r
library(DESeq2)
# Load all ReadsPerGene.out.tab files for a tissue
count_files <- list.files(path = "counts/liver/", pattern = "ReadsPerGene.out.tab", full.names = TRUE)
# Read column 2 (unstranded) or 3/4 (stranded) depending on library prep
read_counts <- function(f) {
  d <- read.table(f, skip=4, header=FALSE)
  setNames(d[, 2], d[, 1])  # column 2 = unstranded
}
count_matrix <- do.call(cbind, lapply(count_files, read_counts))
colnames(count_matrix) <- gsub("_ReadsPerGene.out.tab", "", basename(count_files))
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = data.frame(sample = colnames(count_matrix)),
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)
write.table(normalized_counts, file = "liver_normalized_counts.tsv", sep="\t", quote=FALSE)
```

**Critical issue**: The strand column selection (column 2 vs 3 vs 4 of `ReadsPerGene.out.tab`) must match the library preparation protocol. Using the wrong column introduces systematic counting errors across all samples. The SRA metadata should be checked for library strandedness, but this metadata is often missing or incorrect. Default: use column 2 (unstranded) and flag ambiguous cases.

### 2.3 The `sra.slurm` uses `fastq-dump`, not `fasterq-dump`

```bash
fastq-dump --split-files -v "$i"
```

The HPC script uses the older, slower, single-threaded `fastq-dump`. The papers and best practice recommend `fasterq-dump` (multi-threaded, ~4× faster for large files). The AWS plan should use `fasterq-dump --split-files --threads 8 --temp /tmp` per the paper's implementation.

### 2.4 The `star_index.slurm` is missing `--sjdbGTFfile`

```bash
STAR --runThreadN 8 --runMode genomeGenerate \
     --genomeDir "$INDEX" \
     --genomeFastaFiles "$REF"/Homo_sapiens.GRCh38.dna.toplevel.fa \
     --limitGenomeGenerateRAM 168632691637
# ← Missing: --sjdbGTFfile
```

The index generation script does not include the GTF annotation file. Without `--sjdbGTFfile`, STAR can still perform alignment, but `--quantMode GeneCounts` will not produce reliable gene-level counts — it will only count reads overlapping annotated splice junctions, not full gene bodies. The GTF file is mandatory for gene-level quantification.

**Corrected index generation command:**
```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir /index/GRCh38_111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 180000000000
```

Use **Ensembl release 111** (GRCh38 toplevel), which produces a 29.5 GiB index vs. 85 GiB for release 108. The size reduction is not cosmetic: alignment is **12× faster** on average (Kica et al. 2024, Fig. 3). Using release 108 would multiply the large-scale experiment runtime by ~12 and make the NFS distribution approach unworkable. This is the single highest-impact optimization in the entire pipeline.

---

## 3. Pipeline Orchestration

### 3.1 Recommended Design: SQS + EC2 AutoScaling (Empirically Validated)

The architecture validated at scale uses a single SQS queue and an EC2 AutoScaling group. Each worker loop:

1. **Init**: Mount NFS share, load STAR index into RAM (~8.3 min for 50 workers in the large experiment)
2. **Poll**: Receive one SRA ID from SQS
3. **Check**: Query DynamoDB — if already completed or failed ≥ 3 times, delete message and loop
4. **Process**: `prefetch` → `fasterq-dump` → STAR → upload to S3
5. **Record**: Write outcome to DynamoDB, delete SQS message
6. **Loop**: Back to step 2

**SQS visibility timeout**: Must be set longer than the worst-case per-sample processing time. The largest files (30 GB SRA → up to 225 GB FASTQ) can require 4–8 hours. Set visibility timeout to **12 hours minimum**. If STAR is killed by early stopping after 10 minutes, the message is deleted promptly; but the SQS timeout must be set for the worst case, not the median.

**Challenge**: The large-scale experiment (Kica et al. 2025) reports "mean = 8 min" runtime. This is suspicious and almost certainly refers to STAR processing time per sample after index initialization, not total per-sample time including download and fasterq-dump. Download time for a 2.5 GB average SRA file at ~200 MB/s from NCBI's S3 is ~12 seconds; fasterq-dump for a 7.5× expansion = ~19 GB FASTQ may take 3-10 minutes. The total per-sample time is closer to 20-30 minutes for median-sized files, and 4-8 hours for 30 GB outliers.

### 3.2 Why Not AWS Batch?

AWS Batch provides managed job queuing, retry logic, spot instance support, and job dependency graphs out of the box. The papers explicitly compared but chose direct EC2 over Batch and ECS Fargate for cost efficiency.

**Evidence from the serverless paper** (Kica et al. 2025): ECS Fargate processed 1,000 files in 207 hours vs. EC2's 138.6 hours. ECS cost $127 vs. EC2's $96 for the same 1,000 files. ECS subperformance is caused by older CPU models allocated by Fargate (5th/6th gen vs. 7th gen r7a.2xlarge). ECS tasks used 48 GB RAM (vs. 64 GB for EC2), resulting in 11 out-of-memory failures out of 1,000.

**Critical challenge**: The rejection of Batch/ECS may be premature for *future* runs. ECS Fargate Spot could bring costs to ~$50 per 1,000 files with 70% discount. AWS Batch with a custom AMI and EFS for the index would handle most requirements. The **operational burden** of managing a custom AMI, NFS server lifecycle, AutoScaling group configuration, DynamoDB state machine, and instance health monitoring is substantial. Batch would reduce this burden.

**Verdict**: The EC2 direct approach is correct for this run based on empirical evidence. But the team should evaluate Batch for future maintenance if operational complexity proves unmanageable.

### 3.3 Normalization Cannot Be Treated as Another SQS Job

DESeq2 normalization is a **per-tissue batch job** that requires all good-quality samples for a tissue to be present before it can run. SQS cannot natively express this dependency. Options:

**Option A (Recommended)**: A periodic CloudWatch Events rule (e.g., every 15 minutes) triggers a Lambda that queries DynamoDB: for each tissue, if `COMPLETED` count ≥ 100, trigger a Step Functions execution that runs DESeq2 on an r5.2xlarge (or similar). The Step Function records tissue normalization as `NORMALIZATION_RUNNING` in DynamoDB to prevent duplicate runs (idempotency).

**Option B (Simple)**: After the full SQS queue drains, manually trigger per-tissue DESeq2 jobs. This is simpler but requires human intervention. Acceptable for a one-time atlas build.

**Critical gap in the papers**: The 2025 paper describes the alignment phase at scale but does not detail how DESeq2 normalization was triggered or run. This is a documentation gap that the implementation plan must fill.

### 3.4 Double-Queue Architecture (Future Work Identified in Papers)

The 2025 paper identifies a "double queue architecture" as future work: separate queues for small files (< 10 GB SRA) and large files (≥ 10 GB SRA). Benefits:
- Smaller files are less affected by spot interruptions (shorter run = less wasted compute per interruption)
- Large files can use on-demand instances for reliability
- Queue depth provides separate visibility into small vs. large file processing

**Recommendation for this run**: Implement a simple two-priority approach: partition the 7,250 SRA IDs into "small" (< 10 GB) and "large" (≥ 10 GB) at the start, populate two queues, run small-file workers on spot and large-file workers on on-demand r7a.2xlarge. The 97% of files under 10 GB will finish quickly on spot; the 3% large outliers will run reliably on on-demand at modest additional cost.

---

## 4. Resource Management

### 4.1 Worker Instance Type

The papers (Kica et al. 2025) performed a rigorous instance type comparison:

| Instance | vCPU | Physical Cores | RAM (GiB) | On-demand $/h | STAR time (50 files) | Total cost |
|---|---|---|---|---|---|---|
| r6a.2xlarge | 8 | 4 | 64 | $0.4536 | 8.00 h | $3.63 |
| r6i.2xlarge | 8 | 4 | 64 | $0.5040 | 8.04 h | $4.05 |
| **r7a.2xlarge** | 8 | **8** | 64 | $0.6086 | **5.48 h** | **$3.33** |
| r7i.2xlarge | 8 | 4 | 64 | $0.5292 | 7.66 h | $4.05 |

**r7a.2xlarge** (AMD EPYC 9R14, 8 physical cores without SMT) is fastest and cheapest. The papers found that SMT (Hyper-Threading) is counterproductive for STAR: exceeding 8 physical threads reduces efficiency. Use `--runThreadN 8`.

**Critical challenge on the benchmark scope**: These benchmarks used 50 FASTQ files with a mean size of 15.9 GiB. The actual dataset is heavier-tailed: mean 2.5 GB SRA (≈ ~19 GB FASTQ), max 29.9 GB SRA (≈ up to 225 GB FASTQ). STAR's alignment time scales with FASTQ size. The largest files may require substantially more than the 5.48 hours measured for the 50-file benchmark. **The cost efficiency advantage of r7a.2xlarge over r6a.2xlarge may narrow for very large files where disk I/O becomes the bottleneck rather than CPU**.

**Thread count**: Use `--runThreadN 8` to match the 8 physical cores. The scalability plots (Fig. 5-7, Kica et al. 2025) show clear efficiency drops above 8 threads for m7a instances (the same AMD EPYC microarchitecture). For 16-thread runs, efficiency dropped to 72-84%. Do not exceed 8 threads.

**RAM headroom**: The index requires 29.5 GiB. OS requires ~3-4 GiB. BAM sorting can require 1-2 GiB normally, up to 20.5 GiB for outliers (cited in Kica et al. 2025). Total worst case: 29.5 + 4 + 20.5 = 54 GiB, leaving 10 GiB margin on a 64 GiB instance. This is adequate for most cases but tight for extreme outliers.

**Recommendation**: If BAM output is not required downstream, use `--outSAMtype None` to completely eliminate BAM sorting RAM pressure. GeneCounts output (`ReadsPerGene.out.tab`) is all DESeq2 needs, and this file is ~1 MB vs. 10-60 GB for a sorted BAM. This alone may save $500+ in avoided BAM storage costs at scale.

### 4.2 EBS Storage Per Worker

Papers specify: 550 GiB, GP3, 500 MiB/s throughput, 3000 IOPS.

**Challenge — The 550 GiB limit has almost no safety margin for outliers**: `fasterq-dump` expands SRA files by 7.5× on average, but **up to 17× for outliers** (explicitly stated in Kica et al. 2025). For a 30 GB SRA file at 17× expansion: 510 GB FASTQ + 30 GB SRA + fasterq-dump temp space (up to 1× FASTQ size during conversion) = potentially 540+ GB on a 550 GiB volume. This leaves essentially zero headroom.

**The large-scale experiment had a 1% failure rate**, with errors "such as out of memory for BAM sorting step" specifically called out. Some of these failures may have been disk-full events for large files.

**Recommendation**: Use **700 GiB EBS** for all workers. The additional cost vs. 550 GiB is $0.08/GiB/month × 150 GiB × (6h/720h) ≈ $0.10 per worker per sample. For 7,250 samples: $725 total — a rounding error compared to the $477 validated compute cost. A disk-full failure during STAR alignment wastes the entire sample's compute time (potentially 4+ hours for large files). The insurance value far exceeds the storage cost.

Additionally: use the `--temp` flag with `fasterq-dump` to redirect its temporary directory to a known location, and monitor disk usage via CloudWatch custom metrics to trigger early alerts before the volume fills.

### 4.3 EBS IOPS and Throughput

Papers specify GP3 at 500 MiB/s, 3000 IOPS. The papers also tested 1000 MiB/s and 4000 IOPS for the scalability benchmarks.

**Challenge**: STAR reads FASTQ files sequentially during alignment. For large FASTQ files (100+ GB), the disk read rate becomes a throughput bottleneck regardless of CPU speed. GP3 baseline is 125 MiB/s; the papers provision 500 MiB/s. At 500 MiB/s sustained read, a 100 GB FASTQ file takes ~200 seconds for the read phase alone. Is 500 MiB/s sufficient, or would 1000 MiB/s meaningfully reduce wall-clock time for large files?

**Empirical answer from the papers**: The 2025 paper used 500 MiB/s and 3000 IOPS for the large-scale experiment. The 23% runtime savings from early stopping and the r7a.2xlarge selection suggest CPU was the binding constraint, not disk I/O, for most files. **For files > 10 GB FASTQ, disk may become the bottleneck.** Provisioning 1000 MiB/s for the large-file queue and 500 MiB/s for the small-file queue is a low-cost optimization.

---

## 5. STAR Index Distribution

### 5.1 NFS-on-EC2 (Validated at Scale)

The papers validated distributing the 29.5 GiB index from a c6in.xlarge NFS server to 50 workers:
- Loading time: ~8.3 minutes (the initialization phase visible in the large-scale experiment Fig. 9)
- Cost: $0.30 per worker initialization (cross-AZ data transfer at $0.01/GB)
- Worker utilization during init: underutilized (index load saturates memory bus, not CPU)

**Critical challenge — Single Point of Failure**: The NFS server is an unmanaged EC2 instance. If it fails mid-run, all 50 workers stall waiting for their NFS mount. No automatic failover is described in the papers. For a 22-hour large-scale run, even a 30-minute NFS outage means 50 workers × 0.5h × $0.18/h spot ≈ $4.50 wasted compute and delayed completion.

**Mitigation**: Implement a CloudWatch alarm on the NFS instance's CPU/network metrics; if it goes unhealthy, an EventBridge rule triggers a Lambda that (a) starts a replacement NFS instance from a snapshot, (b) remounts the volume, (c) sends an SNS alert. This adds ~15 minutes of recovery time but prevents complete pipeline failure.

**Critical challenge — Cross-AZ data transfer cost at scale**: If workers are launched in a different AZ than the NFS server, AWS charges $0.01/GB for cross-AZ data transfer. For 7,250 workers each loading 29.5 GB: $0.295 × 7,250 = **$2,138**. This would completely dominate the cost budget.

The 2025 paper reports data transfer costs as 11.5% of $477 = ~$55. This implies the 50 workers loaded the index approximately 7,216/50 × 29.5 GB = 4,257 GB of data. At $0.01/GB: $42.57 in transfer costs — consistent with the $55 figure (including other data transfers). This suggests the workers in the large experiment were in a different AZ than the NFS server, incurring cross-AZ costs, but the costs were manageable because only 50 workers were running simultaneously (not 7,250 total individual initializations — each worker processed many files).

**Key insight**: With 50 workers each processing ~145 samples, each worker initializes ONCE and then processes all its assigned samples. The 29.5 GB is loaded once per worker instance, not once per sample. 50 workers × 29.5 GB = 1,475 GB total NFS data transfer = $14.75 cross-AZ — not $2,138.

**Action**: Pin the AutoScaling group to the same AZ as the NFS server. Within the same AZ, EC2-to-EC2 data transfer via private IP is free. This eliminates the ~$55 data transfer cost entirely. The 2025 paper acknowledges this as an area for improvement and future work (§9.3).

### 5.2 Alternative: S3-Express One-Zone

The 2025 paper identifies S3 Express as future work for index distribution (§9.3). S3 Express One-Zone provides single-digit millisecond latency and up to hundreds of thousands of requests per second, which could replace the NFS server for index distribution. Workers would pull the index from S3 Express at startup instead of mounting an NFS share. This eliminates the NFS SPOF but introduces S3 Express pricing (~$0.16/GB stored + $0.0008/1000 GET requests).

**Challenge**: S3 Express stores data in a single AZ. Workers must be in the same AZ as the S3 Express bucket. Same constraint as NFS, but with managed availability. For the next iteration of this pipeline, S3 Express is worth evaluating.

### 5.3 EFS as Alternative

Amazon EFS eliminates the NFS SPOF and auto-scales. Cost for 29.5 GiB: $0.30/GiB/month × 29.5 = $8.85/month storage + throughput charges. For a 1-2 week run, EFS adds ~$5 in storage. The throughput concern: with 50 workers simultaneously loading the index from EFS, EFS Bursting mode provides 100 MiB/s baseline + burst. This may be insufficient for simultaneous loading. EFS Elastic Throughput (pay-per-use) could handle the burst.

**Verdict**: EFS is worth considering for operational simplicity (no NFS server to manage), but at small scale the NFS-on-EC2 approach is validated and adequate. The team should NOT operate the NFS server without the health-check Lambda described above.

---

## 6. Data Flow and Storage Lifecycle

### 6.1 Per-Sample Data Flow

```
NCBI S3 (us-east-1)
  → prefetch → /data/{SRR_ID}/{SRR_ID}.sra       (2-30 GB, EBS)
  → fasterq-dump → /data/{SRR_ID}_1.fastq         (7.5-225 GB, EBS)
                    /data/{SRR_ID}_2.fastq
                    [temp directory during conversion: up to 1× FASTQ size]
  → STAR → /data/STAR_{SRR_ID}/ReadsPerGene.out.tab  (~1 MB)
             /data/STAR_{SRR_ID}/Log.progress.out      (real-time monitoring)
             /data/STAR_{SRR_ID}/Log.final.out          (summary)
             [if --outSAMtype BAM: /data/STAR_{SRR_ID}/Aligned.sortedByCoord.out.bam, 10-60 GB]
  → upload → s3://atlas-results/{tissue}/{SRR_ID}/ReadsPerGene.out.tab
              s3://atlas-results/{tissue}/{SRR_ID}/Log.final.out
  → DynamoDB write: {SRR_ID: COMPLETED, mapping_rate: 0.78, tissue: liver}
  → cleanup → rm -rf /data/{SRR_ID}*
```

### 6.2 Critical: BAM File Handling

The 2025 paper notes that processing 7,216 files produced BAM files that were part of the cost structure. The `star.slurm` HPC script uses `--outSAMtype BAM SortedByCoordinate`.

**If BAM files are not needed for downstream analysis** (and they are not for a DESeq2 gene count atlas), add `--outSAMtype None` to the STAR command. Benefits:
- Eliminates BAM sorting RAM pressure (eliminates the "out of memory for BAM sorting" 1% failure mode)
- Eliminates 10-60 GB of temporary disk space per sample
- Eliminates the disk-full risk for large files on 550 GiB EBS
- Eliminates 10-60 GB of S3 upload time and storage costs (if BAMs were being uploaded)

**This is the highest-impact single change from the HPC baseline** and should be the default unless a specific downstream analysis requires BAM files.

**Challenge**: If BAM files are excluded, IGV-based spot checks of alignment quality become impossible. Alternative: keep BAM files for 5-10% of samples (randomly sampled) for quality verification, and discard the rest immediately after STAR exits.

### 6.3 FASTQ Cleanup Timing and Ordering

The cleanup sequence must be strictly ordered:

```bash
run_star
exit_code=$?
if [ $exit_code -eq 0 ]; then
    upload_to_s3 && update_dynamodb_completed && rm -rf /data/${SRR_ID}*
else
    update_dynamodb_failed && rm -rf /data/${SRR_ID}*  # clean up failed run too
fi
```

**Critical**: `upload_to_s3` must succeed before `rm -rf`. An S3 upload failure with subsequent file deletion = permanent data loss. Use `aws s3 cp --no-progress` with `--retry` flags. Implement a retry loop (3 attempts with exponential backoff) before treating upload as failed.

### 6.4 NCBI S3-Direct Access Configuration

The SRA Toolkit must be configured to use NCBI's S3 mirror in us-east-1, not NCBI's HTTPS endpoints. Without this, `prefetch` routes through NCBI's web servers, which are slower and subject to throttling.

Required configuration in `~/.ncbi/user-settings.mkfg` (baked into the AMI):
```
/repository/remote/main/AWS/access = "disabled"
/repository/remote/main/AWS/root = "s3://sra-pub-run-odp"
```

Or via environment variable: `export NCBI_SETTINGS=/etc/ncbi/user-settings.mkfg`

**This configuration is not mentioned in the HPC scripts and is a hidden dependency.** Without it, workers in us-east-1 will download from NCBI's web tier instead of the co-located S3 bucket, at ~10× lower throughput and potential throttling for 50+ concurrent workers.

---

## 7. Error Handling

### 7.1 Error Taxonomy and Response Protocol

| Error Type | Detection Method | Response |
|---|---|---|
| Download failure (network, NCBI unavailable) | Non-zero `prefetch` exit code | Return SQS message to queue (do not delete), increment DynamoDB retry counter |
| Download corruption (incomplete SRA file) | Non-zero `fasterq-dump` exit code | Delete corrupt SRA file, return to queue |
| `fasterq-dump` disk-full | Non-zero exit code + disk usage check | Alert via CloudWatch Alarm; expand EBS or terminate worker gracefully |
| STAR OOM (BAM sorting) | Non-zero exit, check for OOM in kernel log | If `--outSAMtype None` is used, this failure mode is eliminated |
| STAR alignment failure (malformed FASTQ) | Non-zero exit, parse Log.final.out | Mark as `PERMANENTLY_FAILED` after 3 retries |
| Low mapping rate (< 30%) | Real-time parse of `Log.progress.out` | Kill STAR, mark as `LOW_QUALITY` in DynamoDB, do not upload counts |
| False-positive sample (non-human data) | Low mapping rate, correctly filtered | Same as low mapping rate |
| S3 upload failure | Non-zero AWS CLI exit | Retry 3× with backoff; if still failing, mark as `UPLOAD_FAILED`, re-queue |
| Spot interruption | EC2 termination notification (2-min warning) | SQS visibility timeout expires naturally; message becomes visible again |
| NFS server failure | Workers cannot mount NFS | CloudWatch alarm triggers Lambda restart procedure |
| Persistent SRA unavailability | 3× download failure with HTTP 403/404 | Mark as `SRA_UNAVAILABLE` in DynamoDB, never retry |

### 7.2 Spot Instance Interruption — The Empirical Reality

The large-scale experiment (Kica et al. 2025) reported **138 interruptions out of 7,216 files processed by 50 workers**. This interrupted 2.9% of total instance runtime. The paper notes "using spot instances saved 50% the compute costs, but 138 interruptions occurred, wasting 2.9% of the instances' run time."

**Interpretation**: 138 interruptions on 50 workers over ~22 hours = ~2.76 interruptions per worker over the run. Each interruption wastes the current sample's compute progress (no STAR checkpointing). Average STAR processing time is ~8 minutes per file (mean size 2.5 GB SRA); worst case for large files is several hours.

**Practical implication**: With median processing time ~20-30 min per sample including all stages, an interruption wastes ~10-15 min on average per event. At spot price ~$0.18/h: 138 × 0.25h × $0.18 ≈ $6.21 wasted. This is negligible. Spot interruptions at this frequency are economically harmless.

**For large files** (30 GB SRA, 4-8h alignment): An interruption during STAR wastes up to 8h × $0.18/h = $1.44 per event. Implement the double-queue architecture (§3.4) to route large files to on-demand instances, eliminating this risk.

**SQS recovery**: SQS visibility timeout of 12h ensures re-queuing after interruption. DynamoDB records per-sample state. On restart, a new worker picks up the SRA ID, re-downloads (cannot skip download since EBS is wiped), and re-runs from scratch. This is correct behavior.

### 7.3 Persistent Failure Handling

After 3 failures, mark sample as `PERMANENTLY_FAILED` in DynamoDB. Never re-queue. Alert via SNS if permanent failures exceed 5% of a tissue's sample pool — this may indicate systematic issues (wrong metadata, unsupported library type, corrupted SRA archive entry).

**A specific category of persistent failure is mislabeled single-cell data**: The 2025 paper explicitly identifies "the inputs identified for termination turned out to be large single-cell sequences" — meaning early stopping is correctly filtering single-cell data mislabeled as bulk RNA-seq in SRA metadata. These should be marked as `WRONG_LIBRARY_TYPE`, not `PERMANENTLY_FAILED`, and tracked separately for metadata auditing.

### 7.4 DynamoDB Schema Design

```
Table: atlas-processing-state
Partition key: SRR_ID (String)
Sort key: none (single record per sample)

Attributes:
  tissue: String
  status: String (QUEUED | RUNNING | COMPLETED | LOW_QUALITY | PERMANENTLY_FAILED | SRA_UNAVAILABLE | WRONG_LIBRARY_TYPE)
  retry_count: Number
  mapping_rate: Number (null if not yet aligned)
  total_reads: Number
  mapped_reads: Number
  worker_instance_id: String
  last_updated: String (ISO timestamp)
  error_message: String (null if no error)
```

Enable DynamoDB Streams on this table to trigger Lambda-based tissue quota monitoring (§3.3).

---

## 8. Quality Filtering

### 8.1 Early Stopping Implementation

STAR writes intermediate progress to `Log.progress.out` during alignment. Monitor this file in a background process:

```bash
# Run in background while STAR aligns
STAR_PID=$!
TOTAL_READS=$(estimate_total_reads_from_fastq "${SRR_ID}_1.fastq")
THRESHOLD_READS=$((TOTAL_READS / 10))  # 10% of total
MIN_CHECK_READS=1000000  # at least 1M reads processed before checking

while kill -0 $STAR_PID 2>/dev/null; do
    sleep 60
    if [ -f "Log.progress.out" ]; then
        MAPPED_PCT=$(parse_mapping_rate "Log.progress.out")
        PROCESSED=$(parse_reads_processed "Log.progress.out")
        if [ "$PROCESSED" -ge "$THRESHOLD_READS" ] && \
           [ "$PROCESSED" -ge "$MIN_CHECK_READS" ] && \
           (( $(echo "$MAPPED_PCT < 30.0" | bc -l) )); then
            kill $STAR_PID
            mark_dynamodb LOW_QUALITY "$MAPPED_PCT"
            break
        fi
    fi
done
```

**Validated savings**: The 2025 paper measured 23% reduction in total STAR runtime from early stopping. For the large-scale experiment (1,102.5 node-hours of STAR), this saved ~253 node-hours ≈ $45 in compute.

**Critical challenge — The 30% threshold is empirically chosen, not scientifically validated**:
- The papers confirmed that files terminated by early stopping "turned out to be large single-cell sequences" — correctly filtered
- For bulk RNA-seq from healthy tissue, typical mapping rates are 70-95%
- For diseased tissue (tumor samples, immunological samples with V(D)J recombination), rates can be legitimately lower
- Two tissues in this atlas present specific risks: **lymphocytes** (V(D)J recombination produces non-standard sequences that may not map well to the standard genome) and **nervous cells** (many alternative splicing events may challenge the GRCh38 annotation)

**Recommendation**: Use 30% as the global threshold (validated by the papers), but flag tissues with high early-stopping rates for manual review. If > 30% of samples for a tissue are terminated by early stopping, that tissue may have systematically lower-quality SRA metadata.

### 8.2 Post-Alignment Quality Metrics

STAR's `Log.final.out` provides:
- Total reads (pairs for paired-end)
- Uniquely mapped reads (%) — primary quality metric
- Multi-mapper rate (%) — high rates indicate repetitive regions or ambiguous annotations
- Unmapped rate due to too-short reads, too many mismatches, other

Additional checks before marking a sample as `COMPLETED`:
1. **Minimum total mapped reads**: Reject samples with < 5 million uniquely mapped reads. Shallow sequencing (< 5M reads) produces extremely noisy count estimates that will distort DESeq2 normalization.
2. **Multi-mapper rate**: Flag samples with > 50% multi-mappers for manual review (may indicate annotation version mismatch or non-human contamination that passes the 30% threshold).
3. **Unmapped rate**: If > 50% of reads are unmapped (not just low mapping rate but specifically the "too short" category), the library may be composed of ribosomal RNA or degraded RNA.

### 8.3 The Tissue Quota Problem — Unaddressed in the Papers

Target: 100-200 good-quality samples per tissue, sampling up to 400. What happens if fewer than 100 pass quality filtering?

**The papers do not address this**. The 2025 paper reports "an average mapping rate between 57%-87% depending on the tissue" and "99% of the input data have been computed with the pipeline without any errors." The 1% error rate includes OOM failures, not biological quality failures. The actual atlas tissue sample counts post-quality-filtering are not reported.

**Scenarios to plan for**:
- **Under-quota tissue** (< 100 good samples from 400 processed): Flag for second-round sampling from SRA. Run an additional SRA metadata query for that tissue with relaxed size filters (down to 100 MB minimum). If still under quota after additional sampling, include the tissue in the atlas with a warning and reduced sample count.
- **Minimum viable science**: Is 50 samples per tissue sufficient for DESeq2 normalization? DESeq2 size factor estimation is more reliable with more samples. With < 30 samples, estimates become unstable. Set hard minimum of 30 samples per tissue; tissues below this threshold are excluded from the atlas with documentation.
- **Special cases**: Retina and endometrium (two of the 20 tissues) have limited representation in public SRA. Both are under-studied relative to liver or heart. Budget for additional sampling rounds specifically for these tissues.

---

## 9. Cost Estimation

### 9.1 Validated Cost Baseline

The large-scale experiment (Kica et al. 2025, §7) provides the definitive cost baseline:

| Component | % of total | Estimated cost (7,216 files) |
|---|---|---|
| Compute (50× r7a.2xlarge spot) | 70% | $334 |
| Storage (EBS, 550 GiB per worker) | 18.5% | $88 |
| Data transfer (NFS cross-AZ) | 11.5% | $55 |
| **Total** | 100% | **$477** |

**Per-file cost**: $477 / 7,216 = **$0.066 per FASTQ file** (includes all stages: download, convert, align).

**For 7,250 files**: $0.066 × 7,250 = **~$479**.

### 9.2 Hidden Costs Not in the Papers

| Item | Estimate | Notes |
|---|---|---|
| STAR index generation (one-time) | ~$15 | r6a.4xlarge (128 GiB) × 4h = $15 |
| NFS server (c6in.xlarge × full run duration) | ~$20 | $0.27/h × 72h = $19.44 |
| DynamoDB (7,250 reads + writes) | < $1 | On-demand pricing |
| S3 storage for results (7,250 × ~1 MB = ~7 GB) | < $1/month | Only counts files, no BAMs |
| CloudWatch metrics and logs | ~$5 | Custom metrics + log ingestion |
| SQS messages | < $1 | 7,250 × ~5 operations |
| Lambda (tissue monitoring, health checks) | < $1 | Few thousand invocations |
| DESeq2 compute (r5.2xlarge × 20 tissues × ~30 min) | ~$2 | Minor |
| Development and testing (50-100 samples) | ~$10-25 | 10-20 workers × 2-3 runs |

**Total additional costs**: ~$53-68

### 9.3 Optimization Opportunity: Eliminating Data Transfer Costs

The 2025 paper's $55 data transfer cost (11.5% of total) arises from cross-AZ NFS index distribution. **Pinning all AutoScaling instances and the NFS server to the same AZ eliminates this cost.** This reduces total from $477 to ~$422 for 7,216 files. For 7,250 files: ~$424 + $55-68 overhead = **~$480-490 total**.

With same-AZ pinning and `--outSAMtype None` (potentially further reducing EBS size from 550 GiB to 400 GiB, saving ~$13 in storage): **realistic total budget: $430-500**.

### 9.4 Spot vs. On-Demand Comparison

The large experiment used spot instances at 50% discount. On-demand equivalent: ~$954. For a one-time atlas build, spot instances are clearly preferred. The 138 interruptions (2.9% wasted runtime) are acceptable at this scale.

**Challenge — Spot availability risk**: The 2025 paper notes "The lack of available spot instances can be seen at the start of the experiment in Fig. 9" — meaning the AutoScaling group took extra time to acquire all 50 spot instances because capacity was constrained at launch time. If spot r7a.2xlarge is unavailable in us-east-1 at run time, the pipeline stalls until capacity is available.

**Mitigation**: Configure the AutoScaling group with a "mixed instances policy" (multiple instance types: r7a.2xlarge, r6a.2xlarge, r7i.2xlarge). Accept r6a.2xlarge as fallback: it's ~46% slower per file but still cheaper than on-demand r7a.2xlarge. The 2025 paper's cost estimate assumed 50% spot discount; r6a.2xlarge spot at the same discount rate costs $0.2268/h — still much cheaper than on-demand.

### 9.5 ECS Fargate as Alternative

The serverless paper (Kica et al. 2025) measured: ECS $127 vs EC2 $96 for 1,000 files. ECS is ~32% more expensive primarily due to older CPU allocation. ECS Fargate Spot could bring costs down to ~$50 per 1,000 files (70% discount). However, ECS Fargate Spot has higher interruption rates than EC2 Spot for long-running tasks.

**Verdict**: EC2 Spot r7a.2xlarge remains the recommended compute layer for cost efficiency. ECS Fargate is a valid alternative for teams prioritizing operational simplicity over cost.

---

## 10. Testing Approach

### 10.1 Phased Testing Strategy

**Phase 0 — Local validation (no AWS costs, 1 day):**
- Run the complete corrected pipeline (bulk STAR + rewritten DESeq2) locally using Docker
- Process 3-5 SRA files from different tissues, different sizes
- Confirm `--quantMode GeneCounts` + GTF produces non-zero counts for known tissue marker genes
- Validate the rewritten DESeq2 script produces biologically plausible output
- Validate early stopping logic with a synthetic low-mapping-rate FASTQ

**Phase 1 — AWS infrastructure validation (50 samples, 3 tissues, ~$5-8):**
- Deploy full Terraform infrastructure in a test VPC (separate from production)
- Use 5-10 r7a.2xlarge spot workers
- Validate: SQS message lifecycle, DynamoDB state transitions, S3 uploads, CloudWatch metrics
- Measure NFS initialization time vs. paper's 8.3 min
- Verify same-AZ placement of workers and NFS server
- Inject 2-3 known bad SRA IDs to test error handling and DynamoDB `PERMANENTLY_FAILED` marking
- Inject a SRA ID expected to have low mapping rate to test early stopping

**Phase 2 — Tissue-scale validation (400 samples, 1 tissue, ~$40-60):**
- Select a tissue well-represented in SRA with known marker genes (liver: albumin/ALB; heart: troponin/TNNT2)
- Run one tissue end-to-end through DESeq2 normalization
- Validate biological plausibility: ALB should rank in top-10 expressed genes for liver samples
- Compare median normalized expression of 10 marker genes to GTEx v10 reference
- Correlation of median TPM values vs. GTEx should be > 0.85
- Test spot interruption recovery: manually terminate one worker mid-alignment and confirm SQS re-delivery

**Phase 3 — Full-scale run (7,250 samples, 20 tissues, ~$480-500):**
- Deploy 50 r7a.2xlarge spot workers
- Monitor queue depth and worker utilization for first 2 hours
- Progressive tissue completion monitoring via DynamoDB
- Verify early stopping rates per tissue (flag any tissue with > 30% early-termination)
- Run DESeq2 normalization per tissue as sample quotas are reached
- Final cross-validation against GTEx for 5 tissues before declaring the atlas complete

### 10.2 Critical Validation Against Known References

**The atlas is not validated simply by running at scale.** Scientific correctness requires cross-validation:

- **GTEx v10** (gold standard): Pearson correlation of median log-normalized expression vs. GTEx TPM should be > 0.85 for each tissue. Lower correlation may indicate wrong genome version, wrong strand selection, or systematic batch effects.
- **Human Protein Atlas (HPA)**: Tissue-enriched genes in HPA should show high expression in corresponding atlas tissues. Use HPA's curated tissue-specific gene lists.
- **Negative control**: Liver-specific genes (ALB, CYP3A4, APOB) should have low expression in brain, heart, kidney samples. If they don't, something is wrong with the tissue annotation or normalization.

**Critical risk identified here**: If SRA metadata incorrectly labels tissues (e.g., a liver biopsy file tagged as kidney due to metadata error), the atlas will contain contaminated tissue expression profiles. No amount of computational QC can fix a mislabeled sample if the mislabeling is systematic. Cross-validation against known marker genes is the only practical safeguard.

---

## 11. Hidden Risks and Devil's Advocate Challenges

### 11.1 The Batch Effect Problem — The Dominant Scientific Risk

The most dangerous risk in this pipeline is not technical — it is scientific. The atlas will process samples from hundreds of different laboratories, using different RNA extraction protocols, library preparation kits, sequencing platforms, and sequencing depths. Even with identical alignment parameters, the resulting count matrices will contain systematic non-biological variation (batch effects) driven by:

- **Library preparation**: polyA selection vs. ribosomal RNA depletion captures different RNA populations. These two protocols cannot be directly compared and should not be normalized together.
- **Sequencing depth**: Samples range from ~5M to ~100M+ reads. DESeq2 size factor normalization corrects for depth differences, but assumes the relationship between depth and counts is linear — an assumption that breaks down at extreme depth differences.
- **Platform generation**: HiSeq 2000 (2010-era) vs. NovaSeq 6000 (2017-era) have different error profiles and read lengths, affecting mapping and counting.
- **Read length**: 50 bp paired-end vs. 150 bp paired-end affects alignment uniqueness and gene body coverage.

**DESeq2's size factor normalization corrects for sequencing depth differences but does NOT correct for batch effects.** The resulting "atlas" may therefore reflect technical variation more than biological tissue differences — particularly for tissues with heterogeneous SRA metadata (retina, endometrium, smooth muscle).

**Minimum mitigation**: Parse and log `platform`, `instrument_model`, `library_strategy`, `library_selection`, and `spots` (total reads) from SRA metadata for every sample. Include this information in the atlas metadata. Downstream users must be warned to account for batch effects.

**Stronger mitigation**: Run ComBat-seq or SVAseq on the per-tissue count matrices before reporting normalized values. These methods correct for known batch variables while preserving biological signal. However, this adds significant analytical complexity and requires that batch variables be correctly identified from SRA metadata — which is often incomplete or inconsistent.

**The plan should explicitly state**: The DESeq2 output is a uniformly *processed* dataset, not a uniformly *normalized* dataset in the statistical sense. Cross-tissue and cross-laboratory comparisons require additional batch correction by downstream users.

### 11.2 DESeq2 Is the Specified Tool, but Not the Best Tool for Atlas Normalization

DESeq2 was designed for within-experiment differential expression analysis. Its size factor estimation (geometric mean reference-based normalization) assumes that most genes are not differentially expressed between samples — an assumption that is valid for comparing treated vs. control samples from the same tissue, but questionable when normalizing 200 samples from different labs with different collection dates.

**More appropriate alternatives for atlas normalization**:
- **TMM (trimmed mean of M-values)**: Less sensitive to outlier samples, widely used for multi-sample RNA-seq
- **CPM/TPM**: Simple, interpretable, suitable for atlas-scale data
- **VST (Variance Stabilizing Transformation)**: DESeq2's own VST is more appropriate than raw normalized counts for distance-based analyses

**The plan cannot change the DESeq2 specification** — it is explicitly required by the prompt. But the implementation plan should note that DESeq2 normalized counts are appropriate for within-tissue analysis (comparing liver samples against each other) but should NOT be used for cross-tissue comparisons without further normalization.

### 11.3 AWS Service Limits — Non-Obvious Bottlenecks

At 50 concurrent EC2 instances, the following limits may be hit:
- **Spot vCPU quota**: Default is 1,152 vCPUs for spot in us-east-1 for r-class instances. 50 × 8 = 400 vCPUs — within default limits. However, if scaling to 100+ workers: 100 × 8 = 800 vCPUs, still within default. Request a quota increase to 1,600 vCPUs before starting.
- **EBS volume limits**: 50 × 1 volume = 50 volumes. Default limit: 5,000. No issue.
- **SQS message throughput**: 7,250 messages is trivial for SQS.
- **DynamoDB write capacity**: With 50 concurrent workers each writing ~10 records/hour: 500 writes/hour = 0.14 writes/second. On-demand mode handles this trivially.

The more likely limit: **NCBI SRA S3 request rate**. With 50 workers each running `prefetch` simultaneously, the aggregate request rate to NCBI's S3 buckets may trigger throttling. SRA Toolkit's S3 client should use retries with exponential backoff. Configure `max_retries` in the SRA Toolkit settings.

### 11.4 Genome Annotation Version Lock-In

The atlas uses Ensembl GRCh38 release 111. Gene identifiers (ENSG IDs), gene coordinates, and gene models change between releases. Any downstream analysis that uses a different annotation release will have identifier mismatches for newly added, split, or merged genes.

**Action**: Archive the exact GTF file hash (SHA-256) alongside the atlas results. Record the Ensembl release in all output file headers. Consider providing a gene ID crosswalk table (release 111 → release 112, 113) to support future comparisons.

### 11.5 The Salmon Script Suggests a Different Pipeline Was Running in Production

The DESeq2 script uses Salmon (`tximport`, `quant.sf` files). Salmon produces transcript-level quantification (pseudo-alignment) rather than genome-aligned gene counts. If the HPC experiments that motivated this atlas were actually run with Salmon, the AWS pipeline using STAR + DESeq2 will produce systematically different expression values — not due to a bug, but due to fundamentally different quantification methods.

**Questions that must be answered before implementation**:
1. What pipeline was used to generate any existing atlas data? STAR or Salmon?
2. Are results expected to be backward-compatible with existing STAR-based outputs, or Salmon-based outputs, or neither?
3. If Salmon was used in preliminary experiments, is STAR the correct choice for production, or should Salmon be used for consistency?

The 2025 paper is unambiguous: the production pipeline uses STAR 2.7.10b `--quantMode GeneCounts`. But the presence of the Salmon SLURM script suggests Salmon was used for some portion of the work. This inconsistency should be resolved with the dataset owners before deployment.

### 11.6 Library Strandedness — A Silent Systematic Error

STAR's `--quantMode GeneCounts` produces three count columns per gene: unstranded (col 2), forward-stranded (col 3), reverse-stranded (col 4). Choosing the wrong column introduces systematic counting errors where sense-strand reads are counted as antisense (or vice versa), effectively halving the observed counts for every gene.

**The correct column depends on the library preparation protocol**:
- Unstranded (polyA selection without strand preservation): use column 2
- dUTP-based (most modern stranded protocols): use column 4 (reverse complement)
- Ligation-based stranded: use column 3

**The SRA metadata often does not reliably report strandedness**. For each sample, the correct approach is to check the `LIBRARY_SELECTION` and `LIBRARY_LAYOUT` fields in SRA metadata, then run a quick strandedness check using `RSeQC infer_experiment.py` on a small BAM subset (if BAMs are available) or `Salmon` with `--dumpCsv` to infer strandedness from pseudo-alignment.

**Practical recommendation**: For a large-scale, heterogeneous atlas:
1. Default to column 2 (unstranded) — it is always valid (unstranded = sum of both strands)
2. For stranded libraries, column 2 will undercount by ~50% — but the relative ordering of genes is preserved
3. Note strandedness inference as post-processing quality metadata per sample

Using column 2 consistently across all samples is the safest choice for atlas building, even though it discards strand information and slightly reduces per-gene count accuracy for stranded libraries.

### 11.7 Terraform State Management

If Terraform state is stored locally, a crash or workspace corruption can leave infrastructure in an unknown state. Use **S3 backend with DynamoDB state locking**:

```hcl
terraform {
  backend "s3" {
    bucket         = "atlas-terraform-state"
    key            = "transcriptomics-atlas/terraform.tfstate"
    region         = "us-east-1"
    dynamodb_table = "atlas-terraform-locks"
    encrypt        = true
  }
}
```

This is non-optional for production use. A corrupted local state file while 50 EC2 instances are running is an operational emergency.

---

## 12. Recommendations Summary

### Must-Do (Correctness and Safety)

1. **Add `--sjdbGTFfile` to STAR index generation** — without it, `--quantMode GeneCounts` will not produce reliable gene-level counts (critical bug in HPC reference scripts)
2. **Rewrite DESeq2 script from scratch** for STAR `ReadsPerGene.out.tab` inputs using `DESeqDataSetFromMatrix()` — the existing script is for Salmon and contains syntax errors
3. **Use Ensembl release 111** (29.5 GiB index, not 108's 85 GiB) — 12× faster alignment, 3× smaller RAM footprint
4. **Configure NCBI S3-direct access** in SRA Toolkit settings — prevents throttling at 50+ concurrent workers
5. **Use `--outSAMtype None`** unless BAM files are explicitly required — eliminates the 1% OOM failure mode, saves disk space, saves RAM
6. **Pin workers and NFS server to the same AZ** — cross-AZ NFS transfer would add ~$55 to the budget (11.5% cost overhead that is avoidable)
7. **Store Terraform state in S3 with DynamoDB locking** — mandatory for production infrastructure

### Should-Do (Reliability and Cost)

8. **Use 700 GiB EBS** instead of 550 GiB — $0.10/sample insurance against disk-full failures for large-file outliers (17× FASTQ expansion)
9. **Set SQS visibility timeout ≥ 12 hours** — must cover worst-case alignment time for 30 GB SRA files
10. **Implement double-queue architecture** (small files < 10 GB on spot, large files on on-demand) — reduces interruption waste for expensive large-file alignments
11. **Stagger worker startup** (random sleep 0-120s) — prevents NFS server load storm during initialization
12. **Request EC2 spot r-family vCPU quota increase** to 1,600 before starting (in case of scaling beyond 50 workers)
13. **Implement NFS health-check Lambda** — auto-restart NFS server if it becomes unhealthy to prevent full pipeline stall
14. **Add minimum read count filter**: reject samples with < 5M uniquely mapped reads from atlas inclusion

### Should-Consider (Scientific Validity)

15. **Cross-validate against GTEx v10** for at least 5 tissues before declaring the atlas complete — Pearson r > 0.85 for median expression values
16. **Log batch metadata** (platform, library prep, read length, sequencing depth) for every sample — mandatory for downstream batch correction by atlas users
17. **Document strandedness handling** — use column 2 (unstranded) from `ReadsPerGene.out.tab` by default; flag stranded libraries in metadata
18. **Define tissue quota fallback policy** — what happens if < 100 good samples per tissue; set minimum viable threshold at 30 samples
19. **Explicitly state DESeq2 normalization scope** — valid for within-tissue comparisons; cross-tissue comparisons require additional batch correction

---

## 13. Self-Assessment

### Blind Spots

**a) Operational lifecycle beyond the initial run**: This plan focuses on the one-time atlas construction. It does not address how to update the atlas when new SRA data becomes available (incremental updates), how to handle STAR version upgrades (requires index rebuild), or how to process atlas corrections when errors are discovered in specific tissue samples. The atlas is described as a one-time build, but in practice, biological atlases require ongoing curation.

**b) Data access and delivery**: The plan terminates at "upload normalized TSV to S3." It does not address how pharmacogenomics researchers and clinicians (the stated downstream users) will actually access the atlas. A 20-tissue TSV set stored in S3 requires downstream users to understand AWS S3, navigate bucket structures, and handle large downloads. The atlas's scientific value is zero if it is practically inaccessible. A companion data delivery plan (Zenodo deposit, HDF5 format, REST API, or at minimum a well-documented S3 public bucket with presigned URLs) is absent from the technical plan but critical for the stated mission.

**c) Data provenance and reproducibility**: The plan captures per-sample metadata in DynamoDB and logs. It does not specify how to archive a complete, machine-readable provenance record: which SRA IDs were included vs. excluded, which genome version, which STAR parameters, which DESeq2 version, what early-stopping threshold. Scientific reproducibility for an atlas that will inform clinical decisions requires this information to be published alongside the data.

### Low-Confidence Areas

**a) Tissue sample sufficiency for under-represented tissues**: I have low confidence that all 20 tissues will achieve 100 good-quality samples from up to 400 SRA files. The 2025 paper processed 19 tissues from 7,216 files and achieved "57%-87% average mapping rate depending on tissue." This suggests some tissues may have lower yield after quality filtering. The specific tissue list includes `retina`, `endometrium`, `neutrophiles` [sic], and `fibrocytes` — all relatively scarce in public SRA compared to liver or muscle.

**b) DESeq2 normalization appropriateness**: The recommendation to use DESeq2 is faithful to the prompt specification, but scientific appropriateness for cross-lab, multi-tissue, multi-platform data is uncertain. This deserves biostatistics review from someone with transcriptomics atlas experience (GTEx, HPA, TCGA).

**c) Exact cost for 7,250 files**: The $477 figure is for 7,216 files with specific spot pricing at the time of the experiment. Spot prices fluctuate. The same run might cost $350 or $700 depending on when it is executed and spot market conditions. Budget $600-800 for planning purposes, not $477.

### Recommendations for Other Plan Perspectives

**Performance perspective should examine**: The NFS initialization throughput ceiling at > 50 concurrent workers (the paper only tested 50). Whether EBS throughput (500 MiB/s) is the bottleneck for files > 10 GB FASTQ. Whether `fasterq-dump --threads 8` provides meaningful parallelism speedup over single-threaded, and whether it should be tuned differently for different SRA file sizes.

**Security perspective should examine**: IAM role design for workers (principle of least privilege — workers need read access to NCBI S3, write access to atlas results S3, read/write access to DynamoDB, and nothing else). Whether workers should have public IPs or use NAT Gateway (public IPs are simpler but expose instances to internet; NAT Gateway costs $0.045/h + $0.045/GB). VPC endpoint for S3 (eliminates NAT Gateway cost for S3 traffic). Secrets management — if any NCBI credentials or API keys are needed, they must not be baked into the AMI.

**Maintainability perspective should examine**: AMI baking pipeline — how will the AMI be updated when STAR is upgraded (requires index rebuild) or SRA Toolkit is patched? CI/CD pipeline for the worker script itself. Documentation for on-call operators who are not bioinformaticians and need to understand failure modes. Terraform module structure and how to teardown infrastructure cleanly after the run completes (leaving 50 EBS volumes orphaned is a $500/month hidden cost).
