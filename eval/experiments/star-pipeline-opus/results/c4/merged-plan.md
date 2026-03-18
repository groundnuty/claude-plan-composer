# Merged Plan

## Human Gene Expression Atlas: HPC-to-Cloud Migration Plan

This plan details the architecture, cost model, data management strategy, reproducibility approach, and migration sequence for building a human gene expression atlas on AWS, processing ~7,250 RNA-seq samples across 20 tissue types using STAR alignment and DESeq2 normalization.

---

## 1. Infrastructure Design

### 1.1 Compute Architecture

**Worker instances:** EC2 Spot r7a.2xlarge (8 vCPU, 64 GiB RAM) in an Auto Scaling Group of 50 instances. This instance type is empirically validated with detailed resource utilization benchmarks: 58% average CPU utilization, 78% during STAR alignment, and 45–55% RAM usage for 93% of runs.

**Why This Architecture (Not AWS Batch, Step Functions, or ECS Fargate):**

The EC2 Auto Scaling + SQS design was chosen based on empirical evaluation:

- **vs. AWS Batch**: AWS Batch adds scheduling overhead and less control over instance lifecycle. The long-running worker model (process many SRA files per instance) amortizes the 5–10 minute STAR index load time, which AWS Batch's per-job model would repeat for every sample. *However, AWS Batch would natively handle the DESeq2 dependency problem — a tissue's normalization job could depend on all its alignment jobs completing. If DESeq2 orchestration proves difficult with SQS, consider AWS Batch for a future iteration.* [Source: critical-review]
- **vs. ECS Fargate**: Tested by Kica et al. (CCGrid 2025). Fargate processes 1000 SRA files in 207h vs. EC2's 138.6h — 49% slower due to older CPUs. Fargate cost $127 vs. EC2's $96. Fargate also failed 11/1000 alignments due to insufficient memory.
- **vs. Step Functions**: Step Functions would add orchestration cost and complexity without benefit, since per-sample processing is embarrassingly parallel with no inter-sample dependencies until the final DESeq2 normalization.
- **vs. Nextflow/Snakemake**: Bioinformatics workflow managers like Nextflow (with Tower) or Snakemake natively express the pipeline DAG and provide reproducibility and provenance tracking that a custom SQS solution lacks. They add learning curve and operational overhead. For a research pipeline that may need to be rerun with different parameters, this is a real gap worth revisiting after the initial migration succeeds. [Source: critical-review]

**Core AWS services:**
- **SQS** — job queue for SRA IDs to process
- **DynamoDB** — per-sample metadata tracking (status, mapping rate, timestamps, checksums)
- **S3** — results storage (gene counts, normalized matrices, logs)
- **EC2 (c6in.xlarge)** — NFS index server for STAR genome index (see Section 1.3 for alternatives)

**Deployment region:** us-east-1 (co-located with NCBI SRA data for free downloads).

**Availability zone:** Single AZ deployment to eliminate cross-AZ NFS transfer costs (~$15 for 50 workers × 29.5 GiB). This accepts reduced Spot capacity in exchange for lower cost and simpler networking. Configure the ASG with multiple instance types (r7a.2xlarge, r6a.2xlarge, r7i.2xlarge) as a capacity-optimized Spot fleet to mitigate capacity risk within the single AZ.

### 1.2 Storage per Worker

**EBS GP3:** 550 GiB per worker, 500 MiB/s throughput, 3000 IOPS. This handles worst-case 30 GB SRA files with 17× FASTQ expansion ratio.

### 1.3 STAR Index Distribution

**Primary approach:** NFS server on c6in.xlarge serving the Ensembl release 111 toplevel genome index (29.5 GiB) with strict security controls:
- Read-only export
- Restricted to worker subnet CIDR
- root_squash enabled

**Trade-off analysis — NFS vs. alternatives:**

| Approach | Pros | Cons |
|---|---|---|
| **NFS (primary)** | Validated at 50 workers; single copy of index; immediate access after mount | Single point of failure; bottleneck at 100+ workers; requires dedicated server |
| **S3 download to EBS** | Simpler; no SPOF; costs only $0.15 total for 50 workers; ~60s download at 500 MiB/s | Each worker downloads 29.5 GiB; adds boot latency; wastes EBS space per worker |
| **EFS with IAM auth** | Managed; elastic; no capacity planning; IAM-based access control | Higher per-GB cost; slightly higher latency than NFS |
| **AMI-baked index** | Fastest boot; no network dependency | AMI too large; inflexible when index changes |

**Recommendation:** Use NFS for the initial 50-worker deployment. If scaling beyond 100 workers, switch to S3 download to each worker's EBS at boot (the simplest robust alternative at $0.15 total cost) or EFS with IAM authentication. [Source: critical-review for S3 alternative; performance for scalability ceiling]

### 1.4 SQS Configuration

**Visibility timeout:** 4 hours with heartbeat extensions. Workers send periodic heartbeat messages to extend visibility while processing. This prevents duplicate processing for large samples (which can take 2+ hours) while still releasing stuck messages within a reasonable timeframe. [Source: critical-review, maintainability]

*Alternatives considered: 60 minutes (security) and 2 hours (performance) were rejected as insufficient for large samples and risk causing duplicate processing of expensive jobs.*

### 1.5 BAM File Generation

**Trade-off: Generate BAM vs. --outSAMtype None**

The pipeline's goal is gene count matrices, not BAM files. STAR's `--outSAMtype BAM SortedByCoordinate` generates sorted BAM files that are immediately deleted after count extraction. This sorting step causes ~1% of samples to OOM on 64 GiB instances and consumes significant disk I/O.

| Option | Pros | Cons |
|---|---|---|
| **Generate sorted BAM, delete after** | Enables post-hoc QC (mapping visualization); proven workflow | 1% OOM failures; large disk footprint; slower |
| **--outSAMtype None** | Eliminates OOM failures; reduces disk I/O and cost (~$40 savings); faster | No BAM for QC; must verify ReadsPerGene.out.tab is still generated correctly |

**Recommendation:** Validate `--outSAMtype None` during Phase 1 testing (Section 6.1) on 5 samples per tissue. Verify that gene count output is identical. If validated, use `--outSAMtype None` for full-scale execution. This eliminates the 1% OOM failure mode and reduces per-sample processing time and cost. [Source: critical-review]

**Cross-dimension impact:** Accepting `--outSAMtype None` reduces cost (Section 2) by ~$40 and eliminates a data management complexity (Section 3) but removes the option for post-hoc BAM-based QC.

### 1.6 Security Architecture

**Threat model summary:** The pipeline's attack surface includes IAM credential theft, SSRF from workers, SQS message poisoning, NFS tampering, and supply-chain attacks via compromised SRA data or tool binaries.

**Network security:**
- VPC endpoints for S3, DynamoDB, SQS, CloudWatch — all traffic stays off the public internet
- Private subnets with NAT Gateway; no public IPs on workers
- No SSH access; use AWS Systems Manager Session Manager for troubleshooting
- IMDSv2 enforcement on all instances to mitigate SSRF attacks

**IAM — Least-privilege per component:**
- **Workers:** `sqs:ReceiveMessage`, `sqs:DeleteMessage` on the specific queue; `s3:PutObject` on the results prefix; `dynamodb:PutItem`, `dynamodb:GetItem` on the specific table; `cloudwatch:PutMetricData`. Workers must NOT have `s3:GetObject` on the results bucket (write-only) — prevents a compromised worker from exfiltrating other samples' results. [Source: security]
- **NFS server:** No AWS API access needed beyond basic CloudWatch
- **DESeq2 normalizer:** `s3:GetObject` on counts prefix, `s3:PutObject` on normalized prefix, `dynamodb:Query`
- Separate IAM roles for deployer, operator, and consumer personas

**Input validation:** SRA ID validation with regex (`^SRR\d{6,10}$`) and parameterized subprocess calls to prevent command injection via crafted SRA IDs. [Source: security]

### 1.7 Identified Bottlenecks and Scalability

Five bottlenecks ranked by severity [Source: performance]:

1. **CPU underutilization during I/O** (Medium) — CPU sits idle during prefetch/fasterq-dump. Mitigation: pipeline prefetch of next sample during current alignment for ~20% throughput gain.
2. **Long-tail file processing** (Medium) — Large files finishing last leave workers idle. Mitigation: process large files first (sort SQS by estimated size descending).
3. **STAR memory cliff** (Low) — Rare samples exceed 64 GiB during sorting. Mitigation: `--outSAMtype None` or dual-queue with r7a.4xlarge for >10 GB SRA files.
4. **NFS at scale** (Low → Medium at 100+ workers) — NFS server becomes bottleneck. Mitigation: switch to S3 download or EFS.
5. **NCBI throttling** (Unknown) — Throttling behavior at 50 concurrent downloads unknown. Mitigation: measure during Phase 3 testing.

**Scalability ceilings:** 100–150 workers (NFS limit), 100K files (SQS/DynamoDB scale), 50 GB SRA per file (EBS limit).

**Six missing benchmarks** to collect during testing: NCBI throttling at scale, disk peak distribution, DynamoDB write latency, NFS concurrent read throughput, Spot interruption frequency for r7a.2xlarge, and early-stopping trigger rate distribution.

### 1.8 Modularity and Maintainability

**Five modules with well-defined interfaces:**
1. **Metadata & Queuing** — SRA ID lists, SQS queue, DynamoDB schema
2. **Worker Process** — prefetch → fasterq-dump → STAR → upload
3. **Index Server** — NFS/EFS serving STAR genome index
4. **Normalization** — DESeq2 per-tissue normalization
5. **Infrastructure** — Terraform/CloudFormation, AMI, ASG configuration

**Low coupling:** The worker process communicates with other modules only through SQS (input), S3 (output), and DynamoDB (state). Replacing any component (e.g., switching from SQS to a different queue, or from DynamoDB to PostgreSQL) requires changes in only one module.

**Cheap-to-change decisions:** instance type, STAR version, thresholds, tissue list, concurrency level.

**Expensive-to-change decisions:** aligner swap (STAR → HISAT2), EC2 → Fargate migration, off-AWS migration.

**Worker code structure:** Separate AWS SDK calls from pipeline logic into distinct layers (SRADownloader, STARAligner, ResultUploader classes) to enable testability and portability. [Source: maintainability]

**DynamoDB schema:** Define a typed Pydantic/dataclass model as the single source of truth for the DynamoDB schema, enabling schema evolution without runtime surprises. [Source: maintainability]

**Tight coupling note:** The early-stopping monitor is tightly coupled to STAR's `Log.progress.out` format. It must be updated if STAR's log format changes between versions. [Source: maintainability]

---

## 2. Cost Analysis

### 2.1 Cost Estimate Summary

Costs are presented at three confidence levels [Source: critical-review]:

| Scenario | Estimate | Key Assumptions |
|---|---|---|
| **Optimistic** | ~$360 | All Spot at $0.24/h; `--outSAMtype None` validated; no reprocessing |
| **Realistic** | ~$395–405 | 95% Spot at $0.24/h + 5% on-demand fallback; BAM generation; minor reprocessing |
| **Conservative** | ~$550 | 20% on-demand; full reprocessing of 1 tissue |

**Recommendation:** Budget $600 (1.5× the realistic estimate) to account for reprocessing iteration. [Source: critical-review]

### 2.2 Cost Breakdown (Realistic Scenario)

**Compute (dominant cost):**
- 1,102.5 node-hours × $0.24/h (Spot) = ~$265
- 5% on-demand fallback: ~55 node-hours × $0.6086/h = ~$33
- **Subtotal: ~$298**

*Spot price assumption: $0.24/h based on current r7a.2xlarge pricing (~60% discount). The $0.18/h (70% discount) assumption from one variant was considered too aggressive; the $0.27/h assumption from another was slightly conservative. $0.24/h represents a balanced mid-point with current market data.* [Source: security, critical-review]

**NFS server:**
- c6in.xlarge at ~$0.18/h × 26 hours = ~$5
- *7-day budget ($30) from one variant was rejected as the NFS server only needs to run during active processing (~26 hours).* [Source: performance]

**EBS storage (50 workers × 550 GiB × ~1 day):**
- GP3 base: $0.08/GB-month → 550 GiB × $0.08/30 × 1 day = $1.47/worker/day
- GP3 throughput addon (500 MiB/s, 375 MiB/s free): 125 MiB/s extra × $0.04/MiB/s-month / 30 = $0.17/worker/day [Source: performance]
- 50 workers × 1 day: **~$82**

**Data transfer:**
- SRA downloads: **$0** (same region as NCBI in us-east-1)
- Cross-AZ (if needed): ~$15 (50 × 29.5 GiB × $0.01/GB); $0 with single-AZ deployment

**Other services:**
- S3 storage + requests: ~$5
- SQS: ~$1
- DynamoDB: ~$2
- CloudWatch: ~$3
- **Subtotal: ~$11**

**Total realistic estimate: ~$395–405**
**Per-sample cost: ~$0.055**

This aligns with the published $477 total ($0.066/file) from the empirical benchmark, with savings from early stopping optimization and favorable Spot pricing.

### 2.3 EBS Cost Optimization Opportunities

- Reduce EBS from 550 GiB to 300 GiB for a "small file" queue (samples <5 GB SRA), keeping 550 GiB only for large-file workers. [Source: critical-review]
- If `--outSAMtype None` is validated, reduced peak disk usage may allow smaller EBS across the board, saving ~20%. [Source: security]

### 2.4 Spot Instance Interruption Handling

- Configure ASG with multiple instance types (r7a.2xlarge, r6a.2xlarge, r7i.2xlarge) using capacity-optimized allocation strategy
- Workers handle SIGTERM by recording current sample as `INTERRUPTED` in DynamoDB, cleaning up temp files, and allowing the sample to become visible in SQS again after visibility timeout expires
- 2-minute Spot interruption warning is sufficient for cleanup (no checkpoint needed — restart from beginning is acceptable given ~11 min average per sample)

### 2.5 Hidden Costs

**Engineering time:** Building the pipeline infrastructure (Terraform, AMI, monitoring, worker script) requires 2–4 weeks of engineering time. The published implementation can be adapted, but integration and testing are significant effort. [Source: critical-review]

---

## 3. Data Management

### 3.1 Per-Sample Data Flow

Each worker processes samples sequentially:

1. **Receive** SRA ID from SQS
2. **prefetch** — download SRA file to local EBS (~2.5 GB average)
3. **fasterq-dump** — convert to FASTQ pair (~18.75 GB average; requires temp space beyond output size)
4. **(Decision point: SRA deletion — see Section 3.2)**
5. **STAR alignment** — produce gene counts (ReadsPerGene.out.tab, ~1 MB) and optionally sorted BAM (~10 GB)
6. **Delete** FASTQ files immediately after STAR completes
7. **Upload** gene counts and alignment log to S3
8. **Delete** BAM file (if generated) after count upload
9. **Update** DynamoDB with status, mapping rate, checksums, timestamps
10. **Delete** SQS message
11. **Repeat** from step 1

### 3.2 SRA File Retention Trade-off

**Trade-off: Delete SRA after FASTQ conversion vs. keep until STAR completes**

| Option | Pros | Cons |
|---|---|---|
| Delete after FASTQ conversion | Frees ~30 GB disk sooner; more headroom for large samples | If STAR fails, must re-download SRA to retry |
| Keep until STAR completes | Enables retry without re-download (saves 2–5 min per retry) | ~30 GB additional disk usage during alignment |

**Recommendation:** Keep the SRA file until STAR completes successfully. The 30 GB additional disk usage is well within the 550 GiB EBS budget, and re-downloading on STAR failure wastes time and NCBI bandwidth. Delete the SRA file immediately after successful gene count upload. [Source: critical-review]

### 3.3 Aggregate Data Volumes

| Data type | Per sample (avg) | Total (7,250 samples) | Persistent? |
|---|---|---|---|
| SRA file (compressed) | 2.5 GB | 17 TB (not stored locally) | No — streamed from NCBI |
| FASTQ pair | 18.75 GB | 136 TB (peak, on worker disk) | No — deleted after alignment |
| BAM file | ~10 GB | ~72 TB (peak, on worker disk) | No — deleted after count extraction |
| Gene count table | ~1 MB | ~7 GB | **Yes — S3** |
| Alignment log | ~2 KB | ~15 MB | **Yes — S3** |
| Normalized matrix | ~5 MB | ~100 MB (20 tissues) | **Yes — S3** |

Peak local disk per sample: `SRA_size + 2×FASTQ_size + BAM_size`. For a 10 GiB SRA file (97th percentile), peak is roughly 10 + 150 + 80 = 240 GiB. The 550 GiB EBS volume provides margin for worst-case 30 GiB inputs. [Source: maintainability]

### 3.4 Strandedness Handling (Critical)

**STAR's `ReadsPerGene.out.tab` has four columns: unstranded, sense, antisense.** The correct column depends on the library preparation protocol, which varies across SRA samples. Using the wrong column produces meaningless counts. This is a **critical data quality issue**. [Source: critical-review]

**Required mitigation:**
- Auto-detect strandedness per sample by inspecting the ratio of sense/antisense counts in ReadsPerGene.out.tab
- If sense ≈ antisense, use unstranded column; if one dominates (>5× ratio), use that column
- Record detected strandedness in DynamoDB for each sample
- During DESeq2 normalization, only combine samples with consistent strandedness per tissue
- Flag tissues where strandedness is mixed for manual review

### 3.5 Data Integrity

**Multi-layer integrity verification** [Source: security, critical-review]:

1. **STAR exit codes:** Non-zero exit code → mark sample as FAILED in DynamoDB, re-queue for retry
2. **SHA-256 checksums:** Compute SHA-256 of each uploaded gene count file; store in DynamoDB record; verify during normalization download [Source: security]
3. **S3 Object Lock:** Enable compliance mode on the results bucket to prevent modification after upload [Source: security]
4. **S3 versioning:** Enable versioning to recover overwritten objects
5. **Biological plausibility checks:** During normalization, perform outlier detection on count distributions per tissue — anomalous samples may indicate integrity issues [Source: critical-review]
6. **Tissue-specific marker validation:** After full-scale execution, verify tissue-specific marker genes (albumin high in liver, troponin high in heart muscle). If tissue-specific patterns don't emerge, the atlas has a fundamental problem. [Source: critical-review]

### 3.6 S3 Bucket Structure and Lifecycle

```
s3://gene-atlas-results/
  counts/{tissue_type}/{SRR_ID}/ReadsPerGene.out.tab
  normalized/{tissue_type}/normalized_counts.tsv
  logs/{tissue_type}/{SRR_ID}/Log.final.out
  metadata/tissue_sample_map.json
```

**Lifecycle policies:**
- Gene counts and normalized matrices: retained indefinitely
- Alignment logs: transition to S3 Glacier after 90 days; delete after 1 year [Source: security]
- All S3 objects tagged with pipeline version and processing timestamp [Source: security]

**DynamoDB record per sample:**
```json
{
  "srr_id": "SRR12345678",
  "tissue_type": "liver",
  "status": "COMPLETED",
  "mapping_rate": 0.87,
  "strandedness": "reverse",
  "gene_counts_sha256": "abc123...",
  "star_version": "2.7.10b",
  "index_release": "ensembl_111",
  "star_parameters": "--outSAMtype None --quantMode GeneCounts ...",
  "started_at": "2026-03-20T10:15:00Z",
  "completed_at": "2026-03-20T10:26:00Z",
  "pipeline_version": "1.2.0"
}
```

---

## 4. Containerization and Reproducibility

### 4.1 Worker Environment

**Primary deployment mechanism:** Custom AMI built from a version-controlled Dockerfile. [Source: maintainability]

**AMI contents:**
- Amazon Linux 2023
- SRA Toolkit 3.0+ (`prefetch`, `fasterq-dump`)
- STAR 2.7.10b
- AWS CLI v2
- NFS client (`nfs-utils`)
- Pipeline worker script
- CloudWatch agent

**AMI does NOT include** the STAR index (too large, less flexible).

**AMI hardening:** Remove unnecessary packages, disable SSH password auth, apply OS security patches, enforce IMDSv2. [Source: security]

### 4.2 Dockerfile-Based Environment Management

To address AMI drift risk, define the worker environment in a Dockerfile and version-control it: [Source: maintainability]

```dockerfile
FROM amazonlinux:2023
RUN yum install -y sra-toolkit-3.0.x star-2.7.10b aws-cli-v2 nfs-utils ...
COPY worker.py /opt/pipeline/
# Pin all versions explicitly
```

Build the AMI from this Dockerfile (using Packer or EC2 Image Builder). This ensures:
- Reproducible builds
- Version-controlled environment definitions
- Easy auditing of installed software
- Option to switch to ECS/Fargate later without rewriting the environment spec

### 4.3 DESeq2 Normalization Container

Package the R DESeq2 normalization script in its own Docker image with pinned Bioconductor package versions: [Source: maintainability]

```dockerfile
FROM bioconductor/bioconductor_docker:3.18
RUN R -e "BiocManager::install('DESeq2', version='3.18')"
COPY normalize.R /opt/pipeline/
```

This isolates the R runtime from the Python worker environment and enables independent testing and versioning.

### 4.4 Provenance Tracking

**Per-sample provenance (stored in DynamoDB):** [Source: security]
- Exact tool versions (STAR, SRA Toolkit, R, DESeq2)
- STAR command-line parameters
- Reference genome checksums and Ensembl release version
- Pipeline version tag on all S3 objects

**End-to-end provenance gap:** The current SQS-based design does not natively track which gene count files went into which normalized matrix. Mitigate by: [Source: critical-review]
- Recording the list of input SRR IDs in each normalized matrix's S3 metadata
- Storing a manifest file alongside each normalized output
- Consider Nextflow or Snakemake for future iterations if provenance tracking becomes a bottleneck

### 4.5 Regression Testing

Maintain a set of reference samples (1 per tissue) from Phase 1 testing. Before every full-scale execution: [Source: critical-review]
- Rerun the reference samples through the pipeline
- Compare gene counts against stored baseline values
- If counts differ beyond tolerance, investigate before proceeding

This catches unintended regressions from STAR version updates, index changes, or parameter modifications.

---

## 5. Migration Sequencing

### 5.1 Overall Timeline

| Week | Phase | Activities |
|---|---|---|
| **Week 1** | Setup | Build AMI/Dockerfile, generate STAR index, write Terraform, populate SRA ID lists |
| **Week 2** | Phases 1–2 | Smoke testing (5 samples/tissue), architecture validation (20 samples) |
| **Week 3** | Phase 3 | Stress test at 10% scale (725 samples, 10 Spot instances) |
| **Week 4** | Phase 4 | Full-scale execution (7,250 samples, 50 workers) |
| **Week 5** | Buffer | Reprocessing, QC, biological validation, documentation |

**Total: 5 weeks** including 1 week buffer for iteration. [Source: critical-review]

*A more aggressive 2–3 week timeline [Source: maintainability] is possible if testing reveals no issues, but budgeting 5 weeks is more realistic for a first cloud migration.*

### 5.2 Phase 1: De-risking Validation (5 samples/tissue, <$10)

**Goal:** Validate scientific assumptions before committing to infrastructure investment. [Source: critical-review]

**This is the most important phase.** Run before investing in full infrastructure build-out.

1. Process 5 SRA IDs per tissue (100 total) on a single manually launched r7a.2xlarge instance
2. Validate:
   - Gene counts are comparable to HPC pipeline output for the same samples (not identical, but order-of-magnitude agreement) [Source: critical-review]
   - Strandedness auto-detection works correctly across tissue types
   - `--outSAMtype None` produces identical gene counts to `--outSAMtype BAM SortedByCoordinate`
   - Early stopping triggers correctly for known low-quality samples
   - EBS disk usage peaks match predictions
3. **Save these results as regression test baselines** for future runs
4. Estimated time: ~4 hours; Cost: <$10

### 5.3 Phase 2: Integration Test (20 samples, ~$10)

**Goal:** Validate queue-based orchestration, error handling, and multi-worker coordination.

1. Populate SQS with 20 SRA IDs: 15 good samples, 3 known low-quality, 2 non-existent IDs [Source: maintainability]
2. Launch 3–5 Spot workers
3. Verify:
   - Workers correctly poll SQS and process samples independently
   - Early stopping triggers for low-quality samples
   - Failed/non-existent samples are correctly recorded in DynamoDB
   - No duplicate processing occurs (visibility timeout + heartbeat working)
   - Intermediate files are cleaned up properly
   - Spot interruption handling works (simulate by terminating an instance)
4. Estimated time: ~2 hours; Cost: ~$10

### 5.4 Phase 3: Stress Test at 10% Scale (725 samples, 12–18 hours)

**This is the real validation phase.** Phases 1–2 cannot catch scaling issues. [Source: critical-review]

1. Set `worker_count = 10` (Spot instances)
2. Enqueue 725 SRA IDs (~10% of total) across all 20 tissue types
3. Measure and compare against published benchmarks:
   - Per-sample processing time distribution (pass: mean within 50% of ~11 min)
   - Download throughput — any NCBI throttling?
   - CPU/RAM/disk utilization via CloudWatch
   - Spot interruption rate
   - NFS server load during initialization
   - Early stopping trigger rate
   - Error rate (pass: <5%)
   - Per-sample cost (pass: within 2× of $0.055)
4. **Collect missing benchmarks:** [Source: performance]
   - NCBI download throughput at 10+ concurrent workers
   - Actual disk peak usage distribution
   - DynamoDB latency under concurrent writes
5. Extrapolate costs to full scale — if per-sample cost deviates >20% from published $0.066, investigate [Source: critical-review]
6. Run DESeq2 normalization on any tissue with sufficient samples to validate end-to-end
7. Estimated time: 12–18 hours; Cost: ~$50–70

### 5.5 Phase 4: Full-Scale Production (7,250 samples, 24–30 hours)

1. Set `worker_count = 50`
2. Enqueue all 7,250 SRA IDs
3. Monitor via CloudWatch dashboards, DynamoDB status queries

**Success criteria:** [Source: performance]
- ≥99% of samples processed successfully
- ≥100 passing samples per tissue for at least 18/20 tissues
- Total cost within 20% of $400 estimate
- Total wall-clock time within 30% of 26-hour estimate

4. Run DESeq2 normalization for all 20 tissues
5. **Biological validation:** Compare tissue expression profiles against known tissue-specific gene markers (albumin for liver, troponin for heart muscle, surfactant proteins for lung). If tissue-specific patterns don't emerge, the atlas has a fundamental problem regardless of technical correctness. [Source: critical-review]

### 5.6 HPC Result Validation

No plan provides a strategy for running the HPC pipeline and cloud pipeline in parallel, nor for importing historical results. The recommended approach:

- During Phase 1, process the same 5 samples per tissue that have already been processed on the HPC system [Source: critical-review]
- Compare gene counts between HPC and cloud outputs
- Expect near-identical results (same STAR version + same index = deterministic output)
- Document any discrepancies and their causes (e.g., different STAR parameters, different index builds)

---

## 6. Operational Considerations

### 6.1 Monitoring

- CloudWatch custom metrics: samples processed, error rate, mapping rate distribution, queue depth
- CloudWatch alarms: queue age > 4 hours, error rate > 5%, worker count < target
- DynamoDB dashboard query for real-time progress tracking by tissue

### 6.2 Error Handling and Retry

- SQS dead-letter queue after 3 failed attempts per sample
- DynamoDB records failure reason for each attempt
- Workers log full STAR stderr to CloudWatch Logs and S3
- Automatic retry on Spot interruption (sample becomes visible in SQS after visibility timeout)

### 6.3 Pipelining Optimization

For future optimization after initial deployment: prefetch the next sample's SRA file during the current sample's STAR alignment, overlapping I/O and compute for ~20% throughput improvement. [Source: performance]

### 6.4 Large File Handling

Consider a dual-queue architecture for large files (>10 GB SRA): route to r7a.4xlarge instances with 128 GiB RAM to avoid OOM during alignment. This adds operational complexity but eliminates failures for the largest ~3% of samples. [Source: performance]
