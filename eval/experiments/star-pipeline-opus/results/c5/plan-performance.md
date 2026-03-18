# Plan

## Performance-Focused Implementation Plan: AWS RNA-seq Transcriptomics Atlas Pipeline

This plan details the architecture, resource sizing, scheduling strategy, and performance optimizations for processing ~7,250 SRA samples across 20 human tissue types into a uniformly normalized Transcriptomics Atlas on AWS.

---

## 1. Architecture Overview

The pipeline follows the proven cloud-native architecture from the Kica et al. research (IEEE Cluster 2024, ICCS 2025), adapted with additional performance-oriented refinements.

**Core components:**

| Component | AWS Service | Role |
|---|---|---|
| Job queue | SQS (Standard) | Distribute SRA IDs to workers |
| Workers | EC2 Spot instances (AutoScaling Group) | Run prefetch → fasterq-dump → STAR per sample |
| Index server | EC2 instance with NFS export | Serve STAR genome index to all workers |
| Results storage | S3 | Store gene count files, logs, normalized matrices |
| Metadata tracking | DynamoDB | Track processing status per sample, prevent re-processing |
| Monitoring | CloudWatch | CPU/memory/disk metrics, custom pipeline metrics |
| Normalization | Single EC2 or local | DESeq2 R script, run once per tissue after all samples complete |
| Infrastructure | Terraform | Reproducible deployment of all resources |

**Data flow per sample:**

```
SQS message (SRA ID)
  → Worker pulls message
  → prefetch: downloads .sra file from NCBI S3 (us-east-1) to local EBS
  → fasterq-dump: converts .sra to paired FASTQ files on local EBS
  → Delete .sra file (reclaim space)
  → STAR: aligns FASTQ against genome index (loaded via NFS into RAM)
     → produces ReadsPerGene.out.tab (gene counts)
     → early stopping monitor checks Log.progress.out
  → Upload gene counts + alignment logs to S3
  → Delete FASTQ and BAM files (reclaim space)
  → Record metrics in DynamoDB
  → Delete SQS message (acknowledge completion)
```

---

## 2. Resource Sizing and Instance Selection

### 2.1 STAR Alignment Workers

Based on benchmarks from Kica et al. (ICCS 2025):

| Parameter | Value | Rationale |
|---|---|---|
| **Instance type** | **r7a.2xlarge** | 8 vCPU, 64 GiB RAM, AMD EPYC 9R14. Best cost-efficiency ($3.33 total for 50 files vs $4.05 for r6a/r6i/r7i). 8 physical cores avoid SMT efficiency loss. |
| STAR threads | 8 | Matches physical core count; efficiency drops significantly beyond 8 threads on SMT instances |
| RAM allocation | ~30 GiB for STAR index (release 111) + ~20 GiB for sorting BAM + headroom | 64 GiB provides safe margin; 11/1000 files failed on 48 GiB ECS tasks |
| EBS volume | 550 GiB GP3 | Accommodates worst-case FASTQ expansion (up to 17x of 30 GB SRA = 510 GB). GP3 baseline: 3000 IOPS, 125 MiB/s; provision to 500 MiB/s, 3000 IOPS |
| EBS throughput | 500 MiB/s | STAR is I/O-intensive during genome loading and output; matches tested configuration |

**Why r7a.2xlarge over alternatives:**
- r7a has AMD EPYC 9R14 (latest gen), 8 physical cores without SMT → full efficiency at 8 threads
- r6a.2xlarge (SMT, 4 physical cores) shows efficiency dropping to 72-84% at 16 threads for large files
- r7a.2xlarge total STAR execution time for 50 files: 5.48h vs 8.00h (r6a) — 31% faster
- On-demand price of $0.6086/h is offset by faster completion; total cost is lowest at $3.33

**Spot instance considerations:**
- r7a.2xlarge Spot pricing is typically 60-70% discount → ~$0.18-0.24/h
- Spot interruption handling: worker script traps SIGTERM, re-enqueues current SRA ID to SQS, allows 2-minute graceful shutdown
- Diversify across r7a.2xlarge, r6a.2xlarge, r7i.2xlarge in the launch template for Spot capacity pools
- Spot interruption rate for r-family memory-optimized instances in us-east-1 is historically low (<5%)

### 2.2 NFS Index Server

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | c6in.xlarge | 4 vCPU, 8 GiB RAM, up to 30 Gbps network. Validated: distributes 29.5 GiB index to 50 workers in 14 minutes |
| Storage | 50 GiB GP3 root volume | Holds the 29.5 GiB STAR index (Ensembl release 111) |
| Availability | Runs for entire pipeline duration | Negligible cost (~$0.18/h on-demand) |

**Scaling the NFS server:**
- For >50 concurrent workers, a single c6in.xlarge may bottleneck during mass startup
- Mitigation: stagger worker launches in batches of 50 (2-minute intervals) OR use c6in.2xlarge for >100 workers
- Alternative for very large scale: Amazon EFS (higher latency but unlimited concurrent mounts) or pre-bake index into AMI (eliminates NFS but increases AMI size by 30 GiB and startup time)

### 2.3 Genome Index Optimization

**Critical optimization**: Use Ensembl **release 111** (not release 108):
- Index size: 29.5 GiB vs 85 GiB (3x smaller)
- Alignment speed: **12x faster** on average (weighted by FASTQ size)
- Mapping rate difference: <1% mean deviation
- Enables use of 64 GiB instances instead of 128+ GiB
- Faster NFS distribution, faster memory loading (5-10 min vs 15-25 min)

This single optimization has the largest performance impact on the entire pipeline.

---

## 3. Pipeline Orchestration

### 3.1 Job Scheduling via SQS

```
┌─────────────┐     ┌─────────────┐     ┌──────────────────┐
│  Metadata    │────▶│    SQS      │────▶│  AutoScaling     │
│  Query       │     │  Queue      │     │  Group           │
│  (populate   │     │  (~7,250    │     │  (r7a.2xlarge    │
│   SRA IDs)   │     │   messages) │     │   Spot workers)  │
└─────────────┘     └─────────────┘     └──────────────────┘
```

- **Queue population**: Python script queries NCBI SRA metadata API, filters by tissue type / organism / platform / paired-end / size range, and sends SRA IDs as SQS messages (one per sample)
- **Visibility timeout**: 4 hours (covers worst-case 30 GB file: ~45 min download + ~2h alignment + margin)
- **Dead-letter queue (DLQ)**: After 3 failed attempts, messages move to DLQ for manual inspection
- **Message format**: JSON with `{sra_id, tissue_type, estimated_size_gb}`

### 3.2 Worker Lifecycle

Each EC2 worker instance runs a **polling loop**:

```bash
# Initialization (once per instance)
mount -t nfs nfs-server:/star-index /mnt/star-index
STAR --genomeDir /mnt/star-index --genomeLoad LoadAndExit  # Load index to shared memory (~5-10 min)

# Processing loop
while true; do
    message=$(aws sqs receive-message --queue-url $QUEUE_URL --wait-time-seconds 20)
    if [ -z "$message" ]; then
        # No work available, self-terminate after 3 consecutive empty polls
        increment_idle_counter
        if [ $idle_count -ge 3 ]; then
            STAR --genomeDir /mnt/star-index --genomeLoad Remove
            aws autoscaling set-instance-health --instance-id $INSTANCE_ID --health-status Unhealthy
            exit 0
        fi
        continue
    fi
    reset_idle_counter
    process_sample $sra_id $tissue_type
    aws sqs delete-message --queue-url $QUEUE_URL --receipt-handle $receipt
done
```

**STAR shared memory (`--genomeLoad LoadAndKeep`)**: The index is loaded into shared memory once at instance startup and reused across all sample alignments on that worker. This amortizes the 5-10 minute loading cost across dozens of samples per worker.

### 3.3 AutoScaling Strategy

| Parameter | Value |
|---|---|
| Minimum capacity | 0 |
| Desired capacity | Calculated based on queue depth |
| Maximum capacity | 100 (or based on budget/Spot limits) |
| Scale-up trigger | SQS ApproximateNumberOfMessagesVisible > 0 |
| Scale-down | Workers self-terminate when queue is empty |
| Launch template | Multi-AZ, multi-instance-type (r7a.2xlarge primary, r6a.2xlarge fallback) |

**Scaling formula for desired capacity:**
- Target: each worker processes ~1 sample/hour (median), so `desired = min(queue_depth, max_capacity)`
- Ramp-up: launch in batches of 20-50 to avoid NFS thundering herd during index loading
- Use SQS-based scaling policy with `target tracking` on `backlog per instance` metric

### 3.4 Stage Dependencies

```
Stage 1 (Download+Convert) ──per-sample──▶ Stage 2 (STAR Alignment) ──per-sample──▶ Upload to S3
                                                                                        │
                                                                                        ▼
                                                                              Stage 3 (DESeq2)
                                                                              per-tissue, after
                                                                              all samples done
```

- **Stages 1 and 2** run sequentially within each worker for each sample (no cross-sample dependency)
- **Stage 3 (DESeq2)** runs once per tissue after all samples for that tissue are complete
  - Trigger: Lambda function monitors DynamoDB for tissue completion counts
  - Execution: Single r6a.xlarge instance or local workstation (DESeq2 needs ~8-16 GiB RAM for 200 samples)

---

## 4. Performance Benchmarks and Time Estimates

### 4.1 Per-Sample Processing Time Breakdown

Based on empirical data from 1,000-sample experiments (Kica et al.):

| Stage | Median Time | % of Total | Notes |
|---|---|---|---|
| prefetch (download) | 5-10 min | 10-15% | Depends on file size; NCBI throttling possible |
| fasterq-dump (convert) | 5-15 min | 10-15% | CPU + I/O bound; FASTQ is 7.5x larger than SRA |
| STAR alignment | 20-60 min | 70-75% | Dominant stage; varies with FASTQ size (1-82 GiB) |
| Upload results | 1-2 min | <5% | Gene counts are small (~1 MB); logs ~10 MB |
| **Total per sample** | **35-90 min** | **100%** | Median ~55 min; 97% of files complete in <90 min |

### 4.2 Full Dataset Time Estimate

| Scenario | Workers | Wall-Clock Time | Rationale |
|---|---|---|---|
| Conservative (20 workers) | 20 | ~26 hours | 7,250 samples × 55 min median / 20 workers / 60 |
| Moderate (50 workers) | 50 | ~10.5 hours | Validated scale from papers |
| Aggressive (100 workers) | 100 | ~5.5 hours | May hit NFS/Spot capacity limits |

**Reference benchmark**: 1,000 SRA files (2.35 TB) on 20 r7a.2xlarge EC2 instances took 138.6 hours total compute time = **6.93 hours wall-clock time**. Extrapolating: 7,250 files ÷ 1,000 × 6.93h ≈ 50.2h wall-clock at 20 workers, but this assumes similar file size distribution.

**Corrected estimate**: The 1,000-file experiment used 2.35 TB of SRA data. The full dataset is 17 TB — a 7.2x increase. At 20 workers: 138.6h × 7.2 / 20 = **49.9 hours**. At 50 workers: **20.0 hours**. At 100 workers: **10.0 hours**.

### 4.3 Early Stopping Impact

- **Mechanism**: Background monitor process watches `Log.progress.out` during STAR alignment. After 10% of reads are processed, if mapping rate < 30%, the STAR process is killed.
- **Expected impact**: ~3.8% of samples (38/1000 in prior experiments) are terminated early
- **Time savings**: 19.5-23% reduction in total STAR alignment time
- **At full scale**: Early stopping saves approximately 10-15 hours of total compute time across 7,250 samples
- **Implementation**: Bash background process polls `Log.progress.out` every 30 seconds; sends SIGTERM to STAR PID when threshold is breached

---

## 5. Storage Architecture and Data Flow

### 5.1 Storage Tiers

| Storage | Type | Size | Purpose | Lifecycle |
|---|---|---|---|---|
| Worker EBS | GP3, 550 GiB | Per-instance | SRA download, FASTQ conversion, STAR temp files | Terminated with instance |
| NFS server | GP3, 50 GiB | Single instance | STAR genome index (29.5 GiB) | Lives for pipeline duration |
| S3 results bucket | Standard | ~50-100 GiB | Gene counts, logs, normalized matrices | Permanent |
| S3 intermediate | Intelligent-Tiering | Optional | BAM files if retained for reanalysis | Delete after 30 days |

### 5.2 Per-Worker Disk Space Budget

For a single sample being processed at a time on a worker:

| File Type | Typical Size | Max Size | When Deleted |
|---|---|---|---|
| .sra file | 2.3 GB (median) | 30 GB | After fasterq-dump completes |
| FASTQ files (paired) | 17 GB (median, 7.5x) | 510 GB (17x worst case) | After STAR completes |
| fasterq-dump temp | Equal to FASTQ | 510 GB | Deleted by fasterq-dump |
| BAM (sorted) | 2-20 GB | 40 GB | After count extraction |
| STAR temp files | 1-5 GB | 10 GB | Deleted by STAR |
| Gene counts | ~1 MB | ~2 MB | Uploaded to S3 |

**Critical constraint**: fasterq-dump requires temporary space roughly equal to the output FASTQ size during conversion. Peak disk usage occurs during fasterq-dump and can reach **~520 GiB** for a 30 GB SRA file. The 550 GiB GP3 volume provides minimal headroom.

**Mitigation for large files (>15 GB SRA)**:
- Process large files on workers with larger EBS volumes (1 TB) — use a separate SQS queue or tag large files
- Or use `fasterq-dump --temp /tmp` with a separate temp volume
- 97% of files are <10 GB SRA, so the 550 GiB volume is sufficient for the vast majority

### 5.3 Intermediate File Cleanup

```
process_sample() {
    prefetch $sra_id --output-directory /data/sra/
    fasterq-dump /data/sra/$sra_id/$sra_id.sra --outdir /data/fastq/ --temp /data/tmp/ --threads 4
    rm -rf /data/sra/$sra_id/          # Delete SRA file immediately
    rm -rf /data/tmp/                   # Delete fasterq-dump temp

    STAR --genomeDir /mnt/star-index \
         --readFilesIn /data/fastq/${sra_id}_1.fastq /data/fastq/${sra_id}_2.fastq \
         --runThreadN 8 \
         --quantMode GeneCounts \
         --outSAMtype BAM SortedByCoordinate \
         --outFileNamePrefix /data/star/${sra_id}_ \
         --genomeLoad LoadAndKeep &
    star_pid=$!
    monitor_early_stopping $star_pid /data/star/${sra_id}_Log.progress.out &

    wait $star_pid
    rm -f /data/fastq/${sra_id}_*.fastq   # Delete FASTQ immediately after alignment

    aws s3 cp /data/star/${sra_id}_ReadsPerGene.out.tab s3://atlas-results/$tissue/$sra_id/
    aws s3 cp /data/star/${sra_id}_Log.final.out s3://atlas-results/$tissue/$sra_id/
    rm -rf /data/star/${sra_id}_*           # Delete all STAR output
}
```

This ensures at most one sample's intermediate files exist on disk at any time, keeping peak usage well within the 550 GiB budget for typical files.

---

## 6. Error Handling and Quality Filtering

### 6.1 Error Classification and Response

| Error Type | Detection | Response | SQS Behavior |
|---|---|---|---|
| **Download failure** (network, NCBI throttle) | prefetch non-zero exit code | Retry up to 3 times with exponential backoff (30s, 120s, 480s) | Message returns to queue after visibility timeout |
| **Conversion failure** (corrupt SRA) | fasterq-dump non-zero exit | Log error, skip sample, record in DynamoDB as FAILED | Delete message, record failure |
| **STAR crash** (OOM, segfault) | STAR non-zero exit, dmesg OOM | Log error, record in DynamoDB | Message returns to queue; on 3rd failure → DLQ |
| **Low mapping rate** (early stopping) | Log.progress.out mapping rate < 30% after 10% reads | Kill STAR, mark as LOW_QUALITY in DynamoDB | Delete message (intentional skip) |
| **Spot interruption** | 2-min termination notice via instance metadata | Re-enqueue SRA ID explicitly, graceful shutdown | New message sent to queue |
| **Disk full** | df monitoring or write error | Kill current job, alert, increase EBS for future workers | Message returns to queue |
| **Non-human data** (false positive from SRA metadata) | Very low mapping rate (< 5%) | Detected by early stopping; flagged separately | Delete message |

### 6.2 Quality Filtering Pipeline

```
Quality gates (applied sequentially):
1. Pre-filter: SRA metadata query filters for human, Illumina, paired-end, 200MB-30GB
2. Download validation: prefetch verifies md5 checksum
3. Conversion validation: fasterq-dump produces exactly 2 FASTQ files for paired-end
4. Early stopping: STAR mapping rate ≥ 30% after 10% of reads processed
5. Post-alignment: Final mapping rate from Log.final.out ≥ 30%
6. Gene count validation: ReadsPerGene.out.tab has expected number of rows (~60,000 genes)
```

**Expected filtering rates** (based on prior experiments):
- ~3.8% of samples fail early stopping (non-human or single-cell data in metadata)
- ~1% of samples fail due to download/conversion errors
- ~5-10% additional samples may have mapping rates between 30-50% (kept but flagged)
- Net yield: ~100-200 good samples per tissue from 400 attempted → matches target

### 6.3 Retry and Dead-Letter Strategy

- SQS visibility timeout: 4 hours
- Max receive count before DLQ: 3
- DLQ retention: 14 days
- Monitoring: CloudWatch alarm when DLQ depth > 50 messages
- Manual review process: inspect DLQ samples, determine if systematic issue (e.g., NCBI downtime vs bad data)

---

## 7. Cost Estimation

### 7.1 Compute Costs

**Scenario: 50 workers, r7a.2xlarge Spot instances, ~20 hours wall-clock time**

| Resource | Unit Cost | Quantity | Duration | Total |
|---|---|---|---|---|
| r7a.2xlarge Spot workers | ~$0.20/h (67% discount) | 50 instances | 20 hours | **$200** |
| r7a.2xlarge On-demand (fallback) | $0.6086/h | 10 instances | 20 hours | **$122** |
| NFS server (c6in.xlarge) | $0.18/h | 1 instance | 24 hours | **$4.32** |
| DESeq2 instance (r6a.xlarge) | $0.23/h | 1 instance | 5 hours | **$1.15** |
| **Compute subtotal** | | | | **~$327** |

### 7.2 Storage Costs

| Resource | Unit Cost | Quantity | Duration | Total |
|---|---|---|---|---|
| EBS GP3 (550 GiB × 50 workers) | $0.08/GiB-month | 27.5 TB | ~1 day | **$2.44** |
| EBS provisioned throughput (500 MiB/s) | $0.040/MiB/s-month | 50 volumes | ~1 day | **$33** |
| S3 results storage | $0.023/GB-month | 100 GB | ongoing | **$2.30/month** |
| S3 PUT requests | $0.005/1000 | ~15,000 | one-time | **$0.08** |
| **Storage subtotal** | | | | **~$38 (one-time) + $2.30/month** |

### 7.3 Other Costs

| Resource | Estimated Cost |
|---|---|
| SQS messages (~50K messages) | < $0.05 |
| DynamoDB writes (~15K items) | < $0.10 |
| CloudWatch metrics/logs | ~$5 |
| Cross-AZ data transfer (NFS) | $0.01/GB × 29.5 GiB × 50 workers = **$14.75** |
| **Other subtotal** | **~$20** |

### 7.4 Total Cost Summary

| Scenario | Spot (optimistic) | On-demand (conservative) |
|---|---|---|
| 50 workers, 20h | **~$385** | **~$680** |
| 100 workers, 10h | **~$380** | **~$670** |
| 20 workers, 50h | **~$395** | **~$700** |

**Note**: Total cost is relatively stable across worker counts because compute cost is dominated by total CPU-hours, which is constant. More workers = shorter wall-clock time but same total cost.

**Comparison with published results**: Kica et al. reported $96 for 1,000 files (2.35 TB) on EC2. Extrapolating to 7,250 files (17 TB): $96 × 7.2 = **$691** on-demand. Our Spot estimate of ~$385 represents a **44% cost reduction**.

### 7.5 Cost Optimization Levers

1. **Spot instances**: 60-70% savings (highest impact)
2. **Ensembl release 111 index**: 12x faster alignment reduces compute hours (already factored in)
3. **Early stopping**: Saves ~20% of alignment compute → ~$40-60 savings
4. **Right-sized EBS**: Use 200 GiB for small files (<5 GB SRA), 550 GiB only for large files → ~30% EBS cost reduction
5. **Process sequentially on each worker**: Avoids paying for idle time between stages; keeps EBS utilization high

---

## 8. Bottleneck Analysis and Scalability Ceilings

### 8.1 Identified Bottlenecks

| Bottleneck | Severity | Impact | Mitigation |
|---|---|---|---|
| **NFS index distribution at startup** | Medium | 50 workers × 29.5 GiB = 1.47 TB to serve; c6in.xlarge can do this in ~14 min but 100+ workers may cause congestion | Stagger launches; use c6in.2xlarge or EFS; pre-bake AMI |
| **NCBI SRA download throttling** | High | NCBI may throttle or rate-limit prefetch when 50+ workers download simultaneously | Use `prefetch --max-size 30G` with retries; spread downloads over time; consider NCBI cloud delivery |
| **EBS provisioning at scale** | Low | AWS may slow-provision 100+ GP3 volumes simultaneously | Use launch template with pre-configured EBS; volumes provision with instances |
| **Spot capacity exhaustion** | Medium | r7a.2xlarge may not have 100 Spot instances available in a single AZ | Multi-AZ, multi-instance-type fleet; capacity-optimized allocation strategy |
| **STAR memory spikes for outlier files** | Medium | Some large files need >20 GiB for BAM sorting; total RAM > 64 GiB | STAR `--limitBAMsortRAM` flag; or use `--outSAMtype BAM Unsorted` since we only need gene counts |
| **fasterq-dump disk space for large files** | High | 30 GB SRA → potentially 510 GB FASTQ → exceeds 550 GiB with temp | Separate queue for large files; larger EBS; or use `fastq-dump` (slower but less temp space) |

### 8.2 Critical Performance Optimization: Skip BAM Sorting

The existing SLURM scripts use `--outSAMtype BAM SortedByCoordinate`, which requires substantial additional RAM (up to 20 GiB) and I/O. Since the pipeline only needs gene counts from `--quantMode GeneCounts`, BAM sorting is unnecessary.

**Recommended STAR invocation:**
```bash
STAR --genomeDir /mnt/star-index \
     --readFilesIn ${sra_id}_1.fastq ${sra_id}_2.fastq \
     --runThreadN 8 \
     --quantMode GeneCounts \
     --outSAMtype None \
     --genomeLoad LoadAndKeep \
     --outFileNamePrefix /data/star/${sra_id}_
```

Using `--outSAMtype None` eliminates BAM output entirely:
- **Saves 20+ GiB RAM** for BAM sorting buffer → reduces OOM risk
- **Saves 2-20 GB disk** per sample (no BAM file written)
- **Reduces alignment time by ~15-25%** (no sorting overhead)
- **Eliminates largest source of memory spikes** that cause failures on 64 GiB instances

If BAM files are needed for downstream analysis, they can be regenerated later from the FASTQ + index.

### 8.3 Scalability Ceilings

| Factor | Ceiling | Workaround |
|---|---|---|
| Single-region Spot capacity | ~100-200 r7a.2xlarge in us-east-1 | Multi-region with S3 cross-region replication (adds latency and cost) |
| NCBI download bandwidth | Unknown; likely 10-50 Gbps aggregate | SRA files are on AWS S3 in us-east-1; S3-to-EC2 bandwidth within region is effectively unlimited, but NCBI may enforce per-IP or per-account limits on prefetch |
| SQS message throughput | 3,000 messages/s standard queue | Not a bottleneck for 7,250 messages |
| DynamoDB write throughput | On-demand scales automatically | Not a bottleneck |
| NFS concurrent reads | ~50-100 readers on c6in.xlarge | Use EFS or pre-baked AMI for >100 workers |

### 8.4 Missing Benchmarks

The following measurements are needed before full-scale execution and should be collected during the testing phase:

1. **NCBI download throughput under concurrent load**: How does prefetch performance degrade with 50+ simultaneous downloads from the same region?
2. **`--outSAMtype None` compatibility**: Verify that ReadsPerGene.out.tab is correctly produced without BAM output (expected to work per STAR documentation but should be validated)
3. **fasterq-dump vs fastq-dump temp space**: Measure actual temp disk usage for files >10 GB SRA to calibrate EBS sizing
4. **STAR `--genomeLoad LoadAndKeep` stability**: Confirm shared memory is stable across 50+ sequential alignments on a single instance (memory leaks, segfaults)
5. **Spot interruption rate for r7a.2xlarge in us-east-1**: Historical data from Spot Advisor; if >10%, shift to capacity-optimized allocation

---

## 9. DESeq2 Normalization Stage

### 9.1 Execution Model

DESeq2 normalization runs **per tissue type** after all samples for that tissue are complete:

```r
library(DESeq2)

# Load all gene count files for one tissue
count_files <- list.files(paste0("s3://atlas-results/", tissue, "/"), pattern="ReadsPerGene.out.tab")
# Parse STAR gene count tables (column 2 = unstranded, col 3 = sense, col 4 = antisense)
count_matrix <- build_count_matrix(count_files, strand="unstranded")

# DESeq2 normalization
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = sample_metadata,
                               design = ~ 1)  # No experimental design; just normalization
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)
write.table(normalized_counts, file = paste0(tissue, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

### 9.2 Adaptation from Existing Script

The existing DESeq2 script (`salmon_deseq_tximport_export_atlas.R`) uses Salmon + tximport. For the STAR `--quantMode GeneCounts` path:
- Replace `tximport()` with direct matrix construction from `ReadsPerGene.out.tab` files
- Remove Salmon-specific tx2gene mapping
- Use `DESeqDataSetFromMatrix()` instead of `DESeqDataSetFromTximport()`
- Design formula: `~ 1` (intercept-only) for pure normalization without differential expression

### 9.3 Resource Requirements

- **Memory**: ~8 GiB for 200 samples × 60,000 genes count matrix
- **Time**: 5-15 minutes per tissue type; ~2-5 hours total for 20 tissues (sequential)
- **Instance**: r6a.xlarge (4 vCPU, 32 GiB) provides comfortable margin
- **Can run locally** if preferred (download gene counts from S3 first)

---

## 10. Monitoring and Observability

### 10.1 Key Metrics

| Metric | Source | Alert Threshold |
|---|---|---|
| SQS queue depth | CloudWatch | Not decreasing over 30 min → worker issue |
| DLQ depth | CloudWatch | > 50 messages → systematic failure |
| Worker CPU utilization | CloudWatch | < 30% sustained → undersized workload or stuck |
| Worker disk usage | Custom metric (df) | > 90% → risk of disk full |
| Samples completed per hour | DynamoDB query | < expected throughput → investigate |
| Spot interruptions | CloudWatch Events | > 5/hour → switch to on-demand |
| STAR mapping rates | DynamoDB / S3 logs | Average < 50% for a tissue → metadata quality issue |

### 10.2 DynamoDB Schema

```
Table: pipeline_status
  PK: sra_id (String)
  Attributes:
    tissue_type (String)
    status (String): QUEUED | PROCESSING | COMPLETED | FAILED | LOW_QUALITY
    worker_instance_id (String)
    start_time (Number, epoch)
    end_time (Number, epoch)
    mapping_rate (Number, percentage)
    star_duration_sec (Number)
    total_duration_sec (Number)
    fastq_size_gb (Number)
    error_message (String, optional)
```

### 10.3 Progress Dashboard

A simple Lambda-backed CloudWatch dashboard showing:
- Total samples: queued / processing / completed / failed / low-quality
- Per-tissue completion percentage
- Worker fleet size and health
- Estimated time remaining (based on throughput)

---

## 11. Testing Strategy

### 11.1 Phase 1: Single-Sample Validation (1-2 hours)

**Goal**: Verify the complete pipeline produces correct output for one known-good sample.

1. Launch 1 r7a.2xlarge instance with NFS-mounted STAR index
2. Process a single known SRA ID (e.g., SRR13696760 from the original test set)
3. Validate:
   - FASTQ files are paired-end with matching read counts
   - STAR gene counts file has ~60,000 rows
   - Mapping rate is reasonable (>50% for known human RNA-seq)
   - Compare gene counts against output from original HPC pipeline (if available)
4. Measure: download time, conversion time, alignment time, peak disk usage, peak RAM

### 11.2 Phase 2: Small-Scale Integration (4-8 hours)

**Goal**: Validate orchestration, error handling, and early stopping with 50 samples across 5 tissues.

1. Populate SQS with 50 SRA IDs (10 per tissue, including 2-3 known problematic IDs)
2. Launch 5 workers via AutoScaling Group
3. Validate:
   - All workers pick up and process samples without conflicts
   - DynamoDB records are correct
   - Early stopping triggers correctly for low-quality samples
   - Failed samples go to DLQ after 3 retries
   - Results appear in S3 with correct structure
4. Run DESeq2 normalization on the 5 tissues
5. Measure: throughput per worker, variance in processing times, NFS load during startup

### 11.3 Phase 3: Medium-Scale Load Test (12-24 hours)

**Goal**: Validate performance at 20-50 workers with 500-1,000 samples.

1. Populate SQS with 1,000 SRA IDs (50 per tissue)
2. Launch 20 workers, scale up to 50
3. Validate:
   - Sustained throughput matches expectations (~1 sample/worker/hour)
   - No NFS bottleneck during scale-up
   - Spot interruption handling works (can test by terminating instances manually)
   - Disk space management is correct (no disk-full errors)
   - NCBI download throttling behavior under concurrent load
4. Measure: total cost, time-to-completion, failure rate, early stopping rate
5. **Go/no-go decision**: If cost per sample × 7,250 is within budget and failure rate < 5%, proceed to full scale

### 11.4 Phase 4: Full-Scale Execution

1. Populate SQS with all ~7,250 SRA IDs
2. Launch 50 workers (scale up to 100 if capacity allows)
3. Monitor via CloudWatch dashboard
4. After completion: run DESeq2 for all 20 tissues
5. Final validation: spot-check normalized matrices, compare distributions across tissues

---

## 12. Infrastructure as Code (Terraform)

### 12.1 Key Resources

```hcl
# Core resources to define in Terraform:
# 1. VPC + security groups (NFS server open to worker SG on port 2049)
# 2. SQS queue + DLQ
# 3. DynamoDB table
# 4. S3 bucket for results
# 5. IAM roles (EC2 → SQS + S3 + DynamoDB + CloudWatch)
# 6. Launch template (r7a.2xlarge, AMI with STAR/SRA-toolkit, EBS config)
# 7. AutoScaling Group (Spot mixed instances, SQS-based scaling)
# 8. NFS server instance (c6in.xlarge, user-data mounts index)
# 9. CloudWatch alarms + dashboard
```

### 12.2 Custom AMI Contents

Build an AMI containing:
- STAR 2.7.10b (or latest stable)
- SRA Toolkit 3.0.x (with `prefetch` and `fasterq-dump`)
- AWS CLI v2
- Pipeline worker script (`worker.sh`)
- CloudWatch agent (for custom metrics)
- `nfs-common` package for NFS mounting

AMI build: Use Packer or EC2 Image Builder. Rebuild when tool versions change.

---

## 13. STAR Command Reference

### 13.1 Genome Index Generation (One-time)

```bash
STAR --runMode genomeGenerate \
     --runThreadN 8 \
     --genomeDir /data/star-index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --sjdbOverhang 100
```

- Use Ensembl release 111 for both FASTA and GTF
- `--sjdbOverhang 100` is standard for most RNA-seq read lengths (75-150bp)
- Run on an r7a.2xlarge instance; takes ~30-60 minutes
- Output index: ~29.5 GiB → copy to NFS server

### 13.2 Alignment (Per Sample)

```bash
STAR --genomeDir /mnt/star-index \
     --readFilesIn ${sra_id}_1.fastq ${sra_id}_2.fastq \
     --runThreadN 8 \
     --quantMode GeneCounts \
     --outSAMtype None \
     --genomeLoad LoadAndKeep \
     --outFileNamePrefix /data/star/${sra_id}_
```

Key difference from original SLURM script: `--outSAMtype None` replaces `BAM SortedByCoordinate`, and `--quantMode GeneCounts` is added. The original script also used `--soloType CB_UMI_Simple` and `--soloCBwhitelist None` which are for single-cell data — these should be **removed** for bulk RNA-seq processing.

---

## 14. Risk Register

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| NCBI download throttling at 50+ concurrent workers | Medium | Slows pipeline by 2-3x | Stagger downloads; use NCBI cloud delivery option; cache SRA files on S3 |
| Spot interruptions during large file processing | Low-Medium | Loss of 1-3 hours work per interruption | Checkpoint-friendly design; re-enqueue to SQS; diversify Spot pools |
| STAR OOM on outlier files with 64 GiB RAM | Low | 1-2% of files fail | `--outSAMtype None` eliminates BAM sorting RAM; `--limitBAMsortRAM` as fallback |
| Disk full on 550 GiB volumes | Low | Worker stalls, loses current sample | Monitor disk; route files >15 GB to large-disk queue; 97% of files are safe |
| Ensembl release 111 discontinued/changed | Very Low | Need to rebuild index | Pin exact release version; archive FASTA+GTF in S3 |
| AWS service limits (EC2 instances, EBS volumes) | Medium | Cannot launch enough workers | Request limit increases before full-scale run; start with lower worker count |

---

## Self-Assessment

### 1. Blind Spots

1. **Network security and data governance**: This plan focuses heavily on performance and cost but gives minimal attention to VPC security group hardening, IAM least-privilege policies, encryption at rest/in transit, or compliance with genomic data handling requirements (even for public data, institutional policies may apply).

2. **Operational maintainability and observability depth**: The monitoring section covers key metrics but does not deeply address log aggregation strategy (CloudWatch Logs vs. OpenSearch), alerting escalation paths, runbook creation for common failure modes, or how a non-author operator would troubleshoot the pipeline months later.

3. **DESeq2 normalization methodology**: The plan treats DESeq2 as a straightforward final step but does not analyze whether size-factor normalization alone is sufficient for cross-study, cross-tissue comparison, or whether additional batch-effect correction (e.g., ComBat, RUVSeq) is needed when combining samples from different SRA BioProjects with different library preparation protocols.

### 2. Low Confidence

- **NCBI download throughput under concurrent load**: No published benchmarks exist for 50+ simultaneous `prefetch` connections from a single AWS region. The actual bottleneck could be much worse than estimated, potentially doubling wall-clock time. This is the single largest uncertainty in the plan.
- **`--outSAMtype None` with `--quantMode GeneCounts`**: While STAR documentation supports this combination, it has not been validated in the published experiments for this specific pipeline. The prior experiments all generated BAM files. If this combination has edge cases, it could affect gene count accuracy.
- **Cost estimates for EBS provisioned throughput**: The $0.040/MiB/s-month pricing and whether 500 MiB/s is truly necessary (vs. GP3 baseline of 125 MiB/s) needs validation during testing. Dropping to baseline throughput could save ~$33 but may slow fasterq-dump and STAR I/O.
- **Spot pricing stability**: The 60-70% discount assumption is based on historical averages but Spot prices are dynamic. During high-demand periods, discounts may be smaller.

### 3. Suggestions for Other Perspectives

- **Security perspective**: Review IAM policies for least privilege, evaluate whether SRA data access requires any authentication, assess whether DynamoDB and S3 need encryption, and verify that the NFS server is not exposed to the public internet.
- **Maintainability perspective**: Evaluate the worker script complexity, assess whether the pipeline should use a workflow manager (e.g., Nextflow, Snakemake, AWS Step Functions) instead of raw SQS polling for better reproducibility and auditability, and consider containerizing the worker for portability.
- **Scientific validity perspective**: Assess whether the DESeq2 normalization strategy is appropriate for cross-study atlas construction, evaluate the 30% mapping rate threshold's impact on atlas quality, and determine whether additional QC metrics (RIN scores, library complexity, GC bias) should gate sample inclusion.
