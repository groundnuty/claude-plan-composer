# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Critical Review

> **Analytical stance**: This document is written as a systematic devil's advocate. Every major design decision is challenged, hidden risks are surfaced, and weak assumptions are named. Where a decision is defensible, the defence is stated; where it is indefensible, a concrete alternative is offered. The objective is not to reject the approach but to expose what will cause it to fail before it is built — or built and run at cost.

---

## 1. Proposed Architecture — Summary Before Critique

The recommended design (based on experimental validation in published literature for this exact pipeline) follows this data path:

```
NCBI SRA (public S3, us-east-1)
  → prefetch / fasterq-dump → .sra → paired FASTQ
  → STAR 2.7.10b (--quantMode GeneCounts) → ReadsPerGene.out.tab
  → DESeq2 (R) → normalized_counts_{tissue}.tsv
```

**AWS infrastructure components:**

| Component | Service | Role |
|---|---|---|
| Job queue | SQS Standard Queue | Distributes SRA IDs to workers |
| Workers | EC2 Spot AutoScaling Group (r7a.2xlarge) | Runs 3-stage pipeline per sample |
| Index server | EC2 c6in.xlarge (NFS) | Serves 29.5 GB STAR index over network |
| State tracking | DynamoDB | Deduplication, failure counts, status |
| Results | S3 | STAR count files, normalized matrices, logs |
| Monitoring | CloudWatch | Mapping rates, queue depth, disk, CPU |
| IaC | Terraform | Reproducible full-stack deployment |
| Normalization | EC2 r6i.xlarge / AWS Batch | Per-tissue DESeq2 job after quota met |

**Key design parameters:**
- **Instance type**: r7a.2xlarge (8 vCPU / 8 physical AMD EPYC cores, 64 GB RAM)
- **STAR genome index**: Ensembl GRCh38 Release 111 toplevel (29.5 GB)
- **EBS scratch per worker**: 550 GB, GP3, 500 MiB/s
- **Worker count**: up to 50–100 (AutoScaling)
- **SQS visibility timeout**: 90 minutes
- **Quality threshold**: 30% minimum uniquely mapping reads
- **Estimated total cost**: ~$376–$480

This architecture is presented as well-validated by Kica et al. (2024, 2025). The critical challenge begins here.

---

## 2. The HPC Reference Scripts Do Not Match the Described Pipeline

The prompt states: *"The `star_pipeline/` directory contains the original HPC (SLURM) scripts that implement this pipeline on a traditional cluster."* Before designing the AWS version, these scripts must be read critically — not treated as a reliable reference.

### 2.1 `star.slurm` Runs Single-Cell Mode, Not Bulk RNA-seq

The STAR invocation in the HPC reference script contains:

```bash
STAR --genomeDir "$INDEX" \
     --readFilesIn "$DIR_DATA"/"$i"_2.fastq "$DIR_DATA"/"$i"_1.fastq \
     --soloCBwhitelist None \
     --soloType CB_UMI_Simple \   # ← STARsolo: single-cell barcode/UMI mode
     --outSAMtype BAM SortedByCoordinate \
     --outSAMattributes CR UR CY UY CB UB \
     --outFileNamePrefix STAR_"$i"
```

`--soloType CB_UMI_Simple` invokes **STARsolo** — STAR's single-cell RNA-seq module. This is fundamentally incompatible with `--quantMode GeneCounts` (bulk RNA-seq). The two modes produce different output formats, use different cell-barcode/UMI-aware logic, and assume different library preparation protocols. The prompt explicitly describes `--quantMode GeneCounts`; the HPC scripts run single-cell mode.

**Implication**: The existing SLURM scripts were written for a different (or earlier) experiment and cannot be lifted-and-shifted to AWS. The AWS design must use `--quantMode GeneCounts` as described in the prompt and in the published papers. **The HPC scripts are a misleading reference, not a reliable starting point.** Building the AWS pipeline by adapting these scripts without correction would produce scientifically invalid output.

### 2.2 The DESeq2 Script Imports Salmon Output, Not STAR Counts

The normalization script contains:

```r
txi = tximport(files, type="salmon", tx2gene=tx2gene)
dds = DESeqDataSetFromTximport(txi, colData=colData, design=~condition)
```

This script is written to consume **Salmon pseudo-alignment output** (`quant.sf` files), not STAR `ReadsPerGene.out.tab` files. The normalization stage requires a complete rewrite for STAR-based inputs — the correct approach is `DESeqDataSetFromMatrix()` with the raw count matrix assembled from STAR outputs.

Additionally, the script contains a syntax error (`estimate\nSizeFactors(dds)` broken across a line) and a hardcoded Windows-style path. This script cannot run as-is on AWS.

### 2.3 `sra.slurm` Uses the Legacy `fastq-dump`, Not `fasterq-dump`

The HPC script uses `fastq-dump --split-files` — the older, single-threaded SRA conversion tool. The best-practice recommendation (and the prompt description) is `fasterq-dump`, which uses parallel I/O and is ~4× faster. This distinction matters for EBS scratch space sizing: `fasterq-dump` requires more temporary space during conversion (see §5.2), but processes faster. Instance sizing based on `fastq-dump` timings would be incorrect.

**Critical verdict**: The `star_pipeline/` directory is a *starting point for understanding data flow*, not a reliable specification. The AWS plan must be derived from the published papers and the prompt description, not the SLURM scripts.

---

## 3. Pipeline Orchestration

### 3.1 Recommended Design: SQS + EC2 AutoScaling

The proposed pattern — SQS queue, EC2 AutoScaling, DynamoDB state tracking — is well-validated by the literature for this exact workload. Each worker loop:

1. Receives one SRA ID from SQS
2. Checks DynamoDB for prior completion → skip if already successful
3. Runs: `prefetch` → `fasterq-dump` → STAR → upload to S3
4. Updates DynamoDB, deletes SQS message
5. Loops to fetch next SRA ID

**This is the right architecture.** The following challenges are not rejections but improvements.

### 3.2 Challenge: SQS Visibility Timeout Is 90 Minutes — This Is Too Short

The proposed 90-minute visibility timeout assumes alignment completes within 90 minutes. For the median file (~2.5 GB SRA → ~19 GB FASTQ), alignment takes roughly 20–40 minutes at 8 threads. But the dataset includes files up to 30 GB SRA, which expand to up to 225 GB FASTQ (at a 7.5× average, with rare 17× outliers). For a 30 GB SRA file:

- Download (~500 MB/s from NCBI S3): ~60 seconds
- `fasterq-dump` conversion: 30–60 min (30 GB SRA → 225 GB FASTQ, 8 threads)
- STAR alignment: 4–8 hours for 225 GB of paired-end reads

Total worst-case: **~9–10 hours per sample**. A 90-minute visibility timeout means another worker will start re-processing the same sample after 90 minutes, while the original is still running. This creates **duplicate processing**, conflicting DynamoDB writes, and wasted compute.

**Fix**: Set SQS visibility timeout to at least **12 hours**. If 12 hours feels too long for queue visibility, implement visibility timeout renewal via a heartbeat: the worker calls `ChangeMessageVisibility` every 30 minutes while processing. This prevents the message from becoming visible again while the original worker is still alive.

**Note on the counterargument**: One might argue that 90% of files complete in under 90 minutes, so the timeout covers most cases. This is incorrect reasoning: the remaining 10% of large files are the ones most likely to produce the richest transcriptomics signal (deeply sequenced samples). Setting the timeout for the common case at the expense of the tail is an optimization that produces correctness errors, not just inefficiency.

### 3.3 Challenge: Monolithic Workers Waste Money on Cheap Tasks

The design runs download, conversion, and alignment in sequence on the same r7a.2xlarge instance ($0.24–0.30/h spot). The download phase is purely network-bound — zero CPU utilization, zero benefit from 64 GB RAM. For the average file, download takes ~5–10% of total processing time. This wastes expensive memory-optimized capacity during idle CPU periods.

**The counterargument (and why it holds)**: Splitting download and alignment into separate queues requires intermediate storage of FASTQ files (~50–225 GB per sample) on S3 or EFS. At the scale of 7,250 samples processed in parallel, intermediate FASTQ storage could cost $10–50 in additional S3 operations and storage. More significantly, it doubles the infrastructure complexity (two worker pools, two queues, state transitions between stages). The papers validated the monolithic approach and found it acceptable. **The simplicity argument wins here**, but this decision should be documented as a known trade-off, not presented as the optimal design.

### 3.4 Challenge: DESeq2 Normalization Trigger Is Unspecified

The plan describes DESeq2 normalization as a "batch job per tissue" triggered after sufficient samples are collected. But the architecture does not specify *how* this trigger fires. SQS cannot express cross-sample dependencies. Options:

- **Lambda function**: Invoked on each DynamoDB write; checks tissue count; triggers AWS Batch job when threshold met. Adds latency between last sample and normalization.
- **CloudWatch Events rule**: Periodic poll of DynamoDB tissue counts. Simple but polling adds up to `poll_interval` minutes of latency.
- **AWS Step Functions**: Most explicit — can model the conditional trigger natively. Adds operational overhead.

**The plan must specify the trigger mechanism.** The current design diagram implies normalization happens automatically but does not show how. A tissue reaching 200 successful samples with no trigger means the atlas never gets built. This is an implementation gap, not just a documentation gap.

### 3.5 Missing Alternative: AWS Batch

The design uses EC2 AutoScaling directly. AWS Batch provides managed job queuing, retry logic, spot instance support, and job dependencies. The published papers rejected Batch in favor of direct EC2 for reasons of control: early stopping requires sending a `kill` signal to a running STAR process, which is difficult inside Batch's job model. The initialization sequence (mount NFS, load index) is also better expressed in a custom user-data script than in a Batch job definition.

**Challenge to this rejection**: AWS Batch with ECS task definition allows custom entry-point scripts that can implement early stopping. The operational overhead of self-managed AutoScaling groups (scaling policies, lifecycle hooks, custom AMI maintenance, NFS server management) is substantial. If the team running this is small (1–3 people), Batch reduces operational burden at perhaps 5–10% performance cost. **The rejection of Batch should be an explicit benchmarked decision, not an assumption.**

---

## 4. Resource Management

### 4.1 Instance Type Selection Is Well-Justified — With One Caveat

The r7a.2xlarge benchmark results (Kica et al. 2025) are compelling:

| Instance | vCPU | Physical Cores | RAM | On-demand $/h | 50-file STAR time | Total cost |
|---|---|---|---|---|---|---|
| r6a.2xlarge | 8 | 4 | 64 GiB | $0.4536 | 8.00 h | $3.63 |
| r6i.2xlarge | 8 | 4 | 64 GiB | $0.5040 | 8.04 h | $4.05 |
| **r7a.2xlarge** | **8** | **8** | 64 GiB | $0.6086 | **5.48 h** | **$3.33** |
| r7i.2xlarge | 8 | 4 | 64 GiB | $0.5292 | 7.66 h | $4.05 |

The key insight is that r7a.2xlarge has 8 *physical* cores (AMD EPYC 9R14 with SMT disabled in cloud configuration), while r6i and r7i effectively have 4 physical cores with Hyper-Threading providing 8 vCPUs. STAR scales to physical cores, not vCPUs. SMT overhead above 8 physical cores reduces STAR efficiency. The r7a.2xlarge at $0.6086/h on-demand is simultaneously the fastest and cheapest option for this workload. The benchmarks are credible.

**The caveat**: These benchmarks were run on a specific 50-file subset. The test dataset almost certainly did not include the tail of very large files (>15 GB SRA). For files at the extreme — a 30 GB SRA file producing 225 GB of FASTQ — STAR alignment time scales proportionally. The reported ~8 minutes average per file becomes 4–8 hours for the largest files. Memory margins become critical:
- STAR index (Ensembl R111): 29.5 GB in RAM
- OS and overhead: ~3 GB
- STAR process itself: ~2 GB
- BAM sort buffer (if used): up to 20 GB (papers note 1.7% of samples needed >60% of 64 GB = >38.4 GB for BAM sort alone)
- Remaining for fasterq-dump cache: ~29 GB

**With BAM output enabled on the largest files, 64 GB RAM is borderline.** Use `--limitBAMsortRAM 8589934592` (8 GB) to cap BAM sort memory, or better: disable BAM output entirely with `--outSAMtype None` if downstream analysis only requires gene counts. GeneCounts output is all DESeq2 needs.

### 4.2 EBS Storage: 550 GB Is the Minimum, Not the Comfortable Choice

The reasoning for 550 GB:
- SRA file (worst case 30 GB)
- fasterq-dump expansion: 7.5× average → 225 GB FASTQ
- fasterq-dump temporary directory (during conversion): approximately 1–2× FASTQ size = 112–225 GB additional
- STAR outputs (BAM files if enabled): 10–60 GB; ReadsPerGene.out.tab: ~1 MB

Worst-case calculation: 30 GB + 225 GB + 225 GB temp + 60 GB BAM = **540 GB** — essentially the entire 550 GB budget. This leaves **10 GB** of headroom on a 550 GB volume during the conversion phase of the largest file in the dataset.

**The known worst case (17× fasterq-dump expansion for low-complexity reads)**: A 30 GB SRA file at 17× expansion produces 510 GB FASTQ. Adding the SRA file and temp space: 30 + 510 + 255 = 795 GB — which **exceeds the 550 GB EBS volume entirely**.

The 17× figure is exceptional (it appears for runs with very high PCR duplication or specific library types), but it is documented. At 7,250 samples, even a 0.5% occurrence rate means ~36 instances where the worker runs out of disk mid-conversion, causing a silent failure.

**Fix**: Use **700 GB EBS GP3** with the same 500 MiB/s throughput. The cost increase is marginal: (700 - 550) × $0.08/GB/month × (22h/730h) ≈ $0.44 per worker per run. For 50 workers, that's $22 — negligible relative to total run cost. Never size storage to the minimum when the failure mode is silent and mid-run.

Additionally, use the `--temp` flag in fasterq-dump to redirect the conversion temporary directory to a predictable path that can be monitored:

```bash
fasterq-dump --outdir ${SCRATCH} --temp ${SCRATCH}/fq_tmp --threads 8 --split-files ${SRA_FILE}
```

### 4.3 STAR Index Generation: A Critical Pre-Step With a Critical Bug

**The index must be built before any worker starts.** Requirements from the SLURM reference:

```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir "$INDEX" \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --limitGenomeGenerateRAM 168632691637   # ~157 GiB
```

This requires an r6a.8xlarge (256 GiB RAM) or similar. **But this script has a critical omission**: it does not include `--sjdbGTFfile`. The GTF annotation file is **required** for `--quantMode GeneCounts` to produce gene-level counts. Without it, STAR produces a junction-only count file that is scientifically useless for DESeq2.

Correct command:
```bash
STAR --runThreadN 16 \
     --runMode genomeGenerate \
     --genomeDir /index/GRCh38_111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 180000000000
```

**Ensembl Release 111 (not 108)**: This choice has an enormous impact. Release 111 produces a 29.5 GB index; Release 108 produces an 85 GB index. STAR alignment is 12× faster with the smaller Release 111 index. This is not a minor optimization — it is a factor-of-12 difference in the most time-consuming stage. Any discussion of cost or performance that does not explicitly specify Release 111 is describing a pipeline that costs 12× more and takes 12× longer to run.

---

## 5. STAR Index Distribution

### 5.1 NFS-on-EC2 Is Validated — But Has a Hidden Cost Bomb

The NFS approach (c6in.xlarge serving 29.5 GB to all workers) is elegant:
- Workers mount the index over the network and load it into RAM
- No 29.5 GB copy to each worker's EBS volume
- c6in.xlarge costs ~$5 for a 22-hour run
- Validated experimentally: 50 workers loaded the index in ~14 minutes concurrently

**The hidden cost bomb**: AWS charges $0.01/GB for data transfer between EC2 instances in *different Availability Zones*. If workers are auto-scaled into a different AZ than the NFS server, every worker loading the 29.5 GB index pays $0.295 in cross-AZ transfer. At 7,250 sample processing events (not workers — each worker processes multiple samples but loads the index once), plus worker restarts after spot interruptions, this is bounded by the number of distinct worker instances that launch. With 50 workers, that is 50 × $0.295 = **$14.75** in cross-AZ costs. That is manageable.

**But the assumption "50 workers" may be wrong.** With AutoScaling, the group scales up and down over 22 hours. If the group reaches 100 workers at peak and scales down to 10 at night, the number of distinct worker instances could be 200–300 over the full run. At 300 worker instances × $0.295 = **$88.50** — still manageable.

However, **if the NFS server is in AZ us-east-1a and the AutoScaling subnet spans us-east-1a, 1b, and 1c**, workers in 1b and 1c each pay $0.295. This is a configuration error that is easy to make when copying subnet IDs into Terraform.

**Fix**: Pin the AutoScaling group's subnet to the **same AZ** as the NFS server. This should be explicitly specified in Terraform with `availability_zones = ["us-east-1a"]` or by using a single-AZ subnet. Do not use multi-AZ subnets for this ASG. Intra-AZ traffic between EC2 instances is free.

### 5.2 NFS Server Is a Single Point of Failure

The c6in.xlarge NFS server has no automatic failover. If it fails (instance crash, kernel panic, EBS issue), all workers stall waiting on their NFS mount. Workers will not crash immediately — they will hang at the NFS read call until the mount times out. By default, Linux NFS mounts do not time out (`hard` mount). Workers could hang indefinitely until manually restarted.

**Fix**: Mount NFS with `soft` option and an explicit timeout:
```bash
mount -t nfs -o soft,timeo=30,retrans=3 ${NFS_HOST}:/data/star-index /mnt/star-index
```
With `soft` mount, NFS reads fail with an error (rather than hanging) if the server is unreachable after 3 retries × 30-second timeout. The worker can then catch the error, mark the sample as interrupted, and terminate cleanly. A CloudWatch alarm on the NFS server's EBS volume and CPU should trigger an SNS alert within 5 minutes of failure.

Alternatively, implement an automatic NFS server restart: a Lambda function triggered by CloudWatch alarm that terminates and relaunches the NFS server EC2 instance and re-downloads the index from S3. The index sync from S3 takes ~30 seconds (at 1–2 GB/s S3 throughput), dramatically faster than the NFS-based load time.

### 5.3 Does S3-Direct Copy Beat NFS?

The plan mentions that workers load the 29.5 GB index from NFS in ~14 minutes. This seems slow. S3 → EC2 transfer within us-east-1 is free and typically achieves 500 MB/s–2 GB/s on r7a instances with enhanced networking. Copying 29.5 GB from S3 should take 15–60 seconds.

**Why does NFS take 14 minutes while S3 takes 60 seconds?** The 14 minutes is STAR loading the index *into RAM*, not the file transfer itself. STAR reads the index sequentially into its process memory as part of initialization — this is the same regardless of whether the source is NFS or local EBS. The file transfer and the RAM load are separate steps; the papers may be reporting the combined time.

If this is correct, **the advantage of NFS over S3-copy is smaller than stated**: NFS eliminates the 60-second S3 copy but forces all workers to share NFS bandwidth. S3-copy gives each worker its own dedicated channel at no cost (intra-region S3→EC2 is free). For 50+ workers starting simultaneously, S3-parallel copies may actually be faster than serialized NFS reads.

**Recommendation**: Before committing to the NFS architecture, time the two approaches in a small experiment: (a) 5 workers mount NFS and load the index; (b) 5 workers copy from S3 and load the index. Measure total time from "start" to "first alignment begins." The difference may be smaller than assumed.

---

## 6. Data Flow and Storage Lifecycle

### 6.1 BAM Output: A Multi-Thousand Dollar Trap

The SLURM reference script generates BAM files (`--outSAMtype BAM SortedByCoordinate`). If this is adopted in the AWS pipeline without change, the consequences are severe:

A sorted BAM for a 30 GB SRA file (225 GB FASTQ input) can be 30–100 GB. For 7,250 samples:
- Average BAM size: ~5–10 GB per sample
- Total BAM storage: 36–72 TB
- S3 storage cost: 36,000–72,000 GB × $0.023/GB/month = **$828–$1,656 per month**

Even if BAMs are stored for only one month and then deleted, this is 2–4× the entire compute budget.

**The plan should unambiguously specify `--outSAMtype None`** if the downstream pipeline only requires gene count matrices (which it does — DESeq2 only needs `ReadsPerGene.out.tab`). This is the single configuration change with the highest cost impact in the entire pipeline. A plan that doesn't explicitly address this is incomplete.

If BAM files are needed for future analysis (e.g., variant calling, isoform quantification, re-alignment with updated references), they should be generated for a small representative subset only, not all 7,250 samples.

### 6.2 FASTQ Cleanup Timing Must Be Careful

The worker script must delete FASTQ files and other scratch data after alignment completes. The order matters:

```
1. STAR completes successfully
2. Verify ReadsPerGene.out.tab exists and is non-empty
3. Upload ReadsPerGene.out.tab to S3
4. Verify S3 upload (check object exists and size matches)
5. Mark success in DynamoDB
6. Delete all scratch data: rm -rf /mnt/scratch/${SRA_ID}/
```

**Failure modes to guard against**:
- STAR exits 0 but output is empty (rare but documented): check file size before uploading
- S3 upload network failure: do not delete local data; return SQS message for retry
- Script crash between S3 upload and DynamoDB update: on next retry, the worker finds the counts already in S3 and DynamoDB shows prior attempt incomplete — must check S3 for existing output before re-aligning

A failed upload followed by deletion of source FASTQ data is **permanent and unrecoverable data loss** for that sample. The safeguard is: *never delete local data until S3 upload is confirmed and DynamoDB status is written*.

### 6.3 NCBI SRA Prefetch Needs S3-Direct Configuration

`prefetch` by default routes downloads through NCBI's HTTPS endpoints. NCBI SRA data is mirrored on AWS S3 (`s3://sra-pub-run-odp/`), and when run in AWS us-east-1, `prefetch` can download directly from S3 — bypassing NCBI's network entirely. This is dramatically faster and does not count against NCBI rate limits.

However, this requires an explicit configuration in the SRA toolkit:

```
/repository/remote/main/AWS/access = "disabled"
/repository/remote/main/AWS/root = "s3://sra-pub-run-odp"
```

This configuration must be included in the custom AMI or applied during worker initialization. Without it, all 7,250 prefetch operations use NCBI HTTPS at a fraction of the speed, significantly increasing total download time and potentially hitting NCBI rate limits for concurrent requests.

**This configuration step is absent from the SLURM scripts and from most plan descriptions.** It is a hidden dependency that meaningfully affects pipeline performance and reliability.

---

## 7. Error Handling

### 7.1 Spot Instance Interruption: The Actual Risk Is Manageable, But Not Zero

AWS spot interruptions for r7a.2xlarge in us-east-1 are relatively rare. The Kica et al. (2025) large-scale experiment (7,216 files, 50 workers) reported 138 interruptions — a rate of approximately 1.9%. At 7,250 samples processed with average ~8 minutes per sample on 50 workers running in parallel over ~22 hours, the total instance-hours are roughly 50 × 22 = 1,100 hours. 138 interruptions across 1,100 hours ≈ 12.5% per instance per run — which means each instance was interrupted on average 138/50 ≈ 2.76 times over 22 hours, or roughly every 8 hours. This seems plausible for a spot pool.

**The key question**: what does an interruption waste? With a 90-minute visibility timeout (already identified as too short), the SQS message becomes visible again and another worker re-picks it up. The work wasted is everything completed since the previous DynamoDB checkpoint update. Since the monolithic design has no checkpointing within a sample, a spot interruption during alignment means the entire sample must be re-processed from scratch (re-download, re-convert, re-align).

For the average sample (~8 min total), re-processing wastes ~8 min. For a 30 GB sample (10 hours total), interruption at hour 9 wastes 9 hours. **The distribution of wasted compute is heavy-tailed.**

The 138 interruptions × mean wasted time contributes ~3% of total run time wasted, which is acceptable. But this assumes uniform interruptions across sample sizes — if large samples (which run longer) are disproportionately interrupted, the waste fraction is higher.

**Mitigation that the plan should include but often omits**:
- Enable multiple instance types in the AutoScaling launch template (r7a.2xlarge + r6a.2xlarge + r7i.2xlarge): spot capacity pools are independent, so if one pool is interrupted, others may have capacity
- Set AutoScaling `MixedInstancesPolicy` to use the lowest-price instance at any given time
- Use EC2 metadata polling to detect the 2-minute warning and checkpoint the DynamoDB status as `interrupted` (not in-progress), preventing another worker from starting the same sample concurrently

### 7.2 Download Failure Disambiguation

When `prefetch` fails, there are multiple distinct causes that require different responses:

| Failure cause | Signal | Correct response |
|---|---|---|
| Transient network timeout | Non-zero exit, error message contains "timeout" or "connection" | Retry (up to 3×), exponential backoff |
| SRA ID does not exist | HTTP 404 in error message | Mark permanently failed in DynamoDB; delete SQS message |
| SRA file is embargoed/restricted | HTTP 403 | Mark permanently failed; do not retry |
| NCBI throttling | HTTP 429 | Retry with backoff; add jitter to concurrent workers' start times |
| Disk full during download | fasterq-dump reports no space | CloudWatch alarm; terminate worker; SQS message reappears after timeout |

The naive implementation treats all non-zero exits equally and retries 3 times. This means a 403 (restricted file) will be retried 3 times, burning time, and then moved to the dead-letter queue for manual inspection. For an SRA dataset sampled from public metadata, a small number of restricted files is expected. The DLQ handler must distinguish restriction errors from retryable failures to avoid routing non-retryable items to human review.

### 7.3 STAR OOM During BAM Sorting

STAR's BAM sorting step is the most memory-intensive operation. The papers note that 1.7% of samples require more than 60% of 64 GiB RAM for BAM sort. For r7a.2xlarge (64 GiB total), 60% = 38.4 GiB. With the STAR index occupying 29.5 GiB, there is only ~34.5 GiB remaining — 38.4 GiB needed > 34.5 GiB available for those 1.7% of samples.

**Resolution options:**
1. Use `--outSAMtype None` — eliminates the problem entirely if BAM files are not needed
2. Use `--limitBAMsortRAM 8589934592` — caps sort RAM at 8 GiB; STAR uses temp files instead (slower but doesn't OOM)
3. Maintain a small pool of r7a.4xlarge (128 GiB) instances as a fallback queue for OOM-failed samples

Option 2 is the simplest. Option 1 is the best if BAMs are not needed. Option 3 adds complexity that is only justified if BAMs are genuinely required for a portion of samples.

### 7.4 The Dead-Letter Queue Requires Active Management

The plan mentions a dead-letter queue (DLQ) for samples that fail 3 times. Without active management, the DLQ becomes a graveyard of samples that silently reduce the atlas completeness. At 7,250 samples, if even 5% end up in the DLQ, that is 362 samples — potentially enough to push multiple tissues below the 100-sample minimum.

A CloudWatch alarm on DLQ depth > 10 is necessary but not sufficient. The team needs a daily process to:
1. Inspect DLQ messages and classify failure types
2. Re-queue samples with transient failures
3. Mark samples with permanent failures (bad metadata, data unavailable) as excluded
4. Update tissue quotas based on permanent exclusions
5. Potentially query SRA for additional samples to replace permanently excluded ones

The plan must assign responsibility and a timeline for this activity, not just implement the alarm.

---

## 8. Quality Filtering

### 8.1 The 30% Mapping Rate Threshold Is Empirically Set, Not Scientifically Validated

The early-stopping threshold (terminate STAR if mapping rate < 30% after 10% of reads processed) is borrowed from the published papers. The rationale is that bulk RNA-seq aligned to the correct reference genome should achieve 70–95% uniquely mapped reads; anything below 30% indicates a data quality problem (wrong species metadata, single-cell data mislabeled as bulk, heavy ribosomal RNA contamination, or severely degraded RNA).

**Tissues where this threshold is biologically problematic:**

- **Lymphocytes and lymphoid tissue**: V(D)J recombination in B and T cells produces transcripts from immunoglobulin and T-cell receptor loci that are highly variable and not well-represented in the reference genome. Some lymphocyte samples legitimately achieve only 40–60% uniquely mapping reads. The 30% threshold does not filter these out, but mapping rates could be artificially suppressed by ~10–15 percentage points relative to other tissues. This means the atlas will contain lymphocyte samples of systematically different alignment quality than, say, liver samples.

- **Neuronal cells**: Neurons have unusually high levels of A-to-I RNA editing (hundreds of thousands of sites in the human transcriptome). Heavily edited reads may fail to align. Some neuronal samples with high editing rates may have lower mapping rates.

- **Pathological samples**: The SRA dataset may include samples from tumors or disease states (even though "baseline" data is the target). Tumors with massive chromosomal rearrangements can produce transcripts that don't align to the normal reference. A 30% threshold will not catch these, but they will produce outlier expression profiles.

**Recommendation**: Make the mapping rate threshold **tissue-specific**, not global. Set 30% as the floor for all tissues, with stricter thresholds (≥ 50%) for tissues that should have high mapping rates (liver, kidney, heart muscle). Tissues with known biological reasons for lower rates (lymphocytes) keep the 30% floor. This requires 20 threshold values rather than one, but it is a critical scientific improvement.

### 8.2 Missing: Read Depth Filter

A sample that aligns at 80% but has only 50,000 total reads is scientifically worthless for gene expression profiling — nearly every gene will have zero counts, and statistical tests will be underpowered. The current plan filters on mapping rate but not on sequencing depth.

**Proposed filter**: Require a minimum of **5 million uniquely mapped reads** per sample for inclusion in the atlas. This can be extracted from STAR's `Log.final.out`:
```
Uniquely mapped reads number |	25,000,000
```

Samples failing this filter should be marked `low_depth` in DynamoDB, not `low_quality`, to distinguish the failure mode for reporting purposes.

### 8.3 Tissue Quota Shortfall Is Unaddressed

The plan specifies "100–200 good-quality samples per tissue, sampling up to 400." But it does not specify what happens when 400 samples are processed and fewer than 100 pass quality filtering. This is a realistic scenario for some of the 20 tissue types:

- **Retina**: Retinal RNA-seq studies are less common; SRA may not contain 400 Illumina paired-end samples meeting the size criteria. The actual pool may be 150–200 samples, of which only 50–80 are high quality.
- **Endometrium**: Heavily confounded by menstrual cycle phase; many studies use samples of variable quality.
- **Neutrophils**: Short half-life means RNA is often degraded; lower mapping rates are common.

**The plan needs a decision rule**: If a tissue cannot reach 100 good-quality samples after exhausting 400 candidates, should it:
(a) Be included in the atlas with a warning annotation (risky — underrepresented tissues will have wider confidence intervals)
(b) Be excluded from the atlas (safer scientifically but reduces atlas coverage)
(c) Trigger a second SRA query round to find additional candidates

This is not a technical decision — it is a scientific one that should be made before the pipeline runs.

---

## 9. Scientific Validity: The Biggest Challenge Is Left Implicit

### 9.1 DESeq2 Size Factor Normalization Is the Wrong Tool for Multi-Lab Atlas Data

DESeq2's size factor estimation (`estimateSizeFactors()`) is designed to correct for **sequencing depth differences within a single experiment** — a lab that sequenced 20 samples at varying depths can normalize them for comparative analysis. The assumption is that most genes are not differentially expressed, so the median ratio of observed counts to expected counts approximates the scaling factor.

For a multi-lab atlas spanning 200 samples per tissue collected across different years, instruments, RNA extraction protocols, and library preparation kits, this assumption breaks down:

- **Library type heterogeneity**: Some samples use polyA selection (captures mRNA); others use ribosomal depletion (captures mRNA + lncRNA). These have systematically different count distributions even for the same tissue. DESeq2 size factors will partially correct for depth but will not correct for this fundamental protocol difference.
- **Sequencing platform differences**: HiSeq 2000 (35M reads/sample) vs. NovaSeq 6000 (200M reads/sample) produce different transcript coverage profiles. The newer platform captures more lowly expressed genes.
- **Cross-tissue normalization is explicitly not the goal of DESeq2**: The per-tissue normalization approach (20 independent DESeq2 runs) produces 20 count matrices on different scales. Liver normalized counts cannot be directly compared to kidney normalized counts from the same matrix.

**Implication**: The plan's output ("normalized gene expression matrices per tissue type") may be normalized for depth within a tissue but still contain substantial batch effects. Any researcher using the atlas to compare gene expression between tissues will be comparing numbers that are not on a common scale.

**The plan must acknowledge this limitation** and either (a) address it with additional processing (ComBat-seq for batch correction, limma-voom with batch as a covariate, or global CPM/RPKM normalization), or (b) explicitly document the scope of the normalization and the conditions under which cross-tissue comparisons are valid.

### 9.2 Validation Against Reference Datasets Is Not Optional

The plan describes extensive engineering validation (does the pipeline run? does STAR produce output?) but minimal scientific validation (is the output correct?). A pipeline can run flawlessly and produce systematically wrong results due to:
- Wrong GTF version (mismatch between genome FASTA and GTF)
- STAR parameters that don't match the library type (unstranded vs. stranded counting)
- DESeq2 version with a changed default behavior

**Minimum scientific validation checklist:**
1. For 5 liver samples: check that ALBUMIN (ALB), CYP3A4, and APOB are among the top 100 expressed genes. If not, something is wrong.
2. For 5 heart muscle samples: check that MYH7, TNNT2, and ACTC1 are highly expressed.
3. Correlation of median normalized counts against GTEx v10 median TPM for the same tissues: Pearson r > 0.80 is a reasonable threshold.
4. Distribution of uniquely mapped reads percentages: the atlas samples should have a similar distribution to published benchmarks for the same tissue types.

This validation must happen **before** any full-scale run. If the DESeq2 script or STAR parameters are misconfigured, discovering this at sample 7,000 means re-running everything.

### 9.3 Strand Specificity Is Not Addressed

STAR's `--quantMode GeneCounts` produces three count columns: unstranded, stranded forward, and stranded reverse. The correct column depends on the library preparation protocol used to generate each sample. For SRA data from multiple labs, the strandedness varies:

- TruSeq stranded kits: use column 3 (reverse strand)
- dUTP stranded kits: use column 3 (reverse strand)
- Non-stranded protocols: use column 1 (unstranded)
- SMARTseq: typically unstranded

Using the wrong column produces systematically incorrect counts for all genes that overlap annotated antisense transcripts or neighboring genes on the opposite strand. For a multi-lab atlas, **the strandedness must be determined per sample** — either from SRA metadata (not always reliable) or inferred by tools like `infer_experiment.py` (from RSeQC) on a small subset of reads.

The plan does not address strand specificity. This is a significant omission that can result in 10–30% of genes being systematically undercounted or double-counted.

---

## 10. Cost Estimation: Hidden Costs and Incorrect Assumptions

### 10.1 The Published $477 Estimate Covers One Specific Run Configuration

The published paper cost ($477 for 7,216 files) used on-demand pricing in specific conditions. The plan's cost estimate of $376–$480 is plausible for spot instances but depends on spot price stability during the ~22-hour run window.

**Costs frequently omitted from estimates:**

| Omitted cost | Estimate |
|---|---|
| Index generation (one-time): r6a.8xlarge, 12h | ~$15 |
| Development and smoke testing (50 samples × 5 iterations) | ~$10–20 |
| Failed samples re-run via DLQ (assume 5% permanent failures) | ~$5 |
| DESeq2 normalization (20 tissues × r6i.xlarge × 20 min) | ~$3 |
| SQS DLQ monitoring Lambda invocations | ~$1 |
| CloudWatch dashboard subscriptions (standard tier) | ~$3/month |
| NAT gateway (if workers in private subnets): 17 TB × $0.045/GB | **~$765** ⚠️ |

The NAT gateway cost is a **budget bomb** for an architecture that uses private subnets. Workers downloading 17 TB of SRA data through a NAT gateway at $0.045/GB = $765 — more than the compute cost. Either:
(a) Use **public subnets** with internet gateway for workers (NCBI S3 is accessed directly, no NAT needed; STAR and other S3 operations use VPC endpoints)
(b) Use **VPC endpoints for S3** (Gateway endpoint: free) to route S3 traffic within AWS — this eliminates NAT costs for all S3 operations including NCBI SRA downloads

Configuring VPC S3 Gateway endpoints is a Terraform one-liner and eliminates the NAT gateway cost for S3 traffic. Workers still need internet access for NCBI API calls (metadata queries) — this should route through a NAT gateway. But the data transfers (17 TB of SRA files) must go through S3 Gateway endpoint to avoid the $765 charge.

### 10.2 Spot Price Volatility Risk

The $376–$480 estimate assumes r7a.2xlarge spot prices remain at ~$0.24–0.30/h for the duration of the 22-hour run. Spot prices for memory-optimized instances in us-east-1 are generally stable, but can spike during:
- AWS infrastructure events (capacity constraints in a specific AZ)
- End-of-month billing spikes from competing workloads
- Large-scale events that attract ML training workloads to similar instance families

The plan should set a **spot price cap** in the launch template (`max_price = "0.40"`) to prevent runaway costs if spot prices spike, with a fallback to a cheaper instance type rather than on-demand. If no spot capacity is available below $0.40/h, the AutoScaling group should wait rather than switching to on-demand (unless there is a time constraint).

### 10.3 Revised Cost Estimate

| Component | Optimistic (spot, same-AZ NFS, no BAM, S3 gateway endpoint) | Pessimistic (on-demand, cross-AZ, BAM output) |
|---|---|---|
| Compute (EC2) | ~$280 | ~$900 |
| EBS scratch | ~$17 | ~$25 |
| NFS index server | ~$5 | ~$19 |
| NFS cross-AZ data transfer | $0 | ~$88 |
| S3 storage (counts + logs, no BAM) | ~$2 | ~$1,656 (BAM) |
| VPC data transfer / NAT | $0 (S3 GW endpoint) | ~$765 |
| Index generation (one-time) | ~$15 | ~$15 |
| DynamoDB, SQS, CloudWatch | ~$10 | ~$15 |
| **Total** | **~$329** | **~$3,483** |

The 10× difference between optimistic and pessimistic is not theoretical — it is a realistic consequence of making common architectural mistakes (NAT gateway for S3 traffic, cross-AZ NFS, BAM output enabled). The plan must explicitly specify each of the four conditions in the "optimistic" column as non-negotiable requirements, not recommendations.

---

## 11. Testing Approach: Validation Must Be More Rigorous Than Described

### 11.1 Smoke Test Is Necessary but Not Sufficient

A 5-sample smoke test validates plumbing (does data flow end-to-end?) but does not validate correctness. Before scaling to 7,250 samples, the following must be verified:

**Tool parameter correctness (before any AWS run):**
1. Run locally (Docker) with 3 known samples: a good-quality bulk RNA-seq sample, a single-cell sample mislabeled as bulk, and a non-human sample.
2. Confirm that:
   - Good sample: mapping rate > 70%, counts for expected tissue marker genes are in the top 100
   - Single-cell/non-human: mapping rate < 30%, early stopping triggers within expected time
3. Verify STAR's `ReadsPerGene.out.tab` format: confirm column 2 (unstranded) counts are being used in DESeq2 script
4. Verify DESeq2 normalized matrix dimensions: expect ~38,000 genes (Ensembl R111 protein-coding + lncRNA) × N samples

**Spot interruption recovery test:**
- Manually terminate a spot instance mid-alignment
- Confirm SQS message becomes visible after visibility timeout
- Confirm DynamoDB shows `interrupted` status
- Confirm second worker processes the same sample successfully
- Confirm no duplicate entries in S3

**NFS single-point-of-failure test:**
- With 10 workers processing samples, terminate the NFS server
- Confirm workers fail cleanly (not hang indefinitely) due to `soft` NFS mount
- Confirm NFS server restart restores pipeline automatically within 5 minutes

**Cross-AZ accidental routing check:**
- Verify in AWS Cost Explorer that data transfer within the AZ is $0 and not counted as cross-AZ

### 11.2 Scientific Validation Against GTEx Is Non-Negotiable

The plan describes engineering tests but no biological validation. Before the atlas is considered production-ready, at least 3 tissues should be validated:

1. Download the corresponding GTEx v10 median gene expression data for the same tissues
2. Calculate Pearson correlation between median DESeq2-normalized counts (atlas) and GTEx median TPM for each tissue
3. Threshold: correlation > 0.80. Anything below 0.70 indicates a systematic processing error.

This validation is absent from the test plan and must be added.

---

## 12. Hidden Risks Not Addressed in Standard Plans

### 12.1 AWS Service Quota Limits

At 100 concurrent workers (8 vCPUs each), the pipeline requests 800 spot vCPUs. The default EC2 spot vCPU limit for most accounts is 1,152 vCPUs for running instances in us-east-1. But this limit applies globally across all instance families. If other workloads are running in the same account, the effective available quota may be lower.

**Action required before production run**: Use the AWS Service Quotas console to verify and request increases for:
- `Running On-Demand Standard (A, C, D, H, I, M, R, T, Z) instances`: Request 800 vCPUs for spot r7a.2xlarge
- `Running Spot r7a.2xlarge instances`: Check if there is a per-instance-type limit

Failing to do this before the production run means AutoScaling may cap at 50–100 vCPUs, dramatically reducing pipeline throughput.

### 12.2 SRA Data Availability Is Not Guaranteed

NCBI occasionally makes SRA runs unavailable: retired datasets, data quality retractions, embargo changes, or simply deleted studies. An SRA ID that exists in the metadata query results today may return a 404 or 403 during `prefetch` tomorrow. At 7,250 samples, assume 1–5% will be unavailable at download time (~75–360 samples). This is expected and the DLQ handles it — but the plan must specify that these permanent failures do not trigger indefinite retries.

More subtly: NCBI SRA occasionally performs maintenance on the `sra-pub-run-odp` S3 bucket. During maintenance windows, prefetch S3-direct downloads fail. The SRA toolkit's fallback (HTTPS download from NCBI) must be enabled as a fallback, not disabled entirely.

### 12.3 Terraform State Management in a Research Context

Research teams frequently store Terraform state in a local file (`terraform.tfstate`). In a multi-person team or if the local machine fails, the state file can be lost. Without state, `terraform destroy` is impossible and manual cleanup of all AWS resources is required.

**Minimum requirement**: Use S3 backend with DynamoDB state locking:
```hcl
terraform {
  backend "s3" {
    bucket         = "atlas-terraform-state"
    key            = "pipeline/terraform.tfstate"
    region         = "us-east-1"
    dynamodb_table = "atlas-terraform-lock"
    encrypt        = true
  }
}
```

This is standard practice that is routinely omitted in research settings.

### 12.4 Annotation Version Drift and Reproducibility

The plan specifies Ensembl GRCh38 Release 111. This is correct, but gene IDs and coordinates change between releases. If a downstream researcher runs a new analysis using Release 113 and compares to the atlas normalized counts from Release 111, gene set mismatches will cause silent errors. The plan should require:
1. The Ensembl release version to be embedded in every output file name and the pipeline summary metadata
2. The exact FASTA and GTF file MD5 checksums to be recorded in `pipeline_summary.tsv`
3. The STAR genome index to be tagged with the release version in its S3 path (`s3://atlas-reference/star-index-grch38-r111/`)

### 12.5 The Atlas Needs More Than Normalized Counts to Be Useful

The plan produces normalized TSV files and stops. For the stated applications (pharmacogenomics, biomarker research, clinical diagnostics), researchers need:
- Confidence intervals or variance estimates per gene per tissue
- Batch metadata (sequencing platform, library kit, institution) to enable batch correction
- A mechanism for downloading or querying specific genes across tissues without downloading 20 TSV files
- Version control for the atlas (as SRA releases new data and the pipeline is re-run)

None of these are addressed. A pipeline that produces correct outputs that nobody can use has not achieved its goal.

---

## 13. Recommendations Summary

### Must-Do (Correctness / Would Fail Without These)
1. **Add `--sjdbGTFfile` to STAR index generation** — without it, `--quantMode GeneCounts` produces junction counts, not gene counts
2. **Rewrite DESeq2 script** from STAR `ReadsPerGene.out.tab` inputs using `DESeqDataSetFromMatrix()` — the existing HPC script is for Salmon and has syntax errors
3. **Determine strand specificity per sample** before selecting which STAR count column to use
4. **Set SQS visibility timeout to ≥ 12 hours** and implement heartbeat renewal — 90 minutes causes duplicate processing of large files
5. **Configure NCBI S3-direct access** in SRA toolkit (`/repository/remote/main/AWS/root = s3://sra-pub-run-odp`) before any run
6. **Use `--outSAMtype None`** unless BAM files are explicitly required — BAM storage can cost more than the entire compute budget
7. **Use S3 VPC Gateway Endpoint** for all S3 traffic — NAT gateway for 17 TB would cost ~$765

### Should-Do (Cost and Reliability / Significant Impact)
8. **Use Ensembl Release 111**, not 108 — 12× faster STAR alignment (this may be the most impactful single choice)
9. **Pin AutoScaling group to the same AZ as NFS server** — cross-AZ NFS charges $0.295 per worker index load
10. **Use 700 GB EBS** instead of 550 GB — 550 GB has near-zero headroom for worst-case fasterq-dump expansion
11. **Mount NFS with `soft,timeo=30,retrans=3`** — prevents workers from hanging indefinitely on NFS server failure
12. **Implement heartbeat `ChangeMessageVisibility`** every 30 min for long-running samples
13. **Request EC2 spot vCPU quota increase** to 800+ vCPUs before the production run
14. **Store Terraform state in S3 + DynamoDB** — local state file in a research context is a disaster waiting to happen

### Should-Consider (Scientific Validity / Atlas Quality)
15. **Validate results against GTEx v10** for at least 3 tissues before calling the atlas complete (Pearson r > 0.80 threshold)
16. **Add minimum read depth filter** (5M mapped reads) in addition to mapping rate filter
17. **Make mapping rate threshold tissue-specific** — lymphocytes and immune cells may have lower legitimate rates
18. **Log and report strandedness** per sample — incorrect strand selection produces systematic count errors
19. **Log batch metadata** (sequencing platform, library kit, submitting institution) for downstream batch correction
20. **Acknowledge DESeq2 scope limitation** in documentation — size factor normalization corrects depth, not batch effects; cross-tissue comparisons require additional processing

---

## 14. Self-Assessment

### Blind Spots in This Review

**a) Operational tooling depth**: This review focused on architecture, cost, and scientific validity. It does not specify the CI/CD pipeline for deploying updated worker AMIs, the runbook for on-call operators who are not bioinformaticians, or the procedure for incrementally adding new tissue types after the initial atlas run. In practice, a small research team will spend as much time on these operational questions as on the pipeline logic itself.

**b) Long-tail file handling**: The analysis identifies that worst-case fasterq-dump expansion can reach 17× (producing files that exceed even 700 GB EBS). What is the right response for a 50 GB SRA file (which can exist within the stated 30 GB maximum if the metadata estimate was wrong)? The current recommendation of 700 GB EBS handles 99%+ of cases but does not specify a handling strategy for genuine outliers. A potential answer is to have a separate "large sample" queue and dedicated r7a.4xlarge instances (128 GB RAM, larger EBS), but this adds complexity the review does not fully explore.

**c) Cost model for S3 data access**: The review identifies the NAT gateway cost risk and the S3 VPC endpoint mitigation. However, it does not fully model the read costs for NCBI SRA data from S3. NCBI's `sra-pub-run-odp` bucket policy may allow requester-pays access or be covered under NCBI's AWS Open Data sponsorship. If requestor-pays is applied, the 17 TB data download cost shifts to the pipeline account — the review assumes this is free and does not verify this assumption.

### Areas of Low Confidence

**a) DESeq2 at atlas scale**: The critique of DESeq2 for cross-lab data is well-established in the bioinformatics literature, but the alternative (ComBat-seq, limma-voom, or TMM normalization) are not fully specified. The "correct" normalization for a multi-tissue, multi-lab atlas is an active area of research and there is no consensus method. Recommendations here should be validated against the specific use cases (pharmacogenomics vs. biomarker discovery vs. clinical diagnostics) by a domain expert.

**b) Tissue-specific mapping rate thresholds**: The observation that lymphocytes may have lower legitimate mapping rates is biologically informed but the specific threshold values (what should replace 30% for immune tissues?) are not provided. Empirical validation on known-good lymphocyte samples from GTEx or ENCODE would be needed to set these values confidently.

**c) The NFS vs. S3-copy timing claim**: The review raises the question of whether S3-direct index copying might be faster than NFS loading and notes that the published "14 minutes" may conflate file transfer time with STAR in-memory loading time. This claim is not definitively resolved — it requires a direct comparison experiment to answer.

### What Other Perspectives Should Examine

**Security perspective**: IAM role design for workers (principle of least privilege — do workers need full S3 write access or only to specific prefixes?); S3 bucket policy to prevent public access to the NCBI requester-pays credentials; whether worker user-data scripts contain any secrets (credentials should come from IAM roles, never from user-data); VPC security group rules (workers should not have inbound access from the internet).

**Maintainability perspective**: How does the pipeline handle a new Ensembl release that changes gene IDs? (The index must be rebuilt and all normalization re-run — this is a multi-day effort for a 7,250-sample dataset.) How are STAR version upgrades handled? (Index must be rebuilt when the STAR major version changes.) How is the tissue list updated if new tissue types are added? Is the pipeline code version-controlled alongside the infrastructure code?

**Performance perspective**: Whether STAR I/O is the bottleneck on GP3 EBS at 3,000 IOPS (it may be, for alignment of large FASTQ files where STAR reads input reads sequentially); whether provisioned IOPS (GP3 with 16,000 IOPS) would reduce alignment time for large files; the network bandwidth profile of fasterq-dump during download (does it saturate the 25 Gbps network of r7a instances?).
