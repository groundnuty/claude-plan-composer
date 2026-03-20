# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas: Implementation Plan with Critical Review

---

## 1. Architecture Overview

### Proposed Architecture

The pipeline uses **AWS Batch** as the orchestration layer, **Amazon S3** for durable storage, and **Amazon ECR** for container images. Each of the three stages (download/convert, alignment, normalization) runs as a separate AWS Batch job definition, with dependencies enforced through Batch job dependencies.

```
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐
│  Stage 1:       │     │  Stage 2:       │     │  Stage 3:       │
│  Download &     │────▶│  STAR           │────▶│  DESeq2         │
│  Convert (SRA)  │     │  Alignment      │     │  Normalization  │
│  ×7,250 jobs    │     │  ×7,250 jobs    │     │  ×20 jobs       │
│  (per sample)   │     │  (per sample)   │     │  (per tissue)   │
└─────────────────┘     └─────────────────┘     └─────────────────┘
        │                       │                       │
        ▼                       ▼                       ▼
   S3: fastq/              S3: counts/             S3: atlas/
```

**Region**: us-east-1 (co-located with NCBI SRA data on AWS).

### Devil's Advocate: Why This Architecture Could Fail

1. **AWS Batch is not a workflow engine.** It handles job scheduling and dependency tracking but has no built-in concept of "retry only this sample" or "skip samples that already succeeded." You will need a separate tracking layer (DynamoDB table, or a Step Functions state machine) to manage per-sample state across stages. Without this, a partial pipeline failure at 4,000/7,250 samples becomes an operational nightmare to resume.

2. **Alternative: Nextflow/nf-core on AWS Batch.** The nf-core/rnaseq pipeline already solves this problem with resume semantics, container support, and AWS Batch executors. The strongest argument for *not* using it is that nf-core/rnaseq bundles opinionated QC steps and uses Salmon by default, which may diverge from the STAR `--quantMode GeneCounts` approach. But customizing nf-core may still be cheaper than building from scratch. **This is the single most important alternative to evaluate before committing to a custom solution.**

3. **Step Functions alternative.** AWS Step Functions with a Map state could orchestrate per-sample processing with built-in retry, error handling, and state tracking. The 25,000 execution history event limit per execution is a concern at 7,250 samples, but distributed Map mode (launched 2022) handles up to 10,000 child executions per Map state, which fits this workload.

---

## 2. Pipeline Orchestration

### Job Scheduling and Dependencies

**Stage 1 (Download/Convert)** and **Stage 2 (Alignment)** are per-sample. Stage 2 for sample X depends on Stage 1 for sample X completing. **Stage 3 (Normalization)** runs per tissue and depends on all Stage 2 jobs for that tissue completing.

**Recommended approach**: Use **AWS Step Functions** with a **Distributed Map** state that iterates over a manifest of SRA accession IDs (stored in S3 as a JSON or CSV). Each iteration submits Stages 1 and 2 as sequential AWS Batch jobs. A final aggregation step per tissue triggers Stage 3.

The manifest is a JSON file listing each sample:
```json
[
  {"accession": "SRR13696760", "tissue": "liver tissues"},
  {"accession": "SRR13696761", "tissue": "liver tissues"},
  ...
]
```

### Parallelism

- **Stage 1**: Up to 200 concurrent download jobs. SRA/NCBI may throttle connections beyond this. Start with 50 and increase.
- **Stage 2**: Up to 50–100 concurrent alignment jobs (constrained by Spot capacity for high-memory instances).
- **Stage 3**: 20 jobs (one per tissue), lightweight, run after all alignment for that tissue is complete.

### Critical Risk: Dependency Tracking at Scale

AWS Batch job dependencies are specified at submission time using job IDs. If Stage 1 for a sample fails and you want to retry, you must resubmit both Stage 1 and Stage 2 with new dependency links. This is why Step Functions is preferable: it handles retries and tracks state per-item natively.

**Hidden risk**: If you submit all 7,250 Stage 1 jobs at once, AWS Batch will queue them but may take a long time to provision Spot instances. The Batch scheduler can become a bottleneck with >5,000 pending jobs. Consider submitting in batches of 500–1,000 with a pacing mechanism.

---

## 3. Resource Management

### Stage 1: Download and Convert

| Resource | Specification |
|---|---|
| Instance type | `c5.xlarge` (4 vCPU, 8 GB RAM) or `m5.large` (2 vCPU, 8 GB RAM) |
| Storage | 100 GB EBS gp3 per job (SRA file up to 30 GB + FASTQ output ~3–5× SRA size) |
| Time per sample | 10–40 minutes depending on file size |
| Tool | `prefetch` (download) then `fasterq-dump -e 4 --split-files` (convert) |

The original SLURM script uses `fastq-dump --split-files`, but `fasterq-dump` is 5–10× faster due to multi-threaded extraction and should be used instead.

**Critical note on storage**: `fasterq-dump` creates temporary files that can be 2–3× the output FASTQ size. For a 30 GB SRA file, the FASTQ output can be 90–150 GB and temp files another 100+ GB. The 100 GB EBS volume is insufficient for the largest samples. **Use 500 GB gp3 volumes or, better, NVMe instance storage** (`c5d.xlarge` with 100 GB NVMe) plus overflow to EBS for the largest files.

**Devil's advocate**: Why not skip the download and pipe directly? `fasterq-dump` cannot stream from S3; it requires a local file. The `prefetch` + `fasterq-dump` two-step is necessary. However, since SRA data is in us-east-1 S3, the `prefetch` step should complete in seconds to minutes for most files (intra-region transfer at ~5 Gbps).

### Stage 2: STAR Alignment

| Resource | Specification |
|---|---|
| Instance type | `r6i.4xlarge` (16 vCPU, 128 GB RAM) — **minimum viable** |
| Preferred | `r6i.8xlarge` (32 vCPU, 256 GB RAM) for faster alignment |
| Storage | 500 GB NVMe or gp3 (genome index ~30 GB + FASTQ input + BAM output) |
| Time per sample | 15–45 minutes with 8–16 threads (typical 30M–100M read pairs) |

The original SLURM script requests 180 GB RAM and 12 cores. The STAR genome index for GRCh38 toplevel (including all scaffolds) is approximately **30–32 GB in RAM**. During alignment, STAR needs additional memory for sorting and buffering, bringing total usage to **~36–40 GB for the basic pipeline** or up to **~50–60 GB with BAM sorting enabled**.

**Critical decision: `--quantMode GeneCounts` eliminates the need for BAM output.** The prompt specifies using STAR's built-in gene counting. This means we can use `--outSAMtype None` (no BAM output), which dramatically reduces both disk I/O and storage requirements. The original script outputs `BAM SortedByCoordinate`, which is unnecessary if we only need gene counts.

**Revised STAR command** (diverging from the original SLURM scripts, which appear to be set up for single-cell with `--soloCBwhitelist` and `--soloType` parameters — these are NOT appropriate for bulk RNA-seq):

```bash
STAR \
  --runThreadN 8 \
  --genomeDir /mnt/index \
  --readFilesIn sample_1.fastq sample_2.fastq \
  --quantMode GeneCounts \
  --outSAMtype None \
  --outFileNamePrefix STAR_${ACCESSION}_
```

**Devil's advocate on the original scripts**: The existing `star.slurm` uses `--soloCBwhitelist None --soloType CB_UMI_Simple`, which are **single-cell RNA-seq parameters**. For bulk RNA-seq (which is what paired-end SRA samples from tissue types typically are), these parameters are wrong. This is either a copy-paste error in the reference scripts or indicates the pipeline was originally designed for a mix of single-cell and bulk data. **This must be clarified before implementation.** Using single-cell parameters on bulk RNA-seq data will produce incorrect results.

### Stage 3: DESeq2 Normalization

| Resource | Specification |
|---|---|
| Instance type | `r5.xlarge` (4 vCPU, 32 GB RAM) |
| Time per tissue | 5–15 minutes |
| Input | Gene count files from STAR (ReadsPerGene.out.tab), one per sample |

The original R script uses Salmon/tximport, not STAR counts. For STAR `--quantMode GeneCounts` output, the DESeq2 import path is different:

```R
library(DESeq2)

# Read STAR ReadsPerGene.out.tab files (column 2 = unstranded counts)
count_files <- list.files(pattern = "ReadsPerGene.out.tab", full.names = TRUE)
count_matrix <- do.call(cbind, lapply(count_files, function(f) {
  read.table(f, skip = 4, row.names = 1)[, 1]  # column 1 = unstranded
}))

coldata <- data.frame(tissue = rep(tissue_name, ncol(count_matrix)))
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = coldata, design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized <- counts(dds, normalized = TRUE)
write.table(normalized, file = paste0(tissue_name, "_normalized_counts.tsv"), sep = "\t", quote = FALSE)
```

**Devil's advocate**: The original DESeq2 script has a bug — line 37 reads `dds = estimate` followed by `SizeFactors(dds)` on line 38, which would fail. The `estimateSizeFactors` call on line 39 is the correct one. Also, the design formula `~ condition` in the original script assumes stimulus/control conditions, but for an atlas of baseline expression, there's no condition — the design should be `~ 1` (intercept only) for size factor estimation.

---

## 4. STAR Genome Index Distribution

### The Core Challenge

The STAR genome index for GRCh38 toplevel is ~30 GB on disk and must be loaded into RAM before alignment begins. Loading from S3 takes 3–5 minutes; loading from local NVMe takes ~30 seconds. With 7,250 alignment jobs, the index distribution strategy significantly impacts both cost and runtime.

### Option A: Pre-baked AMI with Index on Root Volume (Recommended)

Build a custom AMI with the STAR genome index pre-loaded on the root EBS volume (or a snapshot-based EBS volume). AWS Batch launches instances from this AMI. The index is immediately available on local disk.

**Pros**: No download step per job, fast startup, simple.
**Cons**: AMI management overhead, index updates require new AMI, root volume size increases (need 50+ GB root volume).

### Option B: EBS Snapshot Mounted at Launch

Create an EBS snapshot containing the genome index. Configure the AWS Batch launch template to attach this snapshot as an additional volume on instance startup.

**Pros**: Decouples index from AMI, easy to update.
**Cons**: EBS snapshot restore can be slow for cold reads (data is lazily loaded from S3). First access to index pages may be slow unless you use `fio` to warm the volume or enable EBS fast snapshot restore ($).

### Option C: S3 Download at Job Start

Each job downloads the index from S3 at startup.

**Pros**: Simplest to implement.
**Cons**: 30 GB download × 7,250 jobs = 217 TB of S3 GET traffic. At $0.09/GB for S3 transfer (though intra-region is free for EC2), this is $0 for data transfer but ~$20 in GET request costs. The real cost is **time**: 3–5 minutes per job × 7,250 = 360–600 wasted instance-hours, costing $100–300 at Spot prices.

### Option D: Amazon FSx for Lustre

Create an FSx for Lustre file system backed by S3. Mount it on all Batch compute nodes. The index is cached after first read.

**Pros**: Shared, high-performance, transparent caching.
**Cons**: FSx for Lustre minimum is 1.2 TB ($0.145/GB-month = $174/month), which is overkill for a 30 GB index. Also adds operational complexity and a single point of failure.

### Recommendation

**Option B (EBS snapshot)** with **EBS Fast Snapshot Restore** enabled in the target AZs. This costs $0.75/AZ/hour for the snapshot but ensures instant full-performance access. For a 48-hour pipeline run across 2 AZs, the FSR cost is ~$72. Alternatively, Option C (S3 download) is acceptable if you use `--genomeLoad LoadAndKeep` to share the index in shared memory across multiple STAR jobs on the same instance.

### Critical Risk: `--genomeLoad LoadAndKeep` with Containers

If each alignment job runs in a **separate container** on the same EC2 instance, shared memory (`--genomeLoad LoadAndKeep`) may not work unless containers share the `/dev/shm` namespace. AWS Batch with ECS uses Docker containers that have isolated `/dev/shm` by default (limited to 64 MB). You must configure the Batch job definition with `sharedMemorySize: 40000` (40 GB) and ensure all containers on the same host can access the same shared memory segment. **This is a non-trivial configuration that is easy to get wrong** and can silently fall back to each container loading its own copy, doubling or tripling memory usage and causing OOM kills.

---

## 5. Data Flow and Storage

### Storage Layout (S3)

```
s3://transcriptomics-atlas/
├── manifests/
│   └── samples.json                    # Input manifest
├── reference/
│   ├── star-index/                     # STAR genome index (backup)
│   └── Homo_sapiens.GRCh38.dna.toplevel.fa
├── fastq/
│   └── {accession}/
│       ├── {accession}_1.fastq.gz
│       └── {accession}_2.fastq.gz
├── counts/
│   └── {accession}/
│       └── STAR_{accession}_ReadsPerGene.out.tab
├── logs/
│   └── {accession}/
│       ├── download.log
│       ├── star.log
│       └── star.final.out
├── atlas/
│   └── {tissue}/
│       └── {tissue}_normalized_counts.tsv
└── qc/
    └── {accession}_qc.json
```

### Data Flow Per Sample

1. **Stage 1 container**:
   - `prefetch {accession}` → writes SRA to local NVMe `/tmp/sra/`
   - `fasterq-dump --split-files -e 4 /tmp/sra/{accession}.sra` → writes FASTQ to `/tmp/fastq/`
   - Compress: `pigz -p 4 {accession}_1.fastq {accession}_2.fastq`
   - Upload: `aws s3 cp /tmp/fastq/{accession}_*.fastq.gz s3://transcriptomics-atlas/fastq/{accession}/`
   - Clean up local files

2. **Stage 2 container**:
   - Download FASTQ from S3 (or stream via FIFO — see below)
   - Run STAR with `--quantMode GeneCounts --outSAMtype None`
   - Upload `ReadsPerGene.out.tab` and `Log.final.out` to S3
   - Parse `Log.final.out` for mapping rate; write QC JSON to S3
   - Clean up local files

3. **Stage 3 container**:
   - Download all `ReadsPerGene.out.tab` files for the tissue from S3
   - Run DESeq2 normalization
   - Upload normalized matrix to S3

### Intermediate File Lifecycle

- FASTQ files in S3 are the largest intermediate (~50–100 TB uncompressed, ~17–30 TB gzip compressed). These should use **S3 Intelligent-Tiering** or be deleted after Stage 2 completes for all samples in a tissue.
- Gene count files are tiny (~100 KB each, ~700 MB total). Keep indefinitely.
- BAM files: **not generated** (using `--outSAMtype None`). If BAMs are needed for future QC, this decision must be revisited — BAMs would add ~30–50 TB of storage.

### Devil's Advocate: Compress FASTQs or Not?

Compressing FASTQs with `pigz` before S3 upload saves ~60–70% storage and transfer time. But STAR cannot read `.fastq.gz` by default — you need `--readFilesCommand zcat`. This adds CPU overhead during alignment. The trade-off is:

- **Uncompressed**: Faster STAR alignment, but 3–5× more S3 storage and transfer cost.
- **Compressed**: Slower alignment (adds ~10–15% to runtime), but dramatically cheaper storage.

**Recommendation**: Compress with `pigz`, use `--readFilesCommand zcat` in STAR. The storage savings dominate. Alternatively, avoid storing FASTQs in S3 entirely by chaining Stages 1 and 2 on the same instance.

### Devil's Advocate: Chain Stages 1 and 2?

Running download + alignment on the **same instance** eliminates S3 round-trip for FASTQs:

**Pros**: No FASTQ storage in S3 (saves ~$400–700/month), no download latency for Stage 2, simpler pipeline.
**Cons**: Requires the download instance to be a high-memory STAR-capable instance (`r6i.4xlarge`), which costs ~3× more than a `c5.xlarge`. If the download fails, you waste the expensive instance time. If alignment fails, you must re-download.

**Recommendation**: Chain Stages 1 and 2 for cost efficiency, but save compressed FASTQs to S3 as a backup before running STAR. This way, a STAR failure doesn't require re-download.

---

## 6. Error Handling

### Download Failures

| Failure Mode | Detection | Response |
|---|---|---|
| `prefetch` timeout/network error | Non-zero exit code | Retry up to 3 times with exponential backoff (30s, 120s, 300s) |
| `fasterq-dump` crash (corrupt SRA) | Non-zero exit code | Mark sample as failed, log error, skip |
| Throttling by NCBI | HTTP 429 or slow transfer | Reduce concurrency, retry after delay |
| Disk full during `fasterq-dump` | Exit code + disk check | Increase volume size in job definition, retry |

### Alignment Failures

| Failure Mode | Detection | Response |
|---|---|---|
| STAR OOM kill | Exit code 137 or `dmesg` | Retry on larger instance (`r6i.8xlarge`) |
| Low mapping rate (<30%) | Parse `Log.final.out` → `Uniquely mapped reads %` | Mark as low-quality, exclude from normalization |
| Very low mapping rate (<10%) | Same | Flag as potentially non-human, exclude |
| STAR segfault (rare, corrupt input) | Exit code 139 | Mark as failed, skip |
| Empty FASTQ (0 reads) | Check file size before STAR | Skip alignment, log |

### Normalization Failures

| Failure Mode | Detection | Response |
|---|---|---|
| Too few samples pass QC for a tissue | Count passing samples < 30 | Warn; proceed with available samples or expand SRA query |
| DESeq2 error (singular matrix, etc.) | R non-zero exit | Investigate outlier samples, remove and retry |

### Critical Risk: Silent Failures

The most dangerous failures are **silent** — STAR completes with exit code 0 but produces garbage output because:
- The input was single-end data mislabeled as paired-end → STAR aligns read 1 only, silently ignoring missing read 2
- The reads are from a different organism (mouse contamination) → Low but non-zero mapping rate (15–25%), which might pass a lenient filter
- The SRA metadata says "paired-end" but the file contains interleaved reads → `fasterq-dump --split-files` produces unexpected output

**Mitigation**: Parse `Log.final.out` programmatically for every sample and enforce:
- Uniquely mapped reads % > 50% (stringent) or > 30% (lenient)
- Number of input reads > 5 million
- % of reads mapped to too many loci < 10% (eliminates rRNA-contaminated samples)
- Mismatch rate per base < 2% (eliminates cross-species contamination)

---

## 7. Quality Filtering

### Pre-Alignment Filtering (Metadata-Based)

Before downloading, filter SRA metadata using the NCBI Entrez API or BigQuery (SRA metadata is available on Google BigQuery and NCBI's cloud resources):
- `organism = "Homo sapiens"`
- `platform = "ILLUMINA"`
- `library_layout = "PAIRED"`
- `library_strategy = "RNA-Seq"`
- `library_source = "TRANSCRIPTOMIC"`
- File size between 200 MB and 30 GB

Sample ~400 accessions per tissue to account for ~50% dropout rate.

### Post-Alignment Filtering

After STAR alignment, apply automated QC filters by parsing `Log.final.out`:

```python
qc_pass = (
    uniquely_mapped_pct > 50.0 and
    input_reads > 5_000_000 and
    multi_mapped_pct < 20.0 and
    mismatch_rate < 1.5
)
```

Samples failing QC are excluded from normalization but their logs are retained.

### Target: 100–200 Passing Samples Per Tissue

With 400 candidates per tissue and ~50% pass rate, expect 150–250 passing samples per tissue. If a tissue falls below 100, expand the SRA query with relaxed metadata criteria and process additional samples.

### Devil's Advocate: Is 50% Uniquely Mapped a Good Threshold?

This threshold is commonly used but may be too stringent for some tissues (e.g., immune cells with high immunoglobulin rearrangement, or tissues with high rRNA contamination). Conversely, it may be too lenient for tissues where 70%+ mapping is typical. **Consider tissue-specific thresholds** derived from the distribution of mapping rates within each tissue group, e.g., exclude samples below the 10th percentile for their tissue.

---

## 8. Index Building (One-Time Setup)

### STAR Genome Index Generation

Based on the original `star_index.slurm`:

```bash
STAR --runThreadN 16 \
     --runMode genomeGenerate \
     --genomeDir /mnt/star-index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --sjdbOverhang 100 \
     --limitGenomeGenerateRAM 180000000000
```

**Note**: The original script is **missing the GTF annotation file** (`--sjdbGTFfile`). Without it, STAR cannot perform splice-aware alignment or gene counting. The `--quantMode GeneCounts` option requires the GTF to have been provided at index generation time. **This is a critical omission in the reference scripts.**

| Resource | Specification |
|---|---|
| Instance | `r6i.4xlarge` (128 GB RAM) or `r6i.8xlarge` |
| Time | 1–2 hours |
| Output | ~30 GB genome index directory |

After building, upload the index to S3 and create an EBS snapshot for distribution.

---

## 9. Container Images

### Docker Images (stored in Amazon ECR)

**Image 1: sra-tools**
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget pigz awscli
RUN wget https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/current/sratoolkit.current-ubuntu64.tar.gz \
    && tar xzf sratoolkit.current-ubuntu64.tar.gz \
    && mv sratoolkit.*/bin/* /usr/local/bin/
COPY download_and_convert.sh /opt/
ENTRYPOINT ["/opt/download_and_convert.sh"]
```

**Image 2: star-aligner**
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget awscli python3
RUN wget https://github.com/alexdobin/STAR/releases/download/2.7.11b/STAR_2.7.11b.zip \
    && unzip STAR_2.7.11b.zip && mv STAR-2.7.11b/bin/Linux_x86_64_static/STAR /usr/local/bin/
COPY align_and_count.sh /opt/
COPY parse_star_log.py /opt/
ENTRYPOINT ["/opt/align_and_count.sh"]
```

**Image 3: deseq2-normalize**
```dockerfile
FROM bioconductor/bioconductor_docker:RELEASE_3_18
RUN R -e "BiocManager::install('DESeq2')"
COPY normalize.R /opt/
ENTRYPOINT ["Rscript", "/opt/normalize.R"]
```

### Devil's Advocate: Single Image vs. Multiple Images?

Three images add build/maintenance overhead. A single image with all tools would be simpler but would be ~5 GB+, increasing container pull times on fresh instances. The multi-image approach is correct for AWS Batch where images are pulled from ECR with predictable performance.

---

## 10. Cost Estimation

### Compute Costs

#### Stage 1: Download and Convert
- Instance: `c5.xlarge` Spot (~$0.06/hr)
- Time per sample: ~20 min average
- Total: 7,250 × 0.33 hr × $0.06 = **~$144**

#### Stage 2: STAR Alignment
- Instance: `r6i.4xlarge` Spot (~$0.29/hr)
- Time per sample: ~30 min average (including index load)
- Total: 7,250 × 0.5 hr × $0.29 = **~$1,051**

If chaining Stages 1+2 on the same `r6i.4xlarge`:
- Time per sample: ~50 min
- Total: 7,250 × 0.83 hr × $0.29 = **~$1,745**

#### Stage 3: DESeq2
- Instance: `r5.xlarge` Spot (~$0.06/hr)
- Time per tissue: ~10 min
- Total: 20 × 0.17 hr × $0.06 = **~$0.20** (negligible)

#### Index Generation (one-time)
- `r6i.4xlarge` On-Demand: 2 hr × $1.00 = **~$2**

### Storage Costs

| Item | Size | Duration | Cost |
|---|---|---|---|
| Compressed FASTQs in S3 | ~25 TB | 1 month | ~$575 |
| Gene count files in S3 | ~1 GB | Indefinite | ~$0.02/month |
| Normalized matrices | ~50 MB | Indefinite | Negligible |
| EBS volumes (transient) | 500 GB × ~100 concurrent | Hours | ~$50 |
| STAR index EBS snapshot | 30 GB | 1 month | ~$1.50 |
| EBS Fast Snapshot Restore | 2 AZs × 48 hr | Once | ~$72 |

### Data Transfer Costs
- S3 to EC2 (same region): **Free**
- SRA to EC2 (same region): **Free** (SRA is in us-east-1 S3)

### Total Estimated Cost

| Scenario | Cost |
|---|---|
| Separated stages (Stages 1 and 2 independent) | ~$1,200 + $700 storage = **~$1,900** |
| Chained stages (Stages 1+2 on same instance) | ~$1,750 + $200 storage = **~$1,950** |
| With 30% Spot interruption overhead | **~$2,300–$2,500** |

### Devil's Advocate: Cost Risks

1. **Spot price spikes**: `r6i.4xlarge` Spot prices can fluctuate 2–5×. During genomics conference seasons or re:Invent, bioinformatics Spot capacity in us-east-1 can be tight. Mitigation: diversify across instance families (`r6i`, `r6a`, `r5`, `r7i`, `m6i` — anything with 128+ GB RAM).

2. **Storage costs for FASTQs are recurring**. If the pipeline takes 2 weeks to complete (not unreasonable with debugging), FASTQ storage alone is ~$300. Delete FASTQs aggressively after alignment.

3. **Spot interruptions waste money**. A STAR alignment interrupted at minute 25 of a 30-minute job wastes ~$0.12 per interruption. At a 10% interruption rate, that's 725 re-runs = ~$100 extra. AWS Batch automatic retry handles this, but ensure `maxRetries` is set appropriately (3–5).

4. **The largest hidden cost is engineering time.** Building, testing, and debugging this pipeline will take 2–4 weeks of an engineer's time. At $80–150/hr, that's $6,400–$24,000 — dwarfing the compute cost. **Using Nextflow with an existing nf-core template could cut this by 50–70%.**

---

## 11. Testing Approach

### Phase 1: Single-Sample Smoke Test (Day 1)

Run one sample end-to-end manually on an EC2 instance:
1. Pick a known-good SRA accession (e.g., `SRR13696760` from the original scripts)
2. Run `prefetch` + `fasterq-dump` → verify FASTQ output
3. Run STAR alignment → verify `ReadsPerGene.out.tab` and `Log.final.out`
4. Run DESeq2 on a small set of count files → verify normalized output

**Validate**: Correct gene counts (non-zero for known housekeeping genes like GAPDH, ACTB), mapping rate >50%, output file formats match expectations.

### Phase 2: Container Validation (Day 2–3)

Package each stage into Docker containers and run locally:
- Test with 3 samples per container
- Verify S3 upload/download works
- Verify error handling (test with a known-bad SRA accession, test with truncated FASTQ)

### Phase 3: AWS Batch Integration (Day 4–5)

- Set up Batch compute environments, job queues, and job definitions
- Run 10 samples through the full pipeline via Step Functions or Batch dependencies
- Verify job dependency ordering
- Verify Spot interruption recovery (can simulate by terminating an instance)

### Phase 4: Tissue-Scale Test (Day 6–7)

- Run a complete tissue (e.g., "liver tissues", ~400 samples) through the full pipeline
- Verify DESeq2 normalization produces sensible output
- Measure actual per-sample timing and cost
- Tune concurrency limits based on observed performance

### Phase 5: Full-Scale Run (Day 8+)

- Submit all 7,250 samples
- Monitor via CloudWatch dashboards
- Set up alerts for: failed jobs > 5%, Spot interruption rate > 20%, S3 storage exceeding budget

### Devil's Advocate: What Could Go Wrong in Testing?

1. **The test samples may not be representative.** A hand-picked "known-good" sample will succeed. The failures come from the long tail: SRA files that are 29 GB, samples with 500M reads, samples with adapter contamination. Test with deliberately diverse samples (smallest, largest, oldest, newest).

2. **10 samples won't reveal concurrency issues.** Problems like S3 throttling, NCBI rate limiting, Batch scheduler delays, and Spot capacity exhaustion only appear at scale. The tissue-scale test (400 samples) is the real integration test.

3. **DESeq2 normalization on test data may not surface issues.** With only 10 samples, size factor estimation is unstable. Always test normalization with ≥50 samples.

---

## 12. Monitoring and Observability

### CloudWatch Metrics

- **Custom metrics** (emitted from containers): samples_processed, samples_failed, mapping_rate_distribution
- **Batch metrics**: runnable jobs, pending jobs, running jobs per queue
- **Instance metrics**: CPU utilization, memory utilization, disk I/O

### CloudWatch Dashboard

Create a single dashboard showing:
- Pipeline progress (samples completed vs. total, by tissue)
- Failure rate over time
- Spot interruption events
- Cost accumulation (via Cost Explorer API or custom metric)

### Alerts

| Alert | Threshold | Action |
|---|---|---|
| Job failure rate | > 10% in 1 hour | Investigate, pause submissions |
| No jobs completing | 0 completions in 30 min | Check Batch capacity, Spot availability |
| S3 storage | > 30 TB | Verify FASTQ cleanup is running |
| Monthly cost | > $3,000 | Review and approve continuation |

---

## 13. Security and Compliance

- **SRA data is public** — no HIPAA/PHI concerns for input data.
- **IAM roles**: Use task-specific IAM roles for Batch jobs (principle of least privilege). Stage 1 needs `s3:PutObject` on `fastq/`. Stage 2 needs `s3:GetObject` on `fastq/` and `s3:PutObject` on `counts/`. Stage 3 needs `s3:GetObject` on `counts/` and `s3:PutObject` on `atlas/`.
- **VPC**: Run Batch compute in a private subnet with NAT gateway for SRA downloads. S3 access via VPC endpoint (free, avoids NAT gateway data charges).
- **Encryption**: Enable S3 SSE-S3 (default encryption) on the bucket. EBS volumes use default encryption.

### Devil's Advocate: NAT Gateway Cost

A NAT gateway costs $0.045/hr + $0.045/GB processed. Downloading 17 TB through NAT = **$765**. This is a significant hidden cost. **Use a VPC endpoint for S3 and configure SRA Toolkit to use the S3-based SRA mirror** (`AWS_SRA_DOWNLOAD=s3`). If SRA data must be fetched via HTTPS (not S3), consider running download jobs in a public subnet with auto-assigned public IPs to avoid NAT costs entirely.

---

## 14. Summary of Key Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Original STAR scripts use single-cell parameters for bulk RNA-seq | High | Critical — wrong results | Rewrite STAR command for bulk RNA-seq |
| Missing GTF annotation in index build | High | Critical — no gene counts | Add `--sjdbGTFfile` to index generation |
| Spot interruptions during STAR alignment | Medium | Moderate — wasted compute | AWS Batch retry (3×), instance type diversification |
| NCBI/SRA download throttling at high concurrency | Medium | Moderate — slow pipeline | Start at 50 concurrent, ramp up, use backoff |
| `fasterq-dump` temp files exceed disk space | Medium | High — silent failure | Use 500 GB volumes, monitor disk usage |
| Shared memory for STAR index fails in containers | Medium | High — OOM kills | Test `sharedMemorySize` in job definition thoroughly |
| NAT gateway data charges | High (if overlooked) | Moderate — $700+ waste | VPC endpoint for S3, public subnet for SRA downloads |
| DESeq2 design formula wrong for atlas use case | High | Moderate — wrong normalization | Use `~ 1` design, not `~ condition` |
| 50% mapping rate threshold too aggressive/lenient per tissue | Medium | Low — suboptimal sample selection | Compute per-tissue thresholds adaptively |
| Engineering time exceeds compute cost | High | High — budget overrun | Evaluate Nextflow/nf-core before building custom |

---

## 15. Recommended Implementation Order

1. **Week 1**: Build and test STAR genome index (with GTF!). Validate STAR command for bulk RNA-seq. Single-sample smoke test.
2. **Week 2**: Containerize all three stages. Test on EC2 manually. Set up S3 bucket, IAM roles, VPC.
3. **Week 3**: Configure AWS Batch compute environments, job definitions, and queues. Run 10-sample integration test. Set up Step Functions orchestration.
4. **Week 4**: Run full tissue test (400 samples). Tune parameters. Set up monitoring.
5. **Week 5**: Full-scale run (7,250 samples). Monitor and troubleshoot.
6. **Week 6**: QC review, re-run failed samples, finalize atlas.

---

## 16. Open Questions Requiring Team Decision

1. **Nextflow vs. custom AWS Batch**: Has the team evaluated nf-core/rnaseq? The engineering cost savings may outweigh any flexibility lost.
2. **Bulk vs. single-cell**: The original STAR scripts contain single-cell parameters. Is the atlas intended for bulk RNA-seq only, or a mix? This fundamentally changes the pipeline.
3. **BAM retention**: Are BAM files needed for downstream analysis (e.g., variant calling, splice junction analysis)? If yes, add ~30–50 TB of S3 storage to the budget.
4. **Strandedness**: STAR `ReadsPerGene.out.tab` produces counts for unstranded, sense, and antisense. Which column should DESeq2 use? This depends on the library preparation protocol, which varies across SRA samples. Consider using Salmon (which auto-detects strandedness) as an alternative or complement.
5. **Cross-tissue normalization**: Should tissues be normalized independently (current plan) or jointly? Joint normalization enables cross-tissue comparisons but is methodologically complex.
6. **Reproducibility**: Should the pipeline use pinned tool versions (STAR 2.7.11b, DESeq2 1.42.x) and a locked reference genome version (Ensembl release 110)? Yes — document all versions.
