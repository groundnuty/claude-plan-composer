# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Critical Review

> **Analytical stance**: This plan acts as a systematic devil's advocate. Every major design decision is challenged, hidden risks are surfaced, weak assumptions are named, and failure modes are described before a single dollar is spent in production. The goal is not to reject the architecture — the SQS + EC2 AutoScaling + STAR pipeline on AWS is broadly sound — but to expose every assumption that could cause it to fail silently, expensively, or scientifically.

---

## 1. Executive Summary

The proposed architecture processes ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three sequential stages: download/FASTQ conversion (SRA Toolkit), splice-aware alignment with gene counting (STAR `--quantMode GeneCounts`), and count normalization (DESeq2 in R). Workers are EC2 Spot r7a.2xlarge instances pulling from an Amazon SQS queue, with the 29.5 GB STAR genome index served via NFS, job state tracked in DynamoDB, and results stored in S3.

**This architecture is broadly defensible.** However, the following five issues represent the highest-severity risks and require resolution before any infrastructure is provisioned:

1. **The HPC reference scripts do not implement the pipeline described in the prompt.** The `star.slurm` script uses STARsolo (single-cell mode, `--soloType CB_UMI_Simple`), not bulk `--quantMode GeneCounts`. The DESeq2 script is written for Salmon `quant.sf` input, not STAR `ReadsPerGene.out.tab`. The pipeline must be authored from scratch — the HPC scripts are not a valid baseline.

2. **The STAR index cannot produce gene-level counts without the GTF annotation baked in.** If `--sjdbGTFfile` is omitted during index generation, `--quantMode GeneCounts` produces only junction counts, not gene counts. This produces biologically incorrect output with no error message.

3. **The SQS visibility timeout of 90 minutes is insufficient for large-file samples.** A 30 GB SRA file can require 4–8 hours of total processing. A visibility timeout shorter than the worst-case runtime causes SQS to redeliver the message to a second worker before the first completes — creating duplicate processing and phantom DynamoDB conflicts.

4. **Cross-AZ NFS index transfer costs $2,100+ at full scale if workers and the NFS server are in different Availability Zones.** Loading 29.5 GB per worker × 7,250 worker activations at $0.01/GB cross-AZ = ~$2,138. This is more than the entire compute cost and completely overturns the cost model if unaddressed.

5. **DESeq2's size-factor normalization is designed for within-experiment data, not cross-lab multi-tissue atlases.** Applying it across samples from hundreds of independent labs with different library preparation protocols, RNA extraction methods, and sequencing depths will correct for read depth but not for systematic technical batch effects. The resulting atlas may reflect laboratory-of-origin variation more than tissue biology.

---

## 2. Scripted Reality Check: What the Existing HPC Code Actually Does

The prompt instructs that `star_pipeline/` SLURM scripts serve as reference for "exact tool invocations, parameters, and data flow." This instruction should be followed with extreme caution. The scripts contain at least three fundamental incompatibilities with the pipeline described in the prompt.

### 2.1 STAR Mode Mismatch: Single-Cell vs. Bulk RNA-seq

The existing `star.slurm` invokes STAR in STARsolo mode:

```bash
STAR --genomeDir "$INDEX" \
     --readFilesIn "$DIR_DATA"/"$i"_2.fastq "$DIR_DATA"/"$i"_1.fastq \
     --soloCBwhitelist None \
     --soloType CB_UMI_Simple \      # ← STARsolo: single-cell mode
     --outSAMtype BAM SortedByCoordinate \
     --outSAMattributes CR UR CY UY CB UB \
     --outFileNamePrefix STAR_"$i"
```

`--soloType CB_UMI_Simple` is the STARsolo flag for cell-barcode/UMI-based single-cell RNA-seq. It produces a cell × gene UMI count matrix in a completely different output format from `--quantMode GeneCounts`. The prompt specifies `--quantMode GeneCounts` for bulk RNA-seq; the HPC script implements the opposite.

**Consequence**: Lifting these parameters to AWS would produce STARsolo output directories (`Solo.out/`) instead of `ReadsPerGene.out.tab` files. The DESeq2 downstream step would fail to find its inputs. More critically, the analysis would be scientifically meaningless for bulk RNA-seq atlas building.

**Root cause of the discrepancy**: The HPC scripts appear to have been written for a different experiment (possibly a 10x Genomics single-cell project) than the bulk RNA-seq atlas described in the prompt. Either the scripts were mis-referenced or the pipeline intent changed and the scripts were not updated.

**Resolution**: Do not use the HPC STAR script as reference. Author the STAR invocation from scratch using the prompt specification and STAR documentation for `--quantMode GeneCounts`.

### 2.2 Missing GTF Annotation in STAR Index Build

The existing `star_index.slurm` script runs STAR index generation without `--sjdbGTFfile`:

```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir "$INDEX" \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --limitGenomeGenerateRAM 168632691637
     # ← No --sjdbGTFfile!
```

When `--quantMode GeneCounts` is used during alignment against an index that was built without a GTF, STAR does not produce gene-level read counts. It can still produce splice junction files, but the `ReadsPerGene.out.tab` output will be empty or contain only "N_unmapped", "N_multimapping", etc. summary rows — no actual gene counts.

**This is a silent correctness failure.** STAR will not throw an error. The output file will be created but will be scientifically useless. DESeq2 will fail or produce all-zero matrices, which may not be immediately obvious without checking.

**Resolution**:
```bash
STAR --runMode genomeGenerate \
     --genomeDir /index/GRCh38_r111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \     # REQUIRED
     --runThreadN 16 \
     --limitGenomeGenerateRAM 180000000000
```

Note: Index generation with a GTF annotation requires significantly more RAM (~168–180 GB). A dedicated high-memory instance (r6a.8xlarge, 256 GB) must be used for this one-time step.

### 2.3 DESeq2 Script Written for Salmon, Not STAR

The normalization reference script uses `tximport` for Salmon pseudo-alignment output:

```r
txi = tximport(files, type="salmon", tx2gene=tx2gene)
```

This expects `quant.sf` files from Salmon, not STAR's `ReadsPerGene.out.tab`. The two formats are completely incompatible. Pointing `tximport(..., type="salmon")` at STAR count files will throw an error or — more dangerously — silently produce an empty result.

Additionally, the script contains a syntax error: a line break mid-function call (`dds = estimate\nSizeFactors(dds)`) and a hardcoded Windows-style path (`C:\Users\...`), indicating this script was written on a Windows machine and never tested in a Linux/HPC environment.

**Resolution**: The DESeq2 normalization stage must be rewritten from scratch using `DESeqDataSetFromMatrix()` with STAR count data:

```r
count_matrix <- Reduce(function(a, b) merge(a, b, by="gene_id"), count_list)
dds <- DESeqDataSetFromMatrix(countData = as.matrix(count_matrix),
                               colData = col_data,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
```

Also confirm which column of `ReadsPerGene.out.tab` to use: column 2 (unstranded), column 3 (forward-stranded), or column 4 (reverse-stranded). The choice depends on the library preparation protocol. Picking the wrong column is a silent error. A simple sanity check: the strand-correct column should have substantially higher total counts than the others for well-aligned samples.

### 2.4 Legacy Download Tool

The HPC `sra.slurm` uses `fastq-dump --split-files` (single-threaded, legacy). The plan specifies `fasterq-dump` (multi-threaded, ~4× faster). While this is not a correctness issue, it matters significantly for instance sizing: the download/conversion phase is approximately 24–31% of total per-sample time. Using the legacy tool would shift this proportion upward and likely require longer-running instances, increasing costs.

### 2.5 Summary: The HPC Scripts Are Not a Reliable Reference

| Script | Issue | Severity |
|---|---|---|
| `star.slurm` | Uses single-cell STARsolo instead of bulk `--quantMode GeneCounts` | **Critical correctness** |
| `star_index.slurm` | Missing `--sjdbGTFfile` → empty/wrong gene counts | **Critical correctness** |
| DESeq2 script | Written for Salmon input; contains syntax errors; Windows hardcoded path | **Critical correctness** |
| `sra.slurm` | Uses `fastq-dump` instead of `fasterq-dump` | Performance |

**The AWS pipeline must be authored from scratch.** The HPC scripts should not be used as reference for any STAR, index, or DESeq2 parameters.

---

## 3. Pipeline Orchestration: Challenges and Hidden Risks

### 3.1 SQS Visibility Timeout Is a Time Bomb

The baseline plan sets the SQS visibility timeout to 90 minutes "to cover the longest expected alignment." This is almost certainly insufficient.

**Arithmetic**:
- 30 GB SRA file → ~225 GB FASTQ (7.5× average expansion, up to 17× in outliers)
- `prefetch` download: 30 GB at 500 MB/s = ~1 min; at 100 MB/s (realistic NCBI S3 rate) = ~5 min
- `fasterq-dump` conversion: 8 threads, ~15–30 min for 30 GB SRA
- STAR alignment of 225 GB FASTQ: at 8 threads on r7a.2xlarge, ~4–7 hours
- S3 upload of results: ~1 min

**Total worst-case: ~5–8 hours**, not 90 minutes.

If the visibility timeout expires while STAR is still running, SQS re-delivers the message to a second worker. Now two workers are simultaneously aligning the same sample. Both consume full memory (29.5 GB index + FASTQ + BAM sorting). Both write to different scratch EBS volumes. The first to finish will try to mark DynamoDB as `success`; the second will also try (creating a race condition). Neither worker is aware of the other.

**Fix**: Set visibility timeout to at least 12 hours. Alternatively, implement SQS heartbeat renewal: the worker periodically calls `ChangeMessageVisibility` to extend the timeout while processing is active. This prevents re-delivery for in-progress jobs regardless of processing time:

```bash
# Background heartbeat process
while kill -0 $MAIN_PID 2>/dev/null; do
    aws sqs change-message-visibility \
        --queue-url $QUEUE_URL \
        --receipt-handle $RECEIPT_HANDLE \
        --visibility-timeout 3600  # extend by 1 hour
    sleep 1800  # renew every 30 minutes
done &
HEARTBEAT_PID=$!
```

### 3.2 The Monolithic Worker Conflates Three Resource Profiles

The design runs download (network-bound), FASTQ conversion (I/O-bound), and STAR alignment (CPU + RAM-bound) in sequence on the same instance. This is simple but wasteful:

- **During download**: 64 GB RAM and 8 cores sit idle at $0.27/h (spot)
- **During FASTQ conversion**: 8 cores used partially; 64 GB RAM still largely idle
- **During STAR**: All resources finally utilized

In theory, separating stages onto different instance types (e.g., download on a t3.large, alignment on r7a.2xlarge) would be more cost-efficient. In practice, this creates FASTQ intermediate storage problems: 225 GB FASTQ per sample × 50 concurrent workers = 11.25 TB of intermediate FASTQ on S3, at $0.023/GB = $258 in storage costs alone.

**Verdict**: The monolithic approach is the correct economic choice for this pipeline. The compute waste during download/conversion is smaller than the complexity and storage costs of stage separation. However, this trade-off should be stated explicitly, not assumed.

### 3.3 DESeq2 Normalization Trigger Is Not Specified

The plan acknowledges that normalization runs once per tissue after ≥100 good-quality samples pass filtering, but the trigger mechanism is underspecified. Options:

- **Option A**: Periodic CloudWatch Events rule polls DynamoDB counts per tissue and triggers a Batch job when threshold is met
- **Option B**: Each worker, after uploading a successful count file, increments a DynamoDB atomic counter and checks if it has crossed the 100-sample threshold; if so, it invokes a Lambda function to submit the normalization job
- **Option C**: Human-in-the-loop: operator checks DynamoDB at end of run and manually triggers normalization

Option A has up to 5-minute latency and may trigger multiple jobs if polled more frequently than normalization takes. Option B requires careful atomic operations to avoid triggering normalization multiple times for the same tissue. Option C is operationally fragile.

**Recommendation**: Use Option B with a DynamoDB conditional expression to ensure exactly-once triggering per tissue. The conditional write fails if another worker already triggered normalization for that tissue:

```python
table.update_item(
    Key={'tissue': tissue},
    UpdateExpression='SET normalization_triggered = :true',
    ConditionExpression='attribute_not_exists(normalization_triggered)',
)
# If the above succeeds (no exception), trigger normalization
# If ConditionCheckFailedException → normalization already triggered
```

### 3.4 AWS Batch Was Rejected Too Quickly

The baseline plan uses a raw EC2 AutoScaling Group (ASG) with custom initialization scripts, a custom NFS server, and DynamoDB as a hand-rolled state machine. AWS Batch provides managed equivalents of almost all of these components:

| Feature | Custom EC2 + ASG | AWS Batch |
|---|---|---|
| Job queueing | SQS + custom polling | Native Batch job queue |
| Retry logic | Custom DynamoDB state | Native retry with maxAttempts |
| Spot interruption | Custom SIGTERM handler | Managed by Batch |
| Dependency between stages | Manual Lambda trigger | Job dependencies (`dependsOn`) |
| Container isolation | Custom AMI | Docker container per job |
| Logging | Custom CloudWatch agent | Native CloudWatch Logs integration |

The operational overhead of the custom EC2 approach is significant: 800+ lines of bash initialization scripts, custom NFS server management, DynamoDB state machine logic, and custom spot interruption handlers. All of this must be written, tested, and debugged.

**Challenge to the custom approach**: The published papers chose direct EC2 for "control" over early stopping and STAR index pre-loading. But both of these can be implemented in Docker containers submitted to AWS Batch. The early stopping logic is a bash script; it runs identically in a container. The STAR index can be served via EFS, which is also compatible with Batch.

**Counterargument**: AWS Batch adds job scheduling latency (1–5 minutes between job submission and execution start), which matters if the pipeline runs thousands of short jobs. For 7,250 samples averaging 45 minutes each, Batch scheduling latency is negligible. The real concern is whether Batch supports the custom EFS mount configuration and STAR initialization needed — which it does via custom AMIs and compute environment configuration.

**Verdict**: The preference for custom EC2 over Batch is not clearly justified. Teams with strong AWS operations background should evaluate Batch seriously. Teams with strong bioinformatics but limited cloud operations background should prefer Batch for reduced operational risk.

---

## 4. Resource Management: Challenges

### 4.1 EBS Storage: The 550 GB Estimate Has Almost Zero Margin

The baseline plan specifies 550 GB EBS per worker. The arithmetic for the worst-case scenario:

| Component | Size |
|---|---|
| SRA file (max) | 30 GB |
| fasterq-dump temp directory (~1× FASTQ output) | ~225 GB |
| FASTQ pair at 7.5× SRA size | 225 GB |
| STAR BAM output (if enabled) | 30–60 GB |
| STAR temp directory during sorting | 10–20 GB |
| OS and tools | ~5 GB |
| **Total worst-case with BAM** | **~545 GB** |

This leaves **5 GB of headroom** against a 550 GB volume. A single atypically large FASTQ expansion (outliers can reach 17× compression ratio, meaning 30 GB SRA → 510 GB FASTQ) would fill the disk mid-alignment, causing STAR to crash with a disk-full error. The crash will be retried, filling the disk again, until the sample is permanently failed.

**Fix 1**: Use 700 GB EBS. The additional 150 GB costs $0.012/instance/hour — negligible.

**Fix 2**: Use `--outSAMtype None` to disable BAM output entirely. If only `ReadsPerGene.out.tab` is needed for DESeq2, there is no reason to write BAM files. This saves 30–60 GB per sample and eliminates the BAM sorting RAM overhead.

```bash
STAR \
    --runThreadN 8 \
    --genomeDir /mnt/star-index \
    --readFilesIn ${SRA_ID}_1.fastq ${SRA_ID}_2.fastq \
    --outSAMtype None \              # No BAM output — saves 30-60 GB disk, ~2 GB RAM
    --quantMode GeneCounts \
    --outFileNamePrefix ${OUT_DIR}/${SRA_ID}_
```

**Fix 3**: If BAM output is required for downstream uses, store it on a temporary EBS volume that is mounted only during alignment and unmounted (and snapshotted or discarded) afterward.

### 4.2 Instance Type Benchmark May Not Generalize

The r7a.2xlarge recommendation is grounded in experimental comparison across r6a, r6i, r7a, and r7i for 50 sample batches. Two hidden assumptions in this benchmark:

**Assumption 1**: The 50-sample benchmark workload is representative of the full 7,250-sample distribution. If the benchmark samples were smaller than average, the advantage of r7a.2xlarge's 8 physical cores (vs. 4 physical cores with SMT on r6a/r6i/r7i) may not hold for very large samples where I/O bandwidth becomes the bottleneck rather than CPU core count.

**Assumption 2**: Spot availability for r7a.2xlarge in us-east-1 will remain sufficient throughout the run. Spot capacity pools are regional and time-dependent. A 22-hour run for 7,250 samples means spot availability must be sustained overnight and into the next business day. Weekend vs. weekday spot prices can differ by 20–40%.

**Mitigation**: Configure the AutoScaling Group to use a diversified spot fleet across instance types: r7a.2xlarge (primary), r6a.2xlarge (fallback), r7i.2xlarge (fallback). The performance difference between these is 5–15%, but maintaining 50 workers with fallback capacity is more important than using the theoretically optimal instance type.

### 4.3 RAM Is Tight if BAM Output Is Enabled

The r7a.2xlarge has 64 GB RAM. Memory allocation at peak:
- STAR genome index (GRCh38 r111): 29.5 GB
- STAR working memory during alignment: 2–5 GB
- STAR BAM sorting (`--limitBAMsortRAM 20000000000`): up to 20 GB
- fasterq-dump multi-thread cache: 1–3 GB
- OS and pipeline scripts: 1–2 GB
- **Total**: 53.5–59.5 GB out of 64 GB

The plan's `--limitBAMsortRAM 20000000000` setting allows STAR to use up to 20 GB for BAM sorting. Papers note that 1.7% of samples in benchmarks used >60% of the 64 GB total RAM. In a 7,250-sample run, this means ~123 samples could trigger OOM conditions.

**Fix**: If BAM output is disabled (`--outSAMtype None`), this entire concern disappears. The 29.5 GB index loads, alignment runs with minimal working memory, and the full 64 GB is more than sufficient.

---

## 5. STAR Index Distribution: Challenges

### 5.1 The NFS Cross-AZ Cost Catastrophe

The baseline plan mentions that NFS index transfer within the same AZ is free ($0.00/GB) but cross-AZ incurs $0.01/GB. This footnote deserves far more emphasis.

**Scale of the risk**: Each worker loads 29.5 GB from the NFS server when it processes its first sample (to warm the page cache). If the NFS server is in us-east-1a and some workers are launched in us-east-1b or us-east-1c (which AutoScaling may do by default to improve capacity availability):

29.5 GB × 7,250 worker-sample-pairs × $0.01/GB ≈ **$2,138 in cross-AZ data transfer fees**

This is approximately equal to the entire compute cost of the run. It is not a footnote — it is the most expensive line item in the bill if the AutoScaling Group is not pinned to the same AZ as the NFS server.

**How this can happen silently**: AutoScaling Groups spread instances across AZs by default to improve availability. The default `AZRebalancing` behavior actively moves instances between AZs. Unless the AutoScaling Group is configured with `AvailabilityZones: [us-east-1a]` and the subnets parameter includes only the subnet in us-east-1a matching the NFS server, cross-AZ placement will occur.

**Fix**: Explicitly pin all compute to the same AZ as the NFS server:

```hcl
resource "aws_autoscaling_group" "workers" {
  availability_zones = ["us-east-1a"]   # Explicitly pin; do not use vpc_zone_identifier alone
  vpc_zone_identifier = [aws_subnet.private_1a.id]  # Only 1a subnet
  ...
}
```

### 5.2 NFS Server Is a Single Point of Failure

The c6in.xlarge NFS server is a single unmanaged EC2 instance. If it fails (hardware failure, OS kernel panic, accidental termination, Spot interruption if run as Spot), all workers simultaneously lose access to the STAR genome index and their alignment processes crash.

**Recovery path**: Workers would need to re-mount NFS (if the server is automatically restarted) or fall back to copying the index from S3. Neither is implemented in the baseline plan. Workers would simply hang waiting for NFS I/O to complete, requiring manual intervention.

**Mitigations**:
1. Run the NFS server as On-Demand (not Spot) — the cost is ~$0.27/h × 24h = $6.50; acceptable
2. Implement a health check Lambda that pings the NFS server every 5 minutes and auto-terminates-and-relaunches it on failure (index is on EBS, which persists across instance termination/relaunch)
3. Consider EFS as a managed alternative: auto-heals, no SPOF, slightly higher latency than EC2 NFS

### 5.3 The "14-Minute Index Load Time" Claims Warrant Scrutiny

The baseline plan states that 50 workers concurrently loading the 29.5 GB index from NFS takes ~8.3 minutes per worker (index loaded into RAM). This is plausible but raises a question:

If S3 to EC2 within the same region is free (no egress charges) and sustained download from S3 is ~1–2 GB/s per instance, copying 29.5 GB from S3 to local EBS would take ~15–30 seconds — potentially faster than NFS loading. Why is NFS preferred?

**Possible explanations**:
1. The 14 minutes includes waiting for the STAR process to initialize (map index pages into virtual memory, not just copy the files)
2. NFS avoids writing 29.5 GB to local EBS on every worker launch, preserving EBS space and reducing write amplification
3. The papers tested NFS and it worked; copying from S3 was not benchmarked

**Challenge**: The S3-copy approach should be formally benchmarked. If it is comparable to NFS loading time, it eliminates the NFS server SPOF entirely and simplifies the architecture at minimal cost. The bandwidth for 50 workers simultaneously copying from S3 is not a concern — S3 scales to extremely high aggregate throughput.

### 5.4 EFS as a Managed Alternative

Amazon EFS provides a managed NFS service that auto-heals, scales automatically, and eliminates the SPOF risk. For the STAR index (29.5 GB), EFS One Zone costs approximately:
- Storage: 29.5 GB × $0.16/GB-month = $4.72/month
- Throughput: For 50 workers loading simultaneously at EFS Bursting mode throughput, burst credits would deplete quickly. EFS Provisioned Throughput at 500 MB/s costs ~$180/month

The throughput cost makes EFS prohibitively expensive for simultaneous index loading. However, because the index is read-once per worker instance launch (not per sample), the actual EFS throughput cost for 50 workers loading sequentially (staggered over the run) is much lower.

**Verdict**: EFS One Zone with bursting mode is a reasonable alternative if the cross-AZ risk of EC2 NFS is a concern. Pin EFS to a single AZ (One Zone storage class) and restrict workers to that AZ.

---

## 6. Error Handling: What the Plan Gets Wrong

### 6.1 "Spot Interruption Is Handled by SQS Retry" Is Incomplete

The plan treats spot interruption as a simple retry: the SQS message becomes visible again after the visibility timeout, and another worker picks it up. This is correct but glosses over several failure modes:

**Problem 1 — Partial state in DynamoDB**: If a worker sets `status=processing` in DynamoDB at the start of a sample and then is interrupted, the next worker to pick up the same SRA ID from SQS will see `status=processing`. The plan says workers check for `status=success` and skip, but does not specify behavior when `status=processing`. If the next worker proceeds (assuming the previous worker died), this is correct — but if the next worker skips, the sample is permanently abandoned.

**Resolution**: Workers must treat `status=processing` from a different instance as stale and overwrite it. Include a `last_heartbeat` timestamp in DynamoDB; if it is >30 minutes old for a `processing` status, treat it as interrupted and proceed.

**Problem 2 — fasterq-dump temp files on dead instance**: When a spot instance is terminated, its EBS volume is also deleted (by default). Any partially downloaded SRA files or partially converted FASTQ files are lost. This is expected and handled by the SQS retry. But if the new worker tries to process the same sample, it starts from scratch (full re-download). This is correct behavior but implies the expected retry cost is the full sample cost, not a fractional cost.

**Problem 3 — SQS message is NOT automatically returned on spot interruption**: The SQS visibility timeout must expire before the message becomes available again. If the timeout is set to 12 hours (fixing issue 3.1), a spot-interrupted sample will not be retried for 12 hours. This is acceptable for pipeline correctness but significantly delays the pipeline's ability to reclaim that work. Consider visibility timeout renewal via heartbeat (as recommended in section 3.1) — the heartbeat stops when the instance is terminated, allowing SQS to reclaim the message much faster.

### 6.2 NCBI SRA Toolkit S3-Direct Access Configuration Is a Hidden Dependency

The SRA Toolkit's `prefetch` command by default routes downloads through NCBI's HTTPS endpoints. When run on AWS in us-east-1, it should automatically detect and use NCBI's S3 mirror (`s3://sra-pub-run-odp`), which is hosted in us-east-1. However, this detection requires specific configuration in `~/.ncbi/user-settings.mkfg`:

```
/repository/remote/main/AWS/access = "enabled"
/repository/remote/main/AWS/root = "s3://sra-pub-run-odp"
```

Without this, `prefetch` may fall back to HTTPS downloads from NCBI's servers in Bethesda, Maryland — incurring egress costs, experiencing HTTPS throttling, and downloading at 10–50× slower speeds. The baseline plan mentions that SRA data is "hosted on AWS in us-east-1 (same region), eliminating egress charges" but does not specify how to configure the toolkit to use S3-direct access.

**This is a hidden dependency** that must be included in the worker AMI bake or Docker container setup. Missing it could increase download times by 10× and add unexpected egress costs.

### 6.3 The Dead-Letter Queue May Grow Silently

The plan routes messages failing 3 attempts to a DLQ with "a daily CloudWatch alarm." But what constitutes a failed attempt is ambiguous:

- Worker crashes before deleting the message → SQS counts this as a failed delivery
- Worker successfully downloads but alignment fails, marks DynamoDB as `alignment_error`, and deletes the SQS message → **this does NOT go to DLQ**

The DLQ only catches samples where the SQS message was never deleted (i.e., worker crashes). Samples where the worker successfully processed (even if alignment failed) will be marked as failed in DynamoDB but will NOT appear in the DLQ. The DLQ alarm is therefore not a reliable indicator of pipeline health — it only catches infrastructure failures, not bioinformatics failures.

**Fix**: Create a separate monitoring query: count of `status IN (alignment_error, download_failed, oom_error)` per tissue in DynamoDB, alert if any tissue has >10% failure rate relative to its total sample count.

### 6.4 No Handling for Corrupt SRA Files That Pass fasterq-dump

Some SRA files are metadata-valid but contain truncated or corrupted read data. `fasterq-dump` may succeed (exit code 0) with a partial FASTQ output. STAR would then align partial data, producing an abnormally low total read count without necessarily flagging a low mapping rate. The sample would pass quality filtering and be included in the atlas with misleading count data.

**Mitigation**: After `fasterq-dump`, validate that the output FASTQ contains at least N million reads (N = 5 million for atlas quality). If below threshold, discard the sample:

```bash
READCOUNT=$(wc -l < ${SRA_ID}_1.fastq)
READS=$(( READCOUNT / 4 ))  # FASTQ: 4 lines per read
if [ "$READS" -lt 5000000 ]; then
    echo "Insufficient reads: ${READS} < 5,000,000 threshold"
    mark_sample_as "insufficient_reads" in DynamoDB
    exit 0
fi
```

---

## 7. Quality Filtering: The 30% Mapping Rate Threshold Is Unjustified

### 7.1 The Threshold Is Arbitrary and Tissue-Agnostic

The 30% mapping rate threshold for early stopping is presented as validated in the papers. However, this validation is against a specific workload distribution — it may not generalize:

**Tissues with known alignment challenges**:
- **Lymphocytes and immune cells**: V(D)J recombination in T-cell receptor (TCR) and immunoglobulin (Ig) genes creates highly diversified sequences not present in GRCh38. Lymphoid tissue samples may legitimately map at 50–70% even with perfect data.
- **Highly fibrous tissues** (smooth muscle, connective tissue): These tissues have lower transcriptional activity than metabolically active tissues; read counts may be genuinely lower without being pathological.
- **Samples from disease states**: A tumor sample mislabeled as normal tissue may have chromosomal rearrangements that genuinely produce lower mapping rates.

**The 30% threshold would retain these samples** (they likely map at >30% even with challenges) while discarding genuinely low-quality samples. But the threshold logic is designed assuming "bulk RNA-seq should map at >70% to GRCh38" — this may be overly generous for diverse tissue types.

**A more defensible approach**: Tissue-specific thresholds derived from GTEx or the papers' own mapping rate distributions per tissue. At minimum, log the full mapping rate distribution and apply the threshold as a configurable parameter, not a hardcoded constant.

### 7.2 Early Stopping After 10% of Reads May Miss Batch-Specific Effects

The early stopping checks mapping rate after 10% of reads are processed. For a 50-million-read sample, this is 5 million reads. If the first 10% of reads in the FASTQ file happen to be higher quality (some sequencers output reads in quality order, or the first reads in a FASTQ are from a specific library type), the mapping rate at 10% may not represent the full-run mapping rate.

**Risk**: A sample that would map at 25% globally (correctly rejected) might show 35% mapping at the 10% mark (incorrectly retained). The early stopping check at 10% provides false confidence. Papers report 23% CPU savings from early stopping; this estimate should be treated as an upper bound.

### 7.3 Mapping Rate Alone Is an Insufficient Quality Metric

A sample can have:
- High mapping rate (80%) but extremely low read count (100,000 total reads → 80,000 mapped) → too shallow for reliable count estimates
- High mapping rate (80%) but 90% PCR duplicates → inflated counts from library complexity collapse
- High mapping rate (75%) but 60% multi-mappers → ambiguous gene assignments that inflate or deflate counts

The plan uses only the "uniquely mapped reads %" from STAR's `Log.final.out`. This misses:
- Multi-mapper proportion (STAR reports `% of reads mapped to multiple loci`)
- Total input read count (STAR reports `Number of input reads`)
- PCR duplicate rate (requires `samtools flagstat` or `picard MarkDuplicates`)

**Minimum additional filters**:
1. Total input reads ≥ 5 million (prevents shallow-sequencing samples)
2. Uniquely mapped reads ≥ 30% (current filter — keep)
3. Optionally: multi-mapper rate ≤ 30% (prevents highly repetitive regions from dominating counts)

### 7.4 Tissue Quota Failure Modes Are Not Addressed

The plan queues up to 400 SRA IDs per tissue to obtain 100–200 good-quality samples. This assumes a 25–50% acceptance rate. But acceptance rates vary dramatically by tissue type:

- **Liver tissues**: Heavily represented in SRA (thousands of bulk RNA-seq runs from liver disease studies); 50–70% acceptance rate likely
- **Retina**: Much less common in SRA; possibly <100 total qualifying runs exist for paired-end human retina RNA-seq; 400 queued may not be achievable
- **Neutrophils**: Short-lived cells with specific collection protocols; many "neutrophil" SRA entries are ATAC-seq or ChIP-seq mislabeled; acceptance rate may be <20%

**What happens if a tissue reaches only 60 good-quality samples out of 400?**

The plan does not specify:
- Is the tissue included in the atlas with 60 samples (below the 100-sample minimum)?
- Is a second sampling pass done to find more SRA IDs?
- Is the tissue excluded from the atlas?
- Does this affect the normalization step (DESeq2 with 60 samples may be unreliable)?

This is a critical gap. The entire atlas use case depends on having 20 tissue types with adequate sample coverage.

---

## 8. Cost Estimation: Where the Budget Can Explode

### 8.1 The Cross-AZ NFS Cost (Revisited)

As established in section 5.1: if workers are placed in different AZs from the NFS server, the cost of loading the 29.5 GB index across all workers is ~$2,138. This must be mitigated by explicit AZ pinning.

### 8.2 BAM Output Is Enabled in the Reference Architecture

The baseline STAR command includes `--outSAMtype BAM SortedByCoordinate`. If BAM files are produced:
- Average BAM size: ~3–10 GB per sample (5 GB estimate)
- 7,250 samples × 5 GB = 36.25 TB of BAM output
- S3 storage at $0.023/GB-month: **$834/month** ongoing
- Or if deleted after upload: $0 storage but 36.25 TB of PUT/GET traffic

**If BAM output is not disabled, the pipeline as described will not work within the described storage budget.** The plan mentions BAM files in the data flow diagram but does not explicitly say to delete them. The phrase "BAM files can optionally be discarded" is not sufficiently emphatic — they must be discarded.

**Fix**: Either use `--outSAMtype None` (recommended) or explicitly add `rm -f ${OUT_DIR}/*.bam` immediately after uploading `ReadsPerGene.out.tab`.

### 8.3 EBS Costs Are Understated in the Baseline

The baseline estimates EBS cost as "550 GB × 50 instances × 22h runtime." But:
1. EBS volumes are billed per GB-month, not per GB-hour
2. If AutoScaling launches instances sequentially (not all at once), many instances run for less than 22h
3. If 700 GB is used instead of 550 GB (recommended), cost increases by 27%

More importantly: the baseline EBS estimate is ~$66 total. If the run requires 100 workers (not 50) due to spot availability issues, EBS cost doubles to ~$132. This is still minor relative to compute.

### 8.4 Realistic Total Cost Estimate

| Component | Baseline Estimate | Critical Estimate | Notes |
|---|---|---|---|
| Compute (EC2 spot) | ~$298 | $280–400 | Spot price fluctuation ±30% |
| EBS storage (700 GB) | ~$66 | $80–120 | 700 GB recommended; 100 workers possible |
| NFS server (On-Demand) | ~$5 | $5–10 | On-demand required (not spot) |
| S3 storage + requests | ~$3 | $5–15 | Logs + metadata grow with debugging |
| DynamoDB | ~$1 | $3–10 | On-demand pricing with 7,250+ writes |
| SQS | <$1 | $1–3 | Heartbeat renewals add API calls |
| CloudWatch | ~$2 | $10–30 | Custom metrics at scale add up |
| Index build (one-time) | not listed | $10–20 | r6a.8xlarge for ~2h |
| Testing and failed runs | not listed | $30–80 | 3-phase testing recommended |
| **Total** | **~$376–480** | **~$430–700** | Cross-AZ NFS adds $2,138 if unmitigated |

The critical estimate is higher due to realistic contingency planning. The cost range of $430–700 is achievable with aggressive spot pricing and correct AZ pinning. Without AZ pinning, add $2,138. Without spot instances, multiply compute by 3× (~$840–1,200 on-demand).

---

## 9. Scientific Validity: The Deepest Risks

### 9.1 Batch Effects: The Elephant in the Room

This pipeline aggregates RNA-seq samples from hundreds of independent research groups, sequencing centers, and time periods. Even with identical STAR alignment parameters, the resulting count matrices will contain systematic non-biological variation driven by:

- **Library preparation protocol**: PolyA selection vs. ribosomal RNA depletion capture different RNA species and produce different count profiles for the same tissue
- **RNA extraction quality**: RIN (RNA Integrity Number) affects the proportion of degraded RNA; low-quality extractions produce 3'-biased counts
- **Sequencing depth**: 10M reads vs. 100M reads; DESeq2 size factor normalization corrects for depth, but shallow samples have higher measurement noise
- **Sequencing platform generation**: HiSeq 2000 (2012) vs. NovaSeq 6000 (2022) have different base-calling error profiles
- **Read length**: 50 bp vs. 150 bp reads affect multi-mapper rates and alignment ambiguity

**DESeq2's size factor normalization corrects for read depth differences but NOT for any of the above batch effects.** The resulting "atlas" may reflect technical variation as strongly as biological tissue differences. This is the fundamental scientific limitation of any atlas built from heterogeneous public data.

**Minimum mitigation**:
- Log library preparation strategy (`LIBRARY_SELECTION` from SRA metadata: `cDNA`, `PCR`, `size fractionation`) and include in output metadata
- Log sequencing instrument (`INSTRUMENT_MODEL` from SRA metadata)
- Log read length (from FASTQ headers or SRA metadata)
- Make all metadata available alongside the normalized count matrices

**Advanced mitigation**: Apply ComBat-seq (batch correction method that preserves the count distribution for DESeq2 compatibility) as a post-processing step, using sequencing center or protocol as the batch covariate.

### 9.2 DESeq2 May Be the Wrong Tool for Atlas Normalization

DESeq2's size factor estimation (using the geometric mean of read counts across samples) is designed for within-experiment differential expression analysis. The geometric mean assumption works well when:
1. All samples come from the same experimental context (same lab, same extraction protocol)
2. Only a minority of genes are differentially expressed between groups
3. The reference distribution (unaffected genes) is stable

For cross-tissue, cross-lab atlas data, assumptions 1 and 2 are violated. Liver and heart muscle have completely different transcriptional programs — the majority of highly expressed genes differ. Liver-specific albumin, heart-specific troponin, and brain-specific synaptic proteins create a situation where the geometric mean is dominated by tissue-specific expression rather than constitutive housekeeping genes.

**Result**: Size factors estimated from cross-tissue data may be driven by tissue-type rather than library size, introducing biological information into the normalization factor (which is supposed to be a purely technical correction).

**More appropriate alternatives for atlas normalization**:
1. **CPM (Counts Per Million)**: Simple, tissue-agnostic; does not require distributional assumptions
2. **TMM (Trimmed Mean of M-values)**: Used by edgeR; more robust to highly expressed outlier genes
3. **Per-tissue DESeq2**: Run DESeq2 separately on each tissue's samples (as stated in the plan) — this is actually correct if samples within each tissue come from similar enough protocols
4. **scran-like pooling normalization**: For highly heterogeneous samples within a tissue, OSCA-recommended approaches may be more robust

**The plan actually does this correctly** (per-tissue DESeq2, not cross-tissue) — but this is not stated clearly enough. The plan must explicitly state that normalization is performed independently per tissue and that cross-tissue comparison requires additional normalization steps not included in this pipeline.

### 9.3 The Atlas Requires Validation Against Known References

Processing 7,250 samples and producing normalized count matrices does not constitute a validated atlas. Without biological validation, the atlas could be:
- Technically correct (aligned, counted, normalized) but scientifically incorrect (systematic bias from metadata false positives)
- Missing tissue-specific marker gene expression (indicating wrong tissue annotation in SRA)
- Dominated by batch effects that mask genuine tissue differences

**Minimum validation**:
1. Check that liver-specific genes (ALB, APOB, CYP3A4) are among the highest-expressed in liver samples
2. Check that heart-specific genes (MYH7, TNNT2, ACTC1) are highest in heart muscle
3. Compute correlation of median tissue expression with GTEx v10 per-tissue medians — expect r > 0.85
4. Verify that the 20 tissues separate cleanly in PCA (tissue type should explain >50% of variance if biological signal dominates technical noise)

### 9.4 Genome Annotation Version Lock

The plan uses Ensembl GRCh38 Release 111. Gene IDs, coordinates, and gene models change between releases. A downstream researcher using Release 113 will have gene ID mismatches when cross-referencing the atlas. All outputs must include the annotation version in their metadata:
- S3 key prefix: `s3://atlas-results/GRCh38_r111/counts/{tissue}/`
- Each count file header: `# Genome: GRCh38, Ensembl Release 111, GTF: Homo_sapiens.GRCh38.111.gtf`

This is not mentioned in the baseline plan and is a scientific reproducibility requirement.

---

## 10. Testing Approach: Challenges

### 10.1 The Smoke Test Validates Infrastructure but Not Biology

The proposed 5-file smoke test validates that:
- STAR runs and produces output
- DynamoDB tracks state
- S3 uploads succeed

It does NOT validate:
- That `--quantMode GeneCounts` + GTF produces correct gene-level counts (not just junction stats)
- That count column selection (stranded vs. unstranded) is correct
- That DESeq2 size factor estimation converges on 5 samples (it may not — DESeq2 typically requires ≥2 samples per condition, but normalization can fail with very few samples)
- That the resulting TSV has the correct gene ID format (ENSEMBL IDs from GTF, not gene names)

**Add**: A "golden set" validation step — process 3–5 samples where expected results are known (e.g., samples from the same study used in GTEx, where reference TPM values are published). Compare STAR-counted, DESeq2-normalized values against the reference. Acceptable deviation: ≤5% for the top 100 expressed genes.

### 10.2 Spot Interruption Testing Is Specified but Not Automated

The medium-scale test mentions "manually terminate 1 worker, confirm the interrupted sample is re-processed." This is a good idea but needs to be automated to be reproducible:

```bash
# Automated spot interruption simulation
INSTANCE_ID=$(aws ec2 describe-instances --filters ... | jq -r '.Reservations[0].Instances[0].InstanceId')
# Simulate 2-minute warning
aws ec2 terminate-instances --instance-ids $INSTANCE_ID
sleep 90  # Wait for SQS visibility timeout + retry
# Verify sample is re-queued and processed
aws dynamodb get-item --table-name atlas-pipeline-state --key '{"sra_id": {"S": "SRR_TEST_ID"}}'
```

### 10.3 The Medium-Scale Test Does Not Cover the NFS Bottleneck

The medium-scale test uses 10 workers with the NFS server. The papers tested NFS with 50 workers concurrently loading the index. Ten workers is insufficient to validate NFS throughput behavior. Include a test with 50 workers loading simultaneously to measure index transfer latency and NFS server CPU/network utilization.

### 10.4 Testing Should Validate the Failure Path

The test plan validates happy-path processing but does not systematically test failure paths:
- **Inject a known-bad SRA ID** (one that returns 403 from NCBI): verify DLQ routing after 3 retries
- **Inject a deliberately low-quality SRA file** (non-human data with low expected mapping): verify early stopping triggers and sample is marked `low_quality`
- **Fill the EBS disk mid-run**: Verify the worker crashes cleanly, the SQS message becomes visible, and a new worker successfully processes the sample on a fresh instance

---

## 11. Operational Risks Not Addressed in the Baseline

### 11.1 AWS Service Quota Limits

At 200 concurrent EC2 spot instances (which the plan allows via `max_workers=100`, each with 8 vCPUs = 800 vCPUs, but up to `max_workers=100` means 800 spot vCPUs):
- **EC2 Spot Instance Requests for r7a.2xlarge**: Default quota in us-east-1 is typically 1,152 total vCPUs for Spot Instances across all instance types. 100 × r7a.2xlarge × 8 vCPUs = 800 vCPUs — likely within quota, but marginal.
- **EBS volume quota**: 100 workers × 700 GB = 70 TB of EBS. Default quota is 300 TB. No issue.
- **SQS message throughput**: No concern for this scale.

**Action required before the run**: Check and if necessary request quota increases for r7a.2xlarge spot vCPUs via AWS Service Quotas console. This takes 1–3 business days.

### 11.2 Terraform State Management

The plan proposes Terraform for infrastructure. If the Terraform state file is stored locally (the default), a team member's laptop failure, credential rotation, or accidental `terraform destroy` could leave infrastructure in an inconsistent state — particularly dangerous if the NFS server is destroyed mid-run.

**Required**: Remote state backend with state locking:

```hcl
terraform {
  backend "s3" {
    bucket         = "atlas-terraform-state"
    key            = "star-pipeline/terraform.tfstate"
    region         = "us-east-1"
    dynamodb_table = "atlas-terraform-lock"  # State locking
    encrypt        = true
  }
}
```

### 11.3 NCBI API Rate Limiting During SRA ID Collection

Before any workers start, a coordinator script queries NCBI Entrez API for SRA IDs matching each tissue type. NCBI limits unauthenticated Entrez API requests to 3/second and authenticated requests (NCBI API key) to 10/second. Querying 20 tissues with up to 400 SRA IDs each = 8,000 SRA IDs to retrieve. This is achievable within minutes with an API key but may be throttled or rate-limited without one.

**Required**: Register for an NCBI API key (free, instant) and include it in the coordinator script configuration.

### 11.4 The Custom AMI Must Be Version-Locked

The worker AMI bundles STAR 2.7.10b, SRA Toolkit 3.x, R 4.x, and DESeq2. All of these versions must be locked and documented. Rebuilding the AMI with updated software (e.g., STAR 2.7.11a) would produce a different index (requiring a rebuild) and potentially different alignment results.

The AMI ID must be version-controlled alongside the Terraform code. If the AMI is ever rebuilt, the STAR index must also be rebuilt (the index is specific to the STAR version that built it — loading an index built with 2.7.10b into STAR 2.7.11a may produce errors or silently degraded results).

---

## 12. Assumptions the Plan Takes as Self-Evident

The following assumptions are embedded in the plan without explicit justification:

| Assumption | Potential Failure Mode | Mitigation |
|---|---|---|
| "SRA metadata accurately identifies human paired-end Illumina RNA-seq" | 10–20% false positive rate is known; non-human samples, single-cell samples, ATAC-seq mislabeled as RNA-seq all exist | Metadata filtering + mapping rate filter are the actual quality gates; acknowledge this explicitly |
| "The Ensembl GRCh38 Release 111 GTF covers all relevant genes" | Tissue-specific non-coding RNAs, novel splice variants, and pseudogene loci are incompletely annotated | This is inherent to any reference-based approach; document as a known limitation |
| "Workers will process one sample per instance lifetime" | If per-sample processing time is short (< 30 min for small files), a single instance may process many samples, accumulating scratch EBS data if cleanup fails | Implement aggressive cleanup verification: assert EBS usage returns to baseline after each sample |
| "50 Spot workers × r7a.2xlarge is the optimal configuration" | Varies with AWS capacity. If spot unavailable, fallback to on-demand triples cost | Configure diversified spot pool; set hard budget cap in AWS |
| "The S3 bucket for NCBI SRA data is freely readable from us-east-1" | NCBI open data policy applies; however, authentication requirements or bucket policy changes could block access | Verify access before the run; test `prefetch` on the exact SRA toolkit version used in the AMI |
| "DynamoDB on-demand pricing scales linearly with request volume" | At 7,250 samples × 20 DynamoDB operations each = 145,000 writes + reads. On-demand cost is ~$0.00025/WRU = $36 for writes alone | This is higher than the "$1" estimate in the baseline plan; the correct estimate is $30–50 for DynamoDB |
| "The NCBI SRA S3 mirror is in us-east-1 with no egress costs" | Correct as of 2024; however, the NCBI data architecture could change | Verify current configuration; include a cost buffer for unexpected egress |

---

## 13. Summary of Critical Findings

### Must Fix Before Any Infrastructure Work

1. **Do not use the HPC SLURM scripts as reference.** Write STAR and DESeq2 invocations from scratch. The `star.slurm` uses single-cell mode; the DESeq2 script uses Salmon input.

2. **Add `--sjdbGTFfile` to STAR index generation.** Without it, `--quantMode GeneCounts` produces junction stats, not gene counts.

3. **Set SQS visibility timeout to ≥12 hours** or implement SQS heartbeat renewal. 90 minutes causes duplicate processing for large samples.

4. **Pin all workers to the same AZ as the NFS server.** Cross-AZ index transfer at $0.01/GB × 29.5 GB × 7,250 activations = $2,138 budget overrun.

5. **Disable BAM output with `--outSAMtype None`.** Enabling BAM files will fill EBS and generate TBs of S3 storage costs for files that are not needed for the atlas.

### Must Fix Before Full-Scale Run

6. **Configure SRA Toolkit for S3-direct access** in the worker AMI (`/repository/remote/main/AWS/root = s3://sra-pub-run-odp`).

7. **Use 700 GB EBS instead of 550 GB.** The 550 GB estimate has <5 GB margin for worst-case outliers.

8. **Add minimum read count filter** (≥5M reads) alongside the mapping rate filter.

9. **Check EC2 spot vCPU quotas** before the run; request increases 3 days in advance if needed.

10. **Stagger worker startup** (random sleep 0–120 seconds) to prevent NFS server thundering-herd at scale.

### Should Fix for Scientific Credibility

11. **Log all SRA metadata** (library prep protocol, instrument model, read length) per sample as provenance.

12. **Validate atlas outputs against GTEx** for at least 3 tissues before publishing.

13. **Document per-tissue DESeq2 normalization explicitly** — results are not cross-tissue comparable without additional normalization.

14. **Define tissue quota fallback policy** — what to do if a tissue achieves fewer than 100 good-quality samples.

15. **Add Terraform remote state backend** with S3 + DynamoDB locking before deploying any infrastructure.

### Good Design Decisions That Should Not Be Changed

- **r7a.2xlarge** for workers: benchmark-validated for this workload
- **SQS + AutoScaling** for job dispatch: proven at scale for this exact pipeline
- **Ensembl Release 111** (not 108): 12× smaller index, <1% mapping rate difference
- **Early stopping at 30% mapping rate after 10% of reads**: validated as cost-effective filter
- **DynamoDB for idempotency**: essential for correct spot interruption handling
- **Single-AZ deployment**: eliminates cross-AZ transfer costs (if correctly implemented)
- **Per-tissue DESeq2 normalization**: statistically correct for within-tissue analysis

---

## 14. Self-Assessment

### Blind Spots in This Review

**a) Downstream atlas consumption**: This review focused on correctness and infrastructure. How will the atlas actually be consumed — as a web service, downloadable HDF5 files, a queryable database? The data delivery and access model is not addressed, yet it is critical for the atlas to have scientific value.

**b) Long-term maintenance**: What happens when Ensembl Release 112 is published? When a new tissue type needs to be added? When a systematic error is found in 200 samples and they must be reprocessed? The plan treats the run as a one-time batch with no maintenance lifecycle.

**c) Regulatory and data governance**: SRA data is publicly available, but it originates from human subjects. Some studies may have consent restrictions that limit reuse. The plan does not address how SRA IDs are screened for data use restrictions, which could be a legal and ethical compliance requirement depending on the intended use of the atlas.

### Areas of Low Confidence

**a) NCBI rate limiting in practice**: The real-world behavior of `prefetch` at 50-100 concurrent workers hitting NCBI S3 simultaneously is not well-documented. The papers' benchmarks presumably avoided this problem (the papers show efficient download rates), but the mechanism is not explained.

**b) Spot interruption rate under sustained load**: The estimate of <1% weekly interruption rate for r7a.2xlarge is from AWS Spot Instance Advisor, which shows historical data. During a 22-hour run, particularly if scheduled during peak AWS demand periods, instantaneous interruption rates could be significantly higher.

**c) DESeq2 convergence on heterogeneous samples**: DESeq2's iterative size factor estimation (`estimateSizeFactors`) can fail to converge if there are extreme outliers in the count matrix. For a tissue with 200 samples from wildly different experimental origins, this may require manual intervention or custom normalization parameters.
