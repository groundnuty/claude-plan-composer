# Plan: AWS-based RNA-seq Pipeline for a Human Transcriptomics Atlas

## 1. Executive Summary

This plan describes an AWS-native architecture for uniformly processing ~7,250 publicly available RNA-seq samples from the NCBI SRA into normalized gene expression matrices across 20 human tissue types. The architecture builds on the validated design from Kica et al. (2024, 2025) — EC2 spot workers pulling SRA IDs from an SQS queue, with STAR index served via NFS — while incorporating their experimentally validated optimizations (early stopping, 8-vCPU right-sizing, Ensembl release 111 index). Estimated cost: ~$500 with spot instances for the full 7,250-sample dataset.

---

## 2. Architecture Overview

### 2.1 High-Level Design

```
                                    NFS on EC2 instance
                                    ┌─────────────┐
                                    │ STAR index   │
                                    │ (29.5 GiB)   │
                                    └──────┬───────┘
                                           │ mount
NCBI SRA ──► Metadata ──► SQS Queue ──► EC2 Spot Workers (AutoScaling Group)
  (S3)        Query         (SRA IDs)     │  prefetch → fasterq-dump → STAR
                                          │
                                          ├──► S3: GeneCounts + logs
                                          ├──► DynamoDB: metadata/status
                                          └──► CloudWatch: metrics

                           After all alignment completes:
                           R/DESeq2 normalization (per tissue) ──► S3: TSV matrices
```

### 2.2 AWS Services

| Service | Role |
|---|---|
| **EC2 Spot** (r7a.2xlarge) | Worker instances: download, convert, align |
| **Auto Scaling Group** | Manage fleet of 50 workers |
| **SQS** | Job queue holding SRA IDs |
| **S3** | Store final gene count files, logs, normalized matrices |
| **DynamoDB** | Track per-sample processing status, prevent re-processing |
| **NFS on EC2** (c6in.xlarge) | Serve STAR genome index to workers |
| **CloudWatch** | Instance-level CPU/memory metrics |
| **ECR** | Store custom Docker image with pipeline tools |
| **Terraform** | Infrastructure as code for reproducible deployment |

### 2.3 Critical Review: Architecture Choices

**Why EC2 Spot over AWS Batch?** AWS Batch would add orchestration overhead but provide retry logic and job dependency management for free. The SQS+AutoScaling approach is simpler and was validated at scale (Kica et al. processed 7,216 files this way), but it requires custom retry logic. AWS Batch is a viable alternative — the decision to use raw EC2+SQS trades managed features for more control and lower per-job overhead.

**Why not ECS Fargate?** The serverless paper (Kica et al., 2025) showed Fargate works but is ~50% more expensive ($127 vs $96 for 1,000 files on EC2) and uses older CPUs. For a 7,250-file production run where cost matters, EC2 wins. However, Fargate eliminates instance management and could be preferable for smaller or intermittent runs.

**Why not Nextflow/Snakemake?** These workflow engines are standard in bioinformatics and provide robust retry, logging, and dependency management. Not using them means reinventing failure handling. Counter-argument: the pipeline is simple enough (3 linear steps per sample, no branching) that a custom script + SQS is adequate, and avoids learning/debugging another tool's AWS integration. This is a legitimate trade-off, but it is the weakest architectural decision — Nextflow Tower with AWS Batch would give better observability for free.

---

## 3. Pipeline Stages in Detail

### 3.1 Stage 0: Reference Preparation (One-Time)

**STAR Genome Index Generation:**
- Input: `Homo_sapiens.GRCh38.dna.toplevel.fa` (Ensembl release 111) + GTF annotations
- Command: `STAR --runMode genomeGenerate --runThreadN 8 --genomeDir index_hg38 --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf`
- Output: ~29.5 GiB genome index
- Instance: r7a.2xlarge (64 GiB RAM), ~40 minutes
- Store index on EBS volume attached to NFS server

**Critical note — use Ensembl release 111, not 108.** The existing SLURM scripts reference an older index. Kica et al. (2024) demonstrated that release 111 produces a 29.5 GiB index (vs 85 GiB for release 108), runs 12x faster on average, and yields nearly identical mapping rates (<1% mean difference). Using the old index would waste ~$150 extra on larger instances and slower alignment.

**Devil's advocate:** The GTF annotation version must match the genome release. Using release 111 FASTA with release 108 GTF (or vice versa) would silently produce incorrect gene counts. This is an easy mistake to make — verify both files come from the same Ensembl release before building the index.

### 3.2 Stage 1: Download and Convert (Per Sample)

**Commands:**
```bash
prefetch $SRA_ID --max-size 35G -O /data/sra/
fasterq-dump /data/sra/$SRA_ID/$SRA_ID.sra --split-files -O /data/fastq/ -t /data/tmp/ -e 4
```

**Resource profile:**
- CPU: low-moderate (fasterq-dump uses 4 threads)
- Memory: ~2–4 GiB
- Disk: SRA file (0.2–30 GB) + FASTQ output (avg 7.5x SRA size, outliers up to 17x) + temp space for conversion
- Network: download from NCBI S3 in us-east-1 (same region = free transfer)
- Duration: 2–15 minutes depending on file size

**Critical review:**
- The existing SLURM script uses `fastq-dump` (not `fasterq-dump`). The newer `fasterq-dump` is significantly faster but requires more temporary disk space because it writes intermediate files before producing final FASTQs. Budget 3x the SRA file size for temp space alone.
- `prefetch` can fail silently or hang on network issues. Set `--timeout 600` and wrap with a retry loop (max 3 attempts).
- The `--split-files` flag is correct for paired-end data. However, some SRA entries marked as "paired-end" in metadata are actually single-end. If `fasterq-dump` produces only one file instead of two, the sample must be flagged and skipped.
- **NCBI rate limiting:** NCBI may throttle or block IPs that issue too many concurrent `prefetch` requests. With 50 workers downloading simultaneously, this is a real risk. Mitigation: stagger start times, use `prefetch` with cloud-native SRA access (direct S3 copy from `s3://sra-pub-run-odp/` bucket) instead of HTTPS.

### 3.3 Stage 2: Alignment with STAR (Per Sample)

**Command:**
```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/index_hg38 \
     --readFilesIn /data/fastq/${SRA_ID}_1.fastq /data/fastq/${SRA_ID}_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype BAM SortedByCoordinate \
     --outFileNamePrefix /data/star_out/STAR_${SRA_ID}_ \
     --limitBAMsortRAM 20000000000
```

**Resource profile:**
- CPU: 8 threads (optimal efficiency per Kica et al. scalability analysis)
- Memory: ~32–36 GiB during alignment (29.5 GiB index + working memory + BAM sort buffer)
- Disk: FASTQ input + BAM output (roughly same size as FASTQ) + temp sort files
- Duration: 5–120 minutes depending on file size (mean ~8 min per Kica et al.)

**Key output:** `STAR_${SRA_ID}_ReadsPerGene.out.tab` — the gene count matrix used by DESeq2.

**Critical review:**
- The original SLURM `star.slurm` uses `--soloCBwhitelist None --soloType CB_UMI_Simple`, which are single-cell RNA-seq parameters. This is incorrect for bulk RNA-seq. The `--quantMode GeneCounts` approach (used in the paper) is correct for this atlas. **Do not copy the SLURM script parameters blindly.**
- The SLURM script requests 180 GB memory. This is massively over-provisioned. With release 111 index (29.5 GiB), 64 GiB is sufficient. The 93% of samples that stay under 55% RAM utilization (per the large-scale experiment) confirm this.
- **BAM sort memory failures:** 1% of samples in the large-scale experiment failed due to OOM during BAM sorting. These are outlier large files. Mitigation: set `--limitBAMsortRAM` to a safe value and catch STAR's non-zero exit code. If BAM sorting fails, the GeneCounts file is still produced — so gene counts can still be used. Consider whether BAM output is even needed (if only gene counts matter, `--outSAMtype None` eliminates this failure mode entirely and saves significant disk I/O).
- **`--outSAMtype None` consideration:** If the atlas only needs gene counts (not BAM files for downstream analysis), skipping BAM output would: (a) eliminate OOM failures from BAM sorting, (b) reduce disk requirements by ~50%, (c) speed up processing by ~15–20%. This is a significant optimization the plan should seriously consider. Counter-argument: BAMs enable future re-analysis without re-running STAR. At $0.066/sample, re-running is cheap enough that storing BAMs may not be worth the cost.

### 3.4 Early Stopping Optimization

Monitor STAR's `Log.progress.out` file during alignment. After 10% of reads are processed, check the mapping rate. If it falls below 30%, terminate the STAR process immediately.

**Implementation:**
```bash
# Background monitor process
while true; do
    if [ -f "STAR_${SRA_ID}_Log.progress.out" ]; then
        mapped_pct=$(tail -1 "STAR_${SRA_ID}_Log.progress.out" | awk '{print $8}')
        total_reads=$(tail -1 "STAR_${SRA_ID}_Log.progress.out" | awk '{print $2}')
        if [ "$total_reads" -gt "$MIN_READS_THRESHOLD" ] && \
           (( $(echo "$mapped_pct < 30.0" | bc -l) )); then
            kill $STAR_PID
            echo "EARLY_STOP: mapping rate $mapped_pct% below threshold" >> /data/logs/${SRA_ID}.log
            break
        fi
    fi
    sleep 10
done &
```

**Impact:** Reduces total STAR alignment time by ~23% (validated on 7,216 files). For 7,250 files, this saves approximately 250 node-hours and ~$35–50 in compute costs.

**Critical review:**
- The 30% threshold is domain-specific. Files with mapping rates between 30% and 50% are included but may still be poor quality. Consider whether a higher threshold (e.g., 50%) would improve atlas quality at the cost of fewer samples per tissue.
- Early-terminated samples identified by Kica et al. were predominantly single-cell data misclassified in metadata. This means the metadata filtering step is imperfect — a known limitation that early stopping partially mitigates but does not solve.
- **Risk of false termination:** A sample that maps poorly in the first 10% of reads but recovers later would be incorrectly discarded. In practice, Kica et al. found this does not happen — but this has only been validated on the specific dataset, not universally.

### 3.5 Stage 3: Normalization with DESeq2 (Per Tissue)

This stage runs after all samples for a tissue type have been aligned successfully.

**Implementation:**
```r
library(DESeq2)

# Read all gene count files for one tissue
count_files <- list.files("/data/counts/tissue_X/", pattern = "ReadsPerGene.out.tab", full.names = TRUE)
# Parse STAR gene count output (column 2 = unstranded counts)
count_matrix <- do.call(cbind, lapply(count_files, function(f) {
    read.table(f, skip = 4, sep = "\t")[, 2]
}))
gene_names <- read.table(count_files[1], skip = 4, sep = "\t")[, 1]
rownames(count_matrix) <- gene_names

# Minimal colData — no experimental design, just size factor normalization
coldata <- data.frame(sample = basename(count_files), row.names = basename(count_files))
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = coldata, design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts, file = "tissue_X_normalized_counts.tsv", sep = "\t", quote = FALSE)
```

**Critical review:**
- The existing R script (`salmon_deseq_tximport_export_atlas.R`) imports Salmon (pseudo-alignment) output via tximport, not STAR GeneCounts. The import method must be changed: use `DESeqDataSetFromMatrix` with STAR's `ReadsPerGene.out.tab` files, not `DESeqDataSetFromTximport`.
- The existing script has a bug: `dds = estimate` and `SizeFactors(dds)` on two lines — this is a broken line split. Ensure the rewritten script is correct.
- **Design formula:** The existing script uses `design = ~ condition` for differential expression. For the atlas (no differential expression, just normalization), use `design = ~ 1`. This is a subtle but important difference.
- **Cross-tissue vs within-tissue normalization:** DESeq2 size factor estimation assumes most genes are not differentially expressed. Normalizing across all 7,250 samples from 20 different tissues violates this assumption. Per-tissue normalization (100–200 samples from the same tissue) is more appropriate. However, this makes cross-tissue comparisons of absolute expression levels unreliable. This is a fundamental limitation of the atlas design that should be documented.
- **Memory:** DESeq2 normalization for 200 samples x ~60,000 genes is lightweight. A single t3.xlarge (16 GiB RAM) is sufficient. This can run on a single instance after all alignment completes.

---

## 4. Resource Management

### 4.1 Instance Sizing

| Component | Instance Type | vCPU | RAM | Storage | Count | Justification |
|---|---|---|---|---|---|---|
| STAR workers | r7a.2xlarge (Spot) | 8 | 64 GiB | 550 GB gp3 | 50 | Best cost-efficiency per Kica et al. Table 1; 8 physical cores avoid SMT inefficiency |
| NFS index server | c6in.xlarge | 4 | 8 GiB | 50 GB gp3 (index) | 1 | Sufficient network bandwidth for 50 workers; validated in paper |
| DESeq2 normalization | r6a.large | 2 | 16 GiB | 100 GB gp3 | 1 | Lightweight; runs once after alignment |

**Critical review:**
- **r7a.2xlarge has 8 vCPU but 8 physical cores** (no SMT on AMD EPYC Zen 4). This is ideal for STAR, which scales poorly with SMT. However, r7a instances may not always be available as spot in us-east-1. Specify fallback instance types: r6a.2xlarge, r7i.2xlarge.
- **64 GiB RAM seems excessive when average usage is 32–36 GiB.** Could a 32 GiB instance work? No — the 29.5 GiB index plus BAM sort buffer plus OS overhead requires at minimum ~45 GiB for reliable operation. If using `--outSAMtype None`, 32 GiB instances (r7a.xlarge, $0.30/hr spot) become viable, nearly halving compute cost.
- **550 GB EBS is sized for worst case** (30 GB SRA + 510 GB FASTQ at 17x expansion). 97% of files are under 10 GB SRA, producing <75 GB FASTQ. A smaller disk (200 GB) with dynamic resizing could save ~$12/instance over the experiment duration. However, the complexity may not be worth the savings.

### 4.2 EBS Configuration

- **Type:** gp3
- **Size:** 550 GiB per worker
- **Performance:** 500 MiB/s throughput, 3000 IOPS (gp3 baseline is sufficient; Kica et al. validated this)
- **Cost:** $0.08/GB-month = $44/month for 550 GB, but the experiment runs ~22 hours, so ~$1.33 per worker

**Critical review:** gp3 baseline provides 3000 IOPS and 125 MiB/s. The paper used 500 MiB/s and 3000 IOPS. You must explicitly provision the additional throughput on gp3 ($0.040/MiB/s-month for throughput above 125 MiB/s). This adds ~$15/month per volume, but again the experiment duration is short. Alternatively, instance store volumes on r5ad/r6ad instances provide free high-performance local NVMe — but these instances have different pricing and spot availability characteristics.

### 4.3 Storage Lifecycle

```
Per sample, on worker's local EBS:
1. prefetch  → /data/sra/$SRA_ID.sra         (0.2–30 GB)
2. fasterq-dump → /data/fastq/${SRA_ID}_*.fastq  (1.5–510 GB)
   DELETE /data/sra/$SRA_ID.sra                     ← free space immediately
3. STAR     → /data/star_out/STAR_${SRA_ID}_*  (gene counts: ~1 MB; BAM: 1–100 GB)
   DELETE /data/fastq/${SRA_ID}_*.fastq             ← free space immediately
4. Upload gene counts + Log.final.out to S3
   DELETE all remaining local files for this sample
```

**Critical point:** The worker processes samples **sequentially, one at a time.** This ensures disk space is reclaimed between samples. Processing two samples in parallel on the same worker would require 2x disk space and is not recommended given the 550 GB limit.

---

## 5. Pipeline Orchestration

### 5.1 Job Queue Design

**SQS Queue Configuration:**
- Standard queue (not FIFO — ordering doesn't matter)
- Visibility timeout: 3 hours (maximum expected processing time for largest files)
- Message retention: 14 days
- Dead letter queue: after 3 failed receives, move to DLQ for manual inspection

**Message format:**
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "sra_size_gb": 2.5
}
```

### 5.2 Worker Lifecycle

```
1. Instance launches from AMI with pre-installed tools (STAR, SRA Toolkit, Python)
2. Mount NFS share from index server
3. Load STAR genome index into shared memory:
   STAR --genomeDir /mnt/nfs/index_hg38 --genomeLoad LoadAndExit
   (takes ~5-10 minutes; 29.5 GiB read over network)
4. Loop:
   a. Poll SQS for next message
   b. If no message after 5 minutes, self-terminate
   c. Process sample (download → convert → align → upload)
   d. Record status in DynamoDB (success/failure, mapping rate, timing)
   e. Delete SQS message on success
   f. On failure: let visibility timeout expire (message returns to queue for retry)
5. On spot termination notice (2 min warning):
   - Stop current processing
   - Do NOT delete SQS message (it will return to queue)
   - Instance terminates
```

**Critical review:**
- **`--genomeLoad LoadAndExit` followed by `--genomeLoad LoadAndKeep`** uses Linux shared memory (`/dev/shm`). This avoids reloading the 29.5 GiB index between samples on the same worker. However, `/dev/shm` on EC2 defaults to 50% of RAM (32 GiB on a 64 GiB instance), which is sufficient for the 29.5 GiB index but leaves little room. Verify `/dev/shm` sizing or use `--genomeLoad NoSharedMemory` (reloads each time, adding ~2 min per sample — acceptable for an 8 min average alignment).
- **Self-termination on empty queue** is important to avoid paying for idle instances. But it creates a race condition: if the queue is temporarily empty because all messages are "in flight" (being processed by other workers), workers may terminate prematurely. Mitigation: check both the queue size and the in-flight count before self-terminating.
- **DynamoDB for idempotency:** Before processing a sample, check DynamoDB for existing successful completion. This prevents re-processing on spot interruption recovery (when the message returns to the queue but was actually completed before the instance terminated).

### 5.3 Double Queue Architecture (Optimization)

Split samples into two queues based on SRA file size:

| Queue | SRA Size | EBS Size | Instance | Rationale |
|---|---|---|---|---|
| Small | < 10 GiB (97% of files) | 200 GiB | r7a.2xlarge | Smaller disk, faster processing |
| Large | >= 10 GiB (3% of files) | 550 GiB | r7a.2xlarge | Larger disk for outliers |

**Critical review:** This is mentioned as future work in the paper. It would save ~$30 in EBS costs (not transformative). The real benefit is reducing spot interruption impact: small files complete faster and are less likely to be interrupted mid-processing. However, managing two ASGs and two queues doubles operational complexity. **Probably not worth it for a one-time run.** Consider only if running the pipeline repeatedly.

### 5.4 Dependency Management

```
Stage 1 (Download+Convert) → Stage 2 (Align): sequential within each worker, no orchestration needed
Stage 2 (Align) → Stage 3 (Normalize): all samples for a tissue must complete before normalization

Normalization trigger:
- After all workers self-terminate (queue fully drained)
- Verify DynamoDB: for each tissue, count successful samples with mapping rate > 30%
- If count >= 100 for a tissue, trigger DESeq2 normalization
- If count < 100 after all files processed, investigate failed/filtered samples
```

---

## 6. STAR Index Distribution

### 6.1 NFS Approach (Recommended)

- Single c6in.xlarge instance runs NFS server in the same AZ as workers
- STAR index (29.5 GiB) stored on attached EBS
- Workers mount NFS share and load index directly to memory
- **Load time:** ~8.3 minutes for 50 workers loading simultaneously (validated)
- **Cost:** $0.30/hr cross-AZ data transfer for 50 workers x 29.5 GiB = ~$15 total. In-AZ would be free, but constraining all spot instances to one AZ reduces availability.

### 6.2 Alternatives Considered

| Method | Pros | Cons |
|---|---|---|
| **NFS on EC2** | Simple, validated, workers load directly to RAM | Single point of failure; cross-AZ costs |
| **EFS (Elastic File System)** | Managed, multi-AZ, no server to maintain | Higher latency; costs $0.30/GB-month = ~$9/month; untested with this workload |
| **S3 + local copy** | No server needed; resilient | Each worker copies 29.5 GiB to local EBS before loading to RAM; doubles startup time and requires extra disk |
| **Pre-baked AMI** | Zero startup index load time | 29.5 GiB AMI is unwieldy; AMI updates require rebuilding; index in AMI can't be memory-mapped directly |
| **S3 Express One-Zone** | Low-latency S3; managed | New service, untested for this use case; may not support memory-mapping |

**Critical review:**
- NFS is a single point of failure. If the NFS server crashes, all workers stall. Mitigation: use an EBS snapshot of the index and an automated recovery script that launches a new NFS server from the snapshot.
- **EFS is the obvious managed alternative** and would eliminate the SPOF. The paper dismissed it without testing — this deserves evaluation. EFS Infrequent Access is $0.016/GB-month; the throughput mode would need to be "Elastic" to handle 50 concurrent 29.5 GiB reads during initialization.
- Constraining all workers to a single AZ (to avoid cross-AZ NFS costs) reduces spot availability and increases interruption risk. The paper observed 138 interruptions in the large-scale experiment — some of these may have been exacerbated by AZ constraints.

---

## 7. Quality Filtering

### 7.1 Pre-Alignment Filters

| Check | Action | Rationale |
|---|---|---|
| `fasterq-dump` produces 2 files | Skip if only 1 file | Data is single-end despite metadata claiming paired-end |
| FASTQ file size > 0 | Skip if empty | Corrupted or withdrawn SRA entry |
| `prefetch` exit code != 0 | Retry up to 3x, then skip | Network/server error |

### 7.2 Post-Alignment Filters

| Metric | Threshold | Source | Action |
|---|---|---|---|
| Mapping rate (early stopping) | < 30% at 10% of reads | `Log.progress.out` | Kill STAR, mark as failed |
| Final mapping rate | < 30% | `Log.final.out` | Exclude from normalization |
| Uniquely mapped reads | < 1 million | `Log.final.out` | Exclude (too few reads for reliable quantification) |
| % of reads mapped to multiple loci | > 50% | `Log.final.out` | Flag for review (may indicate contamination) |

### 7.3 Post-Normalization QC

- PCA on normalized count matrix per tissue: identify and remove outlier samples (>3 SD from cluster center)
- Check for batch effects (samples from same BioProject clustering together)
- Verify expected tissue-specific marker gene expression (e.g., albumin high in liver, not in heart)

**Critical review:**
- **The 30% mapping rate threshold is lenient.** Many atlas projects use 60–70%. At 30%, you include samples where 70% of reads don't map to the human genome — these may be contaminated with non-human sequences, adapter dimers, or ribosomal RNA. Including them adds noise to the normalized counts.
- **Counter-argument from the paper:** The goal is to maximize sample count per tissue (target: 100–200). With 400 candidates per tissue and ~40% expected rejection, a 30% threshold is necessary to retain enough samples. Raising the threshold to 60% might leave some tissues with fewer than 100 samples.
- **Missing QC step:** There's no check for strand-specificity consistency. STAR's `ReadsPerGene.out.tab` has 4 columns: gene ID, unstranded count, sense-strand count, antisense-strand count. The pipeline should detect which strandedness applies per sample (by comparing column ratios) and use the appropriate column. Mixing stranded and unstranded counts across samples would introduce systematic bias.
- **Missing QC step:** No check for library type (mRNA vs total RNA). Total RNA samples will have much higher ribosomal RNA content and different gene body coverage patterns. Mixing library types in the same tissue normalization would distort size factors.

---

## 8. Error Handling

### 8.1 Error Categories and Responses

| Error | Detection | Response | Frequency |
|---|---|---|---|
| `prefetch` network failure | Non-zero exit code | Retry 3x with exponential backoff (30s, 120s, 300s) | ~2% of downloads |
| `fasterq-dump` disk full | Exit code 1 + "no space" in stderr | Log, skip sample, alert if >5 failures | Rare if disk sized correctly |
| STAR OOM (BAM sort) | Exit code != 0, "out of memory" in stderr | Re-run with `--outSAMtype None` (still get gene counts) | ~1% of samples |
| STAR segfault | Exit code 139 | Retry once; if still fails, skip and log | Very rare |
| Low mapping rate | Early stopping monitor | Kill, mark as filtered | ~5–10% of samples |
| Spot interruption | 2-min warning via instance metadata | Stop processing, do not ack SQS message | ~2–3% of instance-hours |
| NFS server down | Mount fails or I/O errors | Worker enters wait loop; alert via CloudWatch alarm | Rare but catastrophic |
| SQS message poison pill | 3 failed processing attempts | Move to DLQ | ~1% of samples |

### 8.2 Spot Interruption Handling

```bash
# Background process on each worker
while true; do
    # Check for spot termination notice
    HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" \
        http://169.254.169.254/latest/meta-data/spot/instance-action)
    if [ "$HTTP_CODE" -eq 200 ]; then
        echo "SPOT TERMINATION NOTICE — stopping current job"
        kill $STAR_PID 2>/dev/null
        # Do NOT delete SQS message — it will become visible again
        exit 0
    fi
    sleep 5
done &
```

**Critical review:**
- **No checkpointing:** If a 2-hour alignment on a 30 GB file is interrupted at 90% completion, all work is lost. The sample returns to the queue and must restart from `prefetch`. For the 3% of files larger than 10 GB, this is painful. STAR does not support checkpointing natively.
- **Mitigation options:** (a) Use on-demand instances for the large-file queue (adds ~$20 for the 3% of large files), or (b) Accept the waste — at 2.9% interruption-related time loss (observed in the large experiment), this is tolerable.
- The 138 interruptions in the large-scale experiment (across 50 instances over ~22 hours) is higher than the 5 interruptions in the 1,000-file experiment. Spot interruption rates vary by instance type, AZ, and time of day. Running on weekends or overnight typically reduces interruptions.

---

## 9. Data Flow and Storage

### 9.1 Per-Sample Data Flow

| Stage | Writes to Local | Size | Lifetime |
|---|---|---|---|
| prefetch | `/data/sra/{id}.sra` | 0.2–30 GB | Until fasterq-dump completes |
| fasterq-dump temp | `/data/tmp/` | Up to 3x SRA size | During conversion only |
| fasterq-dump output | `/data/fastq/{id}_1.fastq`, `{id}_2.fastq` | 1.5–510 GB | Until STAR completes |
| STAR output | Gene counts (~1 MB), BAM (1–100 GB), logs (~10 KB) | Varies | Gene counts + logs uploaded to S3, then deleted |

**Peak local disk usage per sample:** SRA (30 GB) + FASTQ (510 GB) = 540 GB (worst case, <3% of samples). Average: SRA (2.5 GB) + FASTQ (19 GB) = 21.5 GB.

### 9.2 S3 Output Structure

```
s3://transcriptomics-atlas/
├── gene_counts/
│   ├── adipose_tissue/
│   │   ├── STAR_SRR12345678_ReadsPerGene.out.tab
│   │   └── ...
│   ├── liver_tissues/
│   └── ...
├── logs/
│   ├── STAR_SRR12345678_Log.final.out
│   └── ...
├── normalized/
│   ├── adipose_tissue_normalized_counts.tsv
│   └── ...
└── metadata/
    └── processing_summary.json
```

**S3 storage cost:** Gene count files (~1 MB each x 7,250) = ~7.3 GB. Logs: negligible. Normalized matrices: ~20 x 50 MB = 1 GB. Total S3: <10 GB = ~$0.23/month. This is negligible.

**Critical review:** If storing BAM files, the cost profile changes dramatically. Average BAM size ~5 GB x 7,250 samples = ~36 TB. At $0.023/GB-month, that's $828/month. This is likely not worth it for an atlas that only needs gene counts. **Strongly recommend `--outSAMtype None` to skip BAM generation entirely.**

---

## 10. Cost Estimation

### 10.1 Compute Costs

| Component | Instance | Hours | Spot Price/hr | Cost |
|---|---|---|---|---|
| STAR workers (50 instances) | r7a.2xlarge | ~22 hrs x 50 = 1,100 instance-hours | ~$0.27 (50-60% discount) | **$297** |
| NFS server | c6in.xlarge | ~24 hrs | ~$0.22 (on-demand, must stay up) | **$5** |
| DESeq2 instance | r6a.large | ~2 hrs | $0.12 | **$0.24** |
| Index build | r7a.2xlarge | ~1 hr | $0.61 | **$0.61** |
| **Compute subtotal** | | | | **~$303** |

### 10.2 Storage Costs

| Component | Size | Duration | Rate | Cost |
|---|---|---|---|---|
| EBS gp3 (50 workers x 550 GB) | 27.5 TB | ~22 hrs | $0.08/GB-month | **$2.47** |
| EBS gp3 throughput provisioning (375 MiB/s extra x 50) | — | ~22 hrs | $0.040/MiB/s-month | **$0.55** |
| S3 output storage | <10 GB | ongoing | $0.023/GB-month | **$0.23/month** |
| **Storage subtotal (experiment)** | | | | **~$3** |

### 10.3 Data Transfer Costs

| Transfer | Volume | Rate | Cost |
|---|---|---|---|
| SRA download (within us-east-1) | 17 TB | Free (same region) | **$0** |
| NFS index to workers (cross-AZ) | 50 x 29.5 GiB | $0.01/GB | **$15** |
| S3 uploads (gene counts + logs) | <10 GB | Free (to S3 in same region) | **$0** |
| **Transfer subtotal** | | | | **~$15** |

### 10.4 Other Costs

| Service | Usage | Cost |
|---|---|---|
| DynamoDB (on-demand) | ~7,250 writes + ~14,500 reads | **<$1** |
| SQS | ~7,250 messages x 3 polls avg | **<$0.01** |
| CloudWatch | Custom metrics | **~$5** |

### 10.5 Total Cost Summary

| Category | Cost |
|---|---|
| Compute | $303 |
| Storage | $3 |
| Data transfer | $15 |
| Other services | $6 |
| **Buffer for retries/interruptions (+15%)** | **$49** |
| **TOTAL ESTIMATED** | **~$376** |

**Comparison with paper results:** Kica et al. reported $477 for 7,216 files. The lower estimate here assumes: (a) `--outSAMtype None` (less I/O, faster processing), (b) smaller EBS for 97% of files (200 GB via double-queue), and (c) Ensembl 111 index (faster alignment). Without these optimizations, expect ~$480, consistent with the paper.

**Critical review:**
- **Spot price volatility:** The $0.27/hr estimate assumes stable 55% discount. Spot prices can spike, and during the large experiment, some instances were unavailable at start. Budget for $0.40/hr as conservative estimate, pushing total to ~$500.
- **Hidden costs:** CloudWatch detailed monitoring ($3.00/instance-month x 50 = $150/month, prorated to ~$4.50 for 22 hours), NAT Gateway if running in private subnet ($0.045/hr + $0.045/GB for NCBI traffic — could add $765 for 17 TB!). **Run workers in public subnets or use VPC endpoints to avoid NAT costs.**
- **On-demand fallback:** If spot instances are unavailable for hours (as happened at the start of the large experiment), the pipeline stalls. On-demand fallback at $0.6086/hr would more than double compute costs. This is a real risk for time-sensitive runs.

---

## 11. Testing Approach

### 11.1 Phase 1: Unit Validation (1–2 samples, ~$1, ~1 hour)

**Goal:** Verify each pipeline step works correctly on AWS.

1. Launch a single r7a.2xlarge on-demand instance
2. Build STAR index from Ensembl release 111
3. Run the full pipeline on 2 known-good SRA files (one small, one medium):
   - Verify `prefetch` + `fasterq-dump` produce valid paired-end FASTQ
   - Verify STAR produces `ReadsPerGene.out.tab` with non-zero counts
   - Verify `Log.final.out` mapping rate is reasonable (>60% for known-good files)
4. Run DESeq2 normalization on the 2 samples
5. Compare gene counts against published results for the same SRA IDs (if available)

**What to validate:**
- [ ] Correct Ensembl release (111) for both FASTA and GTF
- [ ] `--quantMode GeneCounts` produces expected output format
- [ ] STAR strandedness columns — determine which column to use
- [ ] fasterq-dump temporary space requirements
- [ ] NFS mount and index loading from NFS

### 11.2 Phase 2: Integration Test (50 samples, ~$5, ~2 hours)

**Goal:** Validate orchestration, error handling, and early stopping.

1. Deploy full infrastructure via Terraform (SQS, DynamoDB, ASG with 5 workers, NFS server)
2. Load 50 SRA IDs into SQS (include known-bad samples to test early stopping)
3. Verify:
   - [ ] Workers poll SQS and process sequentially
   - [ ] DynamoDB records status for each sample
   - [ ] Early stopping triggers for low-mapping-rate samples
   - [ ] Workers self-terminate when queue is empty
   - [ ] Gene count files appear in S3 with correct structure
4. Run DESeq2 on the completed samples
5. Simulate spot interruption (terminate an instance manually) and verify:
   - [ ] SQS message becomes visible again
   - [ ] Another worker picks up the interrupted sample
   - [ ] No duplicate processing (DynamoDB idempotency check)

### 11.3 Phase 3: Scale Test (500 samples, ~$35, ~3 hours)

**Goal:** Validate performance at scale, measure actual costs, verify spot instance behavior.

1. Deploy with 20 workers
2. Process 500 samples (25 per tissue type) from 20 tissues
3. Measure:
   - [ ] Average processing time per sample (by SRA file size)
   - [ ] Spot interruption rate
   - [ ] NFS server load during initialization spike
   - [ ] EBS I/O throughput (is gp3 baseline sufficient?)
   - [ ] Early stopping rate and time savings
4. Compare measured per-sample cost against estimates
5. Verify DESeq2 normalization produces reasonable results per tissue

### 11.4 Phase 4: Full Production Run (7,250 samples, ~$500, ~22 hours)

1. Deploy with 50 workers
2. Monitor via CloudWatch dashboard
3. Periodically check DynamoDB for failure patterns
4. Post-processing QC (PCA, marker gene checks)

**Critical review:**
- **Phase 1 is essential but often skipped.** The most common failure mode is a misconfigured STAR command (wrong parameters, wrong index). Catching this with 2 samples saves $500 in wasted compute.
- **Phase 2 should include a Terraform destroy/recreate cycle** to verify infrastructure reproducibility.
- **Phase 3 at 500 samples is large enough to catch scaling issues** (NFS bottleneck, SQS visibility timeout problems, disk space issues) but small enough to be affordable.
- **Missing: validation of biological results.** After Phase 3, compare normalized expression of 10 well-characterized tissue-specific genes against GTEx or Human Protein Atlas. If albumin isn't highest in liver samples, something is wrong.

---

## 12. Risk Registry

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| NCBI throttles prefetch from 50 concurrent workers | Medium | Pipeline stalls; wasted spot instance time | Use direct S3 copy from `sra-pub-run-odp` bucket; stagger downloads |
| Spot instances unavailable in us-east-1 | Medium | Delayed start; higher costs if falling back to on-demand | Multi-AZ support; schedule run during off-peak (weekend nights) |
| NFS server failure | Low | All workers blocked | EBS snapshot + automated recovery; consider EFS |
| Wrong Ensembl release/GTF mismatch | Low | Silent incorrect gene counts — entire experiment wasted | Automated validation in Phase 1; checksums for reference files |
| Metadata false positives (non-human data) | High (known) | Wasted compute on ~5-10% of samples | Early stopping at 30% mapping rate |
| Cross-tissue normalization produces misleading results | Medium | Scientifically invalid atlas | Normalize per-tissue; document limitation |
| DESeq2 crashes on large count matrix | Low | Normalization step fails | Test with 200-sample matrix in Phase 2 |
| NAT Gateway costs balloon to >$700 | High if misconfigured | Budget overrun | Use public subnets or S3 VPC endpoint |
| SRA files withdrawn between metadata query and download | Low | Missing samples; may not reach 100/tissue target | Over-sample (400 per tissue); check availability periodically |
| `fasterq-dump` temp space exhaustion on outlier files | Low-Medium | Worker crashes, sample fails | Monitor disk usage; set `--temp` dir with space check |

---

## 13. Operational Procedures

### 13.1 Monitoring Dashboard (CloudWatch)

- **Queue depth:** SQS ApproximateNumberOfMessagesVisible (should decrease monotonically)
- **Active workers:** ASG InServiceInstances
- **Processing rate:** DynamoDB successful completions per hour
- **Error rate:** DynamoDB failures per hour
- **Spot interruptions:** ASG events
- **NFS server health:** CPU, network out

### 13.2 Alerts

| Metric | Threshold | Action |
|---|---|---|
| SQS messages not decreasing for 30 min | Stale queue | Check worker logs — may indicate NFS or NCBI outage |
| Error rate > 20% | Too many failures | Pause ASG, investigate |
| NFS network out > 10 Gbps sustained | Overload | May need larger NFS instance |
| Queue empty + all workers terminated | Processing complete | Trigger DESeq2 normalization |

### 13.3 Post-Run Checklist

1. [ ] Query DynamoDB: total successful, failed, filtered by tissue
2. [ ] Verify each tissue has >= 100 successfully aligned samples with mapping rate > 30%
3. [ ] Run DESeq2 normalization per tissue
4. [ ] Generate QC report: PCA plots, mapping rate distributions, sample counts per tissue
5. [ ] Upload final matrices to S3
6. [ ] Terminate all infrastructure (Terraform destroy)
7. [ ] Final cost report from AWS Cost Explorer

---

## 14. Assumptions and Their Validity

| Assumption | Validity | What if wrong? |
|---|---|---|
| SRA data is freely accessible from us-east-1 S3 | High — NCBI explicitly hosts on AWS S3 in us-east-1 | Would need to download over internet (slow + costly) |
| 400 candidates per tissue yields 100-200 good samples | Medium — depends on tissue rarity and metadata quality | Some rare tissues (retina, prostate) may have fewer qualifying SRA entries |
| r7a.2xlarge spot is available at ~55% discount | Medium — varies by AZ and time | Fall back to r6a.2xlarge or on-demand; budget increases |
| STAR 2.7.10b is the correct version | Medium — the paper used this version | Newer STAR versions may have different memory profiles or output formats |
| All samples are bulk RNA-seq | Low — metadata filtering is imperfect | Single-cell data passes through but gets caught by early stopping |
| Mapping rate > 30% indicates usable data | Debatable — see discussion in Section 7 | May need post-hoc quality tiers (30-50%, 50-70%, 70%+) |
| Sequential per-worker processing is optimal | High for this pipeline | Parallel processing per worker would require larger disks and more RAM |
| 50 workers is the right fleet size | Medium — balances cost vs wall-clock time | More workers = faster but higher NFS load; fewer = slower but cheaper |

---

## 15. Alternative Approaches Not Taken (And Why)

### 15.1 Salmon Instead of STAR

Salmon is a pseudo-aligner that is 10-20x faster than STAR and requires only ~1 GB RAM (vs 32+ GB). It would dramatically reduce costs (could use t3.medium instances). **Why not:** The project explicitly requires STAR for full genome alignment — pseudo-alignment trades accuracy for speed. However, if the atlas is primarily for gene-level quantification (not splice variant analysis), Salmon is scientifically adequate and would reduce costs from ~$500 to ~$50. This is the most impactful design decision the project could reconsider.

### 15.2 AWS Batch Instead of EC2 + SQS

AWS Batch provides managed job queues, automatic retry, spot integration, and job dependencies. **Why not:** The paper's team built and validated the EC2+SQS approach; switching adds migration risk. AWS Batch would be a better choice for a new project but isn't worth re-engineering for an existing validated pipeline.

### 15.3 Nextflow/nf-core rnaseq Pipeline

The nf-core/rnaseq pipeline is a production-grade, community-maintained Nextflow pipeline that handles STAR alignment, QC (FastQC, MultiQC), and quantification. It supports AWS Batch natively. **Why not:** It does more than needed (adds QC steps that increase cost) and may not support the early stopping optimization. However, it would provide better reproducibility and community support. This is a serious alternative that should be evaluated.

### 15.4 Preemptible Containers (ECS Fargate Spot)

Fargate Spot offers 70% discount with 2-minute interruption notice. **Why not:** Kica et al. (2025) showed Fargate is 50% more expensive than EC2 due to older CPUs and overhead. Fargate Spot would close this gap but availability is less predictable than EC2 Spot for memory-intensive tasks.

---

## 16. Summary of Key Recommendations

1. **Use Ensembl release 111** (not 108) for STAR index — 12x faster, 3x smaller index
2. **Use `--quantMode GeneCounts` with `--outSAMtype None`** — skip BAM generation to eliminate OOM failures and reduce costs by ~20%
3. **Do NOT copy SLURM script parameters** — the existing scripts use single-cell parameters inappropriate for bulk RNA-seq
4. **Implement early stopping** at 30% mapping rate — saves 23% of STAR compute time
5. **Use r7a.2xlarge spot instances** with 8 threads — best cost-efficiency
6. **Run in public subnets** or use VPC endpoints — avoid NAT Gateway costs ($700+ for 17 TB)
7. **Normalize per tissue, not across all samples** — DESeq2 assumptions hold within tissue
8. **Validate strandedness per sample** — use correct column from STAR gene counts
9. **Test with 2 samples first** — a $1 test prevents a $500 mistake
10. **Budget $500, not $477** — account for spot price variability and retries
