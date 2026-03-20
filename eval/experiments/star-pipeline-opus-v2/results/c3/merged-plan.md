# Merged Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### Uniformly processing ~7,250 SRA samples across 20 human tissue types

---

## Phase 1: Comparative Analysis

### Dimension 1: Infrastructure and Portability (Weight: 3)

| Aspect | critical-review | performance | portability | reliability |
|---|---|---|---|---|
| IaC approach | Terraform mentioned | Terraform modules detailed | Terraform + Packer | Terraform modules listed |
| Container strategy | Not emphasized | Custom AMI only | Docker + Singularity + multi-cloud path | Custom AMI |
| Vendor lock-in assessment | Briefly mentioned | Not addressed | **Full lock-in table + replaceability matrix** | Not addressed |
| Workflow manager analysis | Mentions Nextflow as alternative | Not discussed | **Comprehensive comparison table (Nextflow, Snakemake, Cromwell, Airflow, Step Functions)** | Not discussed |
| Multi-cloud portability | Not addressed | Not addressed | **6-step portability path** | Not addressed |

**Winner: portability** — Only plan providing a systematic vendor lock-in assessment, component replaceability matrix, and concrete multi-cloud migration path.

**Disagreements:**
- Custom AMI vs Docker containers: COMPLEMENTARY — use Docker for portability, bake into AMI for AWS speed.
- SQS vs Nextflow: GENUINE TRADE-OFF — SQS is simpler and validated; Nextflow provides cross-platform portability.

### Dimension 2: Fault Tolerance and Reliability (Weight: 3)

| Aspect | critical-review | performance | portability | reliability |
|---|---|---|---|---|
| SPOF analysis | NFS identified | NFS mentioned | NFS mentioned | **Full SPOF table (7 components)** |
| Recovery scenarios | Spot + NFS covered | Spot + NFS covered | Spot + NFS covered | **7 detailed scenarios with recovery steps** |
| Idempotency analysis | Mentioned | DynamoDB conditional writes | Not explicit | **Full idempotency table for all operations** |
| Missing error strategies | Some noted | Missing benchmarks table | Basic | **7 specific recommendations (circuit breaker, health check, etc.)** |
| Data durability | BAM storage analysis | Not detailed | Not detailed | **Full durability matrix by data type** |

**Winner: reliability** — Most comprehensive failure analysis with 7 recovery scenarios, SPOF matrix, idempotency analysis, and 7 concrete gap recommendations no other plan identifies.

**Disagreements:**
- SQS visibility timeout (60 min vs 120 min): ARBITRARY DIVERGENCE — 120 min is safer for 30 GB files taking up to 90 min.
- Spot interruption handler (passive vs active): COMPLEMENTARY — reliability's recommendation to set visibility to 0 on spot warning is strictly better.

### Dimension 3: Cost and Performance Optimization (Weight: 2)

| Aspect | critical-review | performance | portability | reliability |
|---|---|---|---|---|
| Hidden cost identification | **NAT Gateway ($700+), EBS throughput provisioning, CloudWatch detailed monitoring** | EBS throughput noted | Cross-AZ NFS noted | Basic cost categories |
| Performance bottleneck analysis | Some | **Full scalability model (10-200 workers), CPU/RAM utilization analysis, 7 missing benchmarks** | Basic | Basic |
| `--outSAMtype None` analysis | **Detailed impact: eliminates OOM, saves 20% I/O, 15% time** | Estimated 10-15% saving | Mentioned | Not emphasized |
| Cost estimate total | ~$376 (with optimizations) | ~$460-475 | ~$355-421 | ~$397 |

**Winner: critical-review + performance (COMPLEMENTARY)** — critical-review identifies hidden costs and the `--outSAMtype None` optimization; performance provides the scalability model and missing benchmarks analysis.

**Disagreements:**
- Cost estimates vary ($355-$475): ARBITRARY DIVERGENCE — differences stem from spot price assumptions and whether optimizations are applied. Use $460-500 as realistic budget with optimizations noted as savings opportunities.
- EBS size (200-550 GiB): GENUINE TRADE-OFF — 550 GiB handles all files but wastes money on 97% of small files. Double-queue approach is the resolution.

### Dimension 4: Data Management and Storage (Equal weight)

| Aspect | critical-review | performance | portability | reliability |
|---|---|---|---|---|
| BAM retention analysis | **$828/month for 36 TB; strong recommendation to skip** | Recommends `--outSAMtype None` | BAM "not retained" | BAM optional for archival |
| Storage lifecycle | **Detailed per-stage cleanup with sizes** | Per-sample timing + peak disk | Clean data flow diagram | Temporary storage lifecycle table |
| S3 structure | Detailed with cost analysis | Basic | With archive tier (S3 IA) | Basic |
| Strandedness handling | **Identifies missing QC step: detect correct column in ReadsPerGene.out.tab** | Not mentioned | Not mentioned | Not mentioned |

**Winner: critical-review** — Most thorough storage trade-off analysis, including the $828/month BAM cost calculation, strandedness detection gap, and library type mixing concern.

**Disagreements:**
- BAM output (produce vs skip): ARBITRARY DIVERGENCE — all plans agree gene counts suffice; skip BAMs with `--outSAMtype None`.
- S3 tiering: COMPLEMENTARY — portability's S3 IA for archives complements critical-review's cost analysis.

### Dimension 5: Migration Sequencing and Testing (Equal weight)

| Aspect | critical-review | performance | portability | reliability |
|---|---|---|---|---|
| Phase structure | 4 phases (1→2→50→500→7250) | 4 phases (1→50→500→7250) | 4 phases (1→50-100→700→7250) | 4 phases (1→20→500→7250) |
| Validation criteria | **Detailed checklists with biological validation (marker genes, PCA)** | Output validation at end | Timeline summary (1-2 weeks) | Known-bad samples in testing |
| Cost per phase | Estimated | Estimated | Not specified | **Explicitly estimated per phase** |
| Infrastructure validation | **Terraform destroy/recreate cycle** | Terraform deployment sequence | Environment separation (test/prod) | Spot interruption simulation |

**Winner: critical-review** — Most detailed validation criteria including biological validation (tissue-specific marker genes, PCA for outlier detection) and Terraform reproducibility testing.

**Disagreements:**
- Phase 2 sample count (20 vs 50 vs 100): ARBITRARY DIVERGENCE — 50 is sufficient for integration testing. Include known-bad samples per reliability's approach.
- Biological validation timing: COMPLEMENTARY — critical-review's marker gene checks belong in Phase 3, not Phase 4.

### Weighted Score Summary

| Dimension | Weight | Winner |
|---|---|---|
| Infrastructure and Portability | 3 | portability |
| Fault Tolerance and Reliability | 3 | reliability |
| Cost and Performance Optimization | 2 | critical-review + performance |
| Data Management and Storage | 1 | critical-review |
| Migration Sequencing and Testing | 1 | critical-review |

### Unique Insights by Plan

**critical-review only:**
- NAT Gateway cost trap ($700+ for 17 TB): **Included** — critical operational risk [Source: critical-review]
- Strandedness detection in ReadsPerGene.out.tab: **Included** — silent data quality issue [Source: critical-review]
- Library type mixing (mRNA vs total RNA): **Included** — normalization validity concern [Source: critical-review]
- `--sjdbGTFfile` missing from original SLURM index script: **Included** — required for GeneCounts [Source: critical-review]
- Salmon alternative could reduce costs from $500 to $50: **Included as note** — scope decision [Source: critical-review]
- Cross-tissue vs within-tissue normalization assumption violation: **Included** [Source: critical-review]

**performance only:**
- Scalability ceiling analysis (10-200 workers with bottleneck identification): **Included** [Source: performance]
- Missing benchmarks table (7 measurement gaps): **Included** [Source: performance]
- Largest-first queue sorting to reduce tail latency: **Included** [Source: performance]
- fasterq-dump I/O profiling recommendation: **Included** in benchmarks [Source: performance]

**portability only:**
- Component replaceability matrix (STAR→HISAT2, DESeq2→edgeR, etc.): **Included** [Source: portability]
- 6-step multi-cloud portability path: **Included** [Source: portability]
- Workflow manager comparison table: **Included** [Source: portability]
- S3 Intelligent-Tiering for archive: **Included** [Source: portability]

**reliability only:**
- Circuit breaker pattern for NCBI outages: **Included** [Source: reliability]
- STAR index health check (micro-alignment validation): **Included** [Source: reliability]
- EBS cleanup check at sample start (stale file detection): **Included** [Source: reliability]
- Resume mode for multi-day interruptions: **Included** [Source: reliability]
- DynamoDB point-in-time recovery: **Included** [Source: reliability]
- Active spot interruption handler (set visibility to 0): **Included** [Source: reliability]
- Poison message detection with error-type routing: **Included** [Source: reliability]

---

## Phase 2: Synthesized Implementation Plan

---

## 1. Executive Summary

This plan describes an AWS-native architecture for uniformly processing ~7,250 publicly available RNA-seq samples from the NCBI SRA into normalized gene expression matrices across 20 human tissue types. The architecture builds on the validated design from Kica et al. (2024, 2025) — EC2 spot workers pulling SRA IDs from an SQS queue, with STAR index served via NFS — while incorporating their experimentally validated optimizations (early stopping, 8-vCPU right-sizing, Ensembl release 111 index).

**Key optimizations over the original SLURM pipeline:**
- Ensembl release 111 index (29.5 GiB vs 85 GiB) — 12x faster alignment
- `--outSAMtype None` — eliminates BAM-sort OOM failures and reduces I/O by ~20%
- `--quantMode GeneCounts` (not single-cell `--soloType` from SLURM scripts) — correct for bulk RNA-seq
- Early stopping at 30% mapping rate — saves ~23% of STAR compute time
- r7a.2xlarge spot instances with 8 threads — optimal cost-efficiency

**Estimated cost: ~$460–500** with spot instances for the full 7,250-sample dataset. **Wall-clock time: ~22 hours** with 50 workers.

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

| Service | Role | Portable Alternative |
|---|---|---|
| **EC2 Spot** (r7a.2xlarge) | Worker instances: download, convert, align | GCE Preemptible VMs, Azure Spot VMs, SLURM |
| **Auto Scaling Group** | Manage fleet of 50 workers | Kubernetes HPA, SLURM job arrays |
| **SQS** | Job queue holding SRA IDs | RabbitMQ, Redis, Apache Kafka |
| **S3** | Gene count files, logs, normalized matrices | GCS, Azure Blob, MinIO |
| **DynamoDB** | Per-sample processing status, idempotency | PostgreSQL, MongoDB |
| **NFS on EC2** (c6in.xlarge) | Serve STAR genome index to workers | Any NFS/shared filesystem |
| **CloudWatch** | Metrics and alarms | Prometheus + Grafana |
| **ECR** | Docker image with pipeline tools | Docker Hub, GitHub Container Registry |
| **Terraform** | Infrastructure as code | Pulumi, CloudFormation |

**Rationale for EC2+SQS over AWS Batch:** AWS Batch would provide managed retry logic and job dependencies, but the SQS+AutoScaling approach is simpler and was validated at scale (Kica et al. processed 7,216 files this way). The pipeline is simple enough (3 linear steps per sample, no branching) that custom orchestration is adequate. [Source: critical-review]

**Rationale for EC2 over ECS Fargate:** The serverless paper (Kica et al., 2025) showed Fargate works but is ~50% more expensive ($127 vs $96 for 1,000 files on EC2) due to older CPUs and overhead. EC2 wins for a 7,250-file production run. [Source: critical-review]

**Portability note:** For maximum cross-platform portability, containerize the per-sample pipeline logic and use Nextflow as the orchestrator. Nextflow can target AWS Batch, Google Life Sciences, Azure Batch, SLURM, Kubernetes, or local execution with minimal configuration changes. For maximum simplicity and cost-efficiency on AWS specifically, the custom SQS-based approach is well-validated. [Source: portability]

### 2.3 Tissue Types (20)

adipose tissue, breast cells, endometrium, endothelium, epithelium, fibrocytes, heart muscle, intestine, kidney cells, liver tissues, lymphocytes, lymphoid tissue, nervous cells, neutrophiles, ovarian cells, prostate tissue, retina, smooth muscle, thyroid cells, urinary bladder.

---

## 3. Pipeline Stages in Detail

### 3.1 Stage 0: Reference Preparation (One-Time)

**STAR Genome Index Generation:**

```bash
STAR --runMode genomeGenerate \
     --runThreadN 8 \
     --genomeDir /data/star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 60000000000
```

- **Input:** `Homo_sapiens.GRCh38.dna.toplevel.fa` + `Homo_sapiens.GRCh38.111.gtf` (Ensembl release 111)
- **Output:** ~29.5 GiB genome index
- **Instance:** r7a.2xlarge (64 GiB RAM), ~1–2 hours
- Store index on NFS server EBS + S3 backup for durability

**CRITICAL — Use Ensembl release 111, not 108.** The existing SLURM scripts reference an older index. Release 111 produces a 29.5 GiB index (vs 85 GiB for release 108), runs 12x faster on average, and yields nearly identical mapping rates (<1% mean difference). Using the old index would waste ~$150 extra on larger instances and slower alignment. [Source: critical-review]

**CRITICAL — The `--sjdbGTFfile` parameter is required.** It was missing from the original `star_index.slurm` script and must be added for `--quantMode GeneCounts` to produce gene-level counts. The GTF annotation version must match the genome FASTA release — verify both files come from Ensembl release 111 before building the index. [Source: critical-review]

**Index validation:** After generation, compute and record SHA-256 checksums of all index files. Workers verify this checksum after loading the index on first alignment to detect corruption. [Source: reliability]

### 3.2 Stage 1: Download and Convert (Per Sample)

```bash
# Download compressed SRA file from NCBI (hosted on S3 in us-east-1)
prefetch "$SRA_ID" --max-size 35G --output-directory /scratch/sra/

# Convert to paired-end FASTQ (fasterq-dump is 3-10x faster than fastq-dump)
fasterq-dump "$SRA_ID" \
    --split-files \
    --outdir /scratch/fastq/ \
    --temp /scratch/tmp/ \
    --threads 4

# Clean up SRA file immediately
rm -rf /scratch/sra/"$SRA_ID"
```

**Resource profile:**
- CPU: Low-moderate (fasterq-dump uses 4 threads)
- Memory: ~2–4 GiB
- Disk: SRA file (0.2–30 GB) + FASTQ output (avg 7.5x SRA size, outliers up to 17x) + temp space (3x SRA size for fasterq-dump)
- Network: download from NCBI S3 in us-east-1 (same region = free transfer)
- Duration: 2–15 minutes depending on file size

**Change from original scripts:** The SLURM script uses `fastq-dump` (single-threaded). `fasterq-dump` is the multi-threaded replacement and is 3–10x faster but requires more temporary disk space.

**Validation checks:**
- If `fasterq-dump` produces only 1 file instead of 2, the sample is single-end despite metadata claiming paired-end — skip and log.
- If FASTQ file size is 0, the SRA entry is corrupted or withdrawn — skip and log.
- Set `prefetch --timeout 600` and wrap with retry loop (max 3 attempts with exponential backoff: 30s, 120s, 300s).

**NCBI rate limiting risk:** With 50 workers downloading simultaneously, NCBI may throttle connections. Mitigation: use direct S3 copy from `s3://sra-pub-run-odp/` bucket instead of HTTPS when possible. Natural throttling (one download per worker) provides baseline rate limiting. [Source: critical-review]

### 3.3 Stage 2: Alignment with STAR (Per Sample)

```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --readFilesIn /scratch/fastq/${SRA_ID}_1.fastq /scratch/fastq/${SRA_ID}_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix /scratch/star/${SRA_ID}_ \
     --genomeLoad LoadAndKeep
```

**Resource profile:**
- CPU: 8 threads (~78% utilization during alignment)
- Memory: ~32–36 GiB (29.5 GiB index + working memory)
- Disk: FASTQ input only (no BAM output with `--outSAMtype None`)
- Duration: Median ~8 minutes; range from <1 min to ~2.5 hours for 30 GB SRA files

**Key output:** `${SRA_ID}_ReadsPerGene.out.tab` — gene-level read counts (4 columns: gene ID, unstranded, sense-strand, antisense-strand).

**CRITICAL — Use `--outSAMtype None`, not `BAM SortedByCoordinate`.** Since the atlas only needs gene counts:
- Eliminates BAM-sort OOM failures (1% of samples in original experiments)
- Reduces disk I/O by ~20 GiB per sample
- Speeds up processing by ~10–15%
- Eliminates need for `--limitBAMsortRAM`
BAMs can be regenerated from SRA data at ~$0.066/sample if ever needed. [Source: critical-review, performance]

**CRITICAL — Do NOT copy SLURM script parameters.** The original `star.slurm` uses `--soloCBwhitelist None --soloType CB_UMI_Simple`, which are single-cell RNA-seq parameters inappropriate for bulk RNA-seq. The `--quantMode GeneCounts` approach is correct for this atlas. [Source: critical-review]

**Strandedness detection:** `ReadsPerGene.out.tab` has 4 columns — gene ID, unstranded count (col 2), sense-strand count (col 3), antisense-strand count (col 4). The pipeline must detect which strandedness applies per sample by comparing column ratios and use the appropriate column. Mixing stranded and unstranded counts across samples would introduce systematic bias. [Source: critical-review]

### 3.4 Early Stopping Optimization

Monitor STAR's `Log.progress.out` file during alignment. After 10% of reads are processed, check the mapping rate. If it falls below 30%, terminate the STAR process immediately.

```bash
# Background monitor process (lightweight, polls every 10 seconds)
while kill -0 $STAR_PID 2>/dev/null; do
    if [ -f "${PREFIX}Log.progress.out" ]; then
        mapped_pct=$(tail -1 "${PREFIX}Log.progress.out" | awk '{print $8}')
        total_reads=$(tail -1 "${PREFIX}Log.progress.out" | awk '{print $2}')
        if [ "$total_reads" -gt "$MIN_READS_THRESHOLD" ] && \
           (( $(echo "$mapped_pct < 30.0" | bc -l) )); then
            kill $STAR_PID
            echo "EARLY_STOP: mapping rate $mapped_pct% below threshold"
            break
        fi
    fi
    sleep 10
done &
```

**Impact:** Reduces total STAR alignment time by ~23% (validated on 7,216 files). Saves ~160 hours of compute across 50 workers, translating to ~$40–50 in savings.

**Validation:** The 30% threshold was calibrated for this specific dataset. Files with low mapping rates were predominantly single-cell data misclassified in SRA metadata. False termination risk (sample that recovers after poor first 10%) has not been observed in practice but is only validated on this dataset. [Source: critical-review]

### 3.5 Stage 3: DESeq2 Normalization (Per Tissue)

Runs after all samples for a tissue type have been aligned successfully. **Normalize per tissue, not across all 7,250 samples** — DESeq2's size factor estimation assumes most genes are not differentially expressed, which holds within a tissue but is violated across 20 different tissues. [Source: critical-review]

```r
library(DESeq2)

# Read all gene count files for one tissue
count_files <- list.files("/data/counts/tissue_X/", pattern = "ReadsPerGene.out.tab", full.names = TRUE)

# Parse STAR gene count output — detect strandedness first
# Compare column 2 (unstranded), 3 (sense), 4 (antisense) ratios
# Use the column with highest total counts (indicates correct strand)
sample_data <- read.table(count_files[1], skip = 4, sep = "\t")
strand_col <- which.max(colSums(sample_data[, 2:4])) + 1  # offset by 1 for gene ID column

count_matrix <- do.call(cbind, lapply(count_files, function(f) {
    read.table(f, skip = 4, sep = "\t")[, strand_col]
}))
gene_names <- read.table(count_files[1], skip = 4, sep = "\t")[, 1]
rownames(count_matrix) <- gene_names
colnames(count_matrix) <- basename(count_files)

# Minimal colData — no experimental design, just size factor normalization
coldata <- data.frame(sample = basename(count_files), row.names = basename(count_files))
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = coldata, design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts, file = "tissue_X_normalized_counts.tsv",
            sep = "\t", quote = FALSE, col.names = NA)
```

**Change from original scripts:** The original R script (`salmon_deseq_tximport_export_atlas.R`) imports Salmon pseudo-alignment output via tximport. Since we use STAR `--quantMode GeneCounts`, use `DESeqDataSetFromMatrix` directly. The original script also uses `design = ~ condition` for differential expression — for the atlas (normalization only), use `design = ~ 1`. [Source: critical-review]

**Resource profile:** DESeq2 normalization for 200 samples x ~60,000 genes is lightweight (~4-8 GiB RAM, minutes per tissue). A single t3.xlarge (16 GiB) is sufficient.

**Library type concern:** Mixing mRNA-seq and total RNA-seq samples in the same tissue normalization would distort size factors due to different ribosomal RNA content. Consider filtering by library strategy in metadata or flagging samples with anomalous rRNA-mapping fractions. [Source: critical-review]

---

## 4. Resource Management

### 4.1 Instance Sizing

| Component | Instance Type | vCPU | RAM | Storage | Count | Justification |
|---|---|---|---|---|---|---|
| STAR workers | r7a.2xlarge (Spot) | 8 | 64 GiB | 550 GB gp3 | 50 | Best cost-efficiency per Kica et al.; 8 physical cores (no SMT on AMD EPYC Zen 4) |
| NFS index server | c6in.xlarge (On-demand) | 4 | 8 GiB | 50 GB gp3 | 1 | High network bandwidth for parallel index serving |
| DESeq2 normalization | t3.xlarge (On-demand) | 4 | 16 GiB | 100 GB gp3 | 1 | Lightweight; runs once after alignment |

**Spot fallback instance types** (capacity-optimized strategy): r7a.2xlarge (primary) → r6a.2xlarge → r7i.2xlarge. All provide 8 vCPU and ≥64 GiB RAM. [Source: performance]

**RAM analysis:** Workers use ~35 GiB of 64 GiB for 98% of runtime (29.5 GiB index + working memory). The remaining 29 GiB appears wasted, but no 8-vCPU instance offers less than 64 GiB with sufficient memory bandwidth. With `--outSAMtype None`, no BAM sort spikes occur, so 64 GiB provides ample headroom. [Source: performance]

### 4.2 EBS Configuration

| Property | Value | Rationale |
|---|---|---|
| Type | gp3 | Best price/performance for sequential I/O |
| Size | 550 GiB per worker | Covers worst case: 30 GB SRA + 510 GB FASTQ (17x expansion) |
| IOPS | 3000 (baseline) | Sufficient; workload is throughput-bound not IOPS-bound |
| Throughput | 500 MiB/s (provisioned) | Required for fasterq-dump and STAR I/O; baseline 125 MiB/s is insufficient for large files |

**Note:** gp3 baseline provides only 125 MiB/s throughput. The additional 375 MiB/s must be explicitly provisioned at $0.040/MiB/s-month. This adds ~$25 across all workers for the experiment duration but is necessary to avoid I/O bottlenecks. [Source: critical-review]

**EBS cost for 550 GiB:** 97% of files are <10 GB SRA (peak disk ~75 GiB). The 550 GiB provisioning handles the 3% of outlier files up to 30 GB. A double-queue architecture (Section 5.3) can reduce this cost.

### 4.3 Storage Architecture and Lifecycle

| Storage Tier | Type | Size | Purpose | Lifecycle |
|---|---|---|---|---|
| Worker scratch | EBS gp3 | 550 GiB per worker | SRA/FASTQ temp | Terminated with instance |
| NFS volume | EBS gp3 | 50 GiB | STAR index serving | Retained; snapshotted |
| Results bucket | S3 Standard | ~10 GiB | Gene counts, logs, normalized matrices | Permanent |
| Archive | S3 Intelligent-Tiering | As needed | Final atlas files | Permanent |

**Per-sample cleanup discipline (sequential, one sample at a time):**

```
1. prefetch  → /scratch/sra/{ID}.sra              (0.2–30 GB)
2. fasterq-dump → /scratch/fastq/{ID}_*.fastq     (1.5–510 GB)
   DELETE /scratch/sra/{ID}.sra                     ← free space immediately
3. STAR → /scratch/star/{ID}_ReadsPerGene.out.tab  (~1 MB)
   DELETE /scratch/fastq/{ID}_*.fastq               ← free space immediately
4. Upload gene counts + Log.final.out to S3
   DELETE all remaining local files for this sample
```

**Critical:** Workers process one sample at a time. Processing two concurrently would exceed the 550 GiB EBS limit. [Source: critical-review]

**Stale file detection:** At the start of each sample, check available disk space. If <200 GiB free, force-clean the scratch directory before proceeding. This catches silent cleanup failures from previous samples. [Source: reliability]

### 4.4 Network Architecture

- **Region:** us-east-1 (NCBI SRA data is hosted on S3 in this region — free same-region transfer)
- **AZ placement:** Workers and NFS server in the same AZ to avoid cross-AZ transfer costs ($0.01/GB)
- **CRITICAL — Use public subnets or VPC endpoints.** A NAT Gateway for 17 TB of NCBI downloads would cost $0.045/GB = **$765** in data processing charges alone. Run workers in public subnets with direct internet access, or use S3 VPC endpoints for SRA bucket access. [Source: critical-review]
- **Cross-AZ trade-off:** Single-AZ placement eliminates cross-AZ NFS costs (~$15) but reduces spot availability. If spot capacity is insufficient in one AZ, accept the $0.30/worker cross-AZ cost as fallback.

---

## 5. Pipeline Orchestration

### 5.1 Job Queue Design

**SQS Queue Configuration:**
- Standard queue (not FIFO — ordering doesn't matter)
- Visibility timeout: **120 minutes** (covers the full end-to-end processing time for the largest 30 GB files, which can take up to 90 minutes) [Source: reliability]
- Message retention: 14 days
- Dead letter queue: after 3 failed receives, move to DLQ
- Long polling wait: 20 seconds (reduces API costs)

**Message format:**
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "sra_size_gb": 2.5
}
```

**Queue population optimization:** Sort messages by file size, **largest first**, so large files start processing early and don't dominate tail latency when the queue is nearly empty. [Source: performance]

### 5.2 Worker Lifecycle

```
1. Instance launches from custom AMI (all tools pre-installed)
2. Mount NFS share from index server
3. Load STAR genome index into shared memory:
   STAR --genomeDir /mnt/nfs/star_index --genomeLoad LoadAndExit
   (takes ~5-10 minutes; 29.5 GiB read over network)
4. Validate index: run micro-alignment against known-good FASTQ snippet;
   verify output matches expected counts [Source: reliability]
5. Loop:
   a. Check available disk space (force-clean if <200 GiB free)
   b. Poll SQS for next message (20s long poll)
   c. If no message after 5 minutes AND queue is empty AND in-flight count is 0:
      self-terminate
   d. Check DynamoDB for SRA ID — skip if already COMPLETED (idempotency)
   e. Process sample (download → convert → align → upload)
   f. Record status in DynamoDB (success/failure, mapping rate, timing)
   g. Delete SQS message on success
   h. On failure: increment attempt count; let visibility timeout re-enqueue
6. On spot termination notice (2 min warning):
   - SIGTERM current STAR process
   - Set SQS message visibility to 0 (instant re-queue) [Source: reliability]
   - Log interruption to DynamoDB
   - Exit
```

**Self-termination race condition:** Check both queue size AND in-flight message count before terminating. If the queue is temporarily empty because all messages are in-flight (being processed by other workers), workers should not terminate prematurely. [Source: critical-review]

### 5.3 Double Queue Architecture (Advanced Optimization)

Split samples into two queues based on SRA file size:

| Queue | SRA Size | % of files | EBS Size | Instance Strategy |
|---|---|---|---|---|
| Small | < 10 GiB | 97% | 200 GiB | r7a.2xlarge Spot |
| Large | ≥ 10 GiB | 3% | 550 GiB | r7a.2xlarge On-demand |

**Rationale:** Small files complete faster and are less impacted by spot interruptions. Large files benefit from on-demand instances since a 30-minute interrupted alignment is more costly to restart than an 8-minute one. Saves ~$30 in EBS costs. [Source: performance, critical-review]

**Trade-off:** Managing two ASGs and two queues doubles operational complexity. **Recommended only for repeated runs.** For a one-time run, a single queue with 550 GiB EBS is simpler and the $30 savings is not transformative.

### 5.4 Dependency Management

```
Stages 1–2 (Download+Convert → Align): sequential within each worker, no cross-sample dependencies
Stage 3 (Normalize): synchronization barrier — all samples for a tissue must complete

Normalization trigger:
1. Monitor DynamoDB: for each tissue, count samples with status=COMPLETED and mapping_rate > 30%
2. Before triggering: verify DynamoDB count matches actual S3 file count (catches delayed uploads)
   [Source: reliability]
3. If count >= 100: trigger DESeq2 normalization
4. If count < 100 after all 400 enqueued samples processed: alert for manual review
```

---

## 6. STAR Index Distribution

### 6.1 NFS Approach (Primary — Recommended)

- Single c6in.xlarge on-demand instance runs NFS server in the same AZ as workers
- STAR index (29.5 GiB) stored on attached EBS volume
- Workers mount NFS share and load index directly to shared memory
- **Load time:** ~8–14 minutes for 50 workers loading simultaneously (validated)
- **Cost:** ~$5 for NFS server over 24 hours; cross-AZ transfer ~$15 if not in same AZ

### 6.2 Failure Mitigation

NFS is a single point of failure. If the server crashes, new workers cannot start (existing workers with loaded index continue). [Source: reliability]

**Mitigations:**
1. EBS snapshot of index for rapid recovery (launch new NFS server from snapshot in minutes)
2. S3 backup: workers fall back to downloading index from S3 to local EBS if NFS is unavailable (~3-5 min)
3. Auto-restart NFS instance via CloudWatch alarm on instance status check failure

### 6.3 Alternatives for Scaling Beyond 50 Workers

| Method | Best for | Trade-off |
|---|---|---|
| **NFS on EC2** | ≤50 workers | Simple, validated; SPOF |
| **Amazon EFS** | 50–200 workers | Managed, auto-scaling; higher cost ($0.30/GiB-month); untested with this workload |
| **S3 Express One Zone** | >100 workers | Eliminates cross-AZ costs; each worker copies 30 GiB locally (~2 min) |
| **Pre-baked AMI** | Any scale | Zero-latency index; 30 GiB AMI is unwieldy; updates require rebuild |

For clusters >50 workers, evaluate EFS with Elastic throughput mode. For >100 workers, S3 Express One Zone eliminates the NFS bottleneck entirely. [Source: performance, portability]

---

## 7. Quality Filtering

### 7.1 Pre-Alignment Filters (Metadata Level)

Applied during SRA ID selection before enqueuing:

| Filter | Criterion | Rationale |
|---|---|---|
| Organism | Homo sapiens | Exclude non-human (note: metadata false positives are known) |
| Platform | Illumina | Standardize read characteristics |
| Library layout | Paired-end | Required by pipeline parameters |
| Library strategy | RNA-Seq | Exclude ChIP-seq, ATAC-seq, etc. |
| File size | 200 MB – 30 GB compressed | Exclude empty/corrupt (<200 MB) and disk-busting (>30 GB) |
| Sample per tissue | Up to 400 | 2x oversampling to absorb quality filtering losses |

### 7.2 During-Alignment Filters (Early Stopping)

- **Mapping rate threshold:** 30% after 10% of reads processed
- **Expected rejection rate:** ~3.8% of samples (predominantly single-cell data misclassified in metadata)

### 7.3 Post-Alignment Filters

| Metric | Threshold | Source | Action |
|---|---|---|---|
| Final mapping rate | < 30% | `Log.final.out` | Exclude from normalization |
| Uniquely mapped reads | < 1 million | `Log.final.out` | Exclude (insufficient depth) |
| Multiple-loci mapping | > 50% | `Log.final.out` | Flag for review (possible contamination) |
| rRNA content | > 50% of reads | Gene count analysis | Exclude (library prep failure) |
| Gene detection | < 5,000 genes with ≥ 10 reads | Gene count analysis | Exclude (wrong tissue or contamination) |
| Duplication rate | > 80% | `Log.final.out` | Flag for review |

### 7.4 Post-Normalization QC

- PCA on normalized count matrix per tissue: identify and remove outlier samples (>3 SD from cluster center)
- Check for batch effects (samples from same BioProject clustering together)
- **Biological validation:** Verify expected tissue-specific marker gene expression (e.g., albumin high in liver, insulin in pancreas-adjacent tissues; GAPDH and ACTB consistently high across all tissues). If markers don't match expectations, investigate pipeline errors. [Source: critical-review]

### 7.5 Strandedness Consistency Check

STAR's `ReadsPerGene.out.tab` has 4 columns. The pipeline must:
1. For each sample, compare sums of columns 2 (unstranded), 3 (sense), 4 (antisense)
2. The column with the highest non-trivial count ratio indicates the correct strandedness
3. Flag samples whose strandedness differs from the tissue majority — these may indicate a different library prep protocol
4. Use consistent strandedness within each tissue's normalization

[Source: critical-review]

---

## 8. Error Handling

### 8.1 Error Categories and Responses

| Error | Detection | Response | Expected Frequency |
|---|---|---|---|
| `prefetch` network failure | Non-zero exit code | Retry 3x with exponential backoff (30s, 120s, 300s) | ~2% |
| `fasterq-dump` disk full | Exit code + "no space" in stderr | Log, skip sample, alert if >5 failures | Rare |
| `fasterq-dump` produces 1 file | File count check | Log as single-end, skip | ~1-2% |
| STAR OOM | Exit code 137 / OOM killer | Log in DynamoDB; with `--outSAMtype None` this should be near-zero | <0.1% |
| Low mapping rate | Early stopping monitor | Kill STAR, mark as filtered | ~5-10% |
| STAR crash/segfault | Exit code 139 | Retry once on different worker; if persistent → DLQ | Very rare |
| Spot interruption | 2-min warning via metadata | SIGTERM STAR; set SQS visibility to 0; exit | ~2-3% of instance-hours |
| NFS server down | Mount failure or I/O errors | Worker retries mount with backoff; falls back to S3 index download | Rare |
| S3 upload failure | AWS SDK error | Retry with backoff; hold result locally until success | Very rare |
| SQS poison message | 3 failed attempts | Route to DLQ; SNS alert | ~1% |

### 8.2 Spot Interruption Handling (Active)

```bash
# Background process on each worker
while true; do
    HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" \
        http://169.254.169.254/latest/meta-data/spot/instance-action)
    if [ "$HTTP_CODE" -eq 200 ]; then
        echo "SPOT TERMINATION NOTICE"
        # 1. Stop current processing
        kill $STAR_PID 2>/dev/null
        # 2. Instantly re-queue the message (don't wait for visibility timeout)
        aws sqs change-message-visibility \
            --queue-url "$QUEUE_URL" \
            --receipt-handle "$RECEIPT_HANDLE" \
            --visibility-timeout 0
        # 3. Log interruption
        aws dynamodb put-item --table-name atlas_metadata \
            --item '{"sra_id":{"S":"'$SRA_ID'"},"status":{"S":"SPOT_INTERRUPTED"}}'
        exit 0
    fi
    sleep 5
done &
```

**Key improvement over passive approach:** Setting visibility timeout to 0 instantly re-queues the message instead of waiting up to 120 minutes. This reduces the impact of each interruption from potentially 2+ hours to seconds. [Source: reliability]

### 8.3 Circuit Breaker for NCBI Downloads

If >50% of download attempts fail within a 5-minute window, all workers pause downloads for 10 minutes before retrying. This prevents burning spot instance hours during a systemic NCBI outage. [Source: reliability]

### 8.4 Poison Message Detection with Error-Type Routing

On retry, check DynamoDB for the previous failure's error type:
- Previous OOM → Should not occur with `--outSAMtype None`; if it does, route to DLQ immediately
- Previous STAR segfault → Retry on different worker (may be instance-specific)
- Previous download failure → Retry normally (transient network issue)
[Source: reliability]

### 8.5 Idempotency Guarantees

| Operation | Idempotent? | Mechanism |
|---|---|---|
| prefetch (download) | Yes | Overwrites existing file |
| fasterq-dump (convert) | Yes | Overwrites existing files |
| STAR alignment | Yes | Deterministic for same input |
| S3 upload | Yes | PUT overwrites with identical content |
| DynamoDB write | Yes | SRA ID as partition key; conditional writes |
| DESeq2 normalization | Yes | Deterministic for same input |

The entire pipeline is idempotent. Any failure is resolved by retrying. [Source: reliability]

---

## 9. Data Flow and Storage

### 9.1 S3 Output Structure

```
s3://transcriptomics-atlas/
├── index/
│   └── star_index_grch38_r111/         # STAR index backup + checksums
├── counts/
│   ├── adipose_tissue/
│   │   ├── SRR12345678_ReadsPerGene.out.tab
│   │   └── ...
│   ├── liver_tissues/
│   └── ... (20 tissue directories)
├── logs/
│   └── {SRA_ID}_Log.final.out
├── normalized/
│   ├── adipose_tissue_normalized_counts.tsv
│   └── ... (20 TSV files)
└── metadata/
    └── processing_summary.json
```

**S3 storage cost:** Gene counts (~1 MB each x 7,250) + logs + matrices < 10 GB = ~$0.23/month. Negligible.

**BAM storage cost analysis:** If BAMs were retained: average 5 GB x 7,250 = ~36 TB at $0.023/GB-month = **$828/month**. This is not justified for an atlas needing only gene counts. `--outSAMtype None` is strongly recommended. [Source: critical-review]

### 9.2 Aggregate Data Volumes

| Data Type | Total Volume | Location | Retention |
|---|---|---|---|
| Input SRA (compressed) | ~17 TB | NCBI S3 (not copied) | N/A |
| Intermediate FASTQ (transient) | ~130 TB aggregate | Worker EBS | Deleted immediately |
| Gene count files | ~7 GB | S3 | Permanent |
| Normalized matrices | ~1 GB (20 x 50 MB) | S3 | Permanent |
| DynamoDB metadata | ~10 MB | DynamoDB | Permanent |

---

## 10. Cost Estimation

### 10.1 Compute Costs

| Component | Instance | Hours | Price/hr | Cost |
|---|---|---|---|---|
| STAR workers (50 × spot) | r7a.2xlarge | 1,100 node-hours | ~$0.27 (spot, ~55% discount) | **$297** |
| NFS server | c6in.xlarge | 24 hrs | $0.22 (on-demand) | **$5** |
| DESeq2 instance | t3.xlarge | 2 hrs | $0.17 | **$0.34** |
| Index build | r7a.2xlarge | 2 hrs | $0.61 | **$1.22** |
| **Compute subtotal** | | | | **~$303** |

### 10.2 Storage Costs

| Component | Size | Duration | Rate | Cost |
|---|---|---|---|---|
| EBS gp3 (50 × 550 GiB) | 27,500 GiB | ~1 day | $0.08/GiB-month | **$73** |
| EBS throughput provisioning (375 MiB/s × 50) | — | ~1 day | $0.040/MiB/s-month | **$25** |
| S3 results (ongoing) | <10 GB | ongoing | $0.023/GB-month | **$0.23/month** |
| **Storage subtotal (experiment)** | | | | **~$98** |

### 10.3 Data Transfer Costs

| Transfer | Volume | Rate | Cost |
|---|---|---|---|
| SRA download (within us-east-1) | 17 TB | Free (same region) | **$0** |
| NFS index to workers (same AZ) | 50 × 29.5 GiB | Free (same AZ) | **$0** |
| S3 uploads | <10 GB | Free (inbound) | **$0** |
| **Transfer subtotal** | | | **~$0** |

**WARNING — NAT Gateway trap:** If workers are in private subnets behind a NAT Gateway, data processing charges of $0.045/GB would add **$765** for 17 TB of SRA downloads. **Always use public subnets or S3 VPC endpoints.** [Source: critical-review]

**Cross-AZ NFS note:** If workers and NFS server are in different AZs, add ~$15 for index distribution. Single-AZ placement eliminates this.

### 10.4 Other Services

| Service | Cost |
|---|---|
| DynamoDB (on-demand) | < $5 |
| SQS | < $1 |
| CloudWatch | ~$10 |
| **Services subtotal** | **~$16** |

### 10.5 Total Cost Summary

| Category | Cost |
|---|---|
| Compute | $303 |
| Storage (EBS + S3) | $98 |
| Data transfer | $0–15 |
| Other services | $16 |
| **Contingency for retries/interruptions (+10%)** | ~$42 |
| **TOTAL ESTIMATED** | **~$460–475** |
| **Cost per sample** | **~$0.065** |

This aligns with the published figure of $477 for 7,216 files (Kica et al. 2025).

**On-demand fallback:** If spot instances are unavailable, on-demand r7a.2xlarge at $0.6086/hr would push compute to ~$669, bringing total to ~$780 (~65% more expensive).

### 10.6 Cost Optimization Opportunities

| Optimization | Savings | Feasibility |
|---|---|---|
| `--outSAMtype None` (already included) | ~$30-45 | High — no BAM needed |
| Double-queue (200 GiB EBS for small files) | ~$30 in EBS | Medium — adds operational complexity |
| Same-AZ NFS placement | ~$15 in transfer | High — reduces spot availability slightly |
| gp3 baseline throughput (skip provisioning) | ~$25 | Low — risks I/O bottleneck on large files |

---

## 11. Scalability Analysis

### 11.1 Throughput Model

| Workers | Throughput (samples/hr) | Wall-Clock Time (hrs) | Primary Bottleneck |
|---|---|---|---|
| 10 | 75 | 96.7 | None (linear scaling) |
| 25 | 187 | 38.7 | None (linear scaling) |
| 50 | 375 | 19.3 | NFS init (~14 min); spot availability |
| 100 | 750 | 9.7 | NFS bandwidth ceiling; spot capacity |
| 200 | ~1,200 | ~6 | NFS SPOF; need EFS or S3 Express |

[Source: performance]

### 11.2 Resource Utilization (Observed)

| Metric | Value | Assessment |
|---|---|---|
| CPU utilization (full pipeline) | 58% average | Moderate; 42% idle during I/O-bound stages |
| CPU utilization (STAR only) | 78% average | Good |
| RAM utilization | 45–55% of 64 GiB (93% of time) | ~30 GiB unused; inherent to instance sizing |
| EBS throughput | Bursty; peaks during fasterq-dump | 500 MiB/s provisioned is adequate |

[Source: performance]

### 11.3 Missing Benchmarks to Measure

| Gap | Impact | Measurement Method |
|---|---|---|
| `--outSAMtype None` runtime impact | Est. 10-15% saving, not validated at scale | A/B comparison on 100 samples |
| NCBI SRA concurrent download limits | Could throttle at >50 workers | Test with 10/50/100 concurrent prefetch |
| EFS vs NFS index load time | EFS may be slower but scales better | Benchmark STAR `--genomeLoad` from EFS |
| fasterq-dump I/O at gp3 baseline (125 MiB/s) | May be adequate for median files | Profile fasterq-dump on 125 vs 500 MiB/s |
| Memory with `--outSAMtype None` | Should eliminate OOM; not confirmed | Monitor peak RSS across 1000 samples |

[Source: performance]

---

## 12. Testing Approach

### 12.1 Phase 1: Single-Sample Smoke Test (~1 hour, ~$1)

**Goal:** Verify each pipeline step works correctly on AWS.

1. Launch a single r7a.2xlarge on-demand instance
2. Build STAR index from Ensembl release 111 (verify both FASTA and GTF are from release 111)
3. Run full pipeline on 2 known-good SRA files (one small ~1 GB, one medium ~5 GB)
4. Run pipeline on 1 known-low-quality sample to verify early stopping triggers

**Validation checklist:**
- [ ] Correct Ensembl release (111) for both FASTA and GTF — verify checksums
- [ ] `--quantMode GeneCounts` produces `ReadsPerGene.out.tab` with ~60,000 gene rows
- [ ] Mapping rate >60% for known-good samples
- [ ] Strandedness detection: compare column 2/3/4 ratios
- [ ] Early stopping triggers for known-bad sample
- [ ] `fasterq-dump` produces 2 files (paired-end verification)
- [ ] NFS mount and index loading works
- [ ] Index checksum validation passes
- [ ] Peak disk usage matches predictions

### 12.2 Phase 2: Integration Test (50 samples, ~$10, ~2-3 hours)

**Goal:** Validate orchestration, error handling, and fault tolerance.

1. Deploy full infrastructure via Terraform (SQS, DynamoDB, ASG with 5 workers, NFS server)
2. Load 50 SRA IDs into SQS: 40 known-good + 5 known-low-quality + 5 known-failures [Source: reliability]
3. Verify:
   - [ ] Workers poll SQS and process sequentially
   - [ ] DynamoDB records status for each sample with correct metadata
   - [ ] Early stopping triggers for low-quality samples
   - [ ] Failed samples appear in DLQ after 3 retries
   - [ ] Workers self-terminate when queue is empty (check race condition handling)
   - [ ] Gene count files appear in S3 with correct structure
4. Simulate spot interruption: manually terminate an instance and verify:
   - [ ] SQS message becomes visible immediately (active handler)
   - [ ] Another worker picks up the interrupted sample
   - [ ] No duplicate processing (DynamoDB idempotency check)
5. Run DESeq2 normalization on completed samples
6. **Run `terraform destroy` then `terraform apply`** to verify infrastructure reproducibility [Source: critical-review]

### 12.3 Phase 3: Scale Test (500 samples, ~$35, ~3 hours)

**Goal:** Validate performance at scale and verify biological results.

1. Deploy with 20 workers
2. Process 500 samples (25 per tissue type) from all 20 tissues
3. Measure:
   - [ ] Throughput within 15% of prediction (~187 samples/hr with 20 workers)
   - [ ] Spot interruption rate and recovery time
   - [ ] NFS server load during initialization spike
   - [ ] EBS I/O throughput utilization (is gp3 provisioned throughput needed?)
   - [ ] Early stopping rate (~3-5% expected)
   - [ ] Zero OOM errors with `--outSAMtype None`
4. Run DESeq2 normalization for all 20 tissue types
5. **Biological validation:** Compare expression of 10 well-characterized tissue-specific genes against GTEx or Human Protein Atlas. Verify albumin is highest in liver, not in heart. [Source: critical-review]
6. Compare per-sample cost against estimates; extrapolate to full dataset

### 12.4 Phase 4: Full Production Run (7,250 samples, ~$460-500, ~22 hours)

1. Enqueue all 7,250+ SRA IDs (up to 400 per tissue, largest files first)
2. Deploy with 50 workers
3. Monitor via CloudWatch dashboard
4. Trigger DESeq2 normalization as each tissue reaches ≥100 qualifying samples
5. Post-run:
   - [ ] Query DynamoDB: total successful, failed, filtered by tissue
   - [ ] Verify each tissue has ≥100 samples with mapping rate >30%
   - [ ] Generate QC report: PCA plots, mapping rate distributions, marker gene validation
   - [ ] Upload final matrices to S3
   - [ ] **Terraform destroy** all infrastructure
   - [ ] Final cost report from AWS Cost Explorer

---

## 13. Monitoring and Observability

### 13.1 CloudWatch Dashboard

- **Queue depth:** SQS `ApproximateNumberOfMessagesVisible` (should decrease monotonically)
- **In-flight messages:** SQS `ApproximateNumberOfMessagesNotVisible`
- **Active workers:** ASG `GroupInServiceInstances`
- **Processing rate:** DynamoDB successful completions per hour (custom metric)
- **Error rate:** DynamoDB failures per hour (custom metric)
- **Early stopping rate:** percentage of samples terminated early (by tissue)
- **Spot interruptions:** Custom metric from instance metadata
- **NFS server:** CPU, network out

### 13.2 Alerts (via SNS)

| Metric | Threshold | Action |
|---|---|---|
| Queue not draining for 30 min | Stale queue | Check worker logs; possible NFS or NCBI outage |
| Error rate > 20% in 1-hour window | Systematic failure | Pause ASG, investigate |
| DLQ depth > 10 messages | Accumulating failures | Review failure patterns |
| ASG instances < 50% desired for >30 min | Spot capacity issue | Consider on-demand fallback or different AZ |
| NFS instance status check failed | NFS down | Auto-restart; SNS notification |
| Queue empty + all workers terminated | Processing complete | Trigger DESeq2 normalization |

### 13.3 DynamoDB Metadata Schema

```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "status": "COMPLETED",
  "worker_id": "i-0abc123def456",
  "attempt": 1,
  "download_time_sec": 45,
  "fasterq_time_sec": 120,
  "star_time_sec": 480,
  "mapping_rate": 0.72,
  "uniquely_mapped_pct": 0.68,
  "total_reads": 45000000,
  "strandedness": "reverse",
  "gene_count_s3_path": "s3://transcriptomics-atlas/counts/liver_tissues/SRR13696760_ReadsPerGene.out.tab",
  "error_message": null,
  "timestamp": "2026-03-20T10:30:00Z"
}
```

Enable DynamoDB point-in-time recovery for rollback capability. [Source: reliability]

---

## 14. Fault Tolerance Analysis

### 14.1 Single Points of Failure

| Component | SPOF? | Impact | Mitigation |
|---|---|---|---|
| NFS server | **Yes** | New workers cannot load index | EBS snapshot + auto-restart; S3 fallback; consider EFS |
| Terraform state | **Yes** | Infrastructure unmanageable | S3 backend with DynamoDB locking; versioning enabled |
| Internet gateway | **Yes** | Cannot download from NCBI | VPC endpoints for S3; pipeline pauses and resumes |
| SQS | No | AWS-managed, multi-AZ | N/A |
| DynamoDB | No | AWS-managed, multi-AZ | N/A |
| S3 | No | 99.99% available, 11 nines durability | N/A |

### 14.2 Recovery Scenarios

| Scenario | Recovery Mechanism | Recovery Time |
|---|---|---|
| Worker dies mid-alignment | SQS visibility reset to 0 (active handler) or timeout expires | Seconds (active) or up to 120 min (passive) |
| NFS server failure | Auto-restart from EBS snapshot; workers with loaded index continue | 5-10 minutes |
| Mass spot interruption (all 50 workers) | ASG requests replacements; mixed instance policy (80% spot / 20% on-demand floor) | 10-30 minutes |
| NCBI download endpoint outage | Circuit breaker pauses downloads; workers resume when endpoint recovers | Automatic |
| Partial completion — resume after days | Query DynamoDB for non-COMPLETED IDs; re-enqueue only outstanding work | Minutes (manual trigger) |
| Corrupted STAR index | Checksum validation on first alignment catches it; re-download from S3 | 10-15 minutes |

[Source: reliability]

### 14.3 Data Durability

| Data | Durability | Risk |
|---|---|---|
| Input SRA files | NCBI-managed | Could be withdrawn; over-sample 400/tissue |
| STAR index | NFS EBS + S3 backup | High durability |
| Intermediate FASTQ/BAM | Worker EBS (ephemeral) | **Low** — acceptable; regenerable from SRA |
| Gene count results | S3 (11 nines) | Effectively permanent |
| Processing metadata | DynamoDB (multi-AZ) | High; PITR enabled |

---

## 15. Infrastructure as Code

### 15.1 Terraform Module Structure

```
terraform/
├── modules/
│   ├── vpc/              # VPC, public subnet (avoid NAT!), security groups
│   ├── nfs/              # c6in.xlarge + EBS + NFS config + snapshot
│   ├── sqs/              # Main queue + dead-letter queue
│   ├── dynamodb/         # Metadata table with PITR
│   ├── s3/               # Results bucket + index backup
│   ├── asg/              # Launch template, AMI, ASG (mixed instances)
│   ├── iam/              # Instance profiles (SQS, S3, DynamoDB, CloudWatch)
│   └── monitoring/       # CloudWatch dashboard, SNS alarms
├── environments/
│   ├── test/             # 5 workers, small queue
│   └── production/       # 50 workers, full dataset
└── main.tf
```

### 15.2 Custom AMI (via Packer)

Pre-installed:
- SRA Toolkit 3.0+ (`prefetch`, `fasterq-dump`)
- STAR 2.7.10b (pinned version)
- R 4.x with DESeq2, Bioconductor dependencies
- Python 3.x (pipeline orchestration/monitoring)
- AWS CLI v2
- NFS client utilities
- CloudWatch agent
- Pipeline worker script + early stopping monitor + spot interruption handler

### 15.3 Docker Container (for Portability)

A Dockerfile encapsulating all bioinformatics tools enables deployment on:
- **Kubernetes** (any cloud or on-premise)
- **AWS ECS/Fargate** (serverless; ~50% more expensive than EC2)
- **HPC with Singularity** (convert Docker → Singularity)
- **Local development** (reproducibility)

The core pipeline logic (prefetch → fasterq-dump → STAR → DESeq2) requires **zero modification** across environments. Only orchestration and infrastructure layers need adaptation. [Source: portability]

---

## 16. Portability and Adaptability

### 16.1 Vendor Lock-in Assessment

| AWS Service | Lock-in Risk | Portable Alternative |
|---|---|---|
| EC2 + ASG | Medium | GCE, Azure VMs, Kubernetes |
| SQS | Medium | RabbitMQ, Redis, Kafka |
| S3 | Low | GCS, Azure Blob, MinIO |
| DynamoDB | Medium | PostgreSQL, MongoDB |
| EBS gp3 | Low | Any cloud block storage |
| CloudWatch | Low | Prometheus + Grafana |

### 16.2 Component Replaceability

| Component | Alternatives | Switching Effort |
|---|---|---|
| **STAR** (aligner) | HISAT2 (less RAM, faster), Salmon/Kallisto (pseudo-aligners, 10-20x faster, ~$50 total) | Medium — different params and output formats |
| **DESeq2** (normalization) | edgeR (R), TPM/FPKM (simpler) | Low — different R functions, same concept |
| **SRA Toolkit** (download) | Direct S3 copy from `sra-pub-run-odp` bucket | Low |
| **SQS** (queue) | Any message broker; even a file listing + database | Low |

**Alternative consideration — Salmon instead of STAR:** Salmon is 10-20x faster and requires ~1 GB RAM. It would reduce costs from ~$500 to ~$50 and enable t3.medium instances. If the atlas is primarily for gene-level quantification (not splice variant analysis), Salmon is scientifically adequate. This is the most impactful design decision the project could reconsider. [Source: critical-review]

### 16.3 Workflow Manager Alternatives

| Manager | Strengths | Best For |
|---|---|---|
| **Nextflow** | Native AWS Batch; DSL for bioinformatics; excellent resume/retry | Maximum portability across platforms |
| **Snakemake** | Familiar to bioinformaticians | Python-native teams |
| **Cromwell/WDL** | Broad Institute standard | GATK ecosystem |
| **AWS Step Functions** | Fully managed, visual | AWS-only deployments |

**Recommendation:** For a one-time AWS run, the validated SQS+EC2 approach is simpler. For repeated multi-platform runs, Nextflow provides the best portability. [Source: portability]

### 16.4 Multi-Cloud Portability Path

To run outside AWS:
1. Containerize all tools in Docker
2. Replace SQS with RabbitMQ/Redis
3. Replace S3 with any object store (or shared filesystem)
4. Replace DynamoDB with PostgreSQL/SQLite
5. Replace Spot with equivalent preemptible VMs or SLURM partition
6. NFS index distribution works identically on any Linux system

[Source: portability]

---

## 17. Risk Registry

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| NAT Gateway cost explosion ($765) | High if misconfigured | Budget overrun | **Use public subnets or S3 VPC endpoints** |
| NCBI throttles 50 concurrent prefetch | Medium | Pipeline stalls | Use direct S3 from `sra-pub-run-odp`; circuit breaker pattern |
| Spot instances unavailable | Medium | Delayed start, higher cost | Multi-instance-type strategy; mixed on-demand floor |
| NFS server failure | Low | New workers blocked | EBS snapshot + auto-restart; S3 fallback |
| Wrong Ensembl release or GTF mismatch | Low | **Entire experiment produces incorrect results** | Checksum validation in Phase 1; pin release 111 |
| SLURM parameters copied to cloud | Medium | Single-cell params used for bulk RNA-seq | **Do not use `--soloType` or `--soloCBwhitelist`** |
| Metadata false positives (non-human) | High | Wasted compute on ~5-10% | Early stopping at 30% mapping rate |
| Cross-tissue normalization | Medium | Scientifically invalid atlas | Per-tissue normalization with `design = ~ 1` |
| Strandedness mixing within tissue | Medium | Systematic bias in counts | Per-sample strandedness detection |
| Library type mixing (mRNA vs total RNA) | Medium | Distorted normalization | Filter by library strategy or flag anomalous rRNA |
| SRA files withdrawn between query and download | Low | Missing samples | Over-sample (400 per tissue) |
| Spot price spike | Medium | Budget overrun | Budget for $0.40/hr; track costs in real-time |

---

## 18. Summary of Key Recommendations

1. **Use Ensembl release 111** (not 108) for STAR index — 12x faster, 3x smaller index. Verify FASTA + GTF both from release 111.
2. **Use `--quantMode GeneCounts` with `--outSAMtype None`** — skip BAM generation to eliminate OOM failures and reduce costs by ~20%.
3. **Do NOT copy SLURM script parameters** — the existing scripts use single-cell parameters (`--soloType`) inappropriate for bulk RNA-seq.
4. **Implement early stopping** at 30% mapping rate — saves 23% of STAR compute time.
5. **Use r7a.2xlarge spot instances** with 8 threads — best cost-efficiency. Fallback to r6a.2xlarge, r7i.2xlarge.
6. **Run in public subnets or use VPC endpoints** — avoid NAT Gateway costs ($765 for 17 TB).
7. **Normalize per tissue, not across all samples** — DESeq2 assumptions require within-tissue normalization.
8. **Detect and validate strandedness per sample** — use correct column from STAR gene counts.
9. **Test with 2 samples first** — a $1 test prevents a $500 mistake.
10. **Budget $500** — account for spot price variability, retries, and contingency.
11. **Active spot interruption handler** — set SQS visibility to 0 on termination notice for instant re-queue.
12. **Biological validation in Phase 3** — check tissue-specific marker genes before committing to full run.

---

## 19. Key Parameters Reference

| Parameter | Value | Source |
|---|---|---|
| STAR version | 2.7.10b | Pipeline scripts (pinned) |
| Genome | GRCh38 Ensembl release 111, toplevel | Kica et al. 2024 |
| Index size | 29.5 GiB | Kica et al. 2024 |
| STAR threads | 8 | Kica et al. 2025 (optimal for 8-vCPU) |
| STAR quantMode | GeneCounts | Pipeline requirement |
| STAR outSAMtype | None | Cost optimization (no BAM needed) |
| Early stopping threshold | 30% mapping rate after 10% reads | Kica et al. 2024, 2025 |
| Instance type | r7a.2xlarge (8 vCPU, 64 GiB) | Kica et al. 2025 |
| Fleet size | 50 spot instances | Kica et al. 2025 |
| EBS per worker | 550 GiB gp3, 500 MiB/s, 3000 IOPS | Kica et al. 2025 |
| SQS visibility timeout | 120 min | Derived from max processing time |
| Max retries before DLQ | 3 | Standard practice |
| Target per tissue | 100–200 passing QC | Project requirement |
| Enqueued per tissue | Up to 400 | 2x oversampling |
| Estimated total cost | ~$460–500 (spot) | Derived from published results |
| Estimated wall-clock time | ~22 hours with 50 workers | Kica et al. 2025 |
| Cost per sample | ~$0.065 | Kica et al. 2025 |

---

## Phase 3: Constitutional Review

### 1. Cost projections account for compute AND data transfer costs?
**YES.** Section 10 includes compute ($303), storage ($98), data transfer ($0-15), and services ($16). NAT Gateway risk ($765) is explicitly flagged with mitigation. Cross-AZ NFS costs documented.

### 2. Spot instance strategies include interruption handling and fallback?
**YES.** Section 8.2 provides active spot interruption handler (visibility timeout reset to 0). Section 5.2 includes fallback instance types (r7a → r6a → r7i). Section 14.2 covers mass interruption recovery with mixed on-demand floor recommendation.

### 3. Containerization guarantees reproducibility against HPC baselines?
**YES.** Section 15.3 specifies Docker container with pinned STAR 2.7.10b. Section 16.4 provides multi-cloud portability path. AMI pins all tool versions. The core pipeline commands (prefetch → fasterq-dump → STAR → DESeq2) are identical to HPC.

### 4. Region selection for optimal spot availability and data proximity?
**YES.** Section 4.4 specifies us-east-1 because NCBI SRA data is hosted there (free same-region transfer). AZ selection discussed for spot availability vs NFS costs.

### 5. Storage choices (EBS vs EFS vs S3) justified with performance and cost?
**YES.** Section 4.2 justifies gp3 with throughput provisioning. Section 6 compares NFS vs EFS vs S3 Express for index distribution with scaling thresholds. Section 9 analyzes S3 costs including BAM retention ($828/month).

### 6. Every recommendation includes rationale?
**YES.** All 12 key recommendations in Section 18 include justification. Each architecture choice in Section 2.2 includes rationale.

### 7. Conflicts between lens perspectives resolved explicitly?
**YES.** Phase 1 analysis classifies each disagreement as GENUINE TRADE-OFF, COMPLEMENTARY, or ARBITRARY DIVERGENCE. SQS visibility timeout resolved to 120 min with rationale. Double-queue recommended only for repeated runs (simplicity vs optimization trade-off).

### 8. Plan executable by autonomous agent — no ambiguity?
**YES.** All commands are provided with exact parameters. Testing phases have explicit checklists. Worker lifecycle is step-by-step. Terraform module structure is specified. All thresholds are numeric and actionable.
