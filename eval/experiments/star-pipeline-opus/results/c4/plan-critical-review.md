# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas: Implementation Plan with Critical Review

---

## 1. Executive Summary

This plan describes the architecture, implementation, and operational details for migrating the Transcriptomics Atlas pipeline from a SLURM-based HPC cluster to AWS. The pipeline uniformly processes ~7,250 publicly available RNA-seq samples from the NCBI SRA across 20 human tissue types, producing normalized gene expression matrices via STAR alignment and DESeq2 normalization.

The proposed architecture follows the proven design from Kica et al. (ICCS 2025): an SQS-driven fleet of EC2 Spot instances (r7a.2xlarge, 8 vCPU / 64 GiB RAM) with an NFS-served STAR index, DynamoDB for metadata tracking, and S3 for result storage. The large-scale experiment reported in that paper processed 7,216 SRA files (17.9 TB) across 50 spot instances for approximately $477, validating both the architecture and cost model.

**Devil's advocate summary**: While this architecture is empirically validated, it carries risks around spot interruption cascades at scale, NFS as a single point of failure, silent data-quality issues in SRA metadata, and a DESeq2 normalization step that is architecturally disconnected from the per-sample processing. Each section below includes a critical review of assumptions and risks.

---

## 2. Architecture Overview

### 2.1 High-Level Design

```
┌──────────────┐     ┌─────────┐     ┌──────────────────────────┐     ┌─────────┐
│ Metadata     │────>│   SQS   │────>│  EC2 Spot Workers (ASG)  │────>│   S3    │
│ Query System │     │  Queue  │     │  r7a.2xlarge × 50        │     │ Results │
└──────────────┘     └─────────┘     └────────────┬─────────────┘     └─────────┘
                                                   │
                                          ┌────────┴────────┐
                                          │  NFS Instance   │     ┌───────────┐
                                          │  (STAR index)   │     │ DynamoDB  │
                                          │  c6in.xlarge    │     │ (metadata)│
                                          └─────────────────┘     └───────────┘
```

Each worker instance:
1. Mounts NFS share containing the STAR genome index (29.5 GiB, Ensembl release 111)
2. Loads STAR index into shared memory (~5-10 min initialization)
3. Polls SQS for SRA IDs
4. For each SRA ID: downloads (prefetch), converts to FASTQ (fasterq-dump), aligns (STAR with `--quantMode GeneCounts`), uploads gene counts to S3, logs metrics to DynamoDB
5. Cleans up intermediate files (SRA, FASTQ, BAM) after each sample

### 2.2 Critical Review of Architecture Choices

**Why EC2 over ECS Fargate?** The serverless paper (CCGrid 2025) showed Fargate works but is ~33% more expensive ($127 vs $96 for 1,000 files on EC2) and runs on older CPUs without user control. At full scale (7,250 files), this cost gap compounds. EC2 also allows Spot with lower interruption rates on specific instance types.

**Challenge: Is the SQS + polling model the right orchestration?** It is simple and proven, but it has no built-in dependency tracking. The pipeline's three stages (download → align → normalize) are handled sequentially within a single worker for stages 1-2, with normalization as a separate offline step. This is architecturally clean but means there is no automatic trigger for DESeq2 once all samples for a tissue are done. You need external logic (a Lambda watching DynamoDB, or manual triggering) to detect tissue-level completion.

**Alternative not chosen: AWS Batch.** AWS Batch provides managed job scheduling with dependency graphs, automatic Spot management, and retry logic. It would reduce custom orchestration code but adds complexity in job definition management. The SQS approach is simpler for this embarrassingly parallel workload. However, AWS Batch would handle the DESeq2 dependency problem natively — a tissue's normalization job could depend on all its alignment jobs completing.

**Alternative not chosen: Nextflow/Snakemake on AWS.** Bioinformatics workflow managers like Nextflow (with Tower) or Snakemake natively express this pipeline's DAG and manage retries, logging, and cloud execution. They add learning curve and operational overhead but provide reproducibility and provenance tracking that a custom SQS solution does not. For a research pipeline that may need to be rerun with different parameters, this is a real gap.

---

## 3. Pipeline Orchestration

### 3.1 Job Scheduling and Dependencies

**Stage 1+2 (Download + Alignment)**: Embarrassingly parallel. Each SRA ID is an independent unit of work. An SQS FIFO queue (or standard queue with DynamoDB deduplication) distributes SRA IDs to workers. Each worker processes one sample at a time sequentially through download → FASTQ conversion → STAR alignment → upload.

**Stage 3 (Normalization)**: Batch operation per tissue type. DESeq2 requires all gene count files for a tissue to be available. This runs after all samples for a tissue pass quality filtering.

**Orchestration flow**:
1. **Pre-processing**: Python script queries NCBI SRA metadata, selects up to 400 SRA IDs per tissue, populates SQS queue with ~8,000 messages (20 tissues × 400 samples)
2. **Processing**: Auto Scaling Group launches 50 workers. Each worker polls SQS, processes samples, records results in DynamoDB (SRA ID, tissue, mapping rate, status, gene counts S3 path)
3. **Completion detection**: A Lambda function (or cron-based script) queries DynamoDB to check if ≥100 good-quality samples exist per tissue. When satisfied, triggers DESeq2 normalization.
4. **Normalization**: A single instance (or Lambda) runs the R script per tissue, reading gene count files from S3 and writing normalized matrices back to S3.

### 3.2 Critical Review of Orchestration

**Risk: No global scheduler means no global view.** If 300 out of 400 samples for "retina" fail (bad metadata), you won't know until the queue is drained. A monitoring dashboard querying DynamoDB should be implemented from day one, not as an afterthought.

**Risk: SQS visibility timeout tuning.** Large SRA files (up to 30 GB compressed, expanding to potentially 220 GB FASTQ) can take hours to process. If the SQS visibility timeout is too short, the message reappears and another worker starts the same job. The SLURM scripts allocate 1 hour, but the paper reports mean processing time of ~8 minutes with outliers much longer. Set visibility timeout to 4 hours with heartbeat extensions (worker periodically extends visibility while processing). If not implemented, you will waste compute on duplicate work.

**Risk: Poison messages.** Some SRA IDs may consistently crash the pipeline (corrupt files, extreme sizes). Without a dead-letter queue (DLQ), these messages cycle indefinitely. Configure a DLQ with `maxReceiveCount=3` so that repeatedly failing SRA IDs are quarantined after 3 attempts.

---

## 4. Resource Management

### 4.1 Compute: EC2 Instance Selection

| Resource | Specification | Rationale |
|---|---|---|
| Instance type | r7a.2xlarge | 8 vCPU, 64 GiB RAM, AMD EPYC 9R14. Best cost-efficiency per the paper's benchmarks (Table 1): $3.33 for 50 STAR alignments vs $4.05 for alternatives |
| Pricing model | Spot (50-60% discount) | On-demand: ~$0.6086/hr. Spot: ~$0.24-0.30/hr. r7a.2xlarge has low interruption rate (<5% frequency) |
| Fleet size | 50 instances | Proven in large-scale experiment. Processes full dataset in ~22 hours wall-clock |
| STAR threads | 8 (matching vCPU count) | Efficiency drops significantly beyond 8 threads (Section 5.2 of ICCS paper). SMT provides diminishing returns |
| AMI | Custom AMI with STAR 2.7.10b, SRA Toolkit 3.x, pipeline scripts pre-installed | Eliminates software installation at boot time |

### 4.2 Storage

| Storage | Type | Size | Purpose |
|---|---|---|---|
| Worker local disk | EBS gp3, 550 GiB | 500 MiB/s throughput, 3000 IOPS | SRA download, FASTQ conversion, STAR temp files. Max FASTQ expansion: ~17× SRA size; 30 GB SRA → ~510 GB FASTQ (extreme outlier) |
| NFS server | EBS gp3 on c6in.xlarge | 50 GiB | Hosts STAR index (29.5 GiB). c6in provides high network bandwidth for serving 50 concurrent readers |
| Results | S3 bucket | ~50-100 GiB | Gene count files (~1 MB each × 7,250), normalized matrices, logs |
| Metadata | DynamoDB | On-demand capacity | Per-sample tracking: status, metrics, timestamps |

### 4.3 Memory Budget per Worker

| Component | RAM Usage |
|---|---|
| STAR genome index (shared memory) | ~30 GiB |
| STAR alignment working memory | ~5-20 GiB (varies with BAM sorting; outliers up to 20.5 GiB) |
| OS + pipeline overhead | ~2 GiB |
| **Total** | **37-52 GiB** |

With 64 GiB available, this leaves 12-27 GiB headroom. The paper reports 93% of instances stay within 45-55% RAM utilization, with only 1.7% exceeding 60%. The 1% OOM failure rate in the large experiment was from BAM sorting on extremely large files.

### 4.4 Critical Review of Resource Sizing

**Risk: 550 GiB EBS may be insufficient for the largest files.** The paper says FASTQ files can be up to 17× the SRA size. A 30 GB SRA file could produce 510 GB of FASTQ. With the SRA file also on disk during conversion, plus STAR's temporary files, 550 GiB is tight for the largest inputs. However, 97% of files are <10 GB SRA, so this affects ~3% of samples.

**Mitigation**: Pre-sort the SQS queue so large files are processed first (when disk is clean). Or: use a dual-queue architecture (proposed as future work in the paper) where files >10 GB go to workers with larger EBS volumes.

**Risk: EBS cost adds up.** 50 instances × 550 GiB × $0.08/GB-month × (1 day / 30 days) ≈ $73 just for EBS during a 24-hour run. The paper reports storage at 18.5% of total cost. Consider reducing EBS to 300 GiB for a "small file" queue and only provisioning 550 GiB for the large-file workers.

**Risk: gp3 IOPS may bottleneck.** STAR is I/O-intensive during BAM writing. 3000 IOPS baseline on gp3 was validated in the paper, but fasterq-dump also hammers disk during conversion. Sequential processing (download → convert → align) avoids the worst overlap, but monitor disk wait times.

**Challenge: 64 GiB is not always enough.** The paper acknowledges 1% OOM failures. For a dataset of 7,250 samples, that's ~72 failures. The current STAR invocation in the HPC scripts requests 180 GB RAM (star.slurm: `#SBATCH --mem=180GB`). The HPC scripts are configured very conservatively — the cloud approach is right-sized based on empirical data, but the 1% failure rate on BAM sorting is a known issue with no easy fix short of using larger instances for outliers.

---

## 5. STAR Index Distribution

### 5.1 Approach: NFS Server

- **Setup**: A c6in.xlarge instance (~$0.18/hr) runs an NFS server with the STAR index on an attached EBS volume
- **Index**: Ensembl release 111 "toplevel" genome → 29.5 GiB index (vs 85 GiB for release 108 — a critical optimization yielding 12× faster alignment)
- **Worker initialization**: Each worker mounts the NFS share at boot, then runs `STAR --genomeLoad LoadAndKeep` to load the index into shared memory. Takes ~8.3 minutes for 50 workers to all load concurrently
- **Persistence**: Index stays in shared memory for the worker's lifetime. Subsequent alignments reuse it without reloading

### 5.2 Critical Review of Index Distribution

**Risk: NFS is a single point of failure.** If the NFS instance crashes, all 50 workers stall. They cannot process new samples until the NFS server is restored. Workers that have already loaded the index into shared memory can continue processing, but any new worker launched by the ASG cannot initialize.

**Mitigation**: Use Amazon EFS (Elastic File System) instead of a self-managed NFS server. EFS is managed, multi-AZ, and eliminates the SPOF. Cost: ~$0.30/GB-month for standard storage = $8.85/month for 29.5 GiB. However, EFS has higher latency and lower throughput than a dedicated NFS instance, which matters during the initialization burst when 50 workers simultaneously read 29.5 GiB each.

**Alternative: S3 + local copy.** Each worker downloads the index from S3 to local EBS at boot. 29.5 GiB at ~500 MiB/s (S3 throughput) = ~60 seconds. This eliminates the NFS dependency entirely but adds 29.5 GiB to EBS requirements and ~$0.003 per download in S3 transfer costs. For 50 workers: $0.15. This is arguably simpler and more robust than NFS.

**Alternative: Baked into AMI.** Include the STAR index in the custom AMI. Workers boot with it already on disk. Downside: AMI size increases by 29.5 GiB, slowing AMI creation and instance launch time. Also, any index update requires a new AMI. But it completely eliminates the distribution problem.

**Strongest criticism**: The NFS approach was chosen for its simplicity and vendor-neutrality, but the paper itself identifies underutilization post-initialization and suggests EFS or S3 Express One-Zone as improvements. For a production pipeline, the S3 download approach is more robust and nearly as fast.

---

## 6. Data Flow and Temporary Storage Lifecycle

### 6.1 Per-Sample Data Flow

```
Step 1: prefetch
  Input:  SRA ID (from SQS message)
  Output: /local/sra/{SRR_ID}.sra  (200 MB - 30 GB)
  Source: NCBI SRA S3 bucket (s3://sra-pub-run-odp, us-east-1)

Step 2: fasterq-dump --split-files
  Input:  /local/sra/{SRR_ID}.sra
  Output: /local/fastq/{SRR_ID}_1.fastq, {SRR_ID}_2.fastq
  Size:   7.5× SRA on average (max 17×, up to 220 GiB)
  Note:   Requires additional temporary space during conversion
  DELETE: /local/sra/{SRR_ID}.sra after successful conversion

Step 3: STAR --genomeDir /mnt/nfs/index --readFilesIn *_1.fastq *_2.fastq \
             --quantMode GeneCounts --runThreadN 8 \
             --outSAMtype BAM SortedByCoordinate \
             --outFileNamePrefix /local/star/{SRR_ID}_
  Input:  FASTQ files + genome index (in shared memory)
  Output: /local/star/{SRR_ID}_ReadsPerGene.out.tab (gene counts)
          /local/star/{SRR_ID}_Aligned.sortedByCoord.out.bam
          /local/star/{SRR_ID}_Log.progress.out (for early stopping)
          /local/star/{SRR_ID}_Log.final.out (alignment summary)
  DELETE: FASTQ files after STAR completes

Step 4: Upload results
  - Upload ReadsPerGene.out.tab to s3://results/{tissue}/{SRR_ID}/
  - Upload Log.final.out to s3://results/{tissue}/{SRR_ID}/
  - Record metadata to DynamoDB (mapping rate, status, timestamps)
  DELETE: All local files for this sample

Step 5 (separate): DESeq2 normalization
  - Triggered per tissue after all samples processed
  - Downloads gene count files from S3
  - Runs size factor estimation and normalization
  - Uploads normalized count matrix TSV to s3://results/{tissue}/normalized_counts.tsv
```

### 6.2 Critical Review of Data Flow

**Risk: FASTQ files are enormous and ephemeral.** The biggest cost and time sink is the FASTQ expansion. A 30 GB SRA file can produce >200 GB of FASTQ. This data is read once by STAR and then deleted. There is no checkpoint — if STAR crashes mid-alignment, the FASTQ must be regenerated from the SRA file (which has already been deleted).

**Mitigation**: Keep the SRA file until STAR completes (not just until fasterq-dump completes). This costs ~30 GB extra disk space but enables retry without re-downloading. Adjust EBS sizing accordingly.

**Risk: fasterq-dump temp space.** fasterq-dump requires temporary disk space beyond the output FASTQ size during conversion. The `--temp` flag should be pointed at a dedicated directory on the same EBS volume, and disk space should be monitored.

**Risk: BAM files are generated but not used.** The STAR command produces sorted BAM files (`--outSAMtype BAM SortedByCoordinate`) which consume significant disk and memory but are not needed for the atlas (only GeneCounts are used). However, the BAM sorting is what causes the 1% OOM failures.

**Optimization opportunity**: Use `--outSAMtype None` to skip BAM generation entirely if only gene counts are needed. This would eliminate BAM sorting memory pressure, remove the 1% OOM failure mode, and reduce disk I/O. **This is a significant oversight if BAM files are truly unnecessary.** The original HPC scripts produce BAMs, but the DESeq2 script only consumes count files. Verify whether BAMs are needed for any downstream QC before eliminating them.

**Risk: No checkpointing.** If a spot instance is interrupted mid-alignment (2-minute warning), all progress on the current sample is lost. The sample's SQS message will become visible again after the visibility timeout expires and be picked up by another worker. This wastes the compute already spent. The paper reports 138 interruptions in the large experiment, wasting 2.9% of total instance runtime. Acceptable but not zero.

---

## 7. Error Handling

### 7.1 Error Categories and Responses

| Error | Detection | Response |
|---|---|---|
| **Download failure** (network, SRA unavailable) | Non-zero exit code from `prefetch` | Retry up to 3 times with exponential backoff. After 3 failures, mark as FAILED in DynamoDB, let SQS DLQ capture the message |
| **FASTQ conversion failure** | Non-zero exit code from `fasterq-dump` | Retry once (may be transient disk issue). If repeated, mark FAILED. Common cause: insufficient disk space for very large files |
| **STAR alignment failure** (OOM, crash) | Non-zero exit code, or missing output files | Log error, mark FAILED. If OOM (check dmesg), flag for processing on a larger instance type |
| **Low mapping rate** | Parse `Log.final.out`: "Uniquely mapped reads %" < 30% | Mark as LOW_QUALITY in DynamoDB. Still upload counts (may be useful for analysis) but exclude from DESeq2 normalization |
| **Early stopping trigger** | Monitor `Log.progress.out` during alignment: if mapping rate < 30% after 10% of reads processed | Kill STAR process, mark as EARLY_STOPPED. Saves ~19.5-23% of total STAR compute time |
| **Spot interruption** | EC2 instance metadata (2-min warning) or instance termination | SQS message returns to queue after visibility timeout. New worker reprocesses from scratch. No data loss (just wasted compute) |
| **NFS server failure** | Workers fail to mount or read index | Health check on NFS instance with CloudWatch alarm. Auto-restart via ASG min=1. Workers with loaded index continue; new workers wait |
| **Disk full** | Monitor EBS utilization via CloudWatch agent | Abort current sample, clean all temp files, mark FAILED, continue with next sample |

### 7.2 Early Stopping Implementation

The early stopping optimization is a key finding from the published research:

```bash
# Monitor STAR progress during alignment
while STAR is running:
    parse Log.progress.out
    if (mapped_reads / total_reads_processed) < 0.30 AND total_reads_processed > 10% of total:
        kill STAR process
        mark sample as EARLY_STOPPED
        break
    sleep 30  # Check every 30 seconds
```

This optimization identifies non-human data (single-cell, contaminated samples) early. Analysis of 1,000 files showed 38 (3.8%) could be safely terminated, saving 19.5% of total STAR execution time. At full scale with the 30% threshold, the paper reports 23% reduction in total STAR runtime.

### 7.3 Critical Review of Error Handling

**Risk: Early stopping threshold is a trade-off.** At 30%, you catch the worst offenders (single-cell data mislabeled as bulk RNA-seq). But legitimate samples from some tissues (e.g., tissues with high non-coding RNA) may have lower mapping rates than others. A global 30% threshold may be too aggressive for some tissues and too lenient for others. Consider per-tissue thresholds based on pilot data.

**Risk: Silent failures.** If STAR produces output files but the gene counts are wrong (e.g., wrong strandedness setting, annotation mismatch), the pipeline will happily upload garbage. No stage validates biological plausibility of the counts. Consider adding a post-alignment sanity check: total gene count > minimum threshold, expected distribution of counts across genes, etc.

**Risk: The 1% OOM rate is accepted but not addressed.** Over 7,250 samples, ~72 will fail with OOM during BAM sorting. If these are disproportionately from one tissue type (e.g., tissues with higher read depths), you could systematically lose representation. Track failure rates per tissue.

**Biggest gap: No validation of input identity.** The paper explicitly notes that SRA metadata queries return false positives (non-human data despite filtering). Early stopping catches some of these, but a sample with a 40% mapping rate to human could still be a mouse sample with partial cross-species alignment. There is no species-validation step (e.g., running a quick BLAST on a subset of reads). This is an inherent limitation of the approach.

---

## 8. Quality Filtering

### 8.1 Multi-Stage Filtering Strategy

**Pre-processing filter** (before SQS):
- Query NCBI SRA metadata: human origin, Illumina platform, paired-end, compressed size 200 MB - 30 GB
- Select up to 400 SRA IDs per tissue (2× the 200 target, accounting for ~50% attrition)

**During alignment** (early stopping):
- Kill alignment if mapping rate < 30% after 10% of reads processed
- Saves compute on clearly bad samples

**Post-alignment filter**:
- Parse `Log.final.out` for each completed sample
- Accept: uniquely mapped reads % ≥ 30% (configurable per tissue)
- Reject: mapping rate < 30%, or total mapped reads below minimum threshold

**Pre-normalization filter**:
- After all samples for a tissue are processed, review the distribution of mapping rates
- Rank samples by mapping rate; select top 100-200 for normalization
- Minimum requirement: 100 good-quality samples per tissue

### 8.2 Critical Review of Quality Filtering

**Risk: 400 samples may not yield 100 good ones for every tissue.** The "2× oversampling" assumes ~50% pass rate, which is reasonable for common tissues (liver, heart) with abundant SRA data. But rarer tissues (retina, urinary bladder) may have fewer available samples or lower average quality. If fewer than 100 pass for a tissue, the atlas has a gap.

**Mitigation**: Check sample availability per tissue during the metadata query phase. If a tissue has <400 candidates total, either expand the selection criteria (e.g., accept slightly smaller files) or flag the tissue as potentially underrepresented.

**Risk: Mapping rate is a necessary but not sufficient quality metric.** A sample could have a high mapping rate but be from a cell line rather than primary tissue, or from a disease state rather than healthy baseline. SRA metadata is unreliable for distinguishing these. Manual curation of samples (at least spot-checking) is recommended before finalizing the atlas.

**Risk: Batch effects.** Samples from different labs, sequencing platforms, and library preparation protocols will have systematic biases. DESeq2's size factor normalization addresses library size differences but not batch effects. Consider whether additional batch correction (e.g., ComBat-seq) is needed, especially if samples for a single tissue come from many different studies.

---

## 9. DESeq2 Normalization

### 9.1 Implementation

The existing R script uses tximport for Salmon-based quantification, but the STAR pipeline produces gene counts directly via `--quantMode GeneCounts`. The DESeq2 normalization needs adaptation:

```r
library(DESeq2)

# For each tissue type:
# 1. Read all ReadsPerGene.out.tab files from S3
# 2. Extract the appropriate column (column 2 for unstranded, 3 or 4 for stranded)
# 3. Build count matrix
# 4. Create DESeqDataSet (design = ~1 for atlas, no differential expression)
# 5. Estimate size factors
# 6. Export normalized counts

count_files <- list.files(tissue_dir, pattern = "ReadsPerGene.out.tab", recursive = TRUE)
count_matrix <- build_count_matrix(count_files)  # Custom function to parse STAR output

dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = sample_metadata,
                               design = ~1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)
write.table(normalized_counts,
            file = paste0(tissue, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

**Execution**: Run on a single r7a.2xlarge instance (or even smaller — normalization is not compute-intensive). Process each tissue sequentially. A matrix of 200 samples × ~60,000 genes fits easily in memory.

### 9.2 Critical Review of Normalization

**Risk: The R script is the weakest link architecturally.** It is a manual step triggered after visual inspection of DynamoDB. If you rerun alignment for a tissue (after fixing failures), you must remember to rerun normalization. There is no automated provenance tracking linking which gene count files went into which normalized matrix.

**Risk: Strandedness mismatch.** STAR's `ReadsPerGene.out.tab` has four columns: unstranded, sense, antisense. The correct column depends on the library preparation protocol, which varies across SRA samples. Using the wrong column produces meaningless counts. The pipeline must determine strandedness per sample (from metadata or by inspecting the ratio of sense/antisense counts) and only combine samples with consistent strandedness. This is a **critical issue** not addressed in the existing scripts.

**Risk: Design formula `~1` means no batch correction.** Using `design = ~1` estimates size factors assuming all samples are replicates. This is appropriate for building a baseline atlas but will not correct for batch effects between studies. If the atlas is used to compare against new experimental data, the user must be aware that cross-study variability is embedded in the baseline.

**Alternative: Use TPM or FPKM instead of DESeq2.** For an atlas of baseline expression (not differential expression), simpler normalization methods like TPM (Transcripts Per Million) may be more appropriate and interpretable. DESeq2's size factor estimation is designed for differential expression experiments with a common reference design. Consider whether TPM from STAR's GeneCounts (with gene length information from the GTF) would be more suitable.

---

## 10. Cost Estimation

### 10.1 Compute Costs

Based on the paper's large-scale experiment (7,216 files, 50 instances, 1,102.5 node-hours):

| Component | Calculation | Cost |
|---|---|---|
| EC2 Spot (r7a.2xlarge) | 1,102.5 hrs × ~$0.24/hr (Spot) | ~$265 |
| EC2 On-demand fallback (5%) | 55 hrs × $0.6086/hr | ~$33 |
| NFS instance (c6in.xlarge) | 24 hrs × $0.18/hr | ~$4 |
| DESeq2 instance | 2 hrs × $0.6086/hr | ~$1 |
| **Compute subtotal** | | **~$303** |

### 10.2 Storage Costs

| Component | Calculation | Cost |
|---|---|---|
| EBS (50 × 550 GiB gp3) | 27,500 GiB × $0.08/GB-month × (1/30) | ~$73 |
| S3 results | ~100 GiB, negligible for 1 month | ~$2 |
| S3 requests | ~15,000 PUT + GET requests | <$1 |
| DynamoDB | ~7,250 writes + reads, on-demand | <$1 |
| **Storage subtotal** | | **~$77** |

### 10.3 Data Transfer Costs

| Component | Calculation | Cost |
|---|---|---|
| SRA download (same region) | Free (NCBI S3 → EC2, us-east-1) | $0 |
| NFS cross-AZ transfer | 50 workers × 29.5 GiB × $0.01/GB | ~$15 |
| S3 upload (same region) | Free | $0 |
| **Transfer subtotal** | | **~$15** |

### 10.4 Total Estimated Cost

| | Optimistic (all Spot) | Realistic (paper-validated) | Conservative (20% on-demand) |
|---|---|---|---|
| **Total** | **~$360** | **~$395-477** | **~$550** |

The paper reported $477 total, which included some inefficiencies in the first large-scale run. With optimizations (reduced EBS size for small files, `--outSAMtype None` if BAMs are unnecessary), costs could drop to ~$350.

### 10.5 Critical Review of Cost Estimation

**Risk: Spot price volatility.** The 50-60% discount assumption is based on current r7a.2xlarge spot pricing. During high-demand periods, spot prices can spike or instances become unavailable. The paper observed this at experiment start (Fig. 9) where not all 50 spot instances were available immediately.

**Mitigation**: Configure the ASG with multiple instance types (r7a.2xlarge, r6a.2xlarge, r7i.2xlarge) as a Spot fleet with capacity-optimized allocation strategy. This increases the chance of getting instances but introduces performance variability.

**Risk: Reprocessing costs.** If normalization reveals issues (e.g., strandedness problems), some or all samples may need reprocessing. Budget for 1.5× the initial estimate to account for iteration.

**Hidden cost: Engineering time.** Building the pipeline infrastructure (Terraform, AMI, monitoring, the pipeline script) requires significant human effort. The papers reference a publicly available implementation, but adapting it to a new environment takes 2-4 weeks of engineering time.

---

## 11. Testing Approach

### 11.1 Phase 1: Single-Sample Validation (1-2 hours)

**Goal**: Verify that one sample can be processed end-to-end on the target infrastructure.

1. Launch a single r7a.2xlarge on-demand instance
2. Manually install all tools and download the STAR index
3. Process one known-good SRA ID (e.g., SRR13696760 from the HPC scripts)
4. Verify: FASTQ generated correctly (paired-end, correct read count), STAR alignment completes, gene counts file is non-empty and plausible, mapping rate matches expectations
5. Process one known-bad SRA ID to test early stopping

**Validation criteria**: Gene counts should be comparable to those produced by the HPC pipeline for the same sample (not identical — different STAR versions or parameters may cause minor differences, but order-of-magnitude agreement expected).

### 11.2 Phase 2: Small-Scale Integration Test (4-8 hours)

**Goal**: Validate the full architecture with a small fleet.

1. Deploy full infrastructure via Terraform: SQS queue, ASG (3 instances), NFS server, DynamoDB table, S3 bucket
2. Queue 20 SRA IDs (1 per tissue type)
3. Monitor: SQS messages consumed, DynamoDB records created, S3 files uploaded, CloudWatch metrics
4. Verify: All 20 processed, correct tissue assignment, metrics recorded accurately
5. Run DESeq2 normalization on a single tissue (even with just 1 sample, verify the script runs)

**What to watch for**: NFS mount failures at boot, SQS message visibility issues, IAM permission errors, disk space consumption patterns.

### 11.3 Phase 3: Medium-Scale Stress Test (12-24 hours)

**Goal**: Validate at 10% scale and calibrate cost estimates.

1. Queue 725 SRA IDs (36-37 per tissue)
2. Use 10 Spot instances
3. Run for ~12 hours
4. Measure: per-sample processing time distribution, failure rate, spot interruption rate, disk utilization peaks, NFS performance during initialization burst

**Critical validation**: Extrapolate costs and timing to full scale. If per-sample cost deviates >20% from the paper's $0.066/file, investigate before proceeding.

### 11.4 Phase 4: Full-Scale Execution (~24 hours)

1. Queue all ~8,000 SRA IDs (400 per tissue × 20 tissues)
2. Launch 50 Spot instances
3. Monitor via CloudWatch dashboard throughout
4. Expect completion in ~22 hours based on paper results

### 11.5 Critical Review of Testing Approach

**Risk: Phase 1-2 won't catch scaling issues.** NFS contention, SQS throughput limits, and spot availability only manifest at scale. Phase 3 is the real validation.

**Risk: No regression testing.** If you change STAR parameters, index version, or annotation files between runs, results will differ. Keep Phase 1's reference sample as a regression test — rerun it before every full-scale execution and compare gene counts.

**Missing: Biological validation.** None of these phases validate whether the resulting atlas is biologically meaningful. After full-scale execution, compare tissue expression profiles against known tissue-specific gene markers (e.g., albumin high in liver, troponin high in heart muscle). If tissue-specific patterns don't emerge, the atlas has a fundamental problem regardless of technical correctness.

---

## 12. Infrastructure as Code

### 12.1 Terraform Components

```
modules/
├── networking/       # VPC, subnets, security groups (single AZ to minimize NFS cross-AZ costs)
├── nfs_server/       # c6in.xlarge, EBS, NFS setup via user_data
├── sqs/              # SQS queue + DLQ configuration
├── dynamodb/         # Metadata table (partition key: SRA_ID)
├── s3/               # Results bucket with lifecycle policies
├── asg/              # Launch template (custom AMI), ASG with spot config
├── monitoring/       # CloudWatch dashboards, alarms
└── iam/              # Instance roles, S3/SQS/DynamoDB permissions
```

### 12.2 Key Configuration Decisions

- **Single AZ deployment**: All workers and NFS in the same AZ to eliminate cross-AZ transfer costs ($15 saved). Risk: less spot capacity in a single AZ.
- **ASG mixed instances policy**: Primary r7a.2xlarge, fallback to r6a.2xlarge and r7i.2xlarge
- **ASG scaling**: Fixed at 50 (or a target based on SQS queue depth via target tracking scaling policy)
- **EBS encryption**: Enable (negligible performance impact, required for compliance in some contexts)

---

## 13. Monitoring and Observability

### 13.1 Dashboards

- **Fleet dashboard**: Running instances, SQS queue depth, messages in DLQ, processing rate (samples/hour)
- **Per-instance dashboard**: CPU/memory utilization, disk I/O, network throughput
- **Pipeline dashboard**: Samples processed per tissue, mapping rate distribution, failure categorization

### 13.2 Alarms

| Alarm | Condition | Action |
|---|---|---|
| Queue stalled | SQS ApproximateAgeOfOldestMessage > 2 hours | SNS notification |
| High failure rate | >10% of DynamoDB records in FAILED state | SNS notification |
| NFS down | NFS instance health check fails | Auto-restart, SNS notification |
| DLQ growing | DLQ message count > 50 | Investigate poison messages |
| Budget exceeded | AWS Cost Explorer > $600 | SNS notification + consider scaling down |

---

## 14. Timeline and Execution Plan

| Week | Activity |
|---|---|
| 1 | Set up Terraform modules, build custom AMI, create STAR index (release 111) |
| 2 | Phase 1 + Phase 2 testing, iterate on pipeline scripts and error handling |
| 3 | Phase 3 stress test, calibrate costs, fix issues discovered at scale |
| 4 | Phase 4 full-scale execution, DESeq2 normalization, biological validation |
| 5 | Buffer for reprocessing, additional QC, documentation |

---

## 15. Summary of Risks and Mitigations

| # | Risk | Severity | Likelihood | Mitigation |
|---|---|---|---|---|
| 1 | NFS single point of failure | High | Low | Switch to S3-based index distribution or EFS |
| 2 | Strandedness mismatch in gene counts | High | Medium | Auto-detect strandedness from count ratios; group samples by protocol |
| 3 | SRA metadata false positives (non-human data) | Medium | High | Early stopping + post-hoc mapping rate filtering; accept as known limitation |
| 4 | Spot capacity unavailable at launch | Medium | Medium | Multi-instance-type fleet; be prepared to wait or use on-demand for initial burst |
| 5 | BAM sorting OOM (1% of samples) | Low | High | Use `--outSAMtype None` if BAMs not needed; else use `--limitBAMsortRAM` |
| 6 | EBS disk full on largest files | Medium | Low | Dual-queue by file size; monitor disk usage; abort early if low |
| 7 | DESeq2 normalization not triggered automatically | Low | High | Lambda watcher on DynamoDB; or just accept manual trigger for a one-time pipeline |
| 8 | No biological validation of output | High | Medium | Compare against known tissue markers post-pipeline |
| 9 | Cross-study batch effects in atlas | Medium | High | Document as limitation; consider ComBat-seq post-normalization |
| 10 | Cost overrun from reprocessing | Medium | Medium | Budget 1.5× estimate; iterate on small batches first |

---

## 16. Final Critical Assessment

### What this plan gets right
- The architecture is **empirically validated** by three published papers from the team that built the original pipeline. The cost model ($477 for 7,216 files) is not a guess — it's a measurement.
- Spot instances with a low-interruption-rate instance type are a proven 50% cost reduction.
- Early stopping is a non-obvious optimization with significant (23%) compute savings.
- The Ensembl release 111 index (29.5 GiB vs 85 GiB) is a critical optimization that enables running on 64 GiB instances instead of 128 GiB ones.

### What could go wrong
- **The strandedness problem is the most dangerous unaddressed issue.** Mixing samples with different library prep protocols without accounting for strand orientation will produce incorrect count matrices. This must be solved before any normalization.
- **The lack of biological validation** means you could produce a technically perfect pipeline that generates a biologically meaningless atlas. Tissue-specific marker gene checks are essential.
- **The DESeq2 step is architecturally bolted on**, not integrated. It uses a different data model (Salmon/tximport in the original script) and needs substantial rework for STAR GeneCounts input.
- **NFS for index distribution works but is fragile.** The simplest robust alternative is copying the index from S3 to each worker's EBS at boot time.

### Strongest recommendation
Before investing in the full infrastructure build-out, run **Phase 1 testing with 5 samples per tissue** and verify: (a) strandedness can be determined automatically, (b) gene counts pass biological sanity checks, and (c) the `--outSAMtype None` optimization works without losing needed data. These three validations will de-risk the full-scale execution more than any amount of infrastructure engineering.
