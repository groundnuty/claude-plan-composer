# Plan: AWS-based RNA-seq Pipeline for a Human Transcriptomics Atlas — Critical Review

## 1. Executive Summary

This plan migrates an HPC-based RNA-seq pipeline (SRA download → STAR alignment → DESeq2 normalization) to AWS for processing ~7,250 publicly available samples across 20 human tissue types into a uniformly normalized Transcriptomics Atlas. The architecture uses AWS Batch with EC2 Spot instances for per-sample parallelism, an NFS-served STAR genome index, and S3 for durable storage. Estimated cost: $400–$800 for the full dataset at spot pricing.

Every major design decision in this plan is accompanied by a devil's advocate critique identifying what could go wrong, what alternatives were dismissed and why, and where the plan's assumptions are weakest.

---

## 2. Architecture Overview

### 2.1 High-Level Design

```
                                   EFS / NFS on EC2
                                   ┌──────────────┐
                                   │ STAR index    │
                                   │ (~30 GiB)     │
                                   └──────┬────────┘
                                          │ mount
SRA on S3 ──► Sample Manifest ──► AWS Batch Job Queue ──► EC2 Spot Workers
(us-east-1)   (DynamoDB)           (Array Job)            │ prefetch → fasterq-dump → STAR
                                                          │
                                                          ├──► S3: GeneCounts + logs
                                                          ├──► DynamoDB: status tracking
                                                          └──► CloudWatch: metrics

                          After all alignments complete:
                          AWS Batch job: R/DESeq2 (per tissue) ──► S3: normalized TSV
```

### 2.2 AWS Services

| Service | Role | Justification |
|---|---|---|
| **AWS Batch** | Job scheduling, retries, Spot management | Managed orchestration with built-in retry, array jobs, and Spot integration |
| **EC2 Spot** (r6i.2xlarge / r7i.2xlarge) | Worker compute: 8 vCPU, 64 GiB RAM | STAR needs ~32 GiB for index + working memory; 64 GiB provides headroom |
| **S3** | Durable storage for outputs, logs, final matrices | Cheap, durable, no capacity planning |
| **EFS or NFS on EC2** | Serve STAR genome index to all workers | Index must be accessible read-only by all concurrent workers |
| **DynamoDB** | Per-sample status tracking (queued/running/done/failed) | Low-latency conditional writes for idempotent job execution |
| **ECR** | Docker image with STAR, SRA Toolkit, R/DESeq2 | Reproducible, versioned environment |
| **CloudWatch** | Logs, metrics, alarms | Operational visibility |

### 2.3 Critical Review: Architecture Choices

**Why AWS Batch instead of raw EC2 + SQS?**
AWS Batch provides managed job scheduling, automatic retry on failure, Spot interruption handling, and array jobs for fan-out — all of which would require custom implementation with SQS. The SLURM scripts already use a job-array pattern (master script loops over sample IDs and submits SLURM jobs), so AWS Batch array jobs are the natural translation.

*Devil's advocate:* AWS Batch adds latency to job startup (container image pull, compute environment scaling). For a pipeline that processes 7,250 samples, this overhead is amortized. But during testing with 5–10 samples, the Batch cold-start (minutes) may be frustrating. Consider keeping a minimum capacity of 0 in the compute environment and using a launch template with pre-pulled Docker images to reduce startup time.

**Why not Nextflow or Snakemake?**
These workflow engines are the gold standard for bioinformatics pipelines and provide dependency management, caching, resume-from-failure, and provenance tracking. Not using them means we sacrifice:
- Resume capability (partially compensated by DynamoDB status tracking)
- Built-in container support with AWS Batch integration
- Community-maintained nf-core/rnaseq pipeline

*Counter-argument:* This pipeline is simple — three linear steps per sample with no branching DAG. Adding Nextflow introduces its own complexity (Tower deployment, S3 work directory management, Nextflow-specific configuration). For a one-time atlas build rather than a continuously-running production pipeline, the overhead may not be justified.

*Verdict:* This is the weakest decision in the plan. If the team has Nextflow experience, use nf-core/rnaseq or a custom Nextflow pipeline with AWS Batch executor. If not, AWS Batch with a wrapper script is simpler to debug but harder to extend.

**Why not AWS Step Functions?**
Step Functions could orchestrate the three stages with visual monitoring and built-in error handling. However, at 7,250 samples × 3 steps, the number of state transitions would be ~21,750+, and Step Functions charges per state transition ($0.025 per 1,000). More importantly, Step Functions is designed for orchestration, not compute — it still needs Batch or Lambda for the actual work. Adding it provides marginal benefit over Batch's native job dependencies.

**Why not Fargate (serverless containers)?**
Fargate eliminates instance management but: (1) does not support instance store / large local NVMe volumes for temporary FASTQ files, (2) has a maximum 200 GiB ephemeral storage, (3) cannot mount NFS/EFS natively in all configurations, (4) uses older-generation hardware with potentially lower STAR throughput, and (5) costs ~50% more than equivalent EC2 Spot. For a cost-sensitive, compute-heavy batch workload, EC2 Spot wins.

*Devil's advocate:* Fargate's pricing has improved and it does support EFS mounts. For smaller-scale runs or teams without EC2 operational expertise, Fargate may be worth the cost premium. Don't dismiss it categorically.

---

## 3. Pipeline Stages in Detail

### 3.1 Stage 0: Reference Preparation (One-Time)

**What:** Build the STAR genome index from the GRCh38 reference FASTA and Ensembl GTF annotations.

**Command (from star_index.slurm):**
```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir /data/index_hg38 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.113.gtf \
     --limitGenomeGenerateRAM 168632691637
```

**Resource requirements:**
- The SLURM script allocates 180 GB RAM and 12 hours for this step
- In practice, index generation for GRCh38 with default parameters needs ~32–40 GiB RAM and takes 30–60 minutes with 8 threads
- Instance: r6i.2xlarge (8 vCPU, 64 GiB RAM) is sufficient; use on-demand (not spot) for this one-time job
- The resulting index is approximately 27–30 GiB on disk

**Critical review:**
- *GTF version mismatch risk:* The FASTA and GTF annotation files MUST come from the same Ensembl release. Using GRCh38 genome with an incompatible GTF version will silently produce incorrect gene counts. This is an easy mistake — automate the download of both files from the same Ensembl release URL.
- *The SLURM script uses `--limitGenomeGenerateRAM 168632691637` (~157 GiB).* This parameter is a safety cap, not a memory requirement. On AWS with 64 GiB instances, set it to `60000000000` (60 GiB) or simply omit it (default is sufficient for 64 GiB machines).
- *Index size depends on annotation version.* Different Ensembl releases produce different index sizes. Using the `toplevel.fa` (with all scaffolds) vs `primary_assembly.fa` (chromosomes only) also affects size. The `toplevel.fa` is referenced in the task description, so use it, but note that `primary_assembly.fa` would produce a smaller, faster index with negligible impact on mapping quality for most use cases.
- *The original SLURM star.slurm does NOT use `--quantMode GeneCounts`.* It uses `--soloType CB_UMI_Simple` which is for single-cell RNA-seq, not bulk RNA-seq. This is a significant discrepancy — the task description says to use `--quantMode GeneCounts` for bulk RNA-seq gene counting. The SLURM scripts appear to be from a single-cell experiment. Our pipeline must use `--quantMode GeneCounts` as specified, NOT the single-cell parameters from the scripts.

**After generation:**
- Upload index to S3 as a tarball for archival
- Copy to the NFS server / EFS volume
- Verify index integrity: `STAR --genomeDir /data/index_hg38 --genomeLoad LoadAndExit`

### 3.2 Stage 1: Download and Convert (Per Sample)

**What:** Retrieve SRA files from NCBI's AWS-hosted bucket and convert to paired-end FASTQ.

**Commands:**
```bash
# Option A: Direct S3 copy (preferred — avoids NCBI rate limiting)
aws s3 cp s3://sra-pub-run-odp/sra/${SRA_ID}/${SRA_ID} /data/sra/${SRA_ID}.sra --no-sign-request

# Option B: prefetch (uses SRA toolkit's resolver, may throttle)
prefetch ${SRA_ID} --max-size 35G -O /data/sra/

# Convert to FASTQ
fasterq-dump /data/sra/${SRA_ID}.sra \
    --split-files \
    -O /data/fastq/ \
    -t /data/tmp/ \
    -e 4
```

**Resource profile:**
- CPU: 4 threads for fasterq-dump
- Memory: 2–4 GiB
- Disk: SRA file (0.2–30 GB) + FASTQ output (typically 3–10× SRA size) + temp space
- Network: S3 within us-east-1 = free data transfer, high bandwidth
- Duration: 2–20 minutes depending on file size

**Critical review:**
- *The SLURM script uses `fastq-dump`, not `fasterq-dump`.* `fasterq-dump` is its multi-threaded replacement and is 3–10× faster but requires significantly more temporary disk space (it writes intermediate files). Always use `fasterq-dump` for performance, but provision enough temp space.
- *NCBI rate limiting is a real threat.* The GitHub issue [ncbi/sra-tools#363](https://github.com/ncbi/sra-tools/issues/363) documents that parallel `prefetch` calls from the same IP can trigger NCBI's abuse detection, resulting in temporary blocks. With 50+ workers calling prefetch simultaneously, this is likely. **Mitigation:** Use direct S3 copy (`aws s3 cp` from `s3://sra-pub-run-odp`) instead of `prefetch`. This bypasses NCBI's rate limiter entirely since it's a standard S3 GET. The bucket is in us-east-1, same as our compute.
- *S3 bucket lag:* The `sra-pub-run-odp` bucket may lag 1–2 days behind the SRA database. For very recently deposited accessions, the file may not exist in S3. Fall back to `prefetch` with HTTPS for missing files.
- *Paired-end validation:* Some SRA entries marked as "paired-end" in metadata are actually single-end. If `fasterq-dump --split-files` produces only one file (instead of `_1.fastq` and `_2.fastq`), flag the sample as incompatible and skip it. This is a metadata quality issue that cannot be detected before download.
- *Disk explosion risk:* A 30 GB SRA file can expand to 200+ GB of FASTQ. With `fasterq-dump` temp files, a single sample could need 400+ GB of scratch space. If multiple samples are processed sequentially on the same worker, disk can fill. **Mitigation:** Process one sample at a time per worker, clean up all files after each sample, and provision at least 500 GB of scratch space per worker.

### 3.3 Stage 2: Alignment with STAR (Per Sample)

**Command:**
```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/index_hg38 \
     --readFilesIn /data/fastq/${SRA_ID}_1.fastq /data/fastq/${SRA_ID}_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix /data/star_out/STAR_${SRA_ID}_
```

**Key parameter choices:**
- `--outSAMtype None`: We only need gene counts, not BAM files. Skipping BAM output saves enormous disk space and time. A sorted BAM for a typical RNA-seq sample is 2–10 GB; skipping it eliminates that storage and the sorting CPU cost.
- `--quantMode GeneCounts`: Produces `ReadsPerGene.out.tab` with counts per gene in 4 columns (unstranded, sense, antisense). Column selection depends on library strandedness.
- `--runThreadN 8`: Matches the 8 vCPUs of the chosen instance type.
- `--genomeLoad NoSharedMemory` (default): Each STAR process loads its own copy of the genome index from NFS. With one STAR process per instance, this is fine. `--genomeLoad LoadAndKeep` would use shared memory, which is beneficial only if running multiple STAR processes on the same instance.

**Resource profile:**
- CPU: 8 threads, sustained for 5–30 minutes per sample
- Memory: ~32 GiB for genome index + ~2–4 GiB working memory = ~35 GiB peak
- Disk: FASTQ input (variable) + output GeneCounts file (~1 MB) + STAR temp files
- Duration: 5–30 minutes per sample (highly variable with read count)

**Critical review:**
- *The SLURM star.slurm allocates 180 GB RAM.* This is wildly excessive for bulk RNA-seq alignment. STAR's genome index for GRCh38 is ~30 GiB; the working memory is another 2–5 GiB. 64 GiB is sufficient with comfortable headroom. The original 180 GB likely reflects the single-cell mode (`--soloType`) which builds additional data structures in RAM. Since we use `--quantMode GeneCounts` (not single-cell mode), 64 GiB is correct.
- *No BAM output means no post-hoc QC.* By setting `--outSAMtype None`, we cannot later run tools like RSeQC or Picard on the alignments. If QC issues are discovered later, we'd need to re-run alignment. **Mitigation:** Extract QC metrics from STAR's `Log.final.out` (uniquely mapped %, multi-mapped %, unmapped %), which is always produced. This is usually sufficient for atlas-scale QC.
- *Two-pass alignment not used.* STAR's `--twopassMode Basic` improves junction detection and is standard in many RNA-seq pipelines (including ENCODE). However, it doubles runtime and memory. For an atlas focused on gene-level quantification (not novel transcript discovery), single-pass is acceptable. But this is a scientific trade-off that should be explicitly documented and justified to collaborators.
- *Genome index loading from NFS is slow.* STAR must read ~30 GiB from NFS into RAM before alignment begins. Over a network filesystem, this takes 1–5 minutes depending on throughput. With 50 workers starting simultaneously, the NFS server faces a thundering herd problem — all workers try to read the same 30 GiB concurrently. See Section 5 for mitigation.

### 3.4 Stage 3: Normalization with DESeq2 (Per Tissue)

**What:** After all samples for a tissue type are aligned, import gene counts and normalize.

**R Script (adapted from existing `salmon_deseq_tximport_export_atlas.R`):**
```r
library(DESeq2)

# Read gene count files for this tissue
count_files <- list.files("/data/counts/tissue_X/", pattern="ReadsPerGene.out.tab", full.names=TRUE)

# Parse STAR GeneCounts format (column 2 = unstranded counts)
count_matrix <- do.call(cbind, lapply(count_files, function(f) {
  d <- read.table(f, header=FALSE, skip=4)  # skip first 4 summary lines
  setNames(d$V2, d$V1)
}))

# Create DESeq2 dataset (minimal design for normalization only)
coldata <- data.frame(sample=colnames(count_matrix), row.names=colnames(count_matrix))
dds <- DESeqDataSetFromMatrix(countData=count_matrix, colData=coldata, design=~1)
dds <- estimateSizeFactors(dds)
normalized <- counts(dds, normalized=TRUE)

write.table(normalized, file="tissue_X_normalized_counts.tsv", sep="\t", quote=FALSE, col.names=NA)
```

**Critical review:**
- *The existing R script uses Salmon/tximport, not STAR GeneCounts.* The `DESeq2/salmon_deseq_tximport_export_atlas.R` script imports Salmon quantification via tximport. Our pipeline uses STAR `--quantMode GeneCounts`, which produces a different format. The normalization script must be rewritten to use `DESeqDataSetFromMatrix` instead of `DESeqDataSetFromTximport`. This is a functional change, not just a port.
- *Strandedness column selection:* STAR's `ReadsPerGene.out.tab` has 4 columns. Column 2 is unstranded, column 3 is sense-stranded, column 4 is reverse-stranded. The correct column depends on the library preparation protocol of each sample. Since we're aggregating samples from diverse sources, library prep varies. **Options:** (a) Use column 2 (unstranded) for all samples — loses strand information but is universally applicable. (b) Infer strandedness per sample by comparing columns 3 and 4 (the one with more counts indicates the correct strand). Option (a) is simpler and safer for a heterogeneous atlas.
- *Normalization across heterogeneous samples is scientifically questionable.* DESeq2's size factor estimation assumes that most genes are not differentially expressed between samples. When comparing liver vs. brain tissue, this assumption is violated. **Mitigation:** Normalize per tissue type (100–200 samples from the same tissue), not across all tissues. The script above already does this. Cross-tissue comparisons require additional normalization (e.g., TPM or quantile normalization).
- *Memory requirements:* A count matrix of 60,000 genes × 200 samples is small (~96 MB). DESeq2 normalization (without differential expression) is fast. A small instance (e.g., m6i.large, 2 vCPU, 8 GiB) suffices. Run as 20 separate Batch jobs (one per tissue), triggered after all alignment jobs for that tissue complete.

---

## 4. Resource Management

### 4.1 Instance Sizing

| Stage | Instance Type | vCPU | RAM | Rationale |
|---|---|---|---|---|
| Index generation | r6i.2xlarge (on-demand) | 8 | 64 GiB | One-time; needs ~35 GiB for STAR genomeGenerate |
| NFS server | c6in.xlarge (on-demand) | 4 | 8 GiB | Network-optimized; serves 30 GiB index to workers |
| Download + Align | r6i.2xlarge (spot) | 8 | 64 GiB | STAR needs ~35 GiB; 8 vCPU matches `--runThreadN 8` |
| DESeq2 | m6i.large (spot) | 2 | 8 GiB | Small count matrices; minimal compute |

**Critical review:**
- *r6i.2xlarge vs r7i.2xlarge:* The r7i (Sapphire Rapids) is ~10% faster but ~5% more expensive. For a pipeline dominated by memory bandwidth (STAR) rather than pure compute, the performance difference is marginal. Use whichever has better Spot availability. Specify both in the Batch compute environment's `AllocationStrategy: SPOT_CAPACITY_OPTIMIZED` to maximize availability.
- *Could we use smaller instances?* An r6i.xlarge (32 GiB) might work for STAR with a well-optimized index (~27 GiB), leaving only 5 GiB for OS + working memory. This is dangerously tight — STAR can spike to 35+ GiB on large BAM sorts. Since we use `--outSAMtype None`, the spike is smaller, but it's not worth the OOM kill risk. Stick with 64 GiB.
- *Over-provisioned vCPUs:* With `--runThreadN 8` and only download + STAR running, the 8 vCPUs are well-utilized during alignment but idle during download. This is acceptable for a batch workload — the alternative (smaller instances + more parallelism) increases NFS load and operational complexity.

### 4.2 Storage Provisioning

| Storage | Type | Size | Purpose |
|---|---|---|---|
| Worker scratch | EBS gp3 or instance store | 500 GiB per worker | SRA files, FASTQs, STAR temp |
| NFS index volume | EBS io2 | 50 GiB | STAR genome index (read-heavy) |
| S3 output bucket | S3 Standard | ~50 GiB | GeneCounts files + logs + normalized matrices |
| S3 archive | S3 IA | ~30 GiB | Genome index tarball, reference files |

**Critical review:**
- *500 GiB scratch per worker seems excessive.* Most samples need <100 GiB of scratch (30 GB SRA → ~200 GB FASTQ + temp). But the 99th percentile sample (30 GB SRA, high read count) could need 400+ GiB. If we process one sample at a time and clean up between samples, 500 GiB is safe. Using instance store (NVMe) instead of EBS would be faster and cheaper but limits instance type choices.
- *EBS gp3 vs io2 for NFS:* The NFS volume serves read-only data to many clients. gp3 provides 3,000 baseline IOPS and 125 MiB/s throughput (free). For 50 concurrent workers each reading 30 GiB, the aggregate bandwidth is 1.5 TiB over ~5 minutes = ~5 GiB/s, far exceeding gp3's 125 MiB/s. **This is a bottleneck.** Options: (a) Use io2 with provisioned IOPS/throughput. (b) Use EFS with bursting. (c) Pre-cache the index on each worker's local EBS before STAR starts. Option (c) is most reliable — copy the index from S3 to local disk at job start.

### 4.3 Revised Index Distribution Strategy

Given the NFS throughput bottleneck identified above:

**Primary approach: S3 → local copy per worker**
```bash
# At job start, before STAR alignment
aws s3 cp s3://atlas-pipeline/star-index/index_hg38.tar /data/index/ --expected-size 32212254720
tar xf /data/index/index_hg38.tar -C /data/index/
```
- Each worker copies ~30 GiB from S3 to local EBS at ~500 MiB/s (~60 seconds)
- S3 handles unlimited concurrent reads (no thundering herd)
- Requires 30 GiB extra scratch per worker (total: 530 GiB)
- Trade-off: 60 seconds overhead per job vs. NFS complexity and single-point-of-failure

**Fallback: EFS with throughput mode**
- EFS Elastic throughput scales automatically
- No capacity planning, mounts like NFS
- Cost: ~$0.30/GiB/month for standard storage + $0.03/GiB read
- 30 GiB × 7,250 reads = 218 TiB of read data = ~$6,500 in data charges
- **This is shockingly expensive.** EFS charges per GiB of data read, not just storage. For a read-heavy workload with 7,250 workers each reading 30 GiB, EFS costs dominate. S3 copy is vastly cheaper.

*Devil's advocate on S3 copy:* Copying 30 GiB at job start adds 60 seconds to every job. For 7,250 jobs, that's 120 extra hours of instance time = ~$19 at spot prices. This is negligible. The S3 approach wins.

---

## 5. Pipeline Orchestration

### 5.1 Job Submission Flow

```
1. Generate sample manifest
   → Query NCBI SRA metadata API for each tissue type
   → Filter: organism=human, platform=illumina, layout=paired, size 200MB–30GB
   → Store list of SRA IDs per tissue in DynamoDB (tissue, sra_id, status=queued)

2. Submit AWS Batch array job
   → Array size = number of samples for this tissue (100–400)
   → Each array child receives one SRA_ID via environment variable or DynamoDB lookup
   → Job definition specifies: container image, resource requirements, retry strategy

3. Per-sample processing (in container)
   → Copy STAR index from S3 to local disk (if not cached)
   → Download SRA file from s3://sra-pub-run-odp
   → Convert to FASTQ with fasterq-dump
   → Run STAR alignment with --quantMode GeneCounts
   → Upload ReadsPerGene.out.tab and Log.final.out to S3
   → Update DynamoDB status to 'done' (or 'failed' with error details)
   → Clean up all local files

4. After all alignment jobs complete for a tissue
   → Batch dependency: DESeq2 job depends on alignment array job
   → Download all GeneCounts files from S3
   → Run DESeq2 normalization
   → Upload normalized matrix to S3
```

### 5.2 AWS Batch Configuration

**Compute Environment:**
```json
{
  "computeEnvironmentName": "star-atlas-spot-ce",
  "type": "MANAGED",
  "computeResources": {
    "type": "SPOT",
    "allocationStrategy": "SPOT_CAPACITY_OPTIMIZED",
    "minvCpus": 0,
    "maxvCpus": 400,
    "desiredvCpus": 0,
    "instanceTypes": ["r6i.2xlarge", "r7i.2xlarge", "r6a.2xlarge", "r7a.2xlarge"],
    "spotIamFleetRole": "arn:aws:iam::role/AmazonEC2SpotFleetRole",
    "launchTemplate": { "launchTemplateId": "lt-xxx" },
    "ec2Configuration": [{
      "imageType": "ECS_AL2023"
    }]
  }
}
```

**Job Definition:**
```json
{
  "jobDefinitionName": "star-alignment",
  "type": "container",
  "containerProperties": {
    "image": "123456789.dkr.ecr.us-east-1.amazonaws.com/star-atlas:latest",
    "resourceRequirements": [
      { "type": "VCPU", "value": "8" },
      { "type": "MEMORY", "value": "56000" }
    ],
    "command": ["/scripts/process_sample.sh", "Ref::sra_id"],
    "volumes": [{ "name": "scratch", "host": { "sourcePath": "/data" } }],
    "mountPoints": [{ "sourceVolume": "scratch", "containerPath": "/data" }]
  },
  "retryStrategy": {
    "attempts": 3,
    "evaluateOnExit": [
      { "onStatusReason": "Host EC2*", "action": "RETRY" },
      { "onExitCode": "137", "action": "RETRY" },
      { "onExitCode": "1", "action": "EXIT" }
    ]
  },
  "timeout": { "attemptDurationSeconds": 7200 }
}
```

**Critical review:**
- *maxvCpus: 400 means at most 50 r6i.2xlarge instances.* This limits parallelism to 50 concurrent samples. Processing 7,250 samples at ~20 minutes average per sample: 7,250 × 20 / 50 = 2,900 minutes ≈ 48 hours. Increasing to 100 workers (maxvCpus: 800) halves this to ~24 hours but increases blast radius for any infrastructure issues.
- *Spot interruption handling:* AWS Batch automatically retries jobs interrupted by Spot reclamation (the `Host EC2*` retry rule). However, STAR alignment does not checkpoint — interruption means restarting from scratch. For a 30-minute alignment, the expected waste is (interruption rate × avg job duration). At 5% Spot interruption rate: 0.05 × 7,250 × 20 min = 12,083 minutes of wasted compute ≈ $30. Acceptable.
- *Exit code 137 = OOM kill.* Retrying an OOM-killed job will just OOM again unless the sample is unusually large. Better: retry once (might be a transient spike), then fail permanently. Or: submit OOM failures to a separate queue with r6i.4xlarge instances (128 GiB RAM).
- *Job timeout of 7,200 seconds (2 hours):* Most samples complete in 20–40 minutes. A 2-hour timeout catches hung jobs without killing slow-but-valid ones (e.g., 30 GB SRA files). But `fasterq-dump` on a 30 GB file can take 30+ minutes, and STAR on the resulting 200+ million reads can take 30+ minutes. Add download time and index copy: total could approach 90 minutes for extreme cases. 2 hours is tight but reasonable.

### 5.3 Idempotency and Restartability

Each job checks DynamoDB before processing:
```bash
STATUS=$(aws dynamodb get-item --table-name star-atlas-jobs --key '{"sra_id":{"S":"'$SRA_ID'"}}' --projection-expression "status" --output text)
if [ "$STATUS" = "done" ]; then
    echo "Already processed, skipping"
    exit 0
fi
```

This ensures:
- Re-running the entire Batch array is safe (completed jobs are skipped)
- Partially failed batches can be resubmitted without reprocessing successes
- Manual retries of individual samples are idempotent

**Critical review:**
- *Race condition:* Two Batch retries of the same job could both read "queued" and both start processing. Use DynamoDB conditional writes (`ConditionExpression: status <> done`) with atomic updates to prevent this.
- *DynamoDB adds a dependency:* If DynamoDB is unavailable, all jobs fail. DynamoDB has 99.999% SLA, so this is low risk. But test the failure mode — does the job skip the check and proceed (dangerous), or fail fast (safe)?

---

## 6. Error Handling

### 6.1 Error Taxonomy

| Error | Detection | Response |
|---|---|---|
| **SRA download failure** | Non-zero exit from `aws s3 cp` or `prefetch` | Retry 3× with exponential backoff; if S3 copy fails, fall back to `prefetch` |
| **SRA file not found in S3** | HTTP 404 from S3 | Fall back to `prefetch --type sra`; if that fails, mark as unavailable |
| **fasterq-dump produces 1 file** | Count of output FASTQ files ≠ 2 | Flag as single-end, skip (metadata was wrong) |
| **fasterq-dump disk full** | Exit code or "No space left on device" | Fail, alert — indicates storage under-provisioning |
| **STAR OOM kill** | Exit code 137 | Retry once; if repeated, escalate to larger instance or skip |
| **STAR low mapping rate** | Parse `Log.final.out`, check uniquely mapped % | If < 30%, flag as low quality; if < 5%, likely non-human |
| **Spot interruption** | Exit code 137 or Batch status `FAILED` with reason `Host EC2*` | Automatic retry by Batch |
| **DESeq2 failure** | Non-zero R exit | Typically caused by too few samples or all-zero genes; log and investigate |

### 6.2 Quality Filtering

**When:** After alignment, before normalization.

**Criteria (applied per sample):**
1. **Uniquely mapped reads ≥ 30%** — Below this, the sample is likely contaminated or non-human
2. **Total mapped reads ≥ 1 million** — Below this, gene count estimates are unreliable
3. **Paired-end validation** — Both FASTQ files must exist and be non-empty
4. **Species check** — If uniquely mapped % < 5%, almost certainly not human despite metadata

**Implementation:**
```bash
# Parse STAR Log.final.out
UNIQUE_PCT=$(grep "Uniquely mapped reads %" Log.final.out | awk '{print $NF}' | tr -d '%')
TOTAL_READS=$(grep "Number of input reads" Log.final.out | awk '{print $NF}')
MAPPED_READS=$(grep "Uniquely mapped reads number" Log.final.out | awk '{print $NF}')

if (( $(echo "$UNIQUE_PCT < 30" | bc -l) )); then
    # Mark as low quality in DynamoDB
    aws dynamodb update-item ... --update-expression "SET quality_status = :q" \
        --expression-attribute-values '{":q":{"S":"low_mapping_rate"}}'
    exit 0  # Don't fail the job — the data is valid, just low quality
fi
```

**Critical review:**
- *30% threshold is arbitrary.* Some valid tissue samples (e.g., highly repetitive regions, tissues with high rRNA contamination) may have 25–30% unique mapping. A rigid threshold will discard valid data. **Mitigation:** Use a two-tier system: hard filter at 5% (definitely non-human), soft filter at 30% (flagged, included in secondary analysis).
- *Quality filtering happens after alignment, which is the most expensive step.* By the time we know a sample is bad, we've already spent the compute. There's no good alternative — you can't know mapping rates without mapping. Pre-alignment heuristics (e.g., BLAST a small subset of reads) could screen obvious non-human contamination, but this adds complexity and still can't detect low-quality human samples.
- *The task says 400 samples per tissue are downloaded to account for quality filtering, expecting 100–200 to pass.* This implies a 50–75% rejection rate, which is extremely high. If true, it means half the compute budget is wasted on bad samples. **Challenge this assumption:** Is the SRA metadata query really that unreliable? Better metadata filtering (e.g., requiring BioProject accessions known to be bulk RNA-seq, filtering by library strategy = "RNA-Seq") could reduce the false-positive rate. Time spent improving metadata queries saves more money than time spent processing bad samples.

---

## 7. Data Flow and Storage Lifecycle

### 7.1 Per-Sample Data Flow

```
Time →

S3 (sra-pub-run-odp)          Worker local disk              S3 (atlas bucket)
━━━━━━━━━━━━━━━━━━━           ━━━━━━━━━━━━━━━━━             ━━━━━━━━━━━━━━━━━

SRA file ──────────────►  /data/sra/SRR*.sra
                          (0.2–30 GB)
                                │
                          fasterq-dump
                                │
                                ▼
                          /data/fastq/SRR*_1.fastq
                          /data/fastq/SRR*_2.fastq
                          (1–200 GB total)
                                │
                          Delete SRA file ◄── cleanup
                                │
                          STAR alignment
                                │
                                ▼
                          /data/star_out/ReadsPerGene.out.tab ──────► s3://atlas/counts/
                          /data/star_out/Log.final.out ────────────► s3://atlas/logs/
                                │
                          Delete FASTQs + STAR temp ◄── cleanup
```

### 7.2 Cleanup Strategy

- Delete SRA file immediately after fasterq-dump completes (before STAR starts)
- Delete FASTQ files and STAR temp files after uploading results to S3
- This means peak disk usage per sample = FASTQ files + STAR working files
- For the largest samples: ~200 GB FASTQ + ~50 GB STAR temp = ~250 GB peak
- After completion, disk usage returns to ~0 (only the copied index remains)

**Critical review:**
- *If STAR fails, we lose the FASTQs and must re-download and re-convert.* The download + conversion step for a 30 GB SRA file takes 15–30 minutes. This is the cost of not keeping intermediates. For a retry strategy with max 3 attempts, this means up to 90 minutes of re-downloading. Acceptable.
- *No BAM files are kept.* This is intentional (we use `--outSAMtype None`), but it means we cannot perform any alignment-level QC or re-analysis later. If a reviewer asks "what does the alignment look like for sample X?", the answer is "we'd need to re-run it." Document this trade-off explicitly.

---

## 8. Docker Container

### 8.1 Dockerfile

```dockerfile
FROM ubuntu:22.04

RUN apt-get update && apt-get install -y \
    wget curl unzip \
    build-essential \
    r-base r-base-dev \
    libcurl4-openssl-dev libssl-dev libxml2-dev \
    awscli \
    && rm -rf /var/lib/apt/lists/*

# STAR 2.7.11b
RUN wget https://github.com/alexdobin/STAR/archive/refs/tags/2.7.11b.tar.gz \
    && tar xzf 2.7.11b.tar.gz \
    && cp STAR-2.7.11b/bin/Linux_x86_64_static/STAR /usr/local/bin/ \
    && rm -rf STAR-2.7.11b 2.7.11b.tar.gz

# SRA Toolkit 3.1.1
RUN wget https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.1.1/sratoolkit.3.1.1-ubuntu64.tar.gz \
    && tar xzf sratoolkit.3.1.1-ubuntu64.tar.gz \
    && cp -r sratoolkit.3.1.1-ubuntu64/bin/* /usr/local/bin/ \
    && rm -rf sratoolkit.3.1.1-ubuntu64*

# DESeq2
RUN R -e 'install.packages("BiocManager", repos="https://cran.r-project.org"); BiocManager::install("DESeq2")'

COPY scripts/ /scripts/
RUN chmod +x /scripts/*.sh

ENTRYPOINT ["/scripts/process_sample.sh"]
```

**Critical review:**
- *Image size will be large (~2–3 GiB)* due to R + BiocManager + STAR. This increases container pull time on cold starts. **Mitigation:** Use a launch template that pre-pulls the image onto an AMI, or use ECR with regional caching.
- *SRA Toolkit needs configuration for cloud access.* By default, `prefetch` may try to download via HTTPS instead of S3. Configure with `vdb-config --prefetch-to-cwd --cloud-identity-provider aws` or simply bypass `prefetch` entirely with `aws s3 cp`.
- *Pinning exact tool versions is critical for reproducibility.* The Dockerfile pins STAR 2.7.11b and SRA Toolkit 3.1.1. Any version change could alter alignment results. Tag the Docker image with a hash, not just `latest`.

---

## 9. Cost Estimation

### 9.1 Compute Costs

**Assumptions:**
- r6i.2xlarge spot price: ~$0.15/hr (70% discount from $0.504 on-demand)
- Average per-sample processing time: 25 minutes (download: 5 min, index copy: 1 min, fasterq-dump: 5 min, STAR: 12 min, upload+cleanup: 2 min)
- 7,250 samples (including ~50% that will be filtered for quality)
- 50 concurrent workers

| Item | Calculation | Cost |
|---|---|---|
| **Alignment compute** | 7,250 samples × 25 min / 60 × $0.15/hr | **$454** |
| **Spot interruption waste (~5%)** | $454 × 0.05 | **$23** |
| **Index generation** | 1 hr × $0.504 (on-demand) | **$1** |
| **NFS server** (if used) | c6in.xlarge × 48 hrs × $0.228/hr | **$11** |
| **DESeq2 normalization** | 20 tissues × 10 min × $0.085/hr | **$0.30** |
| **S3 storage** (50 GiB × 1 month) | 50 × $0.023 | **$1.15** |
| **S3 requests** | ~50,000 PUT + GET | **$0.25** |
| **DynamoDB** | On-demand, ~30,000 writes + reads | **$0.50** |
| **Data transfer** | All within us-east-1 | **$0** |
| **EBS scratch** (50 workers × 500 GiB gp3) | 25 TiB × $0.08/GiB-month × (48 hrs / 720 hrs) | **$137** |
| **ECR** | ~3 GiB image | **$0.30** |
| **Total** | | **~$628** |

### 9.2 Critical Review of Cost Estimates

- *The $0.15/hr Spot price is optimistic.* r6i.2xlarge Spot price in us-east-1 fluctuates between $0.10 and $0.25. Using $0.15 is reasonable but could be 50% off in either direction. **Range: $400–$900.**
- *EBS costs are significant and often overlooked.* At 500 GiB × 50 workers, we provision 25 TiB of gp3 storage. Even for 48 hours, EBS is charged per GiB-month, prorated. This is $137, nearly 22% of total cost. **Mitigation:** Use instance store (NVMe) instead of EBS where possible. r6id.2xlarge has 474 GiB NVMe instance store — eliminates EBS cost entirely. Trade-off: instance store data is lost on termination, but our pipeline already handles this (all important data is uploaded to S3).
- *The 25-minute average processing time is uncertain.* Small samples (200 MB SRA) process in 5 minutes; large samples (30 GB SRA) take 60+ minutes. The average depends on the size distribution of the 7,250 samples. If the dataset skews toward larger samples, costs could double.
- *50% quality rejection rate means half the compute is "wasted".* Of $454 in compute, ~$227 goes to samples that are ultimately discarded. This is the cost of data quality issues in public repositories. Better metadata curation could reduce this, but the savings (~$100-150) may not justify the manual curation effort.

### 9.3 Comparison with On-Demand

On-demand compute cost: 7,250 × 25 min / 60 × $0.504/hr = **$1,525**. Spot saves ~$1,000. The risk is interruption, which costs ~$23 in retry overhead. Spot is clearly worth it for this workload.

---

## 10. Testing Strategy

### 10.1 Phase 1: Single-Sample Smoke Test (1 hour, ~$1)

**Objective:** Verify end-to-end data flow for one sample.

```bash
# Pick a known-good small sample
SRA_ID=SRR11858779  # From the master_skrypt_star.sh

# Run locally or on a single EC2 instance
./process_sample.sh $SRA_ID
```

**Validate:**
- SRA download completes
- fasterq-dump produces two FASTQ files
- STAR produces ReadsPerGene.out.tab with non-zero counts
- Log.final.out shows > 30% uniquely mapped reads
- All files upload to S3
- DynamoDB status updated

### 10.2 Phase 2: Batch Test (10 samples, 2 hours, ~$5)

**Objective:** Verify AWS Batch orchestration, parallelism, and error handling.

- Submit array job with 10 samples (include 1–2 known-bad accessions to test error handling)
- Verify concurrent execution on multiple workers
- Verify retries work when a job is manually killed
- Verify DynamoDB tracking and idempotent re-submission
- Verify STAR index is correctly loaded from S3 on each worker

### 10.3 Phase 3: Single-Tissue Pilot (200–400 samples, 4 hours, ~$30)

**Objective:** Validate quality filtering and DESeq2 normalization at realistic scale.

- Pick one tissue type (e.g., "liver tissues" — likely well-represented in SRA)
- Process all 200–400 samples for that tissue
- Verify quality filtering: how many pass the 30% mapping threshold?
- Run DESeq2 normalization on passing samples
- Inspect normalized matrix for sanity (gene expression ranges, known housekeeping genes)
- Calculate actual cost-per-sample and extrapolate to full dataset

**Critical review:**
- *The pilot should include the tissue with the MOST samples AND the tissue with the FEWEST.* If "retina" has only 50 usable samples in SRA, we'll discover this too late if we pilot with liver.
- *Compare STAR GeneCounts output against an independent quantification tool (e.g., featureCounts on a subset of BAMs) to validate gene counts are correct.* This requires keeping BAMs for a few samples — modify the pilot to use `--outSAMtype BAM SortedByCoordinate` for 5 samples as a validation subset.

### 10.4 Phase 4: Full-Scale Run (7,250 samples, 24–48 hours, ~$600)

- Submit all 20 tissue types as separate array jobs
- Monitor CloudWatch dashboard for: failed jobs, Spot interruptions, queue depth, processing rate
- After all tissues complete: run DESeq2 for each tissue
- Final QA: compare gene expression profiles against known references (GTEx, Human Protein Atlas)

---

## 11. Monitoring and Observability

### 11.1 CloudWatch Dashboard

- **Queue depth:** Number of pending Batch jobs (should decrease linearly)
- **Running workers:** Number of active EC2 instances
- **Failure rate:** Jobs failed / jobs completed (alert if > 10%)
- **Average processing time:** Per-sample duration (detect slowdowns)
- **Spot interruption count:** Track interruption frequency

### 11.2 DynamoDB Status Table

```
Table: star-atlas-jobs
Primary key: sra_id (String)
Attributes:
  - tissue (String)
  - status (String): queued | running | done | failed | low_quality
  - attempt_count (Number)
  - mapping_rate (Number)
  - total_reads (Number)
  - unique_reads (Number)
  - error_message (String, optional)
  - started_at (String, ISO 8601)
  - completed_at (String, ISO 8601)
  - worker_instance_id (String)
```

Query examples:
```bash
# How many samples done per tissue?
aws dynamodb query --table-name star-atlas-jobs \
    --index-name tissue-status-index \
    --key-condition-expression "tissue = :t AND status = :s" \
    --expression-attribute-values '{":t":{"S":"liver tissues"},":s":{"S":"done"}}'

# All failed jobs
aws dynamodb scan --table-name star-atlas-jobs \
    --filter-expression "status = :s" \
    --expression-attribute-values '{":s":{"S":"failed"}}'
```

---

## 12. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **NCBI rate limiting on prefetch** | High | Medium — blocks downloads | Use `aws s3 cp` from `sra-pub-run-odp` bucket instead |
| **STAR OOM on extreme samples** | Low | Low — single sample fails | Retry on larger instance type; 64 GiB handles 99%+ of cases |
| **Spot capacity unavailable** | Medium | High — pipeline stalls | Specify 4+ instance types; use SPOT_CAPACITY_OPTIMIZED; fall back to on-demand |
| **NFS thundering herd** | High | Medium — slow startup | Use S3-to-local index copy instead of NFS |
| **GTF/FASTA version mismatch** | Low | Critical — silently wrong results | Automate download; validate versions in index build script |
| **Fewer usable samples than expected** | Medium | High — incomplete atlas | Pre-screen metadata more aggressively; consider single-end reads as fallback |
| **DESeq2 normalization inappropriate across heterogeneous samples** | Medium | Medium — misleading results | Normalize per-tissue only; document limitations |
| **SRA metadata false positives (non-human)** | High | Low — wasted compute ($100-200) | Accept as cost of doing business; quality filter catches them |
| **EBS cost exceeding compute cost** | Medium | Medium — budget overrun | Use instance store (r6id.2xlarge) instead of EBS |
| **STAR single-cell parameters in reference scripts** | Confirmed | Critical — wrong pipeline mode | Use `--quantMode GeneCounts`, NOT `--soloType` from SLURM scripts |

---

## 13. Implementation Sequencing

| Step | Duration | Depends On | Description |
|---|---|---|---|
| 1. Docker image | 2 hours | — | Build and push container with STAR, SRA Toolkit, R/DESeq2 |
| 2. Infrastructure (Terraform) | 4 hours | — | Batch compute env, job definitions, S3 buckets, DynamoDB table, IAM roles |
| 3. STAR index generation | 1 hour | Docker image | Build index on r6i.2xlarge, upload to S3 |
| 4. Sample manifest | 2 hours | — | Query SRA metadata, populate DynamoDB |
| 5. Smoke test (1 sample) | 1 hour | Steps 1–4 | Validate end-to-end on single sample |
| 6. Batch test (10 samples) | 2 hours | Step 5 | Validate orchestration and error handling |
| 7. Pilot (1 tissue) | 4 hours | Step 6 | Full tissue processing + DESeq2 + QA |
| 8. Full run (20 tissues) | 24–48 hours | Step 7 | Complete atlas generation |
| 9. QA and delivery | 4 hours | Step 8 | Cross-reference with known datasets, package results |

**Total calendar time:** 3–5 days (steps 1–4 in parallel, then sequential testing).

---

## 14. Summary of Devil's Advocate Findings

The weakest points in this plan, ranked by risk:

1. **The SLURM scripts use single-cell STAR mode, not bulk RNA-seq.** The `--soloType CB_UMI_Simple` parameter in `star.slurm` is for single-cell analysis. The task description explicitly requires `--quantMode GeneCounts` for bulk RNA-seq. This is a fundamental mismatch that must be resolved — the plan assumes bulk RNA-seq throughout.

2. **NFS for index distribution is a single point of failure with thundering-herd performance issues.** The plan mitigates this by recommending S3-to-local copy instead, but any implementation that defaults to NFS will hit throughput limits with 50+ concurrent workers.

3. **50% quality rejection rate means half the compute budget is wasted.** Better SRA metadata filtering could significantly reduce this, but the plan accepts it as a given. A $100–200 investment in metadata curation scripts could save $200+ in compute.

4. **Not using Nextflow/Snakemake sacrifices resume capability and community tooling.** The plan argues the pipeline is simple enough for Batch + scripts, which is true, but any extension (adding QC steps, alternative aligners, multi-genome support) would benefit enormously from a workflow engine.

5. **EBS scratch costs are non-trivial ($137 or 22% of total).** Using instance-store instances (r6id.2xlarge) eliminates this cost entirely at no functional penalty for an ephemeral-data workload.

6. **DESeq2 normalization script must be rewritten.** The existing R script uses Salmon/tximport, not STAR GeneCounts. This is not a trivial port — the input format, gene ID handling, and import function are all different.

7. **Strandedness column selection from STAR output is unresolved.** The plan recommends column 2 (unstranded) as a safe default, but this discards strand information that could improve count accuracy for stranded libraries. A per-sample strandedness inference step would be more rigorous.

8. **No BAM files are retained.** This saves enormous storage but makes post-hoc QC impossible. The pilot should validate a subset with BAM output to confirm this trade-off is acceptable.
