# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Implementation Plan with Critical Review

---

## 1. Architecture Overview

### Proposed Architecture: AWS Batch + S3 + Step Functions

The pipeline uses **AWS Batch** for compute orchestration, **Amazon S3** for durable storage, and **AWS Step Functions** for workflow coordination across the three stages (download/convert, alignment, normalization). Each sample flows through stages 1 and 2 independently, while stage 3 (normalization) aggregates per-tissue results.

```
                    ┌─────────────────────────┐
                    │   AWS Step Functions     │
                    │   (workflow coordinator)  │
                    └────────┬────────────────┘
                             │
              ┌──────────────┼──────────────────┐
              ▼              ▼                   ▼
     ┌────────────┐  ┌─────────────┐   ┌──────────────┐
     │ Stage 1    │  │ Stage 2     │   │ Stage 3      │
     │ Download + │  │ STAR        │   │ DESeq2       │
     │ Convert    │  │ Alignment   │   │ Normalization│
     │ (AWS Batch)│  │ (AWS Batch) │   │ (AWS Batch)  │
     └─────┬──────┘  └──────┬──────┘   └──────┬───────┘
           │                │                  │
           ▼                ▼                  ▼
     ┌──────────────────────────────────────────────┐
     │              Amazon S3                        │
     │  s3://atlas-pipeline/{fastq,counts,results}   │
     └──────────────────────────────────────────────┘
```

### Devil's Advocate: Why This Architecture Might Fail

**Risk 1 — AWS Batch cold-start latency.** AWS Batch has non-trivial scheduling overhead (30–120 seconds per job). With 7,250 samples and 2 batch stages per sample, that is ~14,500 job submissions. If Step Functions waits for each individually, the orchestration overhead alone could add hours. **Mitigation:** Submit jobs in array batches; use DynamoDB to track per-sample state rather than encoding it all in Step Functions.

**Risk 2 — Step Functions state limits.** Step Functions Standard has a maximum execution history of 25,000 events. A workflow tracking 7,250 samples with retries could exceed this. **Mitigation:** Use a fan-out pattern: one parent state machine per tissue type (20 state machines), each managing ~400 samples.

**Risk 3 — Over-engineering.** An alternative approach — a simple Python script with a DynamoDB state table submitting AWS Batch jobs — could be simpler and cheaper than Step Functions. Step Functions adds cost ($0.025 per 1,000 state transitions) and complexity. **Counter-argument:** Step Functions provides built-in retry logic, visual debugging, and audit trails that justify the overhead for a pipeline this size.

---

## 2. Pipeline Stages — Detailed Design

### 2.1 Stage 1: Download and Convert (SRA to FASTQ)

**What it does:** For each SRA accession, run `prefetch` to download the .sra file, then `fasterq-dump` to convert to paired-end FASTQ files.

**Container image:** Docker image based on `ncbi/sra-tools:latest`, including `prefetch` and `fasterq-dump`.

**Command sequence:**
```bash
prefetch --max-size 35G ${SRA_ACCESSION} -O /scratch/sra/
fasterq-dump --split-files --threads 4 --temp /scratch/tmp/ \
    /scratch/sra/${SRA_ACCESSION}/${SRA_ACCESSION}.sra \
    -O /scratch/fastq/
# Compress FASTQ files for S3 upload
pigz -p 4 /scratch/fastq/${SRA_ACCESSION}_1.fastq
pigz -p 4 /scratch/fastq/${SRA_ACCESSION}_2.fastq
# Upload to S3
aws s3 cp /scratch/fastq/${SRA_ACCESSION}_1.fastq.gz s3://atlas-pipeline/fastq/${TISSUE}/
aws s3 cp /scratch/fastq/${SRA_ACCESSION}_2.fastq.gz s3://atlas-pipeline/fastq/${TISSUE}/
```

**Resource sizing:**
| Resource | Value | Rationale |
|---|---|---|
| Instance type | c5.xlarge (4 vCPU, 8 GB RAM) | fasterq-dump is I/O and CPU bound, not memory bound |
| Local scratch | 500 GB EBS gp3 | Largest SRA file is 30 GB compressed; fasterq-dump needs ~17x the compressed size as temporary space (17 × 30 GB = 510 GB worst case) |
| Timeout | 4 hours | Large files may take 1–2 hours to download + convert |

**Critical observation from existing scripts:** The original SLURM script (`sra.slurm`) uses `fastq-dump --split-files`, which is the **single-threaded** predecessor to `fasterq-dump`. The SLURM job requests 12 cores and 80 GB RAM — both grossly oversized for `fastq-dump`. The plan corrects this by using `fasterq-dump` with 4 threads and 8 GB RAM.

**Devil's Advocate:**

**Risk 1 — fasterq-dump disk space explosion.** The 17x expansion factor means a 30 GB SRA file needs ~510 GB of scratch space. If the EBS volume is undersized, the job silently fails or produces truncated FASTQs. **Mitigation:** Pre-check SRA file size from metadata; dynamically provision EBS volumes sized to 20x the compressed SRA size, with a minimum of 100 GB.

**Risk 2 — NCBI rate limiting.** Downloading 7,250 files from SRA in parallel could trigger NCBI rate limits or transient failures. SRA's cloud-hosted data in us-east-1 should avoid egress but not throttling. **Mitigation:** Limit concurrent downloads to 50; implement exponential backoff on `prefetch` failures (up to 3 retries with 60/120/240 second waits).

**Risk 3 — SRA data is already in AWS (us-east-1).** Since SRA data is hosted on AWS Open Data, `prefetch` within us-east-1 should be fast and free (no egress). However, SRA Toolkit's cloud configuration (`vdb-config --cloud-identity`) must be properly set in the container, or it may default to downloading from NCBI servers over the internet. **Mitigation:** Ensure the Docker image includes proper `vdb-config` settings for AWS and verify with a test sample.

**Risk 4 — Should we skip prefetch entirely?** `fasterq-dump` can stream directly from SRA without a local .sra file. This would halve the disk requirements. **Counter-argument:** `prefetch` supports resume on interruption; streaming does not. Given that some files are 30 GB, the resume capability is worth the extra disk.

### 2.2 Stage 2: STAR Alignment

**What it does:** Align paired-end FASTQ reads to GRCh38 using STAR, producing per-gene read counts.

**Container image:** Docker image with STAR 2.7.11b (or latest), built with the genome index baked in or loaded from S3/EBS at startup.

**Command sequence:**
```bash
# Download FASTQs from S3
aws s3 cp s3://atlas-pipeline/fastq/${TISSUE}/${SRA_ACCESSION}_1.fastq.gz /scratch/fastq/
aws s3 cp s3://atlas-pipeline/fastq/${TISSUE}/${SRA_ACCESSION}_2.fastq.gz /scratch/fastq/

# Run STAR alignment
STAR \
  --runThreadN 8 \
  --genomeDir /ref/star_index \
  --readFilesIn /scratch/fastq/${SRA_ACCESSION}_1.fastq.gz \
                /scratch/fastq/${SRA_ACCESSION}_2.fastq.gz \
  --readFilesCommand zcat \
  --outSAMtype BAM SortedByCoordinate \
  --quantMode GeneCounts \
  --outFileNamePrefix /scratch/star_out/${SRA_ACCESSION}_ \
  --outTmpDir /scratch/star_tmp/

# Upload gene counts to S3
aws s3 cp /scratch/star_out/${SRA_ACCESSION}_ReadsPerGene.out.tab \
    s3://atlas-pipeline/counts/${TISSUE}/
aws s3 cp /scratch/star_out/${SRA_ACCESSION}_Log.final.out \
    s3://atlas-pipeline/logs/${TISSUE}/
```

**Resource sizing:**
| Resource | Value | Rationale |
|---|---|---|
| Instance type | r6i.4xlarge (16 vCPU, 128 GB RAM) | STAR needs ~32 GB RAM for the GRCh38 genome index in memory; extra RAM for BAM sorting |
| Local scratch | 300 GB EBS gp3 | FASTQs (up to ~200 GB uncompressed for large samples) + BAM output + STAR temp files |
| Timeout | 3 hours | Typical STAR alignment takes 15–60 minutes; timeout accounts for index loading + large samples |

**Critical observations from existing scripts:**

1. The SLURM script (`star.slurm`) requests **180 GB RAM** for STAR. This is because it uses `Homo_sapiens.GRCh38.dna.toplevel.fa` which includes all contigs and unlocalized scaffolds. The toplevel FASTA generates a much larger index (~30–35 GB) than the primary assembly (~27 GB). **Decision point:** Use `primary_assembly.fa` instead of `toplevel.fa` to reduce memory requirements. Unlocalized scaffolds contribute minimally to RNA-seq mapping rates.

2. The existing STAR command uses **single-cell parameters** (`--soloCBwhitelist None --soloType CB_UMI_Simple`), which are incorrect for bulk RNA-seq. The plan corrects this by using `--quantMode GeneCounts` for bulk RNA-seq gene counting.

3. The existing script does **not** use `--quantMode GeneCounts`. Without this, STAR produces BAM files only — requiring a separate counting step (e.g., featureCounts or htseq-count). Adding `--quantMode GeneCounts` eliminates a pipeline stage.

4. The existing script does not use `--readFilesCommand zcat`, meaning it cannot read gzipped FASTQs directly. The plan adds this to avoid decompressing FASTQs to disk.

**Devil's Advocate:**

**Risk 1 — STAR genome index distribution is the single biggest bottleneck.** The genome index is ~27–35 GB. Every alignment job must have this index available. Options:

| Strategy | Pros | Cons |
|---|---|---|
| **Bake index into Docker image** | Simple; no download delay per job | Docker image becomes ~35 GB; slow to pull; ECR storage costs; any index update requires rebuilding image |
| **Pre-load onto EBS snapshot** | Fast attach (~30 sec); reusable | EBS snapshots are per-AZ; limits Batch to one AZ; snapshot management overhead |
| **Download from S3 at job start** | Flexible; works across AZs | 27 GB download takes ~3–5 min on instance network; adds latency per job |
| **Amazon FSx for Lustre backed by S3** | Shared filesystem; fast reads; lazy loading | Cost ($0.14/GB/month); overkill for this pipeline size; operational complexity |
| **EBS volume from snapshot, attached to each Batch job** | Fast, per-AZ, reliable | AWS Batch Launch Template needed; more complex setup |

**Recommended approach:** Store the STAR index on S3 and use an **EBS volume created from a snapshot** via an AWS Batch Launch Template. The snapshot contains the pre-built index mounted at `/ref/star_index`. This avoids per-job download latency and Docker image bloat. **Weakness:** This locks compute to a single AZ (or requires snapshots in multiple AZs).

**Alternative recommendation (simpler):** Download index from S3 at job start. At 5 Gbps instance bandwidth (r6i.4xlarge has up to 12.5 Gbps), a 30 GB index downloads in ~50 seconds. This is simpler and the latency is acceptable given alignment takes 15–60 minutes. Use this approach unless testing shows the download is unreliable.

**Risk 2 — Memory: 128 GB might not be enough.** If using the toplevel FASTA (as the prompt specifies), STAR index generation itself requested 168 GB in the existing script. At alignment time, STAR loads the full index into shared memory. The index generated from `toplevel.fa` could require 35+ GB. With BAM sorting (which uses up to `--limitBAMsortRAM`, defaulting to available RAM), memory pressure could be severe. **Mitigation:** Either (a) use `primary_assembly.fa` and 128 GB instances, or (b) stick with `toplevel.fa` and use r6i.8xlarge (256 GB RAM, $2.016/hr) at ~2x cost. The plan recommends option (a) — primary assembly — as the unlocalized scaffolds add noise, not signal, for RNA-seq.

**Risk 3 — Spot instance interruption during alignment.** STAR alignment takes 15–60 minutes. If a Spot instance is interrupted mid-alignment, all work is lost. r6i instances may have higher interruption rates (~20%). **Mitigation:** Use a mixed fleet (r6i, r5, r5a, r7i) in the Batch Compute Environment to increase Spot availability. Implement checkpointing by splitting the workflow so index download and FASTQ download are verified before alignment starts — if interrupted, only alignment needs to restart, not downloads.

**Risk 4 — BAM output is unnecessary.** The pipeline only needs `ReadsPerGene.out.tab` for DESeq2. Producing a sorted BAM wastes CPU (sorting), disk, and time. **Recommendation:** Use `--outSAMtype None` to skip BAM output entirely, reducing runtime by ~30% and disk by ~80%. Counter-argument: BAM files are useful for downstream QC (IGV visualization, duplicate analysis). Decision: skip BAMs for the atlas; re-run selected samples if BAMs are needed later.

**Risk 5 — GTF annotation version mismatch.** The prompt specifies "Ensembl GTF annotations" without a version. If the GTF version doesn't match the genome assembly, gene coordinates will be wrong and counts will be garbage. **Mitigation:** Pin both the FASTA and GTF to the same Ensembl release (e.g., Ensembl 110). Document the exact versions in pipeline metadata. Use `--sjdbGTFfile` during index generation.

### 2.3 Stage 3: DESeq2 Normalization

**What it does:** For each tissue type, collect all `ReadsPerGene.out.tab` files from STAR, build a count matrix, normalize using DESeq2's size factor estimation, and export the normalized matrix as TSV.

**Container image:** Docker image with R 4.3+, Bioconductor, DESeq2.

**R script logic (corrected from existing code):**
```r
library(DESeq2)

# Read all ReadsPerGene.out.tab files for one tissue
count_files <- list.files("/data/counts/", pattern = "ReadsPerGene.out.tab$", full.names = TRUE)

# STAR ReadsPerGene.out.tab has 4 columns:
# col1=geneID, col2=unstranded, col3=sense, col4=antisense
# Select column based on library strandedness (typically col2 for unstranded or col4 for reverse-stranded)
count_matrix <- do.call(cbind, lapply(count_files, function(f) {
  d <- read.table(f, header = FALSE, skip = 4)  # skip first 4 summary rows
  setNames(d$V2, d$V1)  # unstranded counts
}))

colnames(count_matrix) <- gsub("_ReadsPerGene.out.tab", "", basename(count_files))

# Create DESeq2 dataset (no design formula needed for normalization only)
sample_info <- data.frame(row.names = colnames(count_matrix),
                          condition = rep("baseline", ncol(count_matrix)))
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = sample_info,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts, file = "/output/normalized_counts.tsv",
            sep = "\t", quote = FALSE, col.names = NA)
```

**Resource sizing:**
| Resource | Value | Rationale |
|---|---|---|
| Instance type | r6i.xlarge (4 vCPU, 32 GB RAM) | DESeq2 needs to hold the full count matrix in memory; 200 samples × ~60,000 genes × 8 bytes = ~96 MB — fits easily |
| Timeout | 1 hour | Normalization is fast; most time is downloading count files from S3 |

**Critical observations from existing scripts:**

1. The existing DESeq2 script (`salmon_deseq_tximport_export_atlas.R`) uses **tximport with Salmon** — a completely different quantification approach. STAR's `ReadsPerGene.out.tab` produces gene-level counts directly; tximport is for transcript-level quantification tools (Salmon, kallisto). The plan uses `DESeqDataSetFromMatrix()` instead.

2. The existing script has a **syntax error**: `dds = estimate` and `SizeFactors(dds)` are on separate lines, which would fail in R. This is clearly `estimateSizeFactors(dds)` split across lines.

3. The existing script uses `DESeqDataSetFromTximport` with a `design = ~ condition` for differential expression. For the atlas (normalization only, no differential expression), `design = ~ 1` is appropriate.

**Devil's Advocate:**

**Risk 1 — Strandedness assumption.** STAR's `ReadsPerGene.out.tab` produces three count columns (unstranded, sense, antisense). The correct column depends on the library preparation protocol. Different SRA samples may use different protocols. Using the wrong column gives counts that are ~50% of true values or entirely wrong. **Mitigation:** For each sample, compare the three columns' totals. If col3 and col4 are roughly equal and both ~50% of col2, the library is unstranded (use col2). If one is much higher, the library is stranded. Automate this detection per-sample and flag inconsistencies.

**Risk 2 — DESeq2 normalization assumes comparable library compositions.** If some tissue samples are contaminated (non-human reads, rRNA contamination), their count profiles will be outliers that distort size factors for the entire tissue group. **Mitigation:** Pre-filter samples with <60% uniquely mapped reads (from STAR's `Log.final.out`) before normalization. Also consider using DESeq2's `estimateSizeFactors(type = "poscounts")` for robustness.

**Risk 3 — Is DESeq2 the right normalization for an atlas?** DESeq2's median-of-ratios normalization assumes most genes are not differentially expressed — an assumption that holds for comparing conditions within an experiment but may not hold when pooling samples from dozens of different experiments with different protocols, depths, and batch effects. **Alternative:** TPM (Transcripts Per Million) normalization is simpler and more appropriate for cross-sample comparison in an atlas context. Or use DESeq2 for within-tissue normalization only (which the plan does), where the assumption is more defensible. **Counter-counter-argument:** Even within a tissue, samples come from different labs and experiments; batch effects may be severe. Consider ComBat or surrogate variable analysis (SVA) as a post-normalization correction.

---

## 3. Pipeline Orchestration

### 3.1 Workflow Design with AWS Step Functions

```
Parent State Machine (per tissue type, 20 total):
  ├── Map State: for each SRA accession (up to 400 per tissue)
  │   ├── Stage 1: Submit AWS Batch Job (download + convert)
  │   │   ├── On success → Stage 2
  │   │   ├── On failure → Retry (3x) → Mark as failed
  │   ├── Stage 2: Submit AWS Batch Job (STAR alignment)
  │   │   ├── On success → Record in DynamoDB
  │   │   ├── On failure → Retry (2x) → Mark as failed
  │   └── Quality gate: Check mapping rate from Log.final.out
  │       ├── ≥ 60% uniquely mapped → Pass
  │       └── < 60% uniquely mapped → Discard, log reason
  ├── Wait for all Map iterations to complete
  ├── Check: ≥ 100 passed samples?
  │   ├── Yes → Stage 3: Submit DESeq2 normalization job
  │   └── No → Alert: insufficient samples, expand SRA query
  └── Output: s3://atlas-pipeline/results/${TISSUE}/normalized_counts.tsv
```

### 3.2 State Tracking

Use a **DynamoDB table** (`atlas-sample-status`) with:
- Partition key: `tissue_type`
- Sort key: `sra_accession`
- Attributes: `stage1_status`, `stage2_status`, `mapping_rate`, `stage3_included`, `error_message`, `timestamp`

This enables: (a) resuming the pipeline after failures without re-processing completed samples, (b) dashboarding via CloudWatch or Athena queries, (c) auditing which samples were included/excluded.

### 3.3 Concurrency Management

| Stage | Max concurrent jobs | Rationale |
|---|---|---|
| Stage 1 (download) | 50 | Avoid NCBI rate limiting; EBS volume provisioning limits |
| Stage 2 (alignment) | 100 | Limited by r6i Spot capacity in us-east-1 |
| Stage 3 (normalization) | 20 (one per tissue) | Lightweight; no need to limit |

**Devil's Advocate:**

**Risk — 100 concurrent r6i.4xlarge Spot instances.** This is 1,600 vCPUs and 12,800 GB RAM. AWS may not have this Spot capacity available, especially in a single AZ. **Mitigation:** Request capacity across multiple AZs (with S3 index download instead of EBS snapshots); use allocation strategy `SPOT_CAPACITY_OPTIMIZED` in the Batch Compute Environment; include fallback instance types (r5.4xlarge, r5a.4xlarge, r7i.4xlarge).

---

## 4. Error Handling

### 4.1 Stage 1 Failures

| Error | Detection | Action |
|---|---|---|
| `prefetch` timeout | Exit code non-zero | Retry up to 3 times with exponential backoff |
| Disk full during `fasterq-dump` | Exit code / stderr check | Log, skip sample, flag for manual review |
| Corrupted/truncated FASTQ | Check file size > 0 and line count divisible by 4 | Re-download from scratch |
| Non-human data (metadata false positive) | Detected at Stage 2 (low mapping rate) | Cannot detect here; rely on Stage 2 QC |

### 4.2 Stage 2 Failures

| Error | Detection | Action |
|---|---|---|
| STAR out of memory | Exit code 137 (OOM killed) | Retry on larger instance (r6i.8xlarge) |
| Mapping rate < 60% | Parse `Log.final.out`: `Uniquely mapped reads %` | Exclude from Stage 3; log as low-quality |
| Mapping rate < 20% | Same | Flag as likely non-human or severely contaminated |
| Spot interruption | AWS Batch automatic retry | Batch retries on a new instance (set `attempts: 3`) |
| Index download failure from S3 | S3 cp exit code | Retry; if persistent, check IAM permissions |

### 4.3 Stage 3 Failures

| Error | Detection | Action |
|---|---|---|
| Too few samples (< 100 passing QC) | Pre-check before launching R | Alert operator; expand SRA query for this tissue |
| DESeq2 convergence failure | R error exit code | Investigate; usually indicates extreme outlier samples |
| R out of memory | Exit code 137 | Unlikely at this scale; if triggered, use r6i.2xlarge |

### Devil's Advocate on Error Handling

**Risk 1 — Silent data corruption.** `fasterq-dump` can produce truncated files without a non-zero exit code in some edge cases (disk full during write with buffering). **Mitigation:** Validate FASTQ integrity: check that R1 and R2 have the same number of reads; check that files end with a complete 4-line record.

**Risk 2 — 60% mapping rate threshold is arbitrary.** Some legitimate human samples may map at 55% due to high rRNA content or adapter contamination. Conversely, mouse contamination could still yield 40%+ mapping to human. **Mitigation:** Use multiple QC metrics together: mapping rate + % of reads mapped to too many loci + detected organism from a small subsample alignment.

**Risk 3 — Retry storms.** If SRA is down, all 50 concurrent download jobs fail simultaneously, each retrying 3 times — creating 150 retries that all fail again. **Mitigation:** Implement circuit-breaker logic: if >10 jobs fail within 5 minutes with the same error, pause all download submissions for 15 minutes.

---

## 5. Data Flow and Storage

### 5.1 S3 Bucket Structure

```
s3://atlas-pipeline/
├── reference/
│   ├── star_index/                    # Pre-built STAR genome index (~30 GB)
│   ├── Homo_sapiens.GRCh38.dna.primary_assembly.fa
│   └── Homo_sapiens.GRCh38.110.gtf
├── fastq/{tissue_type}/               # Compressed FASTQs (intermediate)
│   ├── {SRA_ACCESSION}_1.fastq.gz
│   └── {SRA_ACCESSION}_2.fastq.gz
├── counts/{tissue_type}/              # STAR gene counts (kept)
│   └── {SRA_ACCESSION}_ReadsPerGene.out.tab
├── logs/{tissue_type}/                # STAR alignment logs (kept)
│   └── {SRA_ACCESSION}_Log.final.out
├── results/{tissue_type}/             # Final normalized matrices (kept)
│   └── normalized_counts.tsv
└── manifests/                         # Sample lists per tissue
    └── {tissue_type}_accessions.txt
```

### 5.2 Storage Lifecycle and Cleanup

| Data | Size estimate | Retention | Storage class |
|---|---|---|---|
| Compressed FASTQs | ~17 TB (compressed from SRA) → ~50 TB (re-compressed gzipped FASTQ) | Delete after successful Stage 2 | S3 Standard |
| STAR gene count files | ~7,250 files × ~2 MB = ~15 GB | Permanent | S3 Standard-IA |
| STAR log files | ~7,250 files × ~5 KB = ~36 MB | Permanent | S3 Standard-IA |
| Normalized matrices | 20 files × ~50 MB = ~1 GB | Permanent | S3 Standard |
| STAR genome index | ~30 GB | Permanent | S3 Standard |

**Key insight:** The FASTQ files are the storage bottleneck at ~50 TB. These are intermediates — needed only until alignment completes. **Aggressive cleanup is critical**: delete FASTQs from S3 immediately after a successful Stage 2 run, verified by the existence of both `ReadsPerGene.out.tab` and `Log.final.out` in S3.

**Devil's Advocate:**

**Risk 1 — 50 TB of FASTQ storage.** At S3 Standard pricing ($0.023/GB/month), 50 TB costs $1,150/month. If the pipeline takes 2 weeks, that's ~$575 in FASTQ storage alone. **Mitigation:** Don't upload FASTQs to S3 at all. Instead, run Stage 1 and Stage 2 on the **same instance** — download, convert, align, upload counts, delete everything. This eliminates FASTQ S3 storage entirely.

**Risk 2 — Single-instance approach (combining Stage 1 + 2) contradicts the separation of concerns.** True, but the stages are strictly sequential per sample and combining them on one instance eliminates: (a) S3 upload/download of FASTQs (50 TB of data transfer), (b) FASTQ S3 storage costs, (c) orchestration complexity between stages. The combined job needs the r6i.4xlarge instance anyway (for STAR memory). **Revised recommendation:** Combine Stage 1 and Stage 2 into a single AWS Batch job per sample.

**Risk 3 — If the combined job fails at Stage 2, Stage 1 work is lost.** The download must be repeated. For a 30 GB SRA file, that's 20–30 minutes of re-download. **Acceptance:** This is acceptable. The combined job is simpler, cheaper, and the retry cost is bounded.

### 5.3 Revised Architecture (Combined Stage 1+2)

```
Per-sample job (AWS Batch, r6i.4xlarge):
  1. Download STAR index from S3 to /ref/ (~50 sec)
  2. prefetch SRA file to /scratch/sra/
  3. fasterq-dump to /scratch/fastq/
  4. Delete SRA file from /scratch/sra/
  5. STAR alignment with --quantMode GeneCounts --outSAMtype None
  6. Upload ReadsPerGene.out.tab and Log.final.out to S3
  7. All local scratch is deleted when container exits

Per-tissue job (AWS Batch, r6i.xlarge):
  1. Download all ReadsPerGene.out.tab for tissue from S3
  2. Filter samples by mapping rate ≥ 60%
  3. Run DESeq2 normalization
  4. Upload normalized_counts.tsv to S3
```

---

## 6. STAR Genome Index — Build and Distribution

### 6.1 Index Generation (One-Time)

Run on a single r6i.8xlarge (256 GB RAM, 32 vCPU):

```bash
STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir /ref/star_index/ \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.primary_assembly.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --sjdbOverhang 100
```

**Critical note:** The existing `star_index.slurm` does **not** provide `--sjdbGTFfile` or `--sjdbOverhang` during index generation. Without the GTF, STAR cannot perform splice-aware alignment and `--quantMode GeneCounts` will fail. This is a critical bug in the original scripts.

Index generation takes ~1–2 hours. Upload the resulting index directory to S3.

### 6.2 Distribution to Workers

**Chosen approach:** S3 download at job start.

- Index size: ~27 GB (primary assembly)
- r6i.4xlarge network bandwidth: up to 12.5 Gbps
- Download time: ~27 GB / (12.5 Gbps / 8) ≈ 17 seconds theoretical, ~50 seconds practical
- Acceptable overhead given 15–60 minute alignment times

**Implementation:** Use `aws s3 sync` (or `aws s3 cp --recursive`) at the start of each Batch job. The index is immutable, so caching is safe.

**Devil's Advocate:**

**Risk — 7,250 jobs each downloading 27 GB = ~196 TB of S3 GET requests.** S3 GET costs are $0.0004 per 1,000 requests. The index is many files, but total GETs are ~7,250 × ~300 files = ~2.2M requests = $0.88. Data transfer within the same region is free. This is negligible.

**Alternative considered: Amazon EFS.** Mount a shared EFS filesystem with the index. Pros: no per-job download. Cons: EFS costs $0.30/GB/month for 27 GB = $8.10/month (cheap), but EFS throughput in bursting mode may bottleneck if 100 jobs simultaneously read the index. Provisioned throughput EFS is expensive. **Verdict:** S3 download is simpler and sufficient.

---

## 7. Quality Filtering

### 7.1 Pre-Alignment Filtering (Limited)

Before running the pipeline, apply metadata-based filters on SRA:
- Organism: Homo sapiens
- Platform: Illumina
- Library layout: paired
- Library strategy: RNA-Seq
- File size: 200 MB – 30 GB

**Limitation:** Metadata is user-submitted and unreliable. Non-human samples, single-cell data mislabeled as bulk, or non-RNA-seq data may pass these filters.

### 7.2 Post-Alignment Quality Gates

Parse `Log.final.out` for each sample:

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | ≥ 60% | Pass |
| Uniquely mapped reads % | 40–60% | Flag for review; include tentatively |
| Uniquely mapped reads % | < 40% | Exclude |
| % of reads mapped to too many loci | ≤ 10% | Pass |
| Number of input reads | ≥ 1,000,000 | Pass (reject trivially small libraries) |

### 7.3 Post-Normalization QC

After DESeq2 normalization, perform:
- PCA on normalized counts; flag samples >3 SD from cluster center as outliers
- Check size factors: reject samples with size factors <0.1 or >10 (indicating extreme library size differences)
- Correlation analysis: ensure pairwise Spearman correlation >0.7 within tissue

**Devil's Advocate:**

**Risk 1 — Quality filtering reduces sample count below target.** With 400 sampled per tissue and targets of 100–200 passing samples, the plan assumes ~50% pass rate. If pass rate is lower (e.g., for rare tissues like "retina" or "urinary bladder"), some tissues may not reach 100 samples. **Mitigation:** Monitor pass rates early (run 50 samples per tissue first); expand SRA queries for underperforming tissues.

**Risk 2 — Strandedness detection (Section 2.3) is a quality issue too.** If a reverse-stranded library is processed as unstranded, gene counts will be inflated by antisense reads. This is a systematic error that QC metrics won't catch because mapping rates look fine. **Mitigation:** Infer strandedness from the ratio of col3/col4 counts in `ReadsPerGene.out.tab` and use the appropriate column per sample.

---

## 8. Cost Estimation

### 8.1 Compute Costs

**Combined Stage 1+2 (per sample):**
- Instance: r6i.4xlarge Spot (~$0.40/hr, ~60% discount from $1.008/hr on-demand)
- Duration: ~1.5 hours average (download: 20 min, conversion: 15 min, alignment: 30 min, overhead: 25 min)
- Cost per sample: $0.60
- Total for 7,250 samples: **$4,350**

**Stage 3 (per tissue):**
- Instance: r6i.xlarge Spot (~$0.10/hr)
- Duration: ~0.5 hours
- Cost per tissue: $0.05
- Total for 20 tissues: **$1.00**

**STAR index generation (one-time):**
- Instance: r6i.8xlarge on-demand ($2.016/hr)
- Duration: ~2 hours
- Total: **$4.00**

### 8.2 Storage Costs

| Item | Size | Duration | Monthly cost | Total |
|---|---|---|---|---|
| STAR index on S3 | 27 GB | Permanent | $0.62 | $0.62/month |
| Gene count files on S3 | 15 GB | Permanent | $0.19 (IA) | $0.19/month |
| Normalized matrices | 1 GB | Permanent | $0.01 | $0.01/month |
| EBS volumes (scratch, ephemeral) | 500 GB × 100 concurrent | ~2 weeks | gp3: $0.08/GB/mo | ~$300 |

**No FASTQ S3 storage** (combined Stage 1+2 approach).

### 8.3 Other AWS Costs

| Service | Estimate |
|---|---|
| AWS Step Functions | ~14,500 state transitions × $0.025/1000 = $0.36 |
| DynamoDB (on-demand) | ~50,000 writes × $1.25/million = $0.06 |
| S3 PUT/GET requests | ~200,000 requests = $1.00 |
| CloudWatch Logs | ~1 GB = $0.50 |
| Data transfer (intra-region) | $0.00 (free within us-east-1) |

### 8.4 Total Cost Estimate

| Category | Cost |
|---|---|
| Compute (Spot) | $4,355 |
| EBS storage | $300 |
| S3 storage (ongoing) | $1/month |
| Other AWS services | $2 |
| **Total pipeline run** | **~$4,650** |

### Devil's Advocate on Cost

**Risk 1 — Spot price spikes.** The estimate assumes 60% Spot discount. During peak demand, Spot prices can approach on-demand. If all 7,250 samples ran at on-demand rates: 7,250 × $1.008 × 1.5 hours = **$10,962**. **Mitigation:** Set maximum Spot price at 70% of on-demand; accept slower processing during high-demand periods.

**Risk 2 — Retry costs.** If 20% of samples fail and require retries (some multiple times), add ~$1,000 to the compute estimate.

**Risk 3 — The estimate assumes 1.5 hours per sample average.** Large samples (30 GB compressed → ~500 GB FASTQ) could take 3–4 hours. Small samples (200 MB compressed) take 15 minutes. The average is uncertain. **Sensitivity:** If average is 2.5 hours instead of 1.5, total compute cost rises to **$7,250**.

**Risk 4 — EBS volume costs may be underestimated.** 100 concurrent jobs × 500 GB gp3 × 2 weeks ≈ $300. But if the pipeline takes a month (due to Spot interruptions, retries, debugging), EBS costs double. Also, gp3 baseline IOPS (3,000) may be insufficient for `fasterq-dump`'s random I/O patterns; provisioned IOPS adds cost.

**Revised realistic estimate: $5,000–$8,000** including retries, Spot variability, and extended runtime.

---

## 9. Testing Approach

### 9.1 Phase 1: Single-Sample Smoke Test (Day 1)

**Goal:** Verify the entire pipeline end-to-end with one known-good sample.

1. Pick one SRA accession from each of 3 tissue types (e.g., liver, lymphocytes, heart muscle)
2. Run the combined Stage 1+2 job manually (not through Step Functions)
3. Verify outputs:
   - `ReadsPerGene.out.tab` exists and has ~60,000 gene rows
   - `Log.final.out` shows >60% uniquely mapped reads
   - Gene counts are non-zero for known housekeeping genes (GAPDH, ACTB)
4. Run Stage 3 manually with the 3 samples (will produce a degenerate normalization, but tests the R script)

**Estimated cost:** ~$5

### 9.2 Phase 2: Small-Scale Integration Test (Day 2–3)

**Goal:** Test orchestration, error handling, and quality filtering with 10 samples per tissue (200 samples total, 3 tissue types).

1. Deploy Step Functions state machine for 3 tissue types
2. Submit 10 samples per tissue (include 2–3 known-bad accessions to test error handling)
3. Verify:
   - Step Functions handles failures and retries correctly
   - DynamoDB state is accurate
   - Quality filtering excludes low-mapping-rate samples
   - DESeq2 produces a valid normalized matrix
   - S3 data lifecycle (scratch cleanup) works

**Estimated cost:** ~$100

### 9.3 Phase 3: Medium-Scale Stress Test (Day 4–5)

**Goal:** Test at 10% scale (50 samples per tissue, 1,000 total) to identify scaling issues.

1. Run the full pipeline for all 20 tissue types, 50 samples each
2. Monitor:
   - AWS Batch queue depth and scheduling latency
   - Spot instance availability and interruption rate
   - S3 request rates (throttling?)
   - EBS volume provisioning failures
   - End-to-end runtime per sample (identify outliers)
3. Analyze pass rates per tissue to predict if 400 sampled per tissue will yield ≥100 passing

**Estimated cost:** ~$650

### 9.4 Phase 4: Full-Scale Production Run (Day 6–14)

**Goal:** Process all 7,250 samples.

1. Submit all 20 tissue types in parallel
2. Monitor via CloudWatch dashboard
3. Intervene only on circuit-breaker alerts or tissue types falling below sample targets

### Devil's Advocate on Testing

**Risk 1 — Testing doesn't catch the hardest bugs.** Spot interruptions, NCBI outages, and EBS provisioning failures happen stochastically and may not occur during a 200-sample test. **Mitigation:** Explicitly test interruption handling by terminating a Batch instance mid-job during Phase 2.

**Risk 2 — Phase 3 at 1,000 samples is expensive for a test ($650).** Is it necessary? **Counter-argument:** Scaling issues (Batch scheduling delays, Spot capacity, S3 throttling) only manifest at scale. The $650 test could prevent a $5,000 failed production run.

---

## 10. Summary of Critical Bugs in Existing Scripts

The existing SLURM scripts contain several issues that this plan corrects:

| Issue | Script | Impact | Correction |
|---|---|---|---|
| Uses `fastq-dump` instead of `fasterq-dump` | `sra.slurm` | ~10x slower download conversion | Use `fasterq-dump --split-files --threads 4` |
| Requests 80 GB RAM for SRA download | `sra.slurm` | Wasted resources; `fastq-dump` needs <1 GB | Use 8 GB RAM (c5.xlarge) |
| Uses single-cell STAR parameters (`--soloType CB_UMI_Simple`) | `star.slurm` | Incorrect for bulk RNA-seq | Use `--quantMode GeneCounts` |
| Missing `--quantMode GeneCounts` | `star.slurm` | No gene counts produced; defeats purpose | Add `--quantMode GeneCounts` |
| Missing `--sjdbGTFfile` in index generation | `star_index.slurm` | Index lacks splice junction information; alignment quality degraded | Add `--sjdbGTFfile` and `--sjdbOverhang 100` |
| Missing `--readFilesCommand zcat` | `star.slurm` | Cannot read compressed FASTQs | Add `--readFilesCommand zcat` |
| DESeq2 uses tximport/Salmon workflow | `salmon_deseq_tximport_export_atlas.R` | Incompatible with STAR gene counts | Use `DESeqDataSetFromMatrix()` |
| DESeq2 script has syntax error | `salmon_deseq_tximport_export_atlas.R` | `estimateSizeFactors` split across lines | Fix to single line |
| Uses `toplevel.fa` (~168 GB index) | `star_index.slurm` | Requires 180+ GB RAM instances | Use `primary_assembly.fa` (~32 GB index) |

---

## 11. Risks and Mitigations Summary

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| 1 | Spot instance interruptions lose alignment work | High | Medium | Mixed fleet; Batch retries (3 attempts); combined Stage 1+2 minimizes re-work |
| 2 | NCBI SRA outage or rate limiting | Medium | High | Circuit breaker; 50 concurrent download limit; exponential backoff |
| 3 | Insufficient passing samples for rare tissues | Medium | Medium | Sample 400 per tissue; monitor early; expand SRA queries |
| 4 | Strandedness mismatch produces wrong gene counts | High | High | Auto-detect strandedness from ReadsPerGene column ratios |
| 5 | GTF/FASTA version mismatch | Low | Critical | Pin Ensembl release; validate during index build |
| 6 | fasterq-dump disk space exhaustion | Medium | Low | Size EBS to 20× SRA file size; monitor disk usage |
| 7 | Batch effects dominate biological signal | High | Medium | Post-normalization PCA; consider ComBat/SVA correction |
| 8 | Cost overrun from retries and Spot pricing | Medium | Low | Budget $8,000 (2× base estimate); set billing alerts |
| 9 | AWS Batch scheduling delays at scale | Medium | Low | Pre-warm compute environments; test at Phase 3 |
| 10 | Non-human samples pass metadata filters | Medium | Medium | Post-alignment mapping rate filter; unmapped read taxonomy (optional) |

---

## 12. Alternatives Considered but Rejected

### 12.1 Nextflow/nf-core rnaseq on AWS

**Pros:** Battle-tested RNA-seq pipeline; handles STAR, QC, counting; native AWS Batch integration via Nextflow Tower.
**Cons:** The nf-core/rnaseq pipeline does much more than needed (trimming, FastQC, MultiQC, RSEM, etc.); customizing it to skip unnecessary steps is harder than building a focused pipeline. Also introduces Nextflow as a dependency.
**Verdict:** Reasonable alternative if the team has Nextflow experience. Rejected here for simplicity and control.

### 12.2 AWS ParallelCluster (SLURM on AWS)

**Pros:** Closest to the existing SLURM workflow; minimal script changes needed.
**Cons:** Requires managing a cluster head node; less elastic than Batch; SLURM on AWS has more operational overhead.
**Verdict:** Good for teams who want to lift-and-shift their SLURM scripts. Rejected here because AWS Batch is more cloud-native.

### 12.3 AWS Lambda + Step Functions (Serverless)

**Pros:** No instance management; pay-per-invocation.
**Cons:** Lambda has 15-minute timeout and 10 GB memory limit — completely inadequate for STAR (needs 32+ GB RAM and 30+ minutes).
**Verdict:** Not feasible for the alignment step.

### 12.4 Pre-built Atlases (GTEx, ARCHS4)

**Pros:** GTEx already provides normalized expression data for 54 tissues. ARCHS4 uniformly processes most of SRA.
**Cons:** GTEx uses specific donor populations and protocols, not SRA public data. ARCHS4 may not cover the specific tissue granularity or sample selection criteria. Neither provides the customization (specific normalization, sample selection) of building your own atlas.
**Verdict:** Should be evaluated as a baseline comparison, but doesn't replace the need for a custom atlas. **This is the strongest counter-argument to the entire project** — if existing atlases are sufficient, building a custom pipeline is wasted effort.

---

## 13. Implementation Timeline

| Day | Activity |
|---|---|
| 1–2 | Build Docker images (SRA tools + STAR, R + DESeq2); build STAR genome index; configure AWS Batch compute environments |
| 3 | Phase 1 testing: single-sample smoke test |
| 4–5 | Phase 2 testing: 200-sample integration test; deploy Step Functions |
| 6–7 | Phase 3 testing: 1,000-sample stress test; analyze pass rates |
| 8 | Fix issues from Phase 3; optimize timeouts and resource sizes |
| 9–14 | Phase 4: full-scale production run (7,250 samples) |
| 15–16 | Post-processing: review QC metrics, re-run failed samples, generate final matrices |
| 17–18 | Validation: compare atlas expression profiles against GTEx for overlapping tissues |

**Total estimated timeline: 2.5–3 weeks.**
