# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Critical Implementation Review

> **Analytical stance**: This plan acts as a systematic devil's advocate. Every proposed design decision is challenged, hidden risks are surfaced, and weak assumptions are named. The goal is not to reject the approach but to expose what could cause it to fail before a single dollar is spent in production.

---

## 1. Architecture Overview

The proposed architecture — validated experimentally in the published literature for this exact pipeline (Kica et al. 2024, 2025) — follows this data path:

```
NCBI SRA (us-east-1 S3) → prefetch → SRA files
  → fasterq-dump → FASTQ pairs
  → STAR (--quantMode GeneCounts) → ReadsPerGene.out.tab
  → DESeq2 (R) → normalized TSV per tissue type
```

**AWS infrastructure components:**

| Component | Service | Role |
|---|---|---|
| Job queue | Amazon SQS (FIFO) | Distributes SRA IDs to workers |
| Workers | EC2 spot (AutoScaling group) | Runs the 3-stage pipeline per sample |
| Index server | EC2 c6in.xlarge (NFS) | Serves 29.5 GiB STAR index to workers |
| State tracking | DynamoDB | Deduplication, failure counts, status |
| Results | S3 | STAR count files, normalized matrices, logs |
| Monitoring | CloudWatch | Mapping rates, CPU, disk, queue depth |
| IaC | Terraform | Full infrastructure deployment |
| Normalization | EC2 (R/DESeq2) | Per-tissue batch job, runs after all samples complete |

---

## 2. Scripted Reality Check: What the Existing HPC Code Actually Does

Before designing the AWS version, the existing `star_pipeline/` scripts must be read critically. Two discrepancies undermine the HPC baseline:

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

`--soloType CB_UMI_Simple` invokes STARsolo (single-cell RNA-seq). This is fundamentally different from `--quantMode GeneCounts` (bulk RNA-seq). The prompt describes `--quantMode GeneCounts`; the actual script uses single-cell mode. **The HPC scripts are not a reliable reference for the bulk RNA-seq pipeline described in the prompt.** Either the scripts were written for a different experiment, or the pipeline intends to process single-cell data labeled as bulk. This distinction must be resolved before AWS implementation begins.

**Risk**: Building an AWS pipeline from a mismatched reference may reproduce the wrong analysis. The published papers (Kica et al.) consistently describe bulk RNA-seq with `--quantMode GeneCounts`. Use the papers as reference, not the SLURM scripts.

### 2.2 The DESeq2 script uses Salmon, not STAR counts

```r
txi = tximport(files, type="salmon", tx2gene=tx2gene)
```

The normalization script is written for Salmon pseudo-alignment output (`quant.sf`), not STAR `ReadsPerGene.out.tab`. The AWS plan must use `DESeqDataSetFromMatrix()` with STAR counts, not `DESeqDataSetFromTximport()`. The existing script also contains a syntax error (line break mid-function call: `dds = estimate\nSizeFactors(dds)`) and a hardcoded Windows path.

**Risk**: The normalization stage cannot be lifted-and-shifted. It requires a full rewrite for STAR-based inputs.

### 2.3 The `sra.slurm` uses `fastq-dump`, not `fasterq-dump`

The HPC script uses the older, slower `fastq-dump --split-files`. The papers and best practice recommend `fasterq-dump` (threaded, ~4× faster). This difference matters for instance sizing.

---

## 3. Pipeline Orchestration

### 3.1 Recommended Design: SQS + EC2 AutoScaling

The pattern validated in the papers uses Amazon SQS as the job queue and an EC2 AutoScaling group as the worker pool. Each worker loop:

1. Receives one SRA ID from SQS
2. Checks DynamoDB: if already completed or failed >N times, skip
3. Runs prefetch → fasterq-dump → STAR → uploads results to S3
4. Records outcome in DynamoDB, deletes SQS message
5. Loops to fetch next SRA ID

**SQS visibility timeout** must be set longer than the worst-case sample processing time. The largest files (30 GB SRA → up to 225 GB FASTQ) can take 4–8 hours for download + alignment. Set visibility timeout to 12 hours minimum, or implement heartbeat renewal.

### 3.2 Critical Challenge: Monolithic Per-Sample Workers vs. Stage Separation

The design conflates three stages (download, convert, align) into a single worker loop. This is simple but problematic:

**Problem 1 — Resource waste on download**: Download is network-bound (no CPU needed). Running it on the same memory-optimized r7a.2xlarge that STAR needs wastes $0.60/h of expensive RAM during the download phase (24-31% of total time).

**Problem 2 — Spot interruption during alignment**: A 7-hour alignment on a spot instance that gets interrupted at hour 6 loses everything. STAR cannot checkpoint. Spot interruptions are rare for some instance types but not zero. At 7,250 samples, even a 1% interruption rate means ~72 lost runs.

**Counterargument to stage separation**: Splitting into separate queues (download queue → STAR queue) requires intermediate S3 storage of FASTQ files (~550 GB each), adding data transfer time and complexity. The papers tested the monolithic approach and it works. The cost of simplicity is acceptable.

**Critical verdict**: The monolithic approach is defensible *if* spot interruption handling is robust (SQS message returns to queue after visibility timeout, DynamoDB tracks partial state). However, not separating the download stage is a missed cost optimization — compute-optimized or network-optimized instances are cheaper for download tasks.

### 3.3 Dependency: Normalization Cannot Proceed Until Tissue Quota Met

DESeq2 normalization is a **batch job per tissue**, not per-sample. It can only run once ≥100 good-quality samples for a tissue have passed quality filtering. This creates a pipeline dependency that SQS alone cannot express:

- AWS Step Functions would naturally model this (SQS processing → Lambda trigger → tissue check → DESeq2 job)
- Or: a periodic CloudWatch Events rule polls DynamoDB counts per tissue and triggers normalization when threshold is met

**The plan cannot treat normalization as just another SQS job.** It must be triggered conditionally and run exactly once per tissue (idempotency matters). The existing architecture diagram does not address this.

### 3.4 Alternative Orchestrators: Why Not AWS Batch?

AWS Batch provides managed job queuing, retry logic, spot instance support, and job dependencies out of the box. The published papers explicitly considered but rejected it in favor of direct EC2. The reason is control: Batch adds scheduling latency (job submission to execution can take minutes) and does not allow the low-level control needed for early stopping, STAR index pre-loading, and custom initialization.

**Challenge**: This rejection may be premature. AWS Batch with custom AMI and EFS for the index would handle most requirements. The operational overhead of managing an AutoScaling group, custom instance initialization scripts, NFS server, and DynamoDB state machine is substantial. Batch would reduce operational burden at acceptable performance cost. The team should benchmark Batch seriously before dismissing it.

---

## 4. Resource Management

### 4.1 Worker Instance Type

The papers (Kica et al. 2025) performed a rigorous instance type comparison. Key findings:

| Instance | vCPU | Cores | RAM | On-demand $/h | 50-file STAR time | Total cost |
|---|---|---|---|---|---|---|
| r6a.2xlarge | 8 | 4 | 64 GiB | $0.4536 | 8.00 h | $3.63 |
| r6i.2xlarge | 8 | 4 | 64 GiB | $0.5040 | 8.04 h | $4.05 |
| **r7a.2xlarge** | 8 | **8** | 64 GiB | $0.6086 | **5.48 h** | **$3.33** |
| r7i.2xlarge | 8 | 4 | 64 GiB | $0.5292 | 7.66 h | $4.05 |

**r7a.2xlarge** (AMD EPYC 9R14, 8 physical cores without SMT) is fastest and cheapest. The papers found that SMT (Hyper-Threading) is counterproductive for STAR: exceeding 8 physical threads reduces efficiency. Use `--runThreadN 8`.

**Critical challenge**: These benchmarks were run with a specific workload (the 50 files tested). The actual dataset has a heavy-tailed size distribution (97% < 10 GB, but up to 30 GB SRA = potentially 225 GB FASTQ). Alignment time scales with FASTQ size. The largest files may require more than 8 hours per sample, making 64 GiB RAM instances tight for BAM sorting. Papers note BAM sorting can need up to 20.5 GiB RAM, but r7a.2xlarge has 64 GiB total = 29.5 GiB index + ~5 GiB OS + STAR + BAM sort. This is tight. **A buffer of at least 8 GiB should be reserved** via STAR's `--limitBAMsortRAM` parameter.

**Recommendation**: Set `--limitBAMsortRAM 8589934592` (8 GiB). If BAM output is not needed (only GeneCounts), use `--outSAMtype None` to eliminate BAM entirely — saving disk I/O and RAM.

### 4.2 EBS Storage Per Worker

The papers determined 550 GiB EBS (GP3, 500 MiB/s throughput, 3000 IOPS) per worker is sufficient.

**Challenge**: `fasterq-dump` creates a temporary directory during conversion. For a 30 GB SRA file expanding to 225 GB FASTQ (7.5× average), plus the SRA file itself (30 GB) = 255 GB. Add the 29.5 GiB index (if copied locally) and some overhead: total ~315 GB. But *outliers* can reach 17× expansion. A 30 GB SRA file at 17× = 510 GB FASTQ + 30 GB SRA = 540 GB, dangerously close to the 550 GB limit. The 550 GiB estimate has almost zero safety margin for worst-case files.

**Critical verdict**: 550 GiB is the minimum. Use 700 GiB to handle outliers. The cost difference (700 vs 550 GiB at $0.08/GiB/month × ~10h) is negligible ($0.0064 per sample). Do not optimize storage to the minimum — a full-disk failure mid-alignment is a silent failure that wastes hours of compute.

Also: if the STAR index is served from NFS (not copied to local disk), the 550 GiB is more comfortable. The NFS approach trades disk pressure for network dependency.

### 4.3 STAR Index Building

Building the index is a **one-time task** that must happen before any workers start. Requirements from the SLURM reference:

```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir "$INDEX" \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --limitGenomeGenerateRAM 168632691637   # ~157 GiB
```

The script allocated 180 GiB RAM for index generation. A dedicated r6a.4xlarge (128 GiB) or r6a.8xlarge (256 GiB) should be used, run once, and terminated. **Do not skip this step.** The index must include the GTF annotation file (`--sjdbGTFfile Homo_sapiens.GRCh38.111.gtf`) for `--quantMode GeneCounts` to produce gene-level counts. The existing SLURM scripts omit the GTF — **this is a critical bug** that would produce junction-only counts, not gene counts.

Corrected command:
```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir /index/GRCh38_111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 180000000000
```

Use **Ensembl release 111** (29.5 GiB index), not release 108 (85 GiB). The difference is 12× faster alignment and 3× smaller RAM footprint (Kica et al. 2024). This is the single most impactful optimization in the entire pipeline.

---

## 5. STAR Index Distribution

### 5.1 NFS-on-EC2 Approach (Validated)

The papers tested a c6in.xlarge serving the 29.5 GiB index via NFS to 50 workers. Workers load the index directly into RAM from NFS (~14 minutes for initialization). This approach:

- Avoids copying 29.5 GiB to each worker's local EBS (saves time and disk)
- Is portable and vendor-independent
- Costs ~$0.30 per worker for data transfer (29.5 GiB × $0.01/GB cross-AZ)

**Critical challenges:**

**Single point of failure**: The NFS server is an unmanaged EC2 instance. If it fails, all workers stall waiting for the index mount. No failover exists in the described architecture.

**Cross-AZ transfer assumption**: The $0.01/GB charge applies for cross-AZ transfer. If workers are launched in the same AZ as the NFS server, transfer is free. The AutoScaling group should be pinned to the same AZ as the NFS server, or use subnet restrictions. This is easy to overlook and could significantly inflate costs at scale.

**Scaling ceiling**: The paper tested 50 workers. At 200+ concurrent workers (plausible for 7,250 samples), NFS server bandwidth becomes a bottleneck. A c6in.xlarge has 12.5 Gbps network bandwidth. Loading a 29.5 GiB index from 200 workers simultaneously (even staggered) could saturate the NFS instance. Workers should stagger initialization (with random sleep 0-120 seconds) to spread the load.

**Alternative — EFS**: Amazon EFS would eliminate the SPOF and scaling concerns but costs significantly more ($0.30/GiB/month) and has higher latency than EC2 NFS. For 29.5 GiB, EFS costs ~$8.85/month plus throughput charges. For a time-limited run (1-2 weeks), EFS is manageable. The papers chose EC2 NFS for cost control; this is reasonable but the SPOF risk should be explicitly mitigated (e.g., automated NFS server restart via health check Lambda).

**Alternative — Copy to local EBS at startup**: Each worker copies the index from S3 to local EBS before starting. This eliminates the NFS dependency at the cost of 29.5 GiB × N workers of S3 egress ($0 within us-east-1 for S3→EC2, if same region). S3 to EC2 transfer is free within the same region. At ~1-2 GiB/s sustained S3 download, copying 29.5 GiB takes ~15-30 seconds — comparable to NFS loading (14 min). **Wait — 14 minutes from NFS is not comparable to 15-30 seconds from S3.** This suggests copying from S3 is faster than NFS, but the papers experienced 14 minutes for NFS. This may be because STAR loads the index into RAM sequentially as it starts, not that the file transfer itself takes 14 minutes. The papers' architecture should be verified on this point.

**Recommendation**: Use NFS-on-EC2 as described in papers (it is validated), pin all workers to the same AZ as the NFS server, implement a health check Lambda to auto-restart the NFS server if it fails, and use staggered startup. For production readiness, investigate S3-backed AMI with pre-cached index as a more resilient alternative.

---

## 6. Data Flow and Storage Lifecycle

### 6.1 Per-Sample Data Flow

```
NCBI S3 (us-east-1) → prefetch → /data/{SRR_ID}.sra (local EBS, ~2-30 GB)
                    → fasterq-dump → /data/{SRR_ID}_1.fastq, _2.fastq (~15-225 GB)
                    → STAR → /data/{SRR_ID}_ReadsPerGene.out.tab, Log.progress.out
                    → upload → s3://atlas-results/{tissue}/{SRR_ID}/
                    → cleanup → delete all local files
```

### 6.2 Critical: Do Not Upload BAM Files

If `--outSAMtype BAM SortedByCoordinate` is used (as in the SLURM reference), BAM files for a 30 GB FASTQ file will be 10-60 GB. Uploading these to S3 at $0.023/GiB-month would cost $0.23-1.38 per sample in storage alone. For 7,250 samples: $1,667-10,005 in BAM storage. **Unless downstream analysis requires BAM files, use `--outSAMtype None` to skip BAM output.** The `--quantMode GeneCounts` output (`ReadsPerGene.out.tab`, ~1 MB per sample) is all that DESeq2 needs.

This alone could be a **multi-thousand dollar savings**.

### 6.3 FASTQ Cleanup Timing

FASTQ files must be deleted before the STAR run completes if disk space is tight. However, STAR reads FASTQ files sequentially and cannot tolerate deletion mid-run. The cleanup must happen **after** STAR exits successfully. Implement:

```bash
run_star && upload_results && rm -rf /data/${SRR_ID}*
```

Failure in upload (S3 outage, network timeout) must not trigger cleanup. A failed upload with deleted source data = permanent data loss.

### 6.4 fasterq-dump Temporary Directory

`fasterq-dump` creates a hidden temporary directory (`.ncbi/`) during conversion. This temporary space can consume 1-2× the final FASTQ size during conversion. For a 30 GB SRA → 225 GB FASTQ, the conversion phase may require 225 + 112 = 337 GB temporarily. The 550 GiB EBS must accommodate this peak. If the temp directory is on the same volume, the effective peak usage is even higher.

**Mitigation**: Use `--temp` flag to redirect temp files to a separate volume, or ensure 700 GiB EBS. Never use the default `/tmp` which may be on a small system volume.

---

## 7. Error Handling

### 7.1 Error Taxonomy

| Error Type | Detection | Response |
|---|---|---|
| Download failure (network timeout, NCBI unavailable) | Non-zero exit code from prefetch | Return SQS message to queue (don't delete), increment DynamoDB retry counter |
| Download corruption (incomplete SRA file) | fasterq-dump fails validation | Delete corrupt file, return to queue |
| fasterq-dump failure (disk full) | Non-zero exit code | Alert via CloudWatch Alarm, expand EBS or terminate worker |
| STAR failure (OOM killer) | Non-zero exit, check dmesg | Return to queue; if fails 3× with OOM, mark as permanently failed in DynamoDB |
| Low mapping rate (< 30%) | Parse Log.progress.out early | Kill STAR via signal, mark as "low_quality" in DynamoDB, do NOT upload counts |
| False-positive sample (non-human, wrong metadata) | Low mapping rate or wrong organism in SAM header | Same as low mapping rate |
| Spot interruption | EC2 instance termination notification | SQS visibility timeout expires, message becomes visible again |

### 7.2 Spot Instance Interruption — The Overlooked Risk

Spot instances receive a 2-minute warning before termination. For STAR alignment (hours-long), 2 minutes is insufficient to save progress. **There is no checkpointing mechanism for STAR.** When a spot instance is interrupted mid-alignment, all work is lost.

**Critical question**: How often do spot interruptions actually occur?

AWS spot interruption rates vary by instance type, AZ, and time. r7a.2xlarge spot availability in us-east-1 is generally good (< 5% interruption rate per week according to AWS Spot Instance Advisor), but at 7,250 samples × average 6 hours = 43,500 instance-hours, even a 1% interruption rate = 435 interruptions. Each interruption wastes 0-6 hours of compute.

**Mitigation**:
1. Use `--instance-interruption-behavior terminate` (default) and rely on SQS retry
2. Enable Spot capacity pools across multiple instance types (r7a.2xlarge, r6a.2xlarge, r7i.2xlarge) in the AutoScaling group
3. The SQS visibility timeout ensures re-processing after interruption
4. DynamoDB records partial state: if prefetch completed but STAR was interrupted, skip re-download on retry (check if SRA file exists on a new instance — it won't; this optimization doesn't work with stateless workers)

**Uncomfortable truth**: The monolithic worker design means every spot interruption during STAR phase wastes all work since the start of that sample. The cost of an interruption = full sample processing time × on-demand equivalent cost. With 23% early stopping savings, average alignment time is ~4.5h; an interruption mid-alignment wastes ~2-3h on average. At 435 interruptions × 2.5h × $0.25 spot price ≈ $272 wasted compute. This is manageable but not zero.

### 7.3 Persistent Failure Handling

DynamoDB must track failure counts. After 3 failures, mark sample as `PERMANENTLY_FAILED` and don't re-queue. This prevents a broken SRA file from looping indefinitely and consuming queue capacity. Alert operators when permanent failures exceed 5% of a tissue's sample pool (which may indicate a systematic issue like wrong metadata, unsupported library type, or genomic version mismatch).

### 7.4 Missing: NCBI Rate Limiting

`prefetch` has been known to throttle aggressively when many requests hit NCBI simultaneously. The SRA data is mirrored on NCBI-owned S3 buckets in us-east-1, so `prefetch` uses S3-direct download when run in AWS (bypassing most NCBI throttling). However, this S3-direct mode must be explicitly configured in the SRA toolkit's `~/.ncbi/user-settings.mkfg`:

```
/repository/remote/main/AWS/access = "disabled"
/repository/remote/main/AWS/root = "s3://sra-pub-run-odp"
```

Without this configuration, `prefetch` may route through NCBI's HTTPS endpoints (much slower and potentially throttled). **This configuration is not mentioned in the SLURM scripts and is a hidden dependency.**

---

## 8. Quality Filtering

### 8.1 Early Stopping Implementation

STAR writes mapping progress to `Log.progress.out` during alignment. After processing 10% of reads, check:

```bash
# Monitor STAR progress in parallel
while STAR_PID is running:
    sleep 60
    pct_mapped = parse(Log.progress.out, "Mapped")
    reads_processed = parse(Log.progress.out, "Reads")
    if reads_processed >= 0.10 * total_reads AND pct_mapped < 30%:
        kill(STAR_PID)
        mark_sample_as "low_quality" in DynamoDB
        break
```

**Critical challenge: The 30% threshold is empirically set, not scientifically validated.**

The papers used 30% as the cutoff based on the assumption that bulk RNA-seq aligned to human genome should typically achieve 70-95% mapping rates. But:

- **Pathological tissue samples** (e.g., tumors with massive chromosomal rearrangements) may map at lower rates
- **Libraries with contamination** (e.g., ribosomal RNA depletion failure) may have unusual mapping
- **Older sequencing protocols** (pre-2015) may produce reads that align less well to GRCh38
- **Single-cell data mislabeled as bulk** (a known false positive problem) will have low mapping rates AND is the correct thing to filter

The threshold should be configurable per tissue type, not global. Lymphocytes and immune cells are notoriously difficult to align due to V(D)J recombination — a 30% threshold might inappropriately retain shuffled immune sequences.

### 8.2 Post-Alignment Quality Metrics

Beyond mapping rate, collect and log:

- Uniquely mapped reads (%) — `--quantMode GeneCounts` produces this
- Multi-mapper rate
- Unmapped reads (too short, too many mismatches, other)
- Library complexity (distinct read pairs vs. total)

Samples with > 50% PCR duplicates (high-complexity libraries should have < 20%) may indicate sequencing failures and should be flagged. However, deduplication at this scale (7,250 samples) adds significant compute time and may not be worthwhile for atlas-building purposes.

### 8.3 Minimum Read Count Threshold

A sample that maps at 60% but has only 100,000 total reads (very shallow sequencing) will produce extremely noisy counts. Set a minimum threshold: **at least 5 million mapped reads** per sample for inclusion in the atlas. This filtering rule is not discussed in the papers and represents a hidden quality gate.

### 8.4 The Tissue Quota Problem

Target: 100-200 good-quality samples per tissue, sampling up to 400. If 200 samples are processed and only 80 pass quality filtering (low mapping rates, too shallow), the tissue quota is not met. The plan must specify:

- What happens to tissues that cannot reach 100 samples? (Include with warning? Exclude from atlas? Sample more?)
- Is there a second sampling round from the SRA database?
- Is there a minimum viable quality threshold for the atlas to be scientifically valid?

This is not addressed in the papers and represents a significant gap in the plan.

---

## 9. Cost Estimation

### 9.1 Compute Cost

Based on experimental results (Kica et al. 2025): $96 for 1,000 files (17.3 TB) on r7a.2xlarge on-demand instances.

**Full run (7,250 files) at on-demand pricing:**
- Compute: $96 × 7.25 = **$696**
- With spot instances (60-70% discount): **$209-278**

**Additional costs often omitted:**

| Item | Estimate |
|---|---|
| EBS storage (700 GiB × avg 6h per sample × $0.08/GiB-month) | ~$0.0023/sample × 7,250 = **$17** |
| S3 storage for results (7,250 samples × ~5 MB each = ~36 GB) | **< $1/month** |
| S3 PUT requests (7,250 × ~10 files) | **< $1** |
| NFS server (c6in.xlarge, ~$0.27/h × 72h run = $19) | **~$19** |
| DynamoDB (7,250 writes + reads, on-demand) | **< $1** |
| CloudWatch metrics and logs | **~$5** |
| SQS messages (7,250 × ~10 operations) | **< $1** |
| Data transfer cross-AZ for NFS index (29.5 GB × 7,250 workers × $0.01/GB) | **$2,138** ⚠️ |

**The cross-AZ NFS transfer cost is a hidden budget bomb.** If workers are in a different AZ than the NFS server, loading the 29.5 GiB index for each of 7,250 sample runs costs $0.295 × 7,250 = **$2,138** — more than the compute cost. This completely overturns the economics of the NFS approach at this scale.

**Mitigation**: Pin all AutoScaling instances to the same AZ as the NFS server. Within the same AZ, EC2-to-EC2 data transfer via private IP is free. This is critical and non-negotiable.

**Revised cost estimate (same AZ, spot instances):**

| Component | Cost |
|---|---|
| Compute (spot, 60% discount) | ~$280 |
| EBS storage | ~$17 |
| NFS server | ~$19 |
| S3, DynamoDB, SQS, CloudWatch | ~$10 |
| **Total** | **~$326** |

This aligns with the ECS Fargate Spot estimate from the serverless paper (~$50, which seems surprisingly low) and the EC2 estimate of ~$96-127 per 1,000 files at on-demand pricing.

**Challenge to the cost estimate**: The $96/1000 files figure from the papers is for STAR-only processing time. The papers acknowledge other steps account for 24-31% of total time. Full pipeline cost (including download, fasterq-dump, upload) is therefore $96 / 0.70 ≈ $137 per 1,000 files. Full-run estimate rises to ~$993 on-demand, ~$400 with spot. This is still reasonable.

### 9.2 What Is Not Costed

- **Index generation** (one-time): r6a.8xlarge for 12h = ~$15
- **Failed sample reruns**: Assume 15% failure rate (based on typical SRA quality) = 1,087 failed runs. At $0.014/failed run (aborted after early stopping) = ~$15 waste
- **DESeq2 normalization**: Minor (< $5 for all 20 tissues on a single r5.2xlarge)
- **Development and testing**: 50-100 samples = ~$5-15

**Total realistic budget: $450-600 for the full run with spot instances, $900-1100 with on-demand.**

---

## 10. Testing Approach

### 10.1 Phased Testing Strategy

**Phase 1 — Unit validation (5 samples, 3 tissues):**
- Select 1-2 samples per tissue from small (< 1 GB), medium (5-10 GB), and large (> 20 GB) SRA files
- Run the full pipeline locally in Docker to validate tool parameters
- Confirm `--quantMode GeneCounts` + GTF produces non-zero counts
- Validate DESeq2 rewritten script produces expected output

**Phase 2 — Small-scale AWS test (50 samples, 5 tissues):**
- Deploy full infrastructure via Terraform in a test VPC
- Use 10 worker instances (r7a.2xlarge spot)
- Validate: SQS message lifecycle, DynamoDB state tracking, S3 uploads, CloudWatch metrics
- Measure early stopping effectiveness on this subset
- Validate NFS index distribution from c6in.xlarge
- Verify same-AZ placement of workers and NFS server
- **Validate cost against paper benchmarks** ($0.096 per sample on-demand; test against this)

**Phase 3 — Tissue-scale validation (400 samples, 1 tissue):**
- Run one tissue end-to-end including DESeq2 normalization
- Validate that DESeq2 produces biologically plausible results (check known marker genes: e.g., albumin in liver, troponin in heart)
- Spot-check mapping rates against GTEx/ENCODE benchmarks for the same tissue
- Test failure injection: manually corrupt 5 SRA files, verify error handling

**Phase 4 — Full-scale run (7,250 samples, 20 tissues):**
- Deploy with AutoScaling group of 50-100 workers
- Monitor queue depth and worker utilization for first 6 hours
- Verify spot instance interruption recovery
- Progressive tissue completion monitoring via DynamoDB dashboard

### 10.2 Validation Against Known References

The atlas results should be cross-validated against:
- **GTEx v10**: Gold-standard tissue gene expression reference. Correlation of median TPM values should be > 0.85 per tissue
- **ENCODE**: RNA-seq data with known biotype distributions
- **HPA (Human Protein Atlas)**: Tissue-specific marker gene enrichment

**Critical gap**: Without validation against known references, the atlas may be uniformly processed but scientifically incorrect (e.g., due to wrong GTF version, wrong STAR parameters, systematic batch effects from processing multiple labs' data together). The DESeq2 normalization is designed for within-experiment correction, not cross-lab batch effects. VST (Variance Stabilizing Transformation) or ComBat-seq may be more appropriate for atlas-scale normalization.

---

## 11. Hidden Risks and Failure Modes

### 11.1 The Batch Effect Problem — The Biggest Scientific Risk

This plan processes samples from many different labs, sequencing platforms, sequencing depths, and collection dates. Even with identical alignment parameters, the resulting count matrices will contain **systematic non-biological variation** (batch effects) driven by:

- Different RNA extraction protocols across labs
- Different library preparation kits (polyA selection vs. ribosomal depletion)
- Different sequencing depths (10M vs. 100M reads)
- Different sequencing platform versions (HiSeq 2000 vs. NovaSeq 6000)

DESeq2's size factor normalization corrects for sequencing depth differences but does NOT correct for batch effects. The resulting "atlas" may therefore reflect technical variation more than biological tissue differences. This is the fundamental scientific limitation of this approach and should be prominently disclosed.

Minimum mitigation: Log sequencing platform, library prep method, and sequencing depth per sample and include in the metadata. Advanced mitigation: Apply ComBat-seq or similar batch correction as a post-processing step.

### 11.2 Genome Annotation Drift

The plan uses Ensembl GRCh38 release 111. Gene identifiers, coordinates, and gene models change between releases. Any downstream analysis that references a different annotation release will have mismatches. Lock the annotation version in all outputs and metadata.

### 11.3 DESeq2 Is the Wrong Tool for Atlas Normalization

DESeq2 was designed for differential expression analysis within a single experiment. Its size factor estimation assumes the same set of genes should be expressed at similar levels across samples — an assumption that breaks down across wildly different tissue types (liver vs. brain vs. muscle have completely different expression programs).

**DESeq2 normalization across 200 liver samples is valid.** But if the intent is to later compare tissues, the per-tissue normalization approach means liver counts and brain counts are on different scales. Cross-tissue comparison requires a global normalization approach (e.g., CPM, RPKM, or TMM across all samples).

The plan should decide: Is the output (a) tissue-specific normalized counts for within-tissue analysis, or (b) a unified cross-tissue expression matrix? These require different normalization strategies.

### 11.4 AWS Service Limits

At 200 concurrent EC2 instances, the following limits may be hit:
- vCPU limit (default: 1,152 for spot in us-east-1, varies by account): 200 × 8 = 1,600 vCPUs. **May exceed default quota.** Request limit increase before the run.
- EBS volume limit: 200 × 1 volume = 200 volumes (default limit: 5,000). No issue.
- SQS message size: SRA IDs are short strings. No issue.

### 11.5 SRA Data Availability Turbulence

NCBI occasionally makes SRA runs unavailable (embargo, retraction, data quality). An SRA ID that was valid during metadata collection may return a 403 or 404 during `prefetch`. This should be treated as a permanent failure after 3 retries, not an indefinite retry loop.

### 11.6 Terraform State Management

If Terraform state is stored locally, a crash or misconfiguration can leave infrastructure in an unknown state. Use Terraform Cloud or S3 backend with state locking via DynamoDB. This is standard practice but often skipped in research settings.

---

## 12. Recommendations Summary

### Must-Do (Correctness)
1. **Add `--sjdbGTFfile` to STAR index generation** — without it, `--quantMode GeneCounts` will not produce gene-level counts
2. **Rewrite DESeq2 script** from scratch for STAR `ReadsPerGene.out.tab` inputs (the existing script is for Salmon and contains syntax errors)
3. **Pin workers and NFS server to the same AZ** — cross-AZ NFS index transfer costs $2,138 extra at full scale
4. **Use Ensembl release 111** (29.5 GiB index) — not release 108 (85 GiB, 12× slower)
5. **Use `--outSAMtype None`** if BAM files are not needed downstream — saves disk and RAM

### Should-Do (Cost and Reliability)
6. **Enable NCBI S3-direct access** in SRA toolkit config (`/repository/remote/main/AWS/root`)
7. **Set SQS visibility timeout ≥ 12 hours** to cover worst-case alignment
8. **Set `--limitBAMsortRAM 8589934592`** to prevent OOM during BAM sorting (if BAM is needed)
9. **Use 700 GiB EBS** instead of 550 GiB to handle outlier FASTQ expansion
10. **Stagger worker startup** (random sleep 0-120s) to prevent NFS server storm
11. **Request EC2 spot quota increase** to 1,600 vCPUs before starting

### Should-Consider (Scientific Validity)
12. **Validate results against GTEx** for at least 3 tissues before calling the atlas complete
13. **Log batch metadata** (sequencing platform, library prep) for downstream batch correction
14. **Define tissue quota fallback** — what to do if a tissue cannot reach 100 good-quality samples
15. **Implement minimum read count filter** — 5M mapped reads minimum (not just mapping rate)

---

## Self-Assessment

### 1. Blind Spots

**a) Operational tooling and deployment automation**: This review focused heavily on bioinformatics correctness and AWS cost/architecture. The practical implementation details — Terraform module structure, AMI baking pipeline, Docker container versioning, CI/CD for pipeline code changes, and operational runbooks — were treated as "assumed solved." In practice, a bioinformatics team may spend as much time on deployment automation as on the pipeline logic itself. The plan does not specify how infrastructure version control, AMI updates (e.g., new STAR release), or rollback procedures would work.

**b) Data governance and provenance tracking**: The plan addresses per-sample logs and DynamoDB metadata, but does not discuss a comprehensive provenance model: which SRA IDs were processed, which were excluded and why, which genome release was used, which STAR parameters, which DESeq2 version. Scientific reproducibility requires this information to be machine-readable and archived alongside the results. This is especially important for an atlas that will be used by third parties.

**c) Downstream atlas usability**: The plan stops at "upload normalized TSV to S3." How will researchers actually use this atlas? Is there an API? A web portal? A compressed HDF5 archive? The lack of a data delivery and access model means the atlas could be perfectly processed but practically inaccessible to its target users (pharmacogenomics researchers, clinicians).

### 2. Low Confidence Areas

**a) DESeq2 normalization at atlas scale**: The recommendation to use DESeq2 is faithful to the prompt specification, but I have low confidence that size factor normalization is scientifically appropriate for cross-lab, multi-tissue data. The claim that DESeq2 is suitable for an "atlas" deserves scrutiny from a biostatistician with transcriptomics atlas experience (e.g., someone who worked on GTEx or HPA).

**b) Spot interruption rate estimates**: The 1% interruption rate used in cost calculations is a rough estimate. Actual rates depend heavily on the time of day, AWS region capacity, and instance type availability — none of which are under the team's control. If the pipeline runs during peak AWS demand periods (e.g., major conference deadlines), spot prices spike and interruption rates increase.

**c) Tissue sample sufficiency**: The estimate that "up to 400 samples per tissue" yields "100-200 good quality ones" assumes a 25-50% acceptance rate. The actual acceptance rate depends on the quality of NCBI SRA metadata for each tissue type, which varies enormously. Some tissues (liver, muscle) are heavily represented in SRA with good metadata. Others (retina, endometrium) have fewer submissions and more heterogeneous quality. I have low confidence that all 20 tissues will achieve 100 good-quality samples.

### 3. Suggestions for Other Perspectives

**a) Performance perspective should examine**: The throughput ceiling of the NFS-on-EC2 index distribution at 200+ concurrent workers. The paper only tested 50 workers. Whether `fasterq-dump` parallelism (it supports `--threads`) is being fully exploited. The I/O profile of STAR on GP3 EBS at different IOPS/throughput settings — the 500 MiB/s, 3000 IOPS setting was chosen empirically; STAR's actual I/O pattern may benefit from higher provisioned throughput for large files.

**b) Security perspective should examine**: IAM role design for workers (principle of least privilege). The DynamoDB table should be write-protected except for specific operations. S3 bucket policy for NCBI data access. VPC design — should workers have public IPs or use NAT gateway? Network egress costs of NAT gateway vs. public subnet. Secrets management (are any credentials stored in the AMI or user-data scripts?).

**c) Maintainability perspective should examine**: How the pipeline handles STAR version upgrades (index must be rebuilt). How it handles Ensembl genome release updates. Whether the SRA ID list is version-controlled and reproducible. How the Terraform infrastructure is tested before deployment (Terratest? Checkov for security scanning?). Documentation of failure recovery procedures for on-call operators who are not bioinformaticians.
