# Plan

## AWS-Based RNA-seq Pipeline for the Human Transcriptomics Atlas — Maintainability Assessment

This plan evaluates the proposed pipeline design through the lens of **modularity, reusability, analyzability, and testability**. It identifies architectural boundaries, coupling risks, and decisions whose costs compound over the lifetime of the system. The plan draws on the existing SLURM scripts (`sra/`, `star/`, `DESeq2/`), the three research papers from the project team (Kica et al. 2024, 2025a, 2025b), and the concrete parameters validated in the large-scale experiment (7,216 SRA files, 50 r7a.2xlarge spot instances, ~$477 total cost).

---

## 1. Architecture Overview

### 1.1 Logical Pipeline Stages

| Stage | Tool(s) | Input | Output | Dominant Resource |
|---|---|---|---|---|
| **S1 — Download & Convert** | `prefetch`, `fasterq-dump` | SRA ID | Paired FASTQ files | Network I/O, disk space |
| **S2 — Alignment & Counting** | STAR 2.7.10b (`--quantMode GeneCounts`) | FASTQ pair + genome index | `ReadsPerGene.out.tab`, BAM, `Log.final.out` | RAM (index ~30 GiB), CPU (8 threads), disk throughput |
| **S3 — Normalization** | DESeq2 (R) | Per-tissue gene-count matrices | Normalized TSV per tissue | RAM (modest), single-threaded |

Stages S1 and S2 execute **per-sample** and are embarrassingly parallel. Stage S3 executes **per-tissue** after all samples for that tissue pass quality filtering.

### 1.2 Target Cloud Architecture (Validated by Paper)

```
┌──────────────┐    ┌─────────┐    ┌──────────────────────┐    ┌─────┐
│ NCBI SRA     │───>│   SQS   │───>│  EC2 Spot Workers     │───>│ S3  │
│ (us-east-1)  │    │ Queue(s)│    │  (AutoScaling Group)  │    │     │
└──────────────┘    └─────────┘    └──────────┬───────────┘    └─────┘
                                              │
                                   ┌──────────┴───────────┐
                                   │  NFS (c6in.xlarge)   │
                                   │  STAR index (29.5GiB)│
                                   └──────────────────────┘
                                              │
                                   ┌──────────┴───────────┐
                                   │  DynamoDB + CloudWatch│
                                   │  (metadata & metrics) │
                                   └──────────────────────┘
```

Workers: **r7a.2xlarge** (8 vCPU / 8 physical cores, 64 GiB RAM) with 550 GB GP3 EBS (500 MiB/s, 3000 IOPS). Each worker polls SQS, runs S1+S2 sequentially per sample, uploads results to S3, records metadata to DynamoDB.

---

## 2. Modularity Analysis

### 2.1 Component Boundaries

The pipeline has five distinguishable concerns:

| Component | Responsibility | Current Boundary Clarity |
|---|---|---|
| **Sample Selection** | SRA metadata query, ID list curation | External / manual — not codified |
| **Work Distribution** | Queue population, worker scaling | SQS + ASG — well-separated |
| **Per-sample Processing** | S1 + S2 on a single worker | Single script on worker AMI — **tightly coupled** |
| **Quality Gate** | Early stopping, mapping-rate check | Embedded in processing script — **not isolated** |
| **Aggregation** | Collect counts, run DESeq2 | Separate R script — loosely coupled |

**Key finding:** The per-sample processing script bundles download, conversion, alignment, early-stopping logic, result upload, and metadata recording into one monolithic unit. This is the largest maintainability risk because:

1. Any change to early-stopping thresholds, STAR parameters, or upload logic requires modifying and redeploying the worker AMI or container image.
2. The quality gate (mapping rate check via `Log.progress.out` parsing) is interleaved with alignment execution, making it impossible to test the filtering logic independently.
3. Error handling for download failures vs. alignment failures vs. upload failures follows different recovery strategies but shares a single control flow.

### 2.2 Recommended Module Decomposition

Split the worker script into **four independently testable units** with explicit interfaces:

```
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐
│  download.sh    │────>│  align.sh       │────>│  quality_gate.sh│────>│  upload.sh      │
│                 │     │                 │     │                 │     │                 │
│ Input: SRA_ID   │     │ Input: FASTQ dir│     │ Input: STAR logs│     │ Input: results  │
│ Output: FASTQ/  │     │ Output: counts/ │     │ Output: pass/   │     │ Output: S3 path │
│ Exit code: 0/1  │     │   logs/         │     │   fail verdict  │     │ DynamoDB record │
└─────────────────┘     └─────────────────┘     └─────────────────┘     └─────────────────┘
```

Each module:
- Communicates via the filesystem (well-defined directory structure) and exit codes
- Can be tested in isolation with synthetic inputs
- Can be replaced (e.g., swap STAR for HISAT2) without touching other modules
- Has its own error-handling and retry policy

A thin **orchestrator** script on each worker calls these in sequence, handles retries, and reports status to DynamoDB.

### 2.3 Configuration vs. Code Separation

The existing SLURM scripts hardcode paths, SRA IDs, email addresses, and resource allocations. For the AWS version:

| Configuration item | Where it should live | Anti-pattern to avoid |
|---|---|---|
| STAR parameters (`--quantMode GeneCounts`, `--runThreadN 8`) | Versioned config file in S3 or Parameter Store | Hardcoded in AMI script |
| Early-stopping threshold (30% mapping rate) | Environment variable or config | Magic number in source |
| Instance type, EBS size, ASG capacity | Terraform variables | Console click-ops |
| Tissue-to-SRA-ID mapping | DynamoDB table or S3 manifest | Inline lists in shell scripts |
| STAR / SRA Toolkit versions | Docker image tag (pinned) | `module load` in script |

**Rationale:** The paper's large-scale experiment showed that tuning the mapping-rate threshold from 30% to 80% changes compute savings from ~23% to ~60%. This is a parameter that will be adjusted per-project and must not require code changes.

---

## 3. Reusability Assessment

### 3.1 What Is Reusable Across Projects

| Component | Reusability | Conditions |
|---|---|---|
| SQS + ASG + DynamoDB orchestration pattern | **High** — generic batch-processing scaffold | Must be parameterized (queue name, instance type, scaling rules) |
| NFS-based index distribution | **High** — works for any large read-only dataset | Must support different index sizes (STAR human ~30 GiB; mouse ~25 GiB) |
| Early-stopping monitor | **Medium** — STAR-specific log format | Would need adapter for other aligners (HISAT2, Salmon) |
| Download + convert scripts | **High** — standard SRA Toolkit usage | Already generic |
| DESeq2 normalization | **Medium** — standard R pattern | Current script uses Salmon/tximport path; needs adaptation for STAR GeneCounts input |

### 3.2 Reusability Barriers

1. **DESeq2 script mismatch.** The existing `salmon_deseq_tximport_export_atlas.R` uses `tximport` with Salmon `quant.sf` files. The STAR pipeline produces `ReadsPerGene.out.tab` files. A new R script is needed that reads STAR count matrices directly via `DESeqDataSetFromMatrix()`. This is a concrete implementation gap.

2. **Tissue-specific logic is implicit.** The normalization must be run per-tissue, but nothing in the current scripts encodes which SRA IDs belong to which tissue. This mapping is currently maintained externally. For reusability, it should be a first-class data structure (e.g., a DynamoDB table with `tissue` as partition key and `sra_id` as sort key, plus fields for processing status, mapping rate, and file size).

3. **Infrastructure-as-Code scope.** The paper mentions Terraform but the scripts are not provided. For reuse, the Terraform modules should be parameterized for: region, instance type, number of workers, EBS configuration, and index S3 path. Without this, each new deployment requires manual reconfiguration.

### 3.3 Recommended Reusability Improvements

- **Container image layering:** Base image (OS + general tools) → Bioinformatics image (SRA Toolkit + STAR) → Pipeline image (scripts + config). This allows reusing the base for non-STAR pipelines.
- **Manifest-driven execution:** A single JSON/CSV manifest file defines the entire run: `{sra_id, tissue, expected_size, status}`. The orchestrator reads this manifest. Changing the input dataset means changing one file, not modifying code.
- **Plugin architecture for quality gates:** Define a simple interface (input: log directory; output: pass/fail + reason). STAR early stopping is one implementation. Mapping-rate post-check is another. Both should be selectable via config.

---

## 4. Analyzability Assessment

### 4.1 Observability Architecture

The paper's architecture uses DynamoDB for metadata and CloudWatch for metrics. This is sound but has gaps:

| What needs to be observable | Current approach | Gap |
|---|---|---|
| Per-sample processing status | DynamoDB record | Sufficient — but schema not defined |
| Mapping rate per sample | Extracted from `Log.final.out` | Need automated extraction and storage |
| Tissue-level completion progress | Not addressed | Need a dashboard or query showing samples-passed / samples-attempted per tissue |
| Cost per sample | Not tracked | Need to record instance-hours per sample for cost attribution |
| Early-stopping triggers | Not tracked | Need to log which samples were terminated early and why |
| Spot interruption events | CloudWatch events | Need to correlate interruptions with sample IDs for retry tracking |

### 4.2 Logging Strategy

Each module should produce structured logs (JSON) with consistent fields:

```json
{
  "timestamp": "2026-03-18T22:18:59Z",
  "sra_id": "SRR13696760",
  "stage": "alignment",
  "event": "early_stop_triggered",
  "mapping_rate": 0.12,
  "threshold": 0.30,
  "reads_processed": 5000000,
  "wall_time_seconds": 142,
  "instance_id": "i-0abc123def456"
}
```

**Why this matters for maintainability:** When a tissue produces unexpected results (e.g., low sample count after filtering), the team needs to quickly answer: "How many samples were attempted? How many failed download? How many failed quality? What were the mapping rates?" Without structured, queryable logs, this requires manual log-file inspection across dozens of workers.

### 4.3 DynamoDB Schema Recommendation

```
Table: pipeline_runs
  Partition key: tissue (String)
  Sort key: sra_id (String)
  Attributes:
    - status: QUEUED | DOWNLOADING | ALIGNING | PASSED | FAILED_DOWNLOAD | FAILED_ALIGNMENT | FAILED_QUALITY | INTERRUPTED
    - sra_file_size_gb: Number
    - fastq_size_gb: Number
    - mapping_rate: Number
    - uniquely_mapped_pct: Number
    - star_wall_time_s: Number
    - total_wall_time_s: Number
    - instance_id: String
    - error_message: String (nullable)
    - s3_result_path: String (nullable)
    - timestamp_start: String (ISO 8601)
    - timestamp_end: String (ISO 8601)
```

This enables:
- `Query` by tissue to check completion status
- `Scan` with filter on `status = FAILED_QUALITY` to audit rejected samples
- Cost analysis by joining with CloudWatch instance billing data

---

## 5. Testability Assessment

### 5.1 Testing Pyramid

| Level | What to test | How | Estimated effort |
|---|---|---|---|
| **Unit** | Early-stopping logic (threshold comparison), log parsing, manifest validation | Feed synthetic `Log.progress.out` files; assert pass/fail decisions | Low |
| **Integration** | Single-sample end-to-end (S1→S2→upload) | Run one known-good SRA ID on a single EC2 instance; verify outputs | Medium |
| **System** | Multi-sample, multi-tissue run with queue-based orchestration | Process 5 samples per tissue (100 total) on 5 workers | Medium-High |
| **Regression** | Output reproducibility after config/code changes | Compare gene count matrices against golden reference | Medium |
| **Stress** | Spot interruption handling, queue draining, large-file edge cases | Intentionally terminate instances mid-alignment; inject 29 GB SRA file | High |

### 5.2 Test Data Strategy

- **Minimal test set:** 2-3 small SRA files (< 500 MB) with known mapping rates (one good, one poor). These should be documented and version-controlled.
- **Per-tissue validation set:** 5 samples per tissue (100 total) — enough to exercise the DESeq2 normalization step and verify per-tissue output.
- **Edge cases:** One very large file (~29 GB, near the upper limit), one file known to produce < 30% mapping rate, one file that causes `fasterq-dump` to fail (e.g., corrupted SRA).

### 5.3 Testability Barriers in Current Design

1. **AMI-coupled deployment.** If the processing logic is baked into an AMI, every test cycle requires building a new AMI (~10 minutes). **Recommendation:** Use a container image instead. Docker builds are faster (~1 minute), and containers can be tested locally without AWS infrastructure.

2. **No local execution path.** The current architecture requires SQS, DynamoDB, and S3 to function. **Recommendation:** Design the worker script to optionally read SRA IDs from a local file and write results to a local directory. This enables laptop-scale testing without AWS costs.

3. **DESeq2 normalization requires all samples.** You cannot meaningfully test normalization until all (or most) samples for a tissue are processed. **Recommendation:** Create a synthetic count matrix (known gene counts for 5 samples) and a golden-reference normalized output. Use this for regression testing of the R script.

4. **Early stopping depends on STAR runtime behavior.** The `Log.progress.out` file is written incrementally during alignment. Testing the monitor requires either running STAR (slow) or mocking the file. **Recommendation:** Record actual `Log.progress.out` files from past runs and use them as test fixtures.

---

## 6. Pipeline Orchestration and Dependencies

### 6.1 Job Scheduling

**Recommended: SQS-driven pull model** (validated by the paper)

- Populate SQS queue with one message per SRA ID, including metadata: `{sra_id, tissue, expected_size_gb}`
- Workers poll SQS with long-polling (20s), process one sample at a time, delete the message on success
- On failure: message returns to queue after visibility timeout (configurable, e.g., 60 min); after 3 failed attempts, route to Dead Letter Queue (DLQ)
- AutoScaling Group scales based on `ApproximateNumberOfMessagesVisible` metric

**Dependency chain:**
```
S1 (download) → S2 (alignment) → [quality gate] → upload to S3
                                                         ↓
                                              All tissue samples done?
                                                         ↓ yes
                                              S3 (normalization trigger)
```

### 6.2 Double-Queue Architecture (Paper's Future Work)

The paper identifies that a single queue mixes large (>10 GiB) and small (<10 GiB) SRA files, causing suboptimal resource utilization. The recommended improvement:

- **Queue A (standard):** SRA files < 10 GiB (~97% of files). Workers with 300 GB EBS.
- **Queue B (large):** SRA files >= 10 GiB (~3% of files). Workers with 550 GB EBS, potentially on-demand instances (large files are more affected by spot interruptions).

**Maintainability implication:** This doubles the infrastructure configuration but significantly reduces wasted storage costs. Implement this as a Terraform module parameter (`queue_variant = "standard" | "large"`) rather than duplicating infrastructure code.

### 6.3 Normalization Trigger

S3 is the coordination point. After all samples for a tissue pass quality filtering:

1. A Lambda function (or manual trigger) queries DynamoDB for all `PASSED` samples of a tissue
2. Collects `ReadsPerGene.out.tab` files from S3
3. Launches a lightweight EC2 instance or Fargate task running the DESeq2 R script
4. Uploads normalized TSV to the final S3 output bucket

**Why not include normalization in the worker?** DESeq2 normalization requires all samples for a tissue simultaneously. It cannot run incrementally. This is a fundamentally different execution pattern (batch vs. streaming) and should be a separate component.

---

## 7. Resource Management

### 7.1 Compute Sizing

| Resource | Specification | Rationale |
|---|---|---|
| **Instance type** | r7a.2xlarge (8 vCPU, 64 GiB RAM) | Paper validated: fastest and cheapest for STAR alignment ($0.61/h on-demand, ~$0.24/h spot) |
| **STAR threads** | 8 (matching physical cores) | Paper finding: SMT (hyperthreading) decreases efficiency; 8 physical cores optimal |
| **EBS** | GP3, 550 GiB, 500 MiB/s, 3000 IOPS | Sized for worst-case FASTQ expansion (30 GB SRA × 17x = 510 GiB) |
| **NFS server** | c6in.xlarge | Sufficient bandwidth to distribute 29.5 GiB index to 50 workers in ~14 min |
| **Normalization** | r6a.large or equivalent (16 GiB RAM) | DESeq2 for 200 samples × ~60K genes fits in 8-16 GiB |

### 7.2 Storage Provisioning

| Storage tier | Size | Lifecycle | Cost estimate |
|---|---|---|---|
| **EBS per worker** | 550 GiB GP3 | Exists for worker lifetime; cleaned between samples | $0.08/GB-month → ~$44/month per volume |
| **S3 results bucket** | ~50 GiB (count files + logs) | Permanent | < $2/month |
| **S3 intermediate** | Not needed — results upload directly | — | — |
| **NFS volume (EBS on NFS server)** | 50 GiB | Duration of experiment | Negligible |

### 7.3 STAR Index Distribution

**Approach:** NFS server hosting the precomputed index (validated by paper).

- Single c6in.xlarge instance runs NFS
- Workers mount NFS share on boot, then load index into RAM via STAR's `--genomeLoad LoadAndKeep` or simply via normal `--genomeDir` pointing to NFS mount
- Index loading takes 5-10 minutes per worker
- Cost: ~$0.30 per worker for cross-AZ data transfer

**Alternative (from paper's future work):** Amazon EFS or S3 Express One Zone. EFS eliminates managing the NFS server but costs more per GB. S3 Express avoids cross-AZ charges. Either improves maintainability by removing a self-managed component.

**Maintainability recommendation:** If this pipeline will be run repeatedly (not a one-shot experiment), migrate to EFS. The operational cost of managing the NFS instance (patching, monitoring, restart on failure) exceeds the modest cost premium of EFS.

### 7.4 Disk Space Lifecycle Per Sample

```
1. prefetch:      SRA file downloaded     → +X GiB (0.2-30 GiB)
2. fasterq-dump:  FASTQ files generated   → +7.5X GiB avg (up to 17X)
3. Delete SRA:    SRA file removed         → -X GiB
4. STAR:          BAM + counts generated   → +1-20 GiB (BAM) + tiny (counts)
5. Delete FASTQ:  FASTQ removed            → -7.5X GiB
6. Upload counts: ReadsPerGene.out.tab → S3
7. Delete all:    Local cleanup            → back to baseline
```

Peak disk usage per sample: ~X + 7.5X + 20 = up to ~550 GiB for a 30 GiB SRA file. This confirms the 550 GiB EBS sizing.

**Critical maintainability point:** The cleanup steps (3, 5, 7) must execute even if the pipeline fails at any stage. Use a `trap` handler in bash or equivalent cleanup-on-exit mechanism. Failure to clean up will cause disk-full errors for subsequent samples on the same worker.

---

## 8. Error Handling

### 8.1 Failure Taxonomy

| Failure mode | Frequency (from paper) | Detection | Recovery |
|---|---|---|---|
| **Download failure** (network timeout, SRA unavailable) | Rare | Non-zero exit code from `prefetch` | Retry up to 3 times with exponential backoff; then DLQ |
| **Conversion failure** (`fasterq-dump` crash) | Very rare | Non-zero exit code | Retry once; if persistent, mark as FAILED in DynamoDB |
| **Low mapping rate** | ~5-40% of samples depending on tissue | `Log.progress.out` monitoring (early stopping at 30%) | Terminate STAR, mark as FAILED_QUALITY, record mapping rate |
| **Out of memory** (BAM sorting) | ~1% of samples (from paper) | STAR exit code / OOM killer | Record failure; could retry on larger instance or skip |
| **Spot interruption** | ~138 over 7,216 files (1.9% of instance-hours) | 2-minute warning via instance metadata | Save state to DynamoDB; message returns to SQS for reprocessing |
| **Disk full** | Should not occur with proper cleanup | Disk space check before each sample | Skip sample, alert, investigate cleanup failure |
| **NFS server failure** | Rare but catastrophic | Health check from workers | Restart NFS server; workers wait and retry mount |

### 8.2 Early Stopping Implementation

From the paper: monitor `Log.progress.out` every N seconds. After 10% of reads are processed, if mapping rate < 30%, terminate STAR.

```bash
# Pseudocode for early-stopping monitor
while star_is_running; do
    if reads_processed > total_reads * 0.10; then
        current_rate=$(parse_mapping_rate Log.progress.out)
        if (( $(echo "$current_rate < 0.30" | bc -l) )); then
            kill $STAR_PID
            echo "Early stop: mapping rate $current_rate < 0.30 at $(reads_processed) reads"
            exit 1
        fi
    fi
    sleep 10
done
```

**Maintainability concern:** This monitoring loop runs as a background process alongside STAR. Race conditions are possible (reading `Log.progress.out` while STAR writes it). The paper validates this approach at scale (23% time savings), but the implementation must handle partial line reads gracefully.

### 8.3 Idempotency

Workers must check DynamoDB before processing a sample to see if it's already been completed (e.g., by another worker before a spot interruption was detected). The SQS message should be treated as a hint, not as the source of truth. DynamoDB is the authoritative status store.

---

## 9. Quality Filtering

### 9.1 Multi-Stage Filtering

| Stage | Filter | Threshold | Action |
|---|---|---|---|
| **Pre-queue** (metadata) | File size range | 200 MB - 30 GB | Exclude from manifest |
| **Pre-queue** (metadata) | Organism, platform, layout | Human, Illumina, paired-end | Exclude from manifest |
| **During alignment** | Intermediate mapping rate | < 30% after 10% of reads | Early stop (kill STAR) |
| **Post-alignment** | Final mapping rate | < 30% (from `Log.final.out`) | Mark as FAILED_QUALITY |
| **Pre-normalization** | Uniquely mapped reads | Minimum absolute count (e.g., 1M) | Exclude from DESeq2 input |
| **Pre-normalization** | Sufficient samples per tissue | Minimum 100 passing samples | Alert if below threshold; proceed with available |

### 9.2 Oversampling Strategy

Target: 100-200 good samples per tissue. Queue 400 per tissue to account for ~50% attrition from quality filtering. If a tissue has fewer than 100 passing samples after processing all 400, flag for manual review (possible metadata quality issue for that tissue type).

---

## 10. Data Flow

### 10.1 Complete Data Flow Diagram

```
NCBI SRA (S3, us-east-1)
        │
        │  prefetch (downloads .sra to local EBS)
        ▼
   Local EBS: /data/{sra_id}/{sra_id}.sra
        │
        │  fasterq-dump (converts to FASTQ)
        ▼
   Local EBS: /data/{sra_id}/{sra_id}_1.fastq
              /data/{sra_id}/{sra_id}_2.fastq
        │
        │  [delete .sra file]
        │
        │  STAR --genomeDir /mnt/nfs/star_index
        │       --readFilesIn {sra_id}_1.fastq {sra_id}_2.fastq
        │       --runThreadN 8
        │       --quantMode GeneCounts
        │       --outSAMtype BAM SortedByCoordinate
        │       --outFileNamePrefix /data/{sra_id}/STAR_
        ▼
   Local EBS: /data/{sra_id}/STAR_ReadsPerGene.out.tab    (gene counts)
              /data/{sra_id}/STAR_Log.final.out            (alignment stats)
              /data/{sra_id}/STAR_Aligned.sortedByCoord.out.bam
              /data/{sra_id}/STAR_Log.progress.out         (monitored during alignment)
        │
        │  [quality check: parse Log.final.out]
        │  [delete FASTQ files]
        │  [delete BAM — not needed for atlas, only counts matter]
        │
        │  aws s3 cp (upload counts + logs)
        ▼
   S3: s3://atlas-results/{tissue}/{sra_id}/ReadsPerGene.out.tab
       s3://atlas-results/{tissue}/{sra_id}/Log.final.out
        │
        │  [DynamoDB: update status to PASSED]
        │  [local cleanup: delete /data/{sra_id}/]
        │
        ▼
   (After all tissue samples processed)
        │
        │  DESeq2 normalization (Fargate task or EC2)
        ▼
   S3: s3://atlas-results/{tissue}/normalized_counts.tsv
```

### 10.2 BAM File Decision

The existing STAR script produces `BAM SortedByCoordinate`. For the Transcriptomics Atlas, **only gene counts are needed**. BAM files are large (1-20 GiB each) and storing them for 7,250 samples would cost ~$500+/month on S3.

**Recommendation:** Do NOT upload BAM files. Use `--outSAMtype None` if only counts are needed, or delete BAMs immediately after STAR completes. This reduces disk pressure and eliminates the largest intermediate file. If BAMs are needed for future re-analysis, use `--outSAMtype BAM SortedByCoordinate` but upload to S3 Glacier Instant Retrieval (~$0.004/GB-month).

**Maintainability implication:** This decision should be a configuration parameter (`KEEP_BAM=true|false`), not hardcoded.

---

## 11. Cost Estimation

### 11.1 Compute Costs (Based on Paper's Large-Scale Experiment)

The paper reports $477 total for 7,216 files with all optimizations, broken down as:
- Compute (70%): **~$334**
- Storage (18.5%): **~$88**
- Data transfer (11.5%): **~$55**

At spot pricing (~$0.24/h for r7a.2xlarge, ~60% discount):
- 1,102.5 node-hours × $0.24/h = ~$265 compute
- NFS server: c6in.xlarge at ~$0.22/h × 24h = ~$5
- EBS: 50 volumes × 550 GB × $0.08/GB-month × (24h/720h) = ~$147 (prorated)

### 11.2 Projected Costs for Full Run (7,250 files)

| Item | Estimate |
|---|---|
| EC2 Spot (r7a.2xlarge, 50 instances, ~22h) | $265 |
| EBS GP3 (50 × 550 GiB, ~24h) | $147 |
| NFS server (c6in.xlarge, 24h) | $5 |
| Cross-AZ data transfer (index distribution) | $15 |
| S3 storage (results, permanent) | $1/month |
| DynamoDB (on-demand, ~50K writes + reads) | $1 |
| DESeq2 normalization (1 instance, ~1h) | $1 |
| **Total** | **~$435-500** |

**Cost per sample:** ~$0.066

### 11.3 Cost Optimization Opportunities

1. **Use `--outSAMtype None`:** Eliminates BAM writing, reduces EBS I/O load, potentially allows smaller EBS volumes → saves ~$30-50 on EBS.
2. **Double-queue architecture:** Smaller EBS (300 GiB) for 97% of files → saves ~$40.
3. **EFS instead of NFS:** Eliminates NFS server cost and cross-AZ transfer, but EFS throughput pricing may offset this.
4. **On-demand fallback:** Use on-demand only if spot capacity is unavailable, not as the default. The paper showed only 5 interruptions per 1,000 files.

---

## 12. Testing Approach

### 12.1 Phased Validation

**Phase 0 — Local/Laptop (no AWS cost)**
- Test each script module with synthetic data
- Verify early-stopping logic with recorded `Log.progress.out` files
- Validate DESeq2 R script with synthetic count matrices
- Run shellcheck / linting on all bash scripts

**Phase 1 — Single Instance (minimal AWS cost, ~$2)**
- Launch one r7a.2xlarge instance manually
- Process 3 known-good SRA IDs end-to-end
- Verify: FASTQ files generated, STAR produces counts, logs are correct, cleanup works
- Verify: one known-bad SRA ID triggers early stopping correctly

**Phase 2 — Small Scale with Full Infrastructure (~$20)**
- Deploy full stack via Terraform (SQS, ASG, NFS, DynamoDB, S3)
- Queue 20 samples (1 per tissue for 20 tissues)
- Run with 3 workers
- Verify: queue drains correctly, DynamoDB records are written, S3 results appear
- Test: manually terminate one instance mid-processing; verify sample is reprocessed

**Phase 3 — Medium Scale (~$50)**
- Queue 100 samples (5 per tissue)
- Run with 10 workers
- Run DESeq2 normalization on completed tissues
- Validate normalized output against known baselines

**Phase 4 — Full Scale (~$500)**
- Queue all 7,250 samples
- Run with 50 workers
- Monitor via CloudWatch dashboard
- Post-run audit: per-tissue sample counts, mapping rate distributions, failure analysis

### 12.2 Validation Criteria

| Metric | Acceptable range |
|---|---|
| Samples processed without error | > 95% |
| Samples passing quality filter | 50-80% (depends on tissue) |
| Average mapping rate (passing) | 57-87% (per paper) |
| Wall-clock time (full run, 50 workers) | < 24 hours |
| Total cost | < $600 |
| Normalized count matrices produced | 20 (one per tissue) |

---

## 13. Tightly Coupled Components and Future Change Risks

### 13.1 High-Risk Coupling Points

| Coupling | Components involved | Change scenario | Impact |
|---|---|---|---|
| **STAR version ↔ index format** | Index build, alignment workers | Upgrading STAR version | Must rebuild index AND update all worker images simultaneously |
| **SRA Toolkit ↔ NCBI infrastructure** | Download script, network config | NCBI changes SRA access patterns | Download failures across all workers |
| **Worker script ↔ DynamoDB schema** | Processing script, monitoring queries | Adding a new metric column | Must update script AND all downstream queries |
| **NFS server ↔ all workers** | NFS instance, ASG launch config | NFS server IP change or failure | All workers fail until NFS is restored |
| **Mapping rate threshold ↔ sample count** | Quality gate, DESeq2 input | Changing threshold from 30% to 50% | Must reprocess or re-evaluate all samples |

### 13.2 Decisions That Are Expensive to Change Later

1. **Choice of aligner (STAR vs. alternatives).** Switching from STAR to HISAT2 or Salmon changes: instance type requirements, index format, memory needs, output format, quality metrics, and the DESeq2 input path. This is the most architecturally significant decision and is effectively irreversible once thousands of samples are processed.

2. **Genome reference version (Ensembl release).** The paper showed that switching from release 108 to 111 gave a 12x speedup and 3x index size reduction. However, changing releases means reprocessing ALL samples — results from different releases are not comparable. Pin the release early and document it prominently.

3. **DynamoDB table schema.** Adding fields is easy; changing the key structure (partition key, sort key) requires table recreation. The proposed `{tissue, sra_id}` key supports the primary access patterns but would not support efficient queries by `instance_id` or `timestamp` without a GSI.

4. **Output format and directory structure in S3.** Downstream consumers (DESeq2, potential future tools) depend on the S3 path convention. Establish `s3://bucket/{tissue}/{sra_id}/ReadsPerGene.out.tab` as a contract and don't change it.

### 13.3 Unclear Boundaries

1. **Where does "pipeline" end and "analysis" begin?** The normalized count matrices are the pipeline output, but researchers will want to do differential expression, clustering, and visualization. The pipeline should produce clean, well-documented outputs and NOT embed any analysis logic.

2. **Who decides the mapping-rate threshold?** This is a scientific decision with engineering consequences. It should be documented as a project parameter, not buried in code.

3. **What happens when new tissues are added?** The current design treats tissues as a static list. Adding tissue #21 should only require updating the manifest — no code changes. Verify this is actually true by testing with a new tissue name.

---

## 14. Infrastructure as Code Recommendations

### 14.1 Terraform Module Structure

```
terraform/
├── modules/
│   ├── networking/          # VPC, subnets, security groups
│   ├── queue/               # SQS queues (standard + large + DLQ)
│   ├── compute/             # ASG, launch template, instance profile
│   ├── storage/             # S3 buckets, EBS volume config
│   ├── nfs/                 # NFS server instance (or EFS)
│   ├── database/            # DynamoDB table + GSIs
│   └── monitoring/          # CloudWatch dashboards, alarms
├── environments/
│   ├── dev/                 # Small-scale testing (3 workers)
│   ├── staging/             # Medium-scale (10 workers)
│   └── production/          # Full-scale (50 workers)
└── variables.tf             # Shared variable definitions
```

### 14.2 Key Variables

```hcl
variable "worker_count"       { default = 50 }
variable "instance_type"      { default = "r7a.2xlarge" }
variable "ebs_size_gb"        { default = 550 }
variable "spot_enabled"       { default = true }
variable "star_index_s3_path" { type = string }
variable "mapping_rate_threshold" { default = 0.30 }
variable "early_stopping_enabled" { default = true }
variable "keep_bam_files"     { default = false }
variable "ensembl_release"    { default = "111" }
```

---

## 15. Container Image Strategy

### 15.1 Dockerfile Structure

```dockerfile
# Stage 1: Base
FROM ubuntu:22.04 AS base
RUN apt-get update && apt-get install -y awscli jq bc nfs-common

# Stage 2: Bioinformatics tools
FROM base AS biotools
RUN wget STAR-2.7.10b && install ...
RUN wget sra-toolkit-3.0.x && install ...

# Stage 3: Pipeline scripts
FROM biotools AS pipeline
COPY scripts/ /opt/pipeline/
COPY config/ /opt/pipeline/config/
ENTRYPOINT ["/opt/pipeline/worker.sh"]
```

### 15.2 Version Pinning

| Component | Pin strategy |
|---|---|
| STAR | Exact version in Dockerfile (2.7.10b) |
| SRA Toolkit | Exact version (3.0.x) |
| R + DESeq2 | Separate image with `renv.lock` for reproducibility |
| Ubuntu base | Pinned release (22.04) |
| Ensembl reference | Release number in config (111) |

**Why this matters:** Bioinformatics results must be reproducible. Floating versions could silently change alignment results. Every component version must be recorded with each pipeline run.

---

## Self-Assessment

### 1. Blind Spots

1. **Biological validity of outputs.** This plan focuses on engineering maintainability but does not assess whether the normalized count matrices are biologically meaningful. Batch effects between SRA studies, tissue-specific confounders, and the appropriateness of DESeq2 size-factor normalization (vs. TMM, TPM, or other methods) for cross-study meta-analysis are scientific questions outside this analysis.

2. **Operational runbook and incident response.** The plan identifies failure modes but does not provide a complete operational runbook (who gets paged when NFS goes down at 3 AM, what's the procedure for restarting a stalled run, how to handle partial tissue completion). Day-2 operations are under-specified.

3. **Security and compliance.** The plan does not address IAM roles, VPC security groups, encryption at rest/in transit, or data governance for publicly available but potentially sensitive genomic data. The EC2 instances need tightly scoped IAM roles (S3 write to specific bucket, DynamoDB access to specific table, SQS access to specific queue).

### 2. Low Confidence

- **Cost estimates** are extrapolated from the paper's 2024/2025 experiment. AWS spot pricing fluctuates; r7a.2xlarge availability in us-east-1 may differ. The $500 estimate could vary by ±30%.
- **EFS vs. NFS tradeoff** depends on current EFS throughput pricing and the frequency of pipeline re-runs. For a one-time experiment, NFS is cheaper; for monthly re-runs, EFS may win on operational cost.
- **DESeq2 adaptation.** The existing R script uses tximport/Salmon. The effort to adapt it for STAR `ReadsPerGene.out.tab` input is estimated as small but has not been validated. Edge cases (samples with zero counts for many genes, mismatched gene IDs between STAR and annotation) could complicate this.
- **Double-queue architecture** is recommended by the paper as future work but has not been validated at scale. The routing logic (which queue to use based on file size) adds complexity.

### 3. Suggestions for Other Analytical Perspectives

- **Performance/scalability perspective:** Analyze the NFS bottleneck during the initialization phase (50 workers simultaneously reading 29.5 GiB). Evaluate whether instance store (local NVMe) could eliminate EBS costs for the working directory. Benchmark `--outSAMtype None` vs. `BAM SortedByCoordinate` for end-to-end time savings.
- **Data engineering perspective:** Examine the DESeq2 normalization step in detail — batch effect correction across SRA studies, the choice of normalization method for a heterogeneous meta-analysis, and whether per-tissue normalization is sufficient or cross-tissue normalization is needed.
- **Cost optimization perspective:** Model the cost sensitivity to spot interruption rates, EBS volume sizing (could smaller volumes work for 97% of files?), and whether reserved instances or Savings Plans would be cheaper for repeated monthly runs.
- **Reliability perspective:** Formally analyze the blast radius of each component failure (NFS down = total stop; SQS down = no new work but in-flight jobs continue; DynamoDB down = workers can't record status but can still process). Design circuit breakers and graceful degradation.
