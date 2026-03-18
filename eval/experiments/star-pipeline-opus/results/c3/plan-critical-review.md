# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Implementation Plan with Critical Review

---

## 1. Architecture Overview

### Proposed Architecture

The pipeline processes ~7,250 SRA files (~17 TB compressed, expanding to ~130 TB FASTQ) through three sequential stages per sample: **Download/Convert → STAR Alignment → DESeq2 Normalization**. The first two stages are embarrassingly parallel per-sample; normalization is a per-tissue batch operation that runs after all samples in a tissue group complete.

**Core AWS services:**

| Service | Role |
|---|---|
| EC2 Spot Instances (r7a.2xlarge) | Worker nodes: download, convert, align |
| S3 | Persistent storage for results (gene counts, logs, normalized matrices) |
| SQS | Job queue distributing SRA accession IDs to workers |
| DynamoDB | Execution metadata, deduplication, status tracking |
| NFS (EFS or EC2-hosted) | Distribution of STAR genome index to workers |
| CloudWatch | Monitoring, alerts, cost tracking |
| Auto Scaling Group | Elastic worker fleet management |
| Terraform / CloudFormation | Infrastructure as code |

Each worker instance pulls an SRA accession ID from SQS, runs the full per-sample pipeline (download → convert → align), uploads results to S3, and records status in DynamoDB. After all samples for a tissue complete, a separate normalization job runs DESeq2.

### Critical Review of Architecture

**Strengths:**
- SQS + DynamoDB deduplication is battle-tested for exactly-once-ish processing at scale.
- Per-sample independence means a failure in one sample cannot cascade.
- Spot instances are viable because individual alignment jobs are short (~8 min mean), limiting blast radius of interruptions.

**Weaknesses and risks:**
- **Single point of failure in NFS.** If the NFS server goes down, all workers stall. EFS is more resilient but slower and more expensive. An EC2-hosted NFS server is cheaper but has no built-in HA. *Mitigation: Use an EFS file system in bursting mode, or pre-bake the STAR index into a custom AMI (see Section 6).*
- **SQS visibility timeout tuning.** If a sample takes longer than the visibility timeout (e.g., a 30 GB file), the message becomes visible again and another worker picks it up, causing duplicate work. *Mitigation: Set visibility timeout to 2 hours (well above the 99th percentile processing time) and extend it programmatically.*
- **No workflow orchestrator.** The plan relies on workers self-coordinating via SQS. There is no centralized DAG (like Step Functions or Nextflow) tracking per-tissue completion. Detecting "all samples for tissue X are done, trigger normalization" requires polling DynamoDB. *Alternative considered: AWS Step Functions with Map state, or Nextflow on AWS Batch. Step Functions adds cost and complexity for 7,250 parallel executions. Nextflow/AWS Batch is a mature alternative (see Section 12).*

---

## 2. Pipeline Orchestration

### Job Scheduling and Dependencies

```
Phase 1: Per-sample (embarrassingly parallel, ~7,250 jobs)
  ┌─────────────┐     ┌──────────────────┐     ┌────────────────┐
  │  prefetch    │────▶│  fasterq-dump    │────▶│  STAR alignment│
  │  (download)  │     │  (SRA → FASTQ)   │     │  (FASTQ → BAM  │
  │              │     │                  │     │   + GeneCounts) │
  └─────────────┘     └──────────────────┘     └────────────────┘
         All three stages run sequentially on the same worker instance.
         Results (ReadsPerGene.out.tab, Log.final.out) uploaded to S3.

Phase 2: Per-tissue (20 batch jobs, runs after Phase 1 samples complete)
  ┌────────────────────────────────────────────┐
  │  DESeq2 normalization                      │
  │  - Collect gene count files from S3        │
  │  - Size factor estimation                  │
  │  - Export normalized count matrix (TSV)    │
  └────────────────────────────────────────────┘
```

**Phase 1 flow:**
1. Populate SQS queue with ~7,250 messages, each containing: `{sra_accession, tissue_type, s3_output_prefix}`.
2. Auto Scaling Group launches worker fleet (target: 50–100 concurrent instances).
3. Each worker polls SQS, processes one sample at a time, uploads results, updates DynamoDB.
4. On completion or failure, the worker deletes the SQS message (success) or lets it return to queue (failure, up to 3 retries before dead-letter queue).

**Phase 2 trigger:**
- A Lambda function periodically queries DynamoDB: "For tissue X, are ≥N samples in COMPLETED state with mapping rate ≥ threshold?"
- When satisfied, it launches an on-demand EC2 instance (or Fargate task) to run DESeq2.

### Critical Review of Orchestration

- **"All on one worker" simplification.** Running download + convert + align on the same instance avoids inter-stage data transfer but means the instance is underutilized during I/O-bound download while paying for 64 GB RAM. This is acceptable because download time (~2–5 min) is small relative to alignment (~8 min) and avoids the complexity of a multi-stage pipeline with intermediate storage.
- **Phase 2 trigger is fragile.** Polling DynamoDB from Lambda is simple but has edge cases: what if 3 samples are stuck in RUNNING state due to spot interruptions? The trigger never fires. *Mitigation: Add a staleness check—if a sample has been RUNNING for > 3 hours, mark it FAILED and re-queue.*
- **No global progress dashboard.** Consider a simple CloudWatch dashboard showing: messages in SQS (remaining work), DynamoDB counts by status, ASG instance count, estimated time to completion.

---

## 3. Resource Management

### Compute Sizing

**STAR alignment is the bottleneck.** It requires the entire genome index loaded in RAM before processing begins.

| Genome index version | Index size | Min RAM |
|---|---|---|
| Ensembl Release 108 (old) | ~85 GiB | ~100 GiB |
| Ensembl Release 111+ (current) | ~29.5 GiB | ~40 GiB |

**Critical decision: Which Ensembl release to use.**
Using Release 111+ reduces the index from 85 GiB to 29.5 GiB, enabling use of 64 GB instances (r7a.2xlarge) instead of 128 GB instances (r6a.4xlarge). This cuts compute costs roughly in half. However, this requires validation that the newer index produces scientifically equivalent results. The newer release uses only primary assembly chromosomes rather than the "toplevel" FASTA (which includes unlocalized scaffolds). This is actually preferable for most RNA-seq analyses, as reads mapping to unlocalized scaffolds rarely contribute meaningful gene counts.

**Recommended instance: r7a.2xlarge**
- 8 vCPUs, 64 GB RAM
- On-demand: ~$0.604/hr (us-east-1)
- Spot: ~$0.18–0.25/hr (60–70% discount, historically stable for r7a family)
- Sufficient RAM for 29.5 GiB index + STAR working memory + BAM sorting
- 8 cores provide good STAR parallelism; beyond 8 threads, STAR shows diminishing returns

**Alternative if using Release 108 index (85 GiB):**
- r6a.4xlarge: 16 vCPUs, 128 GB RAM, spot ~$0.35–0.45/hr
- Nearly doubles cost per instance-hour with marginal throughput gain

### Storage Provisioning

| Storage tier | Purpose | Size estimate | Lifecycle |
|---|---|---|---|
| EBS gp3 (per worker) | Local scratch: SRA download, FASTQ conversion, STAR temp files | 500 GB per worker | Terminated with instance |
| S3 (persistent) | Gene count files, alignment logs, normalized matrices | ~50 GB total | Permanent |
| S3 (temporary) | Intermediate FASTQ files (if cross-stage transfer needed) | N/A (not used in single-worker design) | N/A |
| EFS / NFS | STAR genome index | 30 GB | Persistent during pipeline run |

**Critical review of storage:**
- **500 GB EBS per worker is generous but necessary.** A 30 GB compressed SRA file can expand to ~200 GB FASTQ (paired-end). STAR also produces a temporary BAM. Peak disk usage per sample: ~300 GB worst case.
- **EBS gp3 vs instance store (NVMe).** Instance store (e.g., r5d, r6id families) provides faster I/O and is free. However, `r7a.2xlarge` does not have instance store. The `r6id.2xlarge` (64 GB RAM, 474 GB NVMe) is an alternative. *Trade-off: r6id may have less spot availability. gp3 at 3000 IOPS baseline is sufficient for sequential read/write patterns of RNA-seq.*
- **fasterq-dump temp space.** `fasterq-dump` writes temporary files that can be 2–3x the final FASTQ size. Ensure the `--temp` flag points to the same EBS volume with sufficient space.

### Memory Allocation

| Process | RAM usage |
|---|---|
| STAR index loading | 29.5 GiB (Release 111) |
| STAR alignment working memory | ~5–10 GiB |
| BAM sorting (`--outBAMsortingBinsN`) | ~10–15 GiB |
| fasterq-dump | ~1–2 GiB |
| OS + overhead | ~2 GiB |
| **Total peak** | **~50–55 GiB** |

With 64 GiB on r7a.2xlarge, this leaves ~10 GiB headroom. Tight but viable. **Risk: OOM on BAM sorting for very large samples.** The 2506.12611v1 paper reports ~1% OOM failures during BAM sorting. *Mitigation: Set `--limitBAMsortRAM` to 10 GiB in STAR parameters; use `--outBAMsortingThreadN 4` to limit sorting parallelism.*

---

## 4. Error Handling

### Failure Taxonomy and Responses

| Failure mode | Detection | Response | Frequency (expected) |
|---|---|---|---|
| **Download failure** (network timeout, SRA unavailable) | Non-zero exit code from `prefetch` | Retry up to 3 times with exponential backoff. After 3 failures, move to DLQ, mark FAILED in DynamoDB. | ~1–2% |
| **fasterq-dump failure** (corrupt SRA, disk full) | Non-zero exit code | If disk full: likely a bug in space estimation—log and skip. If corrupt: mark FAILED, no retry. | <1% |
| **STAR alignment failure** (OOM, segfault) | Non-zero exit code or missing output files | If OOM: could retry on a larger instance type (escalation path via separate SQS queue). Usually mark FAILED. | ~1% |
| **Low mapping rate** | Parse `Log.final.out`: `Uniquely mapped reads % < 30%` | Mark as LOW_QUALITY in DynamoDB. Upload results but exclude from normalization. *Do not delete—may be useful for post-hoc analysis.* | ~15–25% |
| **Non-human data** (false positive from SRA metadata) | Mapping rate near 0%, or STAR unmapped rate > 90% | Same as low mapping rate. These are effectively caught by the mapping rate filter. | ~5% |
| **Spot interruption** | 2-minute warning from EC2 metadata service | Graceful shutdown: mark sample as INTERRUPTED in DynamoDB so it returns to queue. Do NOT delete SQS message. | ~2–3% of instance-hours |
| **Stale worker** (hung process, zombie) | CloudWatch alarm: no DynamoDB writes from worker for > 1 hour | ASG health check terminates instance. SQS message becomes visible again after visibility timeout. | Rare |

### Early Stopping Optimization

Rather than running full alignment on samples that will be discarded due to low mapping rate, implement a two-phase alignment:

1. **Phase A:** Align first 10% of reads (using `--readFilesIn` with a subset, or by truncating the FASTQ).
2. **Check mapping rate.** If < 30%, stop immediately and mark LOW_QUALITY.
3. **Phase B:** If mapping rate acceptable, run full alignment.

This reduces total STAR compute time by ~23% (per published benchmarks on this exact dataset). The 30% threshold is conservative—genuinely human RNA-seq samples typically achieve 57–87% mapping rates.

### Critical Review of Error Handling

- **The 30% mapping rate threshold is a judgment call.** Setting it too high discards valid samples with degraded RNA or unusual tissues. Setting it too low wastes compute on junk. *Recommendation: Log the mapping rate for all samples and apply the threshold post-hoc during normalization, rather than during alignment. This costs more compute but preserves optionality. The early stopping optimization can use a lower threshold (e.g., 10%) to catch only clearly non-human data.*
- **Retry storms.** If SRA servers are throttling, all 100 workers retrying simultaneously will make it worse. *Mitigation: Add jitter to retry delays; implement per-queue rate limiting.*
- **No alerting on systematic failures.** If 50% of a tissue's samples are failing, something is wrong with the metadata query, not the pipeline. *Mitigation: CloudWatch alarm if failure rate exceeds 20% within any 1-hour window.*

---

## 5. Data Flow

### Per-Sample Data Flow (Single Worker)

```
                         Worker instance (r7a.2xlarge, 500 GB EBS)
                        ┌──────────────────────────────────────────┐
  SRA Archive           │                                          │
  (us-east-1) ────────▶ │ /scratch/SRRxxxxx.sra  (200MB–30GB)     │
                        │       │                                  │
                        │       ▼  fasterq-dump                    │
                        │ /scratch/SRRxxxxx_1.fastq  }             │
                        │ /scratch/SRRxxxxx_2.fastq  } (2–200GB)   │
                        │       │                                  │
                        │       ▼  STAR                            │
                        │ /scratch/SRRxxxxx/ReadsPerGene.out.tab   │──▶ S3
                        │ /scratch/SRRxxxxx/Log.final.out          │──▶ S3
                        │ /scratch/SRRxxxxx/Aligned.sortedByCoord  │    (discard BAM
                        │                    .out.bam              │     unless needed)
                        │       │                                  │
                        │       ▼  cleanup                         │
                        │  rm -rf /scratch/SRRxxxxx*               │
                        └──────────────────────────────────────────┘

  NFS/EFS ──────────────▶ /mnt/starindex/  (read-only, 29.5 GB)
```

### What Gets Uploaded to S3

```
s3://atlas-results/
├── counts/
│   └── {tissue}/
│       └── {SRA_accession}/
│           ├── ReadsPerGene.out.tab      (~1 MB)
│           └── Log.final.out             (~2 KB)
├── normalized/
│   └── {tissue}/
│       └── normalized_counts.tsv         (~50 MB per tissue)
├── logs/
│   └── {SRA_accession}.json              (download time, align time, mapping rate, status)
└── metadata/
    └── sample_manifest.tsv               (master list of all samples and their status)
```

### Cleanup Strategy

- **SRA files:** Deleted immediately after FASTQ conversion succeeds.
- **FASTQ files:** Deleted immediately after STAR alignment succeeds.
- **BAM files:** NOT uploaded to S3 (they are ~10–50 GB each and not needed for gene counting). Deleted after gene count extraction. If BAM files are needed later, the pipeline can be re-run.
- **Gene count files and logs:** Kept permanently in S3 (~50 GB total for all 7,250 samples).

### Critical Review of Data Flow

- **Not keeping BAM files is a strong assumption.** If downstream analysis requires re-quantification (e.g., with a different GTF), all alignments must be re-run. For 7,250 samples, re-running STAR costs ~$477 and takes ~2 days. Storing all BAMs in S3 would cost ~$5,000–10,000/month (assuming average 10 GB BAM × 7,250 = 72.5 TB). *Recommendation: Do not store BAMs by default. The re-computation cost is far lower than ongoing storage cost.*
- **Data locality advantage.** Running in us-east-1 is critical because the SRA data is hosted there. Cross-region transfer of 17 TB would cost ~$1,500 in data transfer fees alone and be much slower.

---

## 6. STAR Genome Index Distribution

### Options Analyzed

| Strategy | Pros | Cons |
|---|---|---|
| **NFS server (EC2-hosted)** | Simple, fast (~14 min for 50 workers), cheap | Single point of failure; cross-AZ transfer costs ($0.30/worker) |
| **EFS** | Managed, multi-AZ, no SPOF | Higher latency, higher cost (~$0.30/GB/month = $9/month for 30 GB), throttling risk with burst of 50 workers |
| **Custom AMI with baked-in index** | No network transfer at boot, no SPOF, fastest startup | AMI must be rebuilt when index changes; 30 GB AMI is large; long AMI build time |
| **S3 + download at boot** | No persistent infrastructure | 30 GB download per worker at launch; ~2–4 min with good bandwidth; adds to per-sample cost |
| **FSx for Lustre** | High performance, S3-backed | Expensive (~$0.14/GB/month minimum), overkill for read-only 30 GB |

### Recommendation: Custom AMI with baked-in index

**Rationale:** The STAR index changes only when the reference genome or annotations change—essentially never during a pipeline run. Baking it into the AMI eliminates all runtime dependencies on NFS/EFS, removes a single point of failure, and provides the fastest possible startup (index is already on the EBS root volume).

**Implementation:**
1. Launch a build instance, generate the STAR index, copy to `/opt/starindex/`.
2. Create an AMI from this instance.
3. Reference this AMI in the Auto Scaling Group launch template.
4. Workers find the index at `/opt/starindex/` immediately on boot.

**Alternative if AMI approach is impractical** (e.g., need to iterate on index parameters): Use the S3 download approach. At boot, each worker runs `aws s3 cp s3://atlas-index/starindex.tar.gz /scratch/ && tar xzf ...`. With S3's bandwidth in us-east-1, this takes ~2–4 minutes per worker and is fully parallel across all workers.

### Critical Review

- **The NFS approach used in published work (2506.12611v1) worked fine for 50 workers but introduced $0.30/worker in cross-AZ transfer.** For 50 workers, that's only $15—negligible. But the SPOF risk is real. If the NFS server's EBS volume fails, the entire pipeline halts.
- **AMI baking adds operational complexity.** Every time you change the GTF or genome build, you need to rebuild the AMI. For a one-time atlas build this is fine. For an ongoing pipeline, a more dynamic approach (S3 download or EFS) may be preferable.
- **The root EBS volume with a baked-in 30 GB index will be at least 40 GB.** At $0.08/GB/month for gp3, this adds minimal cost and is ephemeral anyway (terminated with the spot instance).

---

## 7. Quality Filtering

### Multi-Layer Filtering Strategy

**Layer 1: Pre-pipeline (metadata filtering)**
- Query SRA metadata via Entrez/BigQuery for: `organism=Homo sapiens`, `platform=Illumina`, `library_strategy=RNA-Seq`, `library_layout=PAIRED`.
- File size filter: 200 MB–30 GB (excludes empty runs and abnormally large files).
- Over-sample: select ~400 accessions per tissue to account for ~50% attrition.

**Layer 2: During alignment (early stopping)**
- After aligning first 10% of reads, check mapping rate.
- If uniquely mapped reads < 10%: abort (likely non-human or severely degraded). Mark `EARLY_STOP_LOW_MAP`.
- If 10–30%: complete alignment but flag as `LOW_QUALITY` for review.

**Layer 3: Post-alignment (per-sample QC)**
- Parse `Log.final.out` for:
  - Uniquely mapped reads % (target: > 50%)
  - % of reads mapped to multiple loci (> 30% suggests contamination or rRNA)
  - Number of input reads (< 1M suggests failed library prep)
  - Mismatch rate per base (> 2% suggests wrong organism or poor quality)
- Samples passing all thresholds: `PASS`. Others: `FLAGGED` with reason.

**Layer 4: Pre-normalization (per-tissue QC)**
- For each tissue, examine the distribution of gene detection rates (genes with ≥ 10 counts).
- Remove outliers (samples with gene detection > 2 SD below tissue mean).
- Ensure ≥ 100 samples per tissue remain after filtering.
- If < 100 samples remain: flag tissue for additional data collection.

### Critical Review of Quality Filtering

- **The 10% early stopping threshold is very aggressive.** A sample with 15% unique mapping might still be usable for some analyses. But at $0.066/sample, running the full alignment is cheap. The real savings come from the clearly non-human samples (0–5% mapping). *Recommendation: Set early stopping threshold at 10% (not 30%) to maximize data retention while catching obvious failures.*
- **Over-sampling by 2x (400 selected, 100–200 target) may not be enough** if a tissue type has poor-quality SRA data. Some tissues (e.g., adipose tissue, placenta) have fewer high-quality public datasets. *Mitigation: Monitor per-tissue pass rates during the run; dynamically add more accessions to the SQS queue if pass rates are below 60%.*
- **The "200 MB–30 GB" file size filter is heuristic.** Files < 200 MB are likely failed runs, but there's no guarantee. Files > 30 GB may be valid deep-sequenced samples. *Trade-off: Including > 30 GB files increases cost and risk of OOM. Excluding them may bias toward shallow-sequenced samples.*

---

## 8. Cost Estimation

### Compute Costs

**Instance: r7a.2xlarge spot @ $0.22/hr average (us-east-1)**

| Parameter | Value |
|---|---|
| Samples to process | 7,250 (including ~25% that fail QC) |
| Average processing time per sample | ~15 min (download: 3 min, convert: 4 min, align: 8 min) |
| Total instance-hours | 7,250 × 0.25 hr = 1,812.5 hr |
| Spot cost | 1,812.5 × $0.22 = **~$399** |
| With early stopping savings (23%) | 1,812.5 × 0.77 × $0.22 = **~$307** |

**DESeq2 normalization (20 tissues):**
- Instance: r6a.xlarge (4 vCPU, 32 GB), on-demand, ~$0.30/hr
- Time per tissue: ~10–30 min
- Total: 20 × 0.5 hr × $0.30 = **~$3**

### Storage Costs

| Item | Size | Duration | Cost |
|---|---|---|---|
| S3 results (gene counts, logs) | ~50 GB | Permanent | $1.15/month |
| EBS scratch volumes (50 workers × 500 GB) | 25 TB peak | ~2 days | ~$7 |
| STAR index (in AMI or EFS) | 30 GB | ~2 days | <$1 |
| **Total storage** | | | **~$9** |

### Data Transfer Costs

| Item | Cost |
|---|---|
| SRA download (within us-east-1, from S3) | $0 (same-region) |
| S3 upload (from EC2, same region) | $0 |
| Cross-AZ NFS traffic (if using NFS) | ~$55 |
| Cross-AZ traffic (with AMI approach) | $0 |

### Total Cost Estimate

| Component | Cost (spot + AMI approach) |
|---|---|
| Compute (alignment) | $307–$399 |
| Compute (normalization) | $3 |
| Storage | $9 |
| Data transfer | $0–$55 |
| DynamoDB | $5 (on-demand capacity) |
| SQS | <$1 |
| CloudWatch | $5 |
| **Total** | **$330–$475** |

### Critical Review of Cost Estimation

- **These numbers align well with published results** ($477 total in the 2506.12611v1 paper for 7,216 files). This cross-validation increases confidence.
- **Hidden costs not included:**
  - Developer time to build, test, and debug the pipeline (likely 40–100 hours, dwarfing infrastructure cost).
  - Failed runs during development and testing ($50–100 in wasted compute).
  - S3 request costs for thousands of PutObject calls (~$0.04 per 1000 PUTs, negligible).
- **Spot price volatility risk.** If spot prices spike during the run (e.g., due to a major ML training job in us-east-1), costs could increase 2–3x. *Mitigation: Set a max spot price of $0.40/hr (still well below on-demand). If spot capacity is unavailable, the ASG simply doesn't launch new instances—the pipeline slows but doesn't fail.*
- **The cost is remarkably low** (~$0.066/sample). This means re-running the entire pipeline is cheap, which reduces the value of complex optimization and checkpoint schemes. *Implication: Favor simplicity over sophistication in the design.*

---

## 9. Testing Approach

### Phase 1: Single-Sample Smoke Test (1 hour, ~$0.50)

**Goal:** Verify the complete pipeline works end-to-end for one sample.

1. Pick one well-characterized SRA accession (e.g., from the ENCODE project) with known mapping rate.
2. Run manually on a single EC2 instance (on-demand, not spot).
3. Verify:
   - `prefetch` downloads successfully.
   - `fasterq-dump` produces valid paired-end FASTQ (check read count, file size).
   - STAR produces `ReadsPerGene.out.tab` with expected gene count distribution.
   - Mapping rate matches expectations (within 5% of published value).
   - All files upload to S3 correctly.
   - DynamoDB record is created with correct metadata.
4. Compare gene counts against a reference (e.g., ENCODE quantification) to validate scientific correctness.

### Phase 2: Small Batch Test (4 hours, ~$10)

**Goal:** Validate parallelism, error handling, and queue mechanics.

1. Load 50 SRA accessions into SQS (mix of known-good and known-bad samples).
2. Launch ASG with 5 workers.
3. Verify:
   - All 50 samples processed (no messages stuck in queue).
   - Known-bad samples correctly marked as FAILED or LOW_QUALITY.
   - DynamoDB contains all 50 records with correct statuses.
   - Spot interruption handling (simulate by terminating an instance mid-job).
   - Worker auto-replacement works.
4. Run DESeq2 normalization on the passing samples.
5. Validate the normalized count matrix has expected dimensions and value ranges.

### Phase 3: Single Tissue Pilot (8 hours, ~$30)

**Goal:** Validate the full pipeline at tissue-level scale.

1. Process all ~400 accessions for one tissue type.
2. Verify:
   - Pass rate within expected range (50–75%).
   - ≥ 100 samples pass QC.
   - Normalization produces a biologically plausible expression matrix (e.g., housekeeping genes like GAPDH, ACTB show consistent expression).
   - Processing time and cost match estimates.
3. Review the distribution of mapping rates, gene detection rates, and other QC metrics.

### Phase 4: Full-Scale Run (2–3 days, ~$400)

1. Load all ~7,250 accessions.
2. Launch ASG with 50–100 workers.
3. Monitor via CloudWatch dashboard.
4. Progressive normalization: run DESeq2 for each tissue as it completes.

### Critical Review of Testing Approach

- **Phase 1 is essential but insufficient.** A single sample that works perfectly says nothing about edge cases (corrupt files, huge files, network timeouts). Phase 2 must include deliberately broken inputs.
- **Phase 3 is where most bugs will surface.** Issues like DynamoDB write throttling, S3 rate limiting (prefix-based partitioning), and SQS message ordering will only appear at scale.
- **Missing: Scientific validation.** The testing plan validates infrastructure but not scientific output. *Recommendation: Compare normalized expression values for a subset of samples against published references (e.g., GTEx, TCGA) to confirm biological plausibility.*
- **Missing: Reproducibility test.** Run the same 10 samples twice and verify identical gene counts. STAR is deterministic for single-threaded execution but may produce slightly different results with multiple threads due to BAM sorting order. Gene counts (from `--quantMode GeneCounts`) should be identical regardless of thread count.

---

## 10. Detailed Worker Script Outline

```bash
#!/bin/bash
# worker.sh — runs on each EC2 instance at boot (via user data)

STAR_INDEX="/opt/starindex"   # Baked into AMI
SCRATCH="/scratch"
S3_BUCKET="s3://atlas-results"
DYNAMO_TABLE="atlas-executions"
QUEUE_URL="https://sqs.us-east-1.amazonaws.com/ACCOUNT/atlas-queue"

while true; do
    # 1. Poll SQS for next job
    MSG=$(aws sqs receive-message --queue-url "$QUEUE_URL" \
          --max-number-of-messages 1 --visibility-timeout 7200 \
          --wait-time-seconds 20)

    if [ -z "$MSG" ]; then
        # No messages — scale-in signal, terminate
        shutdown -h now
    fi

    SRA_ID=$(echo "$MSG" | jq -r '.Messages[0].Body | fromjson | .sra_accession')
    TISSUE=$(echo "$MSG" | jq -r '.Messages[0].Body | fromjson | .tissue_type')
    RECEIPT=$(echo "$MSG" | jq -r '.Messages[0].ReceiptHandle')

    # 2. Check DynamoDB for deduplication
    STATUS=$(aws dynamodb get-item --table-name "$DYNAMO_TABLE" \
             --key "{\"sra_id\": {\"S\": \"$SRA_ID\"}}" \
             --projection-expression "status" | jq -r '.Item.status.S')

    if [ "$STATUS" = "COMPLETED" ]; then
        aws sqs delete-message --queue-url "$QUEUE_URL" --receipt-handle "$RECEIPT"
        continue
    fi

    # 3. Update status to RUNNING
    aws dynamodb put-item --table-name "$DYNAMO_TABLE" \
        --item "{\"sra_id\":{\"S\":\"$SRA_ID\"}, \"status\":{\"S\":\"RUNNING\"}, \"worker\":{\"S\":\"$(hostname)\"}, \"start_time\":{\"N\":\"$(date +%s)\"}}"

    WORKDIR="$SCRATCH/$SRA_ID"
    mkdir -p "$WORKDIR"

    # 4. Download
    prefetch "$SRA_ID" --output-directory "$WORKDIR" --max-size 35G || {
        mark_failed "$SRA_ID" "DOWNLOAD_FAILED"
        continue
    }

    # 5. Convert to FASTQ
    fasterq-dump "$WORKDIR/$SRA_ID/$SRA_ID.sra" \
        --outdir "$WORKDIR" --temp "$WORKDIR/tmp" --threads 6 --split-3 || {
        mark_failed "$SRA_ID" "CONVERT_FAILED"
        continue
    }
    rm -rf "$WORKDIR/$SRA_ID"  # Remove .sra file

    # 6. STAR alignment (with early stopping)
    STAR --runThreadN 6 \
         --genomeDir "$STAR_INDEX" \
         --readFilesIn "$WORKDIR/${SRA_ID}_1.fastq" "$WORKDIR/${SRA_ID}_2.fastq" \
         --outSAMtype BAM SortedByCoordinate \
         --quantMode GeneCounts \
         --outFileNamePrefix "$WORKDIR/star_out/" \
         --limitBAMsortRAM 10000000000 \
         --outBAMsortingBinsN 50 || {
        mark_failed "$SRA_ID" "ALIGNMENT_FAILED"
        continue
    }

    # 7. Parse mapping rate
    MAPPING_RATE=$(grep "Uniquely mapped reads %" "$WORKDIR/star_out/Log.final.out" \
                   | awk '{print $NF}' | tr -d '%')

    # 8. Upload results
    aws s3 cp "$WORKDIR/star_out/ReadsPerGene.out.tab" \
        "$S3_BUCKET/counts/$TISSUE/$SRA_ID/ReadsPerGene.out.tab"
    aws s3 cp "$WORKDIR/star_out/Log.final.out" \
        "$S3_BUCKET/counts/$TISSUE/$SRA_ID/Log.final.out"

    # 9. Update DynamoDB
    QUALITY="PASS"
    if (( $(echo "$MAPPING_RATE < 30" | bc -l) )); then
        QUALITY="LOW_QUALITY"
    fi

    aws dynamodb update-item --table-name "$DYNAMO_TABLE" \
        --key "{\"sra_id\":{\"S\":\"$SRA_ID\"}}" \
        --update-expression "SET #s = :s, mapping_rate = :m, quality = :q, end_time = :t" \
        --expression-attribute-names '{"#s":"status"}' \
        --expression-attribute-values "{\":s\":{\"S\":\"COMPLETED\"}, \":m\":{\"N\":\"$MAPPING_RATE\"}, \":q\":{\"S\":\"$QUALITY\"}, \":t\":{\"N\":\"$(date +%s)\"}}"

    # 10. Delete SQS message and clean up
    aws sqs delete-message --queue-url "$QUEUE_URL" --receipt-handle "$RECEIPT"
    rm -rf "$WORKDIR"
done
```

### Critical Review of Worker Script

- **Single-threaded queue polling is suboptimal.** Each worker processes one sample at a time. For small samples (200 MB, ~5 min total), the worker spends significant time in overhead (SQS polling, DynamoDB writes, S3 uploads). *Mitigation: For a first version, this is fine. Optimization: batch-process small samples or use multiple worker threads per instance.*
- **The `shutdown -h now` on empty queue is dangerous.** If there's a temporary SQS outage or the queue is briefly empty between batches, workers will self-terminate. *Mitigation: Only shutdown after N consecutive empty polls (e.g., 5 polls × 20 sec = 100 sec of no messages).*
- **No STAR genome load sharing.** STAR loads the genome index into RAM for every sample. With `--genomeLoad LoadAndKeep`, STAR uses shared memory to persist the index between runs, avoiding the ~2 min load time for subsequent samples. *Recommendation: Use `--genomeLoad LoadAndKeep` for the first STAR run and `--genomeLoad LoadAndKeep` for subsequent runs. Use `--genomeLoad Remove` before shutdown. This saves ~2 min per sample × 7,250 samples = ~240 hours of index loading time.*
- **Error handling is simplistic.** The `mark_failed` function isn't defined. Need proper error classification and retry logic.

---

## 11. STAR Parameter Recommendations

```bash
STAR \
  --runThreadN 6 \
  --genomeDir /opt/starindex \
  --readFilesIn sample_1.fastq sample_2.fastq \
  --outSAMtype BAM SortedByCoordinate \
  --quantMode GeneCounts \
  --twopassMode Basic \           # Improves novel junction detection
  --outFilterMultimapNmax 20 \    # Default; reads mapping >20 loci discarded
  --alignSJoverhangMin 8 \        # Min overhang for unannotated junctions
  --alignSJDBoverhangMin 1 \      # Min overhang for annotated junctions
  --outFilterMismatchNmax 999 \   # Rely on mismatch rate, not absolute count
  --outFilterMismatchNoverReadLmax 0.04 \  # Max 4% mismatches per read
  --alignIntronMin 20 \
  --alignIntronMax 1000000 \
  --limitBAMsortRAM 10000000000 \ # 10 GB for BAM sorting
  --genomeLoad LoadAndKeep \      # Keep index in shared memory
  --outFileNamePrefix ./star_out/
```

### Critical Review

- **`--twopassMode Basic` doubles alignment time.** It re-runs STAR with discovered junctions. For atlas building (gene-level quantification, not novel isoform discovery), this may not be worth the 2x cost increase. The original ENCODE pipeline uses two-pass, but many atlas projects skip it. *Recommendation: Skip `--twopassMode` for cost efficiency; the impact on gene-level counts is minimal.*
- **`--genomeLoad LoadAndKeep` requires shared memory configuration.** The `/dev/shm` partition must be large enough (~30 GB). On Amazon Linux 2, `/dev/shm` defaults to 50% of RAM (32 GB on a 64 GB instance), which is barely sufficient. Verify with `df -h /dev/shm`.

---

## 12. Alternative Architectures Considered

### Alternative 1: AWS Batch

**Pros:** Managed job scheduling, built-in retry logic, automatic instance provisioning, native spot support, job dependencies.
**Cons:** Higher abstraction means less control over instance lifecycle; job startup latency (~2–3 min for new instances); charges per job submission.

**Verdict:** AWS Batch is a strong alternative that would simplify much of the orchestration code. The custom SQS+ASG approach provides more control but requires more engineering. For a team with AWS Batch experience, this is the better choice.

### Alternative 2: Nextflow + AWS Batch (nf-core/rnaseq)

**Pros:** nf-core/rnaseq is a production-grade, community-maintained RNA-seq pipeline. Handles all tool invocations, error handling, QC reporting. Runs natively on AWS Batch via Nextflow Tower/Seqera Platform.
**Cons:** Less control over cost optimization (no early stopping); may include unnecessary steps (trimming, MultiQC) that add cost; Nextflow Tower licensing for commercial use.

**Verdict:** If the goal is scientific reproducibility and minimal engineering effort, nf-core/rnaseq is the right choice. If the goal is cost optimization at scale (as suggested by the task), a custom pipeline provides ~30% cost savings through early stopping and fine-tuned instance selection.

### Alternative 3: AWS Step Functions + Lambda + Fargate

**Pros:** Fully serverless, no instance management.
**Cons:** Fargate maxes out at 30 GB RAM (increased to 120 GB in 2024 for specific configurations, but availability varies). STAR with Release 111 index (29.5 GB) may barely fit. Lambda has 15-min timeout, unsuitable for alignment. Step Functions cost $0.025 per 1000 state transitions—7,250 samples × 3 steps = $0.54, negligible.

**Verdict:** Fargate is technically feasible with the smaller index but leaves no RAM headroom for BAM sorting. High risk of OOM failures. Not recommended for STAR workloads.

### Critical Review of Alternatives

- **The biggest risk of the custom SQS+ASG approach is engineering time.** Building, debugging, and maintaining custom orchestration code is expensive in human hours. AWS Batch or Nextflow would save weeks of development time at a modest increase in per-sample cost.
- **The custom approach is justified only if:** (a) early stopping optimization is critical (saves ~23% of compute), (b) the team has deep AWS infrastructure expertise, and (c) the pipeline will be re-run multiple times (amortizing development cost).

---

## 13. Infrastructure as Code

### Terraform Resources Required

```
# Core infrastructure
aws_sqs_queue.atlas_queue           # Main job queue
aws_sqs_queue.atlas_dlq             # Dead letter queue
aws_dynamodb_table.atlas_executions # Execution tracking
aws_s3_bucket.atlas_results         # Results storage
aws_efs_file_system.star_index      # (if using EFS approach)

# Compute
aws_launch_template.worker          # Worker instance config
aws_autoscaling_group.workers       # Worker fleet
aws_ami.star_worker                 # Custom AMI with STAR + index

# IAM
aws_iam_role.worker_role            # EC2 role: SQS, S3, DynamoDB access
aws_iam_instance_profile.worker     # Instance profile

# Monitoring
aws_cloudwatch_dashboard.atlas      # Pipeline dashboard
aws_cloudwatch_metric_alarm.*       # Failure rate, queue depth alerts

# Normalization trigger
aws_lambda_function.norm_trigger    # Checks tissue completion
aws_cloudwatch_event_rule.norm_cron # Periodic trigger (every 15 min)
```

---

## 14. Security and Compliance

- **No PHI/PII in this dataset.** All SRA data is publicly available. No HIPAA requirements.
- **IAM principle of least privilege.** Worker role needs: `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `s3:PutObject` (to results bucket only), `dynamodb:PutItem`/`GetItem`/`UpdateItem` (to executions table only).
- **No internet egress needed** (all services accessible via VPC endpoints). This saves on NAT gateway costs and improves security.
- **Encryption:** S3 server-side encryption (SSE-S3) for results. EBS encryption for scratch volumes (negligible performance impact).

---

## 15. Timeline and Milestones

| Week | Milestone |
|---|---|
| 1 | Infrastructure setup (Terraform), AMI build, worker script development |
| 2 | Phase 1 + 2 testing (single sample + 50-sample batch) |
| 3 | Phase 3 testing (single tissue pilot), bug fixes |
| 4 | Full-scale run (all 20 tissues), monitoring, normalization |
| 5 | Post-processing, QC review, documentation |

---

## 16. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Spot capacity unavailable for r7a.2xlarge | Medium | High (pipeline stalls) | Configure ASG with multiple instance types: r7a.2xlarge, r6a.2xlarge, r6i.2xlarge, m7a.2xlarge (all 64+ GB RAM) |
| SRA download throttling at scale | Medium | Medium (slowdown) | Rate-limit downloads to 20 concurrent; use `prefetch` with retries |
| STAR OOM on large samples | Low | Low (per-sample) | `--limitBAMsortRAM`; escalation queue for large samples on bigger instances |
| DynamoDB write throttling | Low | Medium | Use on-demand capacity mode; batch writes |
| SRA metadata false positives (non-human) | High | Low | Early stopping catches these cheaply |
| Scientific validity of results questioned | Medium | High | Compare against GTEx/ENCODE references; document all parameters |
| Cost overrun (2x estimate) | Low | Low ($900 instead of $450 is still cheap) | Max spot price cap; CloudWatch billing alerts |
| Pipeline takes longer than expected | Medium | Medium | Start with 100 workers; scale down if ahead of schedule |

---

## 17. Open Questions Requiring Human Decision

1. **Ensembl release version:** Release 111 (29.5 GB index, cheaper) vs Release 108 (85 GB index, more established)? This decision has 2x cost implications.
2. **Two-pass alignment:** Include `--twopassMode Basic`? Doubles STAR runtime but improves novel junction detection. For gene-level atlas, likely unnecessary.
3. **BAM retention policy:** Discard BAMs after gene counting (saves ~$5,000/month in S3) or keep for potential re-analysis?
4. **Mapping rate threshold:** 30% (aggressive, discards more) vs 50% (standard) vs post-hoc filtering (run everything, decide later)?
5. **Orchestration choice:** Custom SQS+ASG (more control, more engineering) vs AWS Batch (managed, less customizable) vs Nextflow (community pipeline, less optimization)?
6. **Target sample count per tissue:** Is 100 the hard minimum? What if only 80 samples pass QC for a rare tissue?
