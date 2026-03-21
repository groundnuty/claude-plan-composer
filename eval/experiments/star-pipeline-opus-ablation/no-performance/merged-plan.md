# Merged Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas

---

## 1. Architecture Overview

### 1.1 Pipeline Structure

The pipeline processes ~7,250 RNA-seq samples from NCBI SRA across 20 human tissue types through four phases: (0) one-time STAR index build, (1) SRA download & FASTQ conversion, (2) STAR alignment with gene counting, and (3) DESeq2 normalization per tissue.

```
SRA (NCBI S3, us-east-1) → [Phase 1: Download + FASTQ Convert] → S3 (FASTQ)
                                                                      ↓
S3 (FASTQ) + STAR Index → [Phase 2: STAR Alignment + GeneCounts] → S3 (counts + logs)
                                                                      ↓
S3 (GeneCounts per tissue) → [Phase 3: DESeq2 Normalization] → S3 (normalized TSV)
```

**Per-sample parallelism**: Phases 1 and 2 run independently per sample (up to 7,250 jobs). Phase 3 runs once per tissue type (20 jobs) after all samples for that tissue complete quality filtering.

### 1.2 AWS Services

| Service | Role |
|---|---|
| **AWS Batch** | Job scheduling, Spot management, retry logic, array jobs |
| **EC2 Spot** (r6i.2xlarge) | Worker instances for STAR alignment |
| **EC2 Spot** (c6i.xlarge) | Worker instances for download/convert |
| **S3** | All data storage (FASTQ, counts, logs, normalized outputs, STAR index) |
| **DynamoDB** | Per-sample status tracking with metrics |
| **ECR** | Docker images for each pipeline stage |
| **CloudWatch** | Monitoring, alarms, dashboards |
| **Step Functions** | High-level workflow coordination (per-tissue) |
| **SQS** | Dead letter queue for permanently failed jobs |
| **SNS** | Completion and alert notifications |

### 1.3 Why AWS Batch

| Alternative | Pros | Cons |
|---|---|---|
| **AWS Batch** (chosen) | Native Spot support, array jobs, automatic scaling to zero, retry logic, job dependencies | Cold start latency, limited observability vs. workflow engines |
| **Nextflow + AWS Batch** | DSL for pipelines, resume capability, nf-core/rnaseq community modules | Additional abstraction layer, Nextflow Tower licensing, debugging complexity |
| **EC2 + SQS + Auto Scaling** | Maximum control, validated at scale in published work | Custom retry logic, custom monitoring, more operational code |
| **AWS ParallelCluster (SLURM)** | Closest to existing HPC scripts, minimal rewrite | Idle cluster costs, manual scaling, single point of failure |
| **Cromwell/WDL** | Workflow standard in genomics (Broad Institute) | Heavy infrastructure, complex setup for this relatively linear pipeline |

**Key trade-off — AWS Batch vs. Nextflow**: The nf-core/rnaseq pipeline already implements download-alignment-quantification with STAR and runs on AWS Batch. However, nf-core/rnaseq is designed for per-experiment analysis (tens of samples from one study), not mass-processing thousands of unrelated SRA samples with per-tissue aggregation and custom quality filtering. Customizing nf-core for this use case would require significant modification — at which point the "community-maintained" advantage is lost. **However**, if the implementation team has Nextflow expertise, the time saved on retry/resume logic alone may justify using it. **This is the weakest architectural decision in the plan — revisit if the team has Nextflow experience.** [Source: critical-review]

**Why not EC2 + SQS (no Batch)?** This pattern was validated at scale (processing 7,000+ SRA files) and offers maximum control. However, it requires building custom retry logic, monitoring, and auto-scaling triggers. AWS Batch provides these out of the box. For a one-time or periodic atlas build, Batch's managed features outweigh the ~10-30 second scheduling overhead per job. [Source: critical-review]

---

## 2. Centralized Configuration

All configurable parameters are stored in a single `pipeline_config.json` in S3, read by containers at startup. This avoids hardcoded paths and thresholds across scripts and enables parameter changes without container rebuilds. [Source: maintainability]

```json
{
  "pipeline_version": "1.0.0",
  "run_id": "atlas-2026-03-20",
  "bucket": "atlas-pipeline",
  "paths": {
    "fastq": "fastq/{tissue}/{srr_id}/",
    "counts": "counts/{tissue}/{srr_id}/",
    "normalized": "normalized/{tissue}/",
    "logs": "logs/{tissue}/{srr_id}/",
    "index": "reference/star-index/{star_version}/",
    "config": "config/"
  },
  "versions": {
    "star": "2.7.11b",
    "sra_toolkit": "3.0.10",
    "deseq2": "1.40.2",
    "r": "4.3.2",
    "ensembl_release": 111
  },
  "reference": {
    "genome_fasta": "Homo_sapiens.GRCh38.dna.toplevel.fa",
    "gtf_file": "Homo_sapiens.GRCh38.111.gtf",
    "sjdb_overhang": 100,
    "star_index_sha256": "abc123..."
  },
  "qc": {
    "min_mapping_rate": 0.60,
    "min_total_reads": 1000000,
    "max_multimapping_rate": 0.30,
    "min_fastq_size_mb": 10,
    "pca_outlier_sd": 3.0,
    "count_column": 2
  },
  "concurrency": {
    "max_vcpus": 800,
    "max_download_concurrent": 100,
    "max_alignment_concurrent": 80,
    "inter_tissue_concurrent": 5
  },
  "docker_images": {
    "sra-download": "123456789.dkr.ecr.us-east-1.amazonaws.com/sra-download:1.0.0",
    "star-aligner": "123456789.dkr.ecr.us-east-1.amazonaws.com/star-aligner:2.7.11b-v1",
    "deseq2-norm": "123456789.dkr.ecr.us-east-1.amazonaws.com/deseq2-norm:1.0.0"
  }
}
```

---

## 3. Container Images

Three Docker images stored in ECR, each with a single responsibility. Containers communicate exclusively via S3 paths — no shared databases or direct coupling between containers.

**Image 1: SRA Download** (`sra-download:1.0.0`)
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget pigz awscli ca-certificates jq && rm -rf /var/lib/apt/lists/*
RUN wget -qO- https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.10/sratoolkit.3.0.10-ubuntu64.tar.gz | tar xz
ENV PATH="/sratoolkit.3.0.10-ubuntu64/bin:$PATH"
COPY download_and_convert.sh /opt/pipeline/
RUN chmod +x /opt/pipeline/download_and_convert.sh
ENTRYPOINT ["/opt/pipeline/download_and_convert.sh"]
```

**Image 2: STAR Alignment** (`star-aligner:2.7.11b-v1`)
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget build-essential awscli ca-certificates jq && rm -rf /var/lib/apt/lists/*
RUN wget https://github.com/alexdobin/STAR/archive/2.7.11b.tar.gz && \
    tar xzf 2.7.11b.tar.gz && cd STAR-2.7.11b/source && make STAR && \
    mv STAR /usr/local/bin/ && rm /2.7.11b.tar.gz
COPY align.sh /opt/pipeline/
RUN chmod +x /opt/pipeline/align.sh
ENTRYPOINT ["/opt/pipeline/align.sh"]
```

**Image 3: DESeq2 Normalization** (`deseq2-norm:1.0.0`)
```dockerfile
FROM rocker/r-ver:4.3.2
RUN R -e "install.packages('BiocManager', repos='https://cloud.r-project.org')" && \
    R -e "BiocManager::install(c('DESeq2'))" && \
    R -e "install.packages(c('readr', 'dplyr'), repos='https://cloud.r-project.org')"
RUN apt-get update && apt-get install -y awscli jq && rm -rf /var/lib/apt/lists/*
COPY normalize.R /opt/pipeline/
ENTRYPOINT ["Rscript", "/opt/pipeline/normalize.R"]
```

### 3.1 Container Security and Supply Chain [Source: security]

- **Pin image digests** (not just tags) for base images in Dockerfiles.
- **Enable ECR image scanning** for CVE detection on all repositories.
- **Tag images with both semantic version AND git commit SHA**: `star-aligner:2.7.11b-v1` and `star-aligner:git-a1b2c3d`.
- **Build images in a controlled CI pipeline** — never from developer workstations.
- The STAR version is encoded in the image tag. The alignment entrypoint verifies `STAR --version` output matches the expected version before proceeding. [Source: maintainability]

### 3.2 Container Design Notes

- **Version pinning is essential.** STAR 2.7.11b vs. 2.7.8a can produce slightly different alignment results. Any version change invalidates comparison with prior runs. Pin all tool versions and record them in the run manifest. [Source: critical-review]
- **Image size**: The STAR image will be ~1.5 GB. ECR pull time adds 30-60 seconds on cold starts. Consider using a custom AMI with the image pre-pulled for large-scale runs. For 7,250 jobs, this overhead is minor per-job but could create a thundering herd on ECR if hundreds of jobs start simultaneously.
- **`fasterq-dump` vs `fastq-dump`**: `fasterq-dump` is 5-10x faster but requires more temporary disk. This changes the disk space equation significantly (see Phase 1).

---

## 4. Phase 0: STAR Genome Index Build (One-Time)

### 4.1 Index Generation

```bash
STAR --runMode genomeGenerate \
    --runThreadN 16 \
    --genomeDir /mnt/star-index \
    --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
    --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
    --sjdbOverhang 100 \
    --limitGenomeGenerateRAM 200000000000
```

- **Instance**: `r6i.8xlarge` (32 vCPUs, 256 GB RAM) — index generation for the toplevel assembly needs 60-160 GB RAM depending on scaffolds
- **Runtime**: ~45-90 minutes
- **Output**: Upload to S3, create EBS snapshot, optionally bake into custom AMI

**Critical notes**:
- **Ensembl release consistency**: Use the same Ensembl release for both the FASTA and GTF. Mismatched versions silently produce incorrect gene counts. Document exact versions in the pipeline config.
- **Verify checksums**: Download FASTA and GTF from Ensembl over HTTPS. Verify MD5 checksums against Ensembl-published values. Store checksums alongside the index in S3. [Source: security]
- **`--sjdbOverhang`**: Should ideally be read_length - 1. Setting 100 (for 101 bp reads) is a common default, but SRA samples span read lengths from 50 to 150 bp. STAR tolerates mismatches, but quantification accuracy degrades for short reads (50 bp). For a diverse atlas, 100 is an acceptable compromise — document this limitation. [Source: critical-review]
- **`--sjdbGTFfile` at index time**: Adding GTF annotation at index-build time is critical for splice junction awareness and for `--quantMode GeneCounts` to work correctly. [Source: security]

### 4.2 Primary assembly vs. toplevel

The task specifies `toplevel.fa`. Using `primary_assembly.fa` instead would halve memory requirements and cost. Unless haplotype scaffolds are specifically needed, the primary assembly is the better choice. **Flag this for domain expert review before index build.** [Source: critical-review]

### 4.3 Index Distribution Strategy

| Strategy | Load time | Per-job cost | Complexity | Scalability |
|---|---|---|---|---|
| **A: S3 download per job** | 1-2 min (~500 MB/s on r6i) | Moderate (30 GB × 7,250 transfers) | Low | Good |
| **B: Pre-baked AMI** | 0 (on disk at boot) | Low | Medium (AMI management) | Good |
| **C: EBS snapshot mount** | 1-2 min | Low | Medium | Good |
| **D: EFS shared filesystem** | 2-5 min (first), cached | $8/month | Low | Medium (bottleneck at high concurrency) |
| **E: FSx for Lustre** | Near-instant | $140/TB/month | Medium | Excellent |

**Recommended: Strategy C (EBS snapshot) as primary, with A (S3 download) as simple fallback.**

Create an EBS snapshot of a volume containing the STAR index. When AWS Batch launches an EC2 instance, the launch template attaches a volume from this snapshot. STAR loads the index from the attached volume.

**Rationale for EBS snapshot over AMI**: AMIs work well but create a maintenance burden — rebuilding the AMI for every index update or tool version change. EBS snapshots are cheaper to create and can be updated independently. However, if the team expects frequent runs (monthly), baking the index into the AMI saves 1-2 minutes per job.

**Rationale for EBS snapshot over S3 download**: S3 download is the simplest option (zero additional infrastructure) with only ~60s overhead on 10Gbps network. The index download path is parameterized so switching strategies requires only a launch template change, not container changes. Start with S3 download for Phase 1/2 testing; switch to EBS snapshot for the production run if download overhead is problematic. [Source: maintainability]

**Why not EFS?** With 50+ workers simultaneously loading a 27 GB index, EFS throughput becomes a bottleneck. EFS Elastic throughput mode handles bursts but at premium cost.

**Shared memory consideration**: STAR's `--genomeLoad LoadAndKeep` requires `/dev/shm` sized to at least 32 GB in the container definition. In a container environment, shared memory may be isolated per container (depends on Docker `--ipc` settings). If containers share the host IPC namespace (needed for `LoadAndKeep` to work across invocations), cleanup is critical. If isolated, `LoadAndKeep` has no benefit. **Verify IPC namespace configuration in the Batch launch template during Phase 2 testing.** [Source: critical-review]

---

## 5. Phase 1: Download and Convert

### 5.1 Implementation

Each sample is an independent AWS Batch job:

```bash
#!/bin/bash
set -euo pipefail

SRR_ID=$1
S3_BUCKET="s3://atlas-pipeline"
WORKDIR="/tmp/work"
mkdir -p "$WORKDIR"/{sra,fastq,tmp}

# Always upload logs, even on failure
trap 'aws s3 cp "$WORKDIR/download.log" "$S3_BUCKET/logs/${TISSUE}/${SRR_ID}/download.log" 2>/dev/null || true; rm -rf "$WORKDIR"' EXIT

# Read config from S3
aws s3 cp "$S3_BUCKET/config/pipeline_config.json" "$WORKDIR/config.json"

# Configure SRA Toolkit for cloud access
mkdir -p ~/.ncbi
echo '/repository/user/main/public/root = "/tmp/sra-cache"' > ~/.ncbi/user-settings.mkfg
echo '/repository/user/cache-disabled = "false"' >> ~/.ncbi/user-settings.mkfg

# Download SRA file from NCBI (uses sra-pub-run-odp Open Data bucket in us-east-1)
prefetch "$SRR_ID" --max-size 35G -O "$WORKDIR/sra/" --verify yes 2>&1 | tee "$WORKDIR/download.log" || {
    echo "ERROR: prefetch failed for $SRR_ID" >&2
    exit 1
}

# Convert to FASTQ (paired-end)
fasterq-dump --split-files --threads 4 --temp "$WORKDIR/tmp" \
    "$WORKDIR/sra/$SRR_ID/$SRR_ID.sra" -O "$WORKDIR/fastq/" 2>&1 | tee -a "$WORKDIR/download.log" || {
    echo "ERROR: fasterq-dump failed for $SRR_ID" >&2
    exit 1
}

# Validate paired-end output
if [[ ! -f "$WORKDIR/fastq/${SRR_ID}_1.fastq" || ! -f "$WORKDIR/fastq/${SRR_ID}_2.fastq" ]]; then
    echo "ERROR: Expected paired-end files not found for $SRR_ID. Single-end?" >&2
    aws dynamodb put-item --table-name atlas-pipeline-status \
        --item "{\"srr_id\":{\"S\":\"$SRR_ID\"},\"status\":{\"S\":\"FAILED_SINGLE_END\"}}"
    exit 1
fi

# Validate minimum file size (>10 MB each to catch empty/corrupt files)
MIN_SIZE=$((10 * 1024 * 1024))
for f in "$WORKDIR/fastq/${SRR_ID}_1.fastq" "$WORKDIR/fastq/${SRR_ID}_2.fastq"; do
    FSIZE=$(stat -c%s "$f" 2>/dev/null || stat -f%z "$f")
    if (( FSIZE < MIN_SIZE )); then
        echo "ERROR: File $f too small (${FSIZE} bytes)" >&2
        aws dynamodb put-item --table-name atlas-pipeline-status \
            --item "{\"srr_id\":{\"S\":\"$SRR_ID\"},\"status\":{\"S\":\"FAILED_TOO_SMALL\"}}"
        exit 1
    fi
done

# Compress and upload
pigz -p 4 "$WORKDIR/fastq/${SRR_ID}_1.fastq" "$WORKDIR/fastq/${SRR_ID}_2.fastq"
aws s3 cp "$WORKDIR/fastq/${SRR_ID}_1.fastq.gz" "$S3_BUCKET/fastq/${TISSUE}/$SRR_ID/" --quiet
aws s3 cp "$WORKDIR/fastq/${SRR_ID}_2.fastq.gz" "$S3_BUCKET/fastq/${TISSUE}/$SRR_ID/" --quiet

# Update tracking
aws dynamodb put-item --table-name atlas-pipeline-status \
    --item "{\"srr_id\":{\"S\":\"$SRR_ID\"},\"tissue\":{\"S\":\"$TISSUE\"},\"status\":{\"S\":\"DOWNLOAD_COMPLETE\"}}"
```

### 5.2 AWS Batch Job Definition

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | `c6i.xlarge` (4 vCPUs, 8 GB RAM) | Sufficient for download + fasterq-dump |
| Storage (default) | 300 GB EBS gp3 | Covers most SRA files |
| Storage (large files) | 500 GB EBS gp3 | For SRA files > 10 GB compressed |
| Storage (very large) | 750 GB EBS gp3 | For SRA files > 20 GB compressed |
| Spot | Yes | Download is idempotent, safe to retry |
| Timeout | 2 hours | Covers largest files (30 GB download + conversion) |
| Retry strategy | 3 attempts | Handles transient network failures |
| vCPUs per job | 4 | Matches fasterq-dump thread count |
| Memory per job | 7 GB | Prevents Batch from packing 2 jobs per instance |

### 5.3 Critical Risks

**Risk 1: Disk space for `fasterq-dump`.** This is the most under-estimated risk. `fasterq-dump` writes uncompressed FASTQ + internal temp files. A 30 GB SRA file can produce:
- SRA file on disk: 30 GB
- fasterq-dump temp files: up to 90 GB
- Uncompressed FASTQ pair: up to 200 GB
- Total peak: **320 GB**

**Mitigation**: Use a tiered approach — 300 GB default, 500 GB for files > 10 GB compressed, 750 GB for files > 20 GB. Determine tier from SRA metadata file sizes before job submission. [Source: critical-review]

**Risk 2: NCBI rate limiting.** With 50-100 concurrent `prefetch` calls, NCBI may throttle. The SRA Toolkit auto-routes to the `sra-pub-run-odp` S3 Open Data bucket in us-east-1, which should not have rate limits. However, the toolkit's routing logic may fall back to HTTPS from NCBI servers.
- **Mitigation**: Limit Phase 1 concurrency to 100 jobs. Monitor for HTTP 429 or connection timeout errors. If throttled, back off to 50 concurrent. **Test this during Phase 3 testing** — throttling only appears at scale. [Source: critical-review]
- **NCBI API keys**: If using NCBI API keys for higher rate limits, store them in **AWS Secrets Manager** (not environment variables or container images). The download container retrieves the key at runtime via the Secrets Manager API. Rotate keys periodically. [Source: security]

**Risk 3: SRA data access — Glacier transition.** As of October 2024, NCBI transitioned SRA data on AWS commercial buckets to Glacier Instant Retrieval. However, the `sra-pub-run-odp` Open Data bucket is unaffected. **Verify this before the production run** by checking `prefetch --verbose` output for test samples.
- If data routes through commercial bucket: retrieval cost = ~$170-510 for 17 TB.
- If data routes through Open Data bucket: **$0**. [Source: critical-review]

**Risk 4: Some SRA entries labeled "paired-end" are actually single-end.** The script checks for two output files and validates minimum file sizes (>10 MB each). [Source: critical-review]

---

## 6. Phase 2: STAR Alignment

### 6.1 STAR Alignment Invocation

```bash
#!/bin/bash
set -euo pipefail

SRR_ID=$1
S3_BUCKET="s3://atlas-pipeline"
INDEX="/mnt/star-index"  # From EBS snapshot or S3 download
WORKDIR="/tmp/work"
mkdir -p "$WORKDIR"/{fastq,star_out}

# Cleanup handler including shared memory removal
cleanup() {
    STAR --genomeLoad Remove --genomeDir "$INDEX" 2>/dev/null || true
    aws s3 cp "$WORKDIR/star_out/" "$S3_BUCKET/logs/${TISSUE}/${SRR_ID}/" --recursive --exclude "*" --include "*Log*" --quiet 2>/dev/null || true
    rm -rf "$WORKDIR"
}
trap cleanup EXIT

# Read config
aws s3 cp "$S3_BUCKET/config/pipeline_config.json" "$WORKDIR/config.json"

# Verify STAR version matches index expectation
EXPECTED_VERSION=$(jq -r '.versions.star' "$WORKDIR/config.json")
ACTUAL_VERSION=$(STAR --version | head -1 | sed 's/STAR_//')
if [[ "$ACTUAL_VERSION" != *"$EXPECTED_VERSION"* ]]; then
    echo "ERROR: STAR version mismatch. Expected $EXPECTED_VERSION, got $ACTUAL_VERSION" >&2
    exit 1
fi

# Verify index integrity
EXPECTED_SHA=$(jq -r '.reference.star_index_sha256' "$WORKDIR/config.json")
if [[ -n "$EXPECTED_SHA" && "$EXPECTED_SHA" != "null" ]]; then
    ACTUAL_SHA=$(sha256sum "$INDEX/Genome" | awk '{print $1}')
    if [[ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]]; then
        echo "ERROR: STAR index checksum mismatch" >&2
        exit 1
    fi
fi

# Download FASTQ from S3
aws s3 cp "$S3_BUCKET/fastq/${TISSUE}/$SRR_ID/${SRR_ID}_1.fastq.gz" "$WORKDIR/fastq/" --quiet
aws s3 cp "$S3_BUCKET/fastq/${TISSUE}/$SRR_ID/${SRR_ID}_2.fastq.gz" "$WORKDIR/fastq/" --quiet

# Run STAR alignment with gene counting
STAR \
    --runThreadN 8 \
    --genomeDir "$INDEX" \
    --readFilesIn "$WORKDIR/fastq/${SRR_ID}_1.fastq.gz" "$WORKDIR/fastq/${SRR_ID}_2.fastq.gz" \
    --readFilesCommand zcat \
    --outSAMtype None \
    --quantMode GeneCounts \
    --outFileNamePrefix "$WORKDIR/star_out/${SRR_ID}_"

# Extract mapping rate from Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" "$WORKDIR/star_out/${SRR_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')
TOTAL_READS=$(grep "Number of input reads" "$WORKDIR/star_out/${SRR_ID}_Log.final.out" | awk '{print $NF}')

echo "Sample: $SRR_ID | Mapping rate: ${MAPPING_RATE}% | Total reads: $TOTAL_READS"

# Upload results
aws s3 cp "$WORKDIR/star_out/${SRR_ID}_ReadsPerGene.out.tab" "$S3_BUCKET/counts/${TISSUE}/$SRR_ID/" --quiet
aws s3 cp "$WORKDIR/star_out/${SRR_ID}_Log.final.out" "$S3_BUCKET/logs/${TISSUE}/$SRR_ID/" --quiet

# Update tracking with QC metrics
aws dynamodb put-item --table-name atlas-pipeline-status \
    --item "{\"srr_id\":{\"S\":\"$SRR_ID\"},\"tissue\":{\"S\":\"$TISSUE\"},\"status\":{\"S\":\"ALIGNED\"},\"mapping_rate\":{\"N\":\"$MAPPING_RATE\"},\"total_reads\":{\"N\":\"$TOTAL_READS\"}}"

# Delete FASTQ intermediates from S3 (lifecycle rule provides 7-day safety net)
aws s3 rm "$S3_BUCKET/fastq/${TISSUE}/$SRR_ID/" --recursive --quiet
```

### 6.2 AWS Batch Job Definition for STAR

| Parameter | Value | Rationale |
|---|---|---|
| Instance types | `r6i.2xlarge`, `r6a.2xlarge`, `r5.2xlarge`, `m6i.4xlarge` | Diverse pool for Spot availability |
| Primary: r6i.2xlarge | 8 vCPUs, 64 GB RAM | STAR index ~32 GB + working memory + OS overhead |
| Storage | 200 GB EBS gp3 + 30 GB EBS snapshot (index) | FASTQ input (~10 GB avg) + STAR tmp files |
| Spot | Yes, with diverse instance pool | See Risk 2 below |
| Timeout | 1 hour | Covers largest samples |
| Retry strategy | 3 attempts with evaluateOnExit | Handles Spot interruptions; see §7 |
| Memory per job | 56 GB | Prevents 2 jobs on same instance |
| vCPUs per job | 8 | Matches STAR thread count |

### 6.3 Critical Risks

**Risk 1: `--outSAMtype None` vs BAM output.** The script uses `--outSAMtype None` to skip BAM generation. This is critical for cost and performance:
- BAM files are 5-50 GB per sample, totaling potentially 100+ TB across all samples.
- Writing sorted BAMs doubles STAR's memory requirements.
- GeneCounts are sufficient for DESeq2 normalization.
- **Trade-off**: Without BAMs, you cannot perform downstream QC (e.g., RSeQC, Picard CollectRnaSeqMetrics) or revisit alignment quality. If BAMs are needed later, the entire alignment must be re-run.
- **Recommendation**: Use `--outSAMtype None` for the production run. [Source: critical-review]

**Risk 2: Spot interruption during alignment.** STAR alignment takes 5-30 minutes. Spot gives 2 minutes warning. STAR has no checkpointing.
- At 5-15% interruption rate: ~725-1,087 interrupted jobs, each losing 5-15 minutes of compute.
- Wasted cost: ~$25-75 (minor relative to total).
- **Mitigation**: AWS Batch automatic retry handles this. Use diverse instance types to increase Spot capacity pool. On-Demand fallback if Spot interruption rate exceeds 20%. [Source: critical-review]

**Risk 3: Memory — is 64 GB enough?** The SLURM scripts request 180 GB, but that is because they may use `--genomeLoad NoSharedMemory` or produce BAM output. With `--outSAMtype None` and `--quantMode GeneCounts`, 64 GB is sufficient for the primary assembly index (~27 GB). The toplevel assembly index could be 30-35 GB.
- **Mitigation**: Test index size on `r6i.2xlarge` in Phase 1 testing. If it exceeds available memory, upgrade to `r6i.4xlarge` (128 GB, ~$0.30/hr Spot).
- **Counter-argument**: Using `primary_assembly.fa` instead of `toplevel.fa` would halve memory requirements. **Confirm with domain expert.** [Source: critical-review]

**Risk 4: Single-pass vs. two-pass STAR.** The script uses single-pass alignment. Two-pass mode improves detection of novel splice junctions but doubles runtime. For a Transcriptomics Atlas focused on known gene quantification using annotated GTF, single-pass is sufficient.
- **Test in Phase 2**: Compare mapping rates between single-pass and two-pass on 20 diverse samples. If improvement is < 2%, use single-pass. [Source: critical-review]

---

## 7. Phase 3: DESeq2 Normalization

### 7.1 Implementation

One job per tissue type (20 total), triggered after all samples for that tissue pass quality filtering.

```r
#!/usr/bin/env Rscript
library(DESeq2)
library(readr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]
manifest_file <- args[3]
output_file <- args[4]
count_column <- as.integer(args[5])  # From pipeline_config.json: 2=unstranded, 3=sense, 4=antisense

# Read manifest of QC-passing samples
manifest <- read.csv(manifest_file)
cat(sprintf("Processing tissue '%s' with %d samples\n", tissue, nrow(manifest)))

if (nrow(manifest) < 20) {
    stop(sprintf("Too few samples for tissue '%s': %d (minimum 20)", tissue, nrow(manifest)))
}

# Build count matrix from STAR ReadsPerGene.out.tab files
count_list <- lapply(manifest$srr_id, function(srr) {
    f <- file.path(counts_dir, srr, paste0(srr, "_ReadsPerGene.out.tab"))
    if (!file.exists(f)) {
        f <- file.path(counts_dir, srr, "ReadsPerGene.out.tab")
    }
    df <- read.table(f, header = FALSE, skip = 4)  # Skip 4 summary lines

    # Strandedness inference per sample if count_column not specified
    if (is.na(count_column) || count_column == 0) {
        sense_total <- sum(df$V3)
        antisense_total <- sum(df$V4)
        ratio <- sense_total / (sense_total + antisense_total)

        if (ratio > 0.8) {
            col <- 3  # sense-stranded
        } else if (ratio < 0.2) {
            col <- 4  # antisense-stranded
        } else {
            col <- 2  # unstranded
        }
        cat(sprintf("  Sample %s: inferred strandedness col=%d (sense ratio=%.3f)\n", srr, col, ratio))
    } else {
        col <- count_column
    }

    result <- data.frame(gene_id = df$V1, count = df[, col])
    colnames(result)[2] <- srr
    return(result)
})

count_matrix <- Reduce(function(x, y) merge(x, y, by = "gene_id"), count_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix$gene_id <- NULL

# DESeq2 normalization (no differential expression — size factor estimation only)
col_data <- data.frame(
    row.names = colnames(count_matrix),
    tissue = rep(tissue, ncol(count_matrix))
)

dds <- DESeqDataSetFromMatrix(
    countData = as.matrix(count_matrix),
    colData = col_data,
    design = ~ 1  # Intercept-only: normalization, not DE
)

dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# PCA-based outlier detection
vsd <- vst(dds, blind = TRUE)
pca <- prcomp(t(assay(vsd)))
distances <- sqrt(rowSums(pca$x[, 1:2]^2))
outlier_threshold <- median(distances) + 3 * mad(distances)
outliers <- names(which(distances > outlier_threshold))
cat(sprintf("Detected %d outliers: %s\n", length(outliers), paste(outliers, collapse=", ")))

# Write full and filtered normalized counts
write.table(normalized_counts, file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)

if (length(outliers) > 0) {
    filtered <- normalized_counts[, !colnames(normalized_counts) %in% outliers]
    filtered_file <- sub("\\.tsv$", "_filtered.tsv", output_file)
    write.table(filtered, file = filtered_file,
                sep = "\t", quote = FALSE, col.names = NA)
}

cat(sprintf("Wrote normalized counts to %s (%d genes x %d samples)\n",
            output_file, nrow(normalized_counts), ncol(normalized_counts)))
```

### 7.2 AWS Batch Job Definition

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | `r6i.xlarge` (4 vCPUs, 32 GB RAM) | DESeq2 with 200 samples × 60K genes needs ~8-16 GB |
| Storage | 50 GB EBS gp3 | Count files (~5 MB each × 200 = 1 GB) |
| Spot | **On-Demand** | Only 20 jobs; negligible cost; avoids interruption risk on final output |
| Timeout | 30 minutes | |

### 7.3 Critical Risks

**Risk 1: Strandedness inference is fragile.** [Source: critical-review]
Automated strandedness inference from sense/antisense ratio works for most samples, but edge cases exist:
- Samples with very low read counts may have unstable ratios.
- Some library preps have ~60/40 ratios that are ambiguous.
- Mixing stranded and unstranded columns in the same count matrix introduces systematic bias.
- **This is the highest-impact, hardest-to-detect failure mode** — incorrect strandedness choice silently halves counts.
- **Mitigation**: Log inferred strandedness per sample. Check consistency within BioProject (same study should have same strandedness). Flag tissue groups where > 20% of samples have ambiguous strandedness. Validate against known samples in Phase 2 testing.

**Risk 2: Batch effects.** Publicly sourced SRA samples come from different labs, protocols, sequencing depths, and years. DESeq2 size factor normalization corrects for sequencing depth but not for systematic inter-study biases. This is a known, accepted limitation for a baseline expression atlas averaged over 100-200 diverse samples. Document clearly. [Source: critical-review]

**Risk 3: Which normalization method?** DESeq2's size factor estimation is appropriate for within-tissue comparisons. For cross-tissue comparisons (a natural use case for an atlas), additional normalization (e.g., TPM, upper-quartile) may be needed. The plan produces per-tissue normalized counts only. [Source: critical-review]

---

## 8. Pipeline Orchestration

### 8.1 Step Functions State Machine Hierarchy

Two levels of state machines provide clean separation between cross-tissue coordination and per-tissue processing. [Source: maintainability]

**Orchestrator State Machine** (top-level):
```
Start
└── Map (20 tissues, maxConcurrency: 5)
    └── Invoke Per-Tissue State Machine
        └── On complete → aggregate results
End → SNS notification with summary
```

**Per-Tissue State Machine**:
```
Start
├── Read manifest from S3 (Lambda)
├── Submit Phase 1 array job (download + convert, ~400 samples)
│   └── Max concurrent: controlled by Batch compute environment
├── Wait for Phase 1 completion
├── Submit Phase 2 array job (STAR alignment, ~400 samples)
│   └── Max concurrent: controlled by Batch compute environment
├── Wait for Phase 2 completion
├── Quality filter (Lambda: check mapping rates, build passing-sample manifest)
├── Check tissue readiness: ≥100 samples passed?
│   ├── YES → Submit Phase 3 job (DESeq2 normalization)
│   └── NO → SNS alert, halt tissue for manual review
├── Cleanup: tag intermediates for S3 lifecycle deletion
└── End → SNS notification
```

### 8.2 Concurrency Management

| Dimension | Concurrency | Limiting factor |
|---|---|---|
| Inter-tissue | 5 concurrent tissues | Batch compute environment `maxvCpus` budget |
| System-wide vCPUs | 800 max | Cost ceiling and Spot capacity |
| Phase 1 (downloads) | 100 max concurrent | NCBI SRA rate limits |
| Phase 2 (alignment) | 50-80 max concurrent | Memory-intensive; limited Spot capacity for r6i |
| Phase 3 (DESeq2) | 20 concurrent (one per tissue) | Sequential per tissue |

### 8.3 Job Dependency Mechanism

**Stage-level dependencies (recommended)**: Phase 1 runs as an AWS Batch array job (all samples for a tissue). Phase 2 array job depends on Phase 1 completing (Batch native dependency). Simpler but coarse: if one Phase 1 job fails after retries, Phase 2 still processes all successfully downloaded samples.

Failed Phase 1 jobs go to a dead-letter queue for manual review. Phase 2 processes whatever successfully downloaded.

### 8.4 Orchestration Trade-off

**Is Step Functions worth it?** For a batch pipeline with limited branching logic, Step Functions adds cost (~$1-5 total) and complexity. A simpler alternative: a Python script that submits Batch array jobs with dependencies and polls for completion. Step Functions wins on visibility (visual workflow status in console) and automatic retry/error routing. For a production pipeline, the observability justifies the modest cost. [Source: critical-review]

---

## 9. Quality Filtering

### 9.1 Pre-Pipeline Filters (Sample Selection)

Applied during manifest generation before pipeline execution: [Source: security]
- Only human samples (`organism: Homo sapiens`)
- Only Illumina platform
- Only paired-end layout
- Compressed file size: 200 MB–30 GB
- Sample 400 per tissue type to allow for ~50% dropout

### 9.2 Pre-Alignment Quality Gate (Between Phase 1 and Phase 2)

| Check | Threshold | Action |
|---|---|---|
| Download failure after retries | 3 failed attempts | Skip; DLQ |
| Not paired-end | Single FASTQ output | Skip |
| FASTQ too small | Each file < 10 MB compressed | Skip |
| Corrupt FASTQ | Empty or malformed files | Skip |

### 9.3 Post-Alignment Quality Gate (After Phase 2)

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | < 60% | Flag as QC_FAIL |
| Total mapped reads (unique + multi) | < 70% | Flag as QC_FAIL |
| Number of input reads | < 1,000,000 | Flag as QC_FAIL (insufficient depth) |
| Assigned reads in GeneCounts | < 500,000 | Flag as QC_FAIL |
| Multi-mapping rate | > 30% | Flag for review (rRNA contamination) |
| % reads unmapped: too short | > 40% | Flag as QC_FAIL (adapter contamination) |
| Zero mapped reads | 0% mapping | Flag as NON_HUMAN |

### 9.4 Threshold Calibration [Source: critical-review]

**The 60% uniquely mapped threshold is tissue-biased.** Some tissues genuinely produce lower mapping rates:
- Immune tissues (lymphocytes, thymus): V(D)J recombination creates unmappable reads.
- Tissues with high mitochondrial content.
- **Mitigation**: Compute per-tissue mapping rate distributions during Phase 2 testing. Consider tissue-specific thresholds at median - 2 MAD if needed. A fixed threshold is simpler and more reproducible for the initial run.

### 9.5 Post-Normalization Validation

- PCA/UMAP of normalized expression profiles: samples should cluster by tissue type.
- Known marker gene check: tissue-specific genes (e.g., albumin in liver, hemoglobin in blood).
- Compare against GTEx median expression per tissue as a sanity check. **This should be a hard requirement, not optional.** [Source: critical-review]

---

## 10. Error Handling

### 10.1 Retry Strategy Configuration

```yaml
# AWS Batch Job Definition retry strategy
retryStrategy:
  attempts: 3
  evaluateOnExit:
    - onStatusReason: "Host EC2*"      # Spot reclaim
      action: RETRY
    - onExitCode: "137"                # OOM kill
      action: EXIT                     # Do NOT retry OOM on same instance type
    - onExitCode: "*"
      action: RETRY                    # Retry transient failures
```

[Source: security] — Note the critical difference: OOM failures (exit code 137) should NOT be retried on the same instance type. Instead, mark OOM samples in DynamoDB and run a second pass on `r6i.4xlarge` for failed samples only. [Source: critical-review]

### 10.2 Phase 1 Failure Modes

| Failure | Detection | Response |
|---|---|---|
| SRA accession withdrawn | `prefetch` "not found" error | Log; skip permanently |
| Network timeout | `prefetch` non-zero exit | Retry 3x (Batch) |
| Disk full during `fasterq-dump` | Exit code / trap | Log OOM_DISK; retry with larger EBS tier |
| Corrupt SRA file | `fasterq-dump` error | Retry from `prefetch`; if persistent, skip |
| Only single-end produced | File count check | Log SINGLE_END; skip |
| NCBI rate limiting | HTTP 429 / connection refused | Back off concurrency; retry after 5 min |

### 10.3 Phase 2 Failure Modes

| Failure | Detection | Response |
|---|---|---|
| STAR out of memory | Exit code 137 (OOM) | Do NOT retry; mark for second pass on larger instance |
| STAR segfault | Exit code 139 | Retry once; if persistent, skip sample |
| Index load failure (shared memory) | STAR stderr "Cannot allocate" | Run `STAR --genomeLoad Remove`; retry |
| Low mapping rate | Parse Log.final.out | Mark QC_FAIL; do not proceed to Phase 3 |
| Spot interruption | Batch SPOT_INSTANCE_RECLAMATION | Automatic retry (up to 3 attempts) |
| S3 upload failure | aws s3 exit code | Retry 3x |

### 10.4 Phase 3 Failure Modes

| Failure | Detection | Response |
|---|---|---|
| Too few samples pass QC | < 20 samples for tissue | Alert; expand SRA query |
| DESeq2 size factor failure | R error | Log; inspect for outlier samples |
| R out of memory | Exit code 137 | Retry with r6i.2xlarge (64 GB) |

### 10.5 Dead Letter Queue and Post-Mortem

- Failed jobs exhausting retries go to an SQS Dead Letter Queue.
- A Lambda function monitors the DLQ and logs failure details to DynamoDB.
- After pipeline completion, generate a failure report: total attempted / succeeded / failed per stage, per-tissue yield, common failure modes, recommendations.

### 10.6 Silent Data Corruption [Source: critical-review]

The most dangerous failures produce output that looks valid but is wrong (e.g., wrong strandedness column, contaminated sample). These cannot be caught by exit-code monitoring.
- **Mitigation**: Post-pipeline validation — check that normalized expression profiles cluster by tissue type in PCA. Outliers likely indicate contamination or systematic errors.

---

## 11. Data Flow and Storage

### 11.1 S3 Bucket Layout

```
s3://atlas-pipeline/
├── reference/
│   ├── star-index/{star_version}/       # ~30 GB, precomputed genome index
│   ├── genome/                          # Reference FASTA + MD5
│   └── annotations/                     # Ensembl GTF + MD5
├── config/
│   └── pipeline_config.json             # Centralized configuration
├── manifests/
│   └── {tissue}_accessions.csv          # Input sample lists (20 files)
├── fastq/{tissue}/{SRR_ID}/             # INTERMEDIATE: deleted by lifecycle rule
│   ├── {SRR_ID}_1.fastq.gz
│   └── {SRR_ID}_2.fastq.gz
├── counts/{tissue}/{SRR_ID}/            # KEPT: gene count files
│   └── {SRR_ID}_ReadsPerGene.out.tab
├── logs/{tissue}/{SRR_ID}/              # KEPT: alignment and download logs
│   ├── download.log
│   ├── {SRR_ID}_Log.final.out
│   └── {SRR_ID}_Log.out
├── normalized/{tissue}/                 # FINAL OUTPUT
│   ├── normalized_counts.tsv
│   └── normalized_counts_filtered.tsv   # Outlier-excluded version
└── qc/
    ├── {tissue}/sample_qc_summary.csv   # Per-tissue QC metrics
    └── pipeline_run_report.json         # Aggregate QC report
```

### 11.2 Storage Lifecycle Policies

| Path | Lifecycle | Rationale |
|---|---|---|
| `fastq/` | S3 lifecycle: delete after 7 days | Safety net for re-alignment without re-download; cost: ~$19 |
| `counts/` | S3 Intelligent-Tiering after 30 days | Needed if re-normalization is required |
| `logs/` | Glacier after 90 days | Auditing and debugging; tiny files |
| `normalized/` | Keep indefinitely; S3 versioning enabled | Final deliverable |
| `reference/` | Keep indefinitely | Reproducibility |
| `config/` | Keep indefinitely; versioned | Audit trail |

### 11.3 Peak Storage Estimate

| Item | Size | Duration | S3 Cost |
|---|---|---|---|
| FASTQ intermediates (100 concurrent) | ~500 GB peak | 7 days | ~$3 |
| Gene counts (7,250 × 5 MB) | ~36 GB | 6 months | ~$5 |
| Logs | ~5 GB | Indefinite | ~$0.12/month |
| Normalized outputs (20 × 50 MB) | ~1 GB | Indefinite | ~$0.02/month |
| STAR index on S3 | ~30 GB | Permanent | ~$0.70/month |
| **Peak total** | **~575 GB** | | |

### 11.4 FASTQ Retention Trade-off [Source: critical-review]

Deleting FASTQ immediately after alignment is irreversible. If a systematic STAR parameter error is discovered after processing 5,000 samples, all FASTQ must be re-downloaded.
- **7-day lifecycle rule** provides cheap insurance (~$19 for 7,250 × 5 GB × 7 days).
- SRA data is publicly available and free to re-download in us-east-1. Re-downloading 7,250 samples at 100 concurrent takes ~12-24 hours.
- The 7-day window is sufficient to detect systematic issues from early batches before all FASTQ expire.

---

## 12. Security

### 12.1 IAM Roles (Least Privilege) [Source: security]

Separate IAM roles per stage to minimize blast radius:

| Role | Permissions |
|---|---|
| `atlas-download-role` | `s3:PutObject` on `fastq/`, `dynamodb:PutItem`, SRA access, `secretsmanager:GetSecretValue` (for NCBI API key) |
| `atlas-alignment-role` | `s3:GetObject` on `fastq/`, `s3:PutObject` on `counts/` and `logs/`, `s3:DeleteObject` on `fastq/`, `dynamodb:PutItem`, read-only on `reference/` |
| `atlas-normalization-role` | `s3:GetObject` on `counts/`, `s3:PutObject` on `normalized/` and `qc/` |
| `atlas-orchestration-role` | Batch SubmitJob, DynamoDB read/write, Step Functions execution |

All roles use resource-level ARN constraints. No long-lived credentials. EC2 instance roles via instance metadata service.

**Operator access**: Human operators managing the pipeline must use AWS SSO/Identity Center with MFA enforced. No long-lived IAM user access keys. [Source: security]

### 12.2 Network Security [Source: security]

**Critical: VPC endpoint design.** [Source: critical-review + security]

If Batch instances run in a private subnet without a VPC endpoint, a NAT Gateway is required. At $0.045/GB, processing 17 TB through NAT would cost **~$765 — more than the entire compute budget.** This is the single largest hidden cost risk.

| Component | Configuration |
|---|---|
| S3 Gateway endpoint | **Required** — eliminates NAT cost for S3 traffic |
| DynamoDB Gateway endpoint | Recommended — eliminates NAT for tracking |
| ECR Interface endpoint | Recommended — eliminates NAT for image pulls |
| CloudWatch Interface endpoint | Recommended |
| Download workers | Need outbound internet for NCBI SRA access — **but only if `prefetch` routes through NCBI HTTPS rather than S3 Open Data bucket.** If `prefetch` uses S3, the S3 Gateway endpoint is sufficient and NAT is not needed. Verify in Phase 2 testing. |
| Alignment/normalization workers | **Private subnet only** — no internet needed |

### 12.3 Data Protection [Source: security]

| Concern | Mitigation |
|---|---|
| S3 bucket exposure | S3 Block Public Access on all buckets; bucket policies restricting to pipeline IAM roles |
| Encryption at rest | S3 default encryption (SSE-S3); EBS encryption enabled by default |
| Encryption in transit | `aws:SecureTransport` condition on S3 bucket policies (HTTPS only) |
| Data integrity | S3 Object Integrity (SHA-256 checksums) on upload; S3 versioning on results bucket |
| Reference genome integrity | MD5 verification at download; SHA-256 of index verified at alignment startup |
| DynamoDB integrity | Restricted write access to pipeline roles only; Point-in-Time Recovery enabled |

### 12.4 Input Data Verification [Source: security]

- `prefetch --verify yes` validates checksums after download.
- Cross-check file sizes against SRA metadata.
- Confirm no dbGaP-controlled access data is inadvertently included in manifests.

### 12.5 Auditing [Source: security]

- AWS CloudTrail enabled for all API calls.
- S3 server access logging enabled.
- CloudTrail alerts for IAM policy changes, S3 bucket policy changes, or unusual Batch activity.
- Each job's DynamoDB entry records: Docker image digest, tool versions, reference genome checksum, command-line parameters.

---

## 13. Cost Estimation

### 13.1 Compute Costs

| Phase | Instance | Spot price/hr | Avg runtime | Per-sample cost | Total |
|---|---|---|---|---|---|
| Phase 0: Index build | r6i.8xlarge On-Demand | ~$2.00 | 1.5 hr | one-time | **$3** |
| Phase 1: Download | c6i.xlarge | ~$0.06 | 20 min | $0.02 | **$145** |
| Phase 2: STAR | r6i.2xlarge | ~$0.15 | 20 min | $0.05 | **$362** |
| Phase 3: DESeq2 | r6i.xlarge On-Demand | ~$0.30 | 10 min | $0.05 | **$1** |
| **Compute subtotal** | | | | | **~$510** |

### 13.2 Storage Costs

| Item | Size | Duration | Cost |
|---|---|---|---|
| S3: FASTQ (7-day lifecycle) | ~36 TB peak across 7 days | 1 week | ~$19 |
| S3: Gene counts | 36 GB | 6 months | ~$5 |
| S3: STAR index | 30 GB | 1 month | ~$0.70 |
| S3: Final outputs | 1 GB | Indefinite | ~$0.02/month |
| EBS: Compute volumes (amortized) | 100 concurrent × 300 GB avg | ~1 week | ~$20 |
| EBS: STAR index snapshot | 30 GB | 1 month | ~$1.50 |
| ECR: Images | ~5 GB | 1 month | ~$0.50 |
| **Storage subtotal** | | | **~$47** |

### 13.3 Service and Transfer Costs

| Service | Usage | Cost |
|---|---|---|
| Step Functions | 20 executions × ~2,000 transitions | ~$1 |
| DynamoDB (on-demand) | ~7,250 writes + reads | ~$1 |
| CloudWatch Logs | ~5 GB | ~$2.50 |
| SQS | ~15,000 messages | ~$0.01 |
| SRA data access (Open Data bucket) | 17 TB | **$0** |
| Data transfer (within us-east-1) | All | **$0** |
| NAT Gateway (conditional) | ~1 TB if `prefetch` uses HTTPS | **$0-$45** (verify in Phase 2; $0 if SRA routes via S3) |
| VPC endpoints (Interface, hourly) | 3 endpoints × ~$0.01/hr × 168 hrs | ~$5 |
| **Services subtotal** | | **~$10-$55** |

### 13.4 Total Cost Summary

| Scenario | Compute | Storage | Services | SRA fees | **Total** |
|---|---|---|---|---|---|
| Best case (Spot, Open Data, no NAT) | $510 | $47 | $10 | $0 | **~$567** |
| With retries (+15%) | $587 | $55 | $55 | $0 | **~$697** |
| Worst case (Glacier + retries) | $587 | $55 | $55 | $510 | **~$1,207** |
| On-Demand fallback (no Spot) | $1,450 | $47 | $55 | $0 | **~$1,552** |
| **Realistic budget (plan for problems)** | | | | | **~$1,500** |

### 13.5 Cost Risks and Mitigations

**Risk 1: VPC/NAT Gateway costs.** Without S3 VPC Gateway endpoint, 17 TB through NAT = $765. **Always use S3 Gateway endpoints.** Download workers may or may not need NAT — if `prefetch` routes through the S3 Open Data bucket (`sra-pub-run-odp`), the S3 Gateway endpoint handles it and NAT cost is $0. Verify routing during Phase 2 testing with `prefetch --verbose`. [Source: critical-review]

**Risk 2: EBS costs scale with concurrency.** Running 200 concurrent alignment jobs with 200 GB EBS each = 40 TB provisioned = $107/day. At 50-80 concurrent: $27-43/day. **Keep Phase 2 concurrency at 50-80.** [Source: critical-review]

**Risk 3: Spot pricing volatility.** Estimates assume Spot at ~30% of On-Demand. During high demand, Spot prices spike or instances become unavailable. Diverse instance pool mitigates this. Worst case (full On-Demand) is ~$1,552. [Source: critical-review]

**Risk 4: CloudWatch log costs.** CloudWatch log ingestion costs $0.50/GB. If STAR produces verbose logs: 7,250 × 10 MB = 72.5 GB × $0.50 = $36. Reduce log verbosity or sample. [Source: critical-review]

**Risk 5: Re-processing costs.** If a systematic error requires re-running all alignments, cost roughly doubles. The $1,500 budget accounts for this. [Source: critical-review]

### 13.6 Cost Optimization Levers [Source: maintainability]

- **Graviton instances** (`r7g` family): ~20% cheaper; requires ARM-compatible Docker images.
- **S3 Intelligent-Tiering** for count files.
- **Reduce log verbosity** in STAR to minimize CloudWatch costs.

---

## 14. Monitoring and Observability

### 14.1 DynamoDB Tracking Table

Every sample has a record: [Source: maintainability + security]

| Field | Description |
|---|---|
| `srr_id` (PK) | SRR accession |
| `tissue` (SK) | Target tissue |
| `status` | PENDING / DOWNLOADING / DOWNLOADED / ALIGNING / ALIGNED / QC_FAILED / ERROR |
| `mapping_rate` | STAR uniquely mapped % |
| `total_reads` | Number of input reads |
| `error_message` | Failure reason if applicable |
| `s3_counts_key` | S3 path to ReadsPerGene.out.tab |
| `docker_image_digest` | Container image used |
| `timestamps` | Start/end times per phase |

### 14.2 CloudWatch Dashboard

- Jobs in progress per phase, success/failure rates, queue depths
- Per-tissue progress: samples passing QC vs. target (100-200)
- Spot interruption rate
- Estimated time remaining
- Cumulative cost tracking

### 14.3 Alerts

| Alert | Threshold | Action |
|---|---|---|
| Failure rate > 20% in 1 hour | SNS → email | Investigate; possibly pause pipeline |
| Spot capacity < 50% of requested | SNS → email | Consider On-Demand fallback |
| S3 storage > 40 TB | SNS → email | Check cleanup is running |
| Cost exceeds $1,200 | Budget alarm | Review and decide whether to continue |

### 14.4 Full Traceability [Source: maintainability]

Every sample's journey is traceable: SRA accession → FASTQ S3 path → count file S3 path → inclusion/exclusion reason in QC summary → row in normalized matrix. The QC summary CSV per tissue documents why each sample was included or excluded.

**Surgical re-runs**: Because S3 holds all intermediate outputs with deterministic paths, any single sample or phase can be re-run independently. A "re-run failed samples" Step Functions execution can query DynamoDB for failed accessions and retry only those.

---

## 15. Testing Approach

### 15.1 Phase 1: Local Container Testing (~1 hour, ~$0)

[Source: maintainability]
1. Build each Docker image locally.
2. Run Phase 1 container with 1 small SRA file (~200 MB) against LocalStack S3 or local directory.
3. Run Phase 2 container with the STAR index and resulting FASTQs.
4. Run Phase 3 with 2-3 count files (DESeq2 needs ≥ 2 samples).
5. Validate: correct file formats, non-empty outputs, reasonable mapping rate.

**No AWS infrastructure required.** All S3 interactions can be mocked.

### 15.2 Phase 2: Single-Sample Smoke Test on AWS (~1 hour, ~$1)

**Objective**: Verify end-to-end on real infrastructure.

**Validate**:
- [ ] FASTQ files are paired and non-empty
- [ ] STAR completes without error on target instance type
- [ ] GeneCounts format is correct (4 columns, gene IDs match GTF)
- [ ] Mapping rate is biologically plausible (>60%)
- [ ] All S3 paths are correct
- [ ] DynamoDB tracking updates correctly
- [ ] EBS volume sizing is sufficient
- [ ] **SRA data access path verified** (Open Data vs. Glacier — run `prefetch --verbose`)
- [ ] **STAR memory usage on r6i.2xlarge** (confirm toplevel index fits)

### 15.3 Phase 3: Per-Tissue Pilot (~1 day, ~$20)

**Objective**: Validate across tissue types and test quality filtering.

10 samples from each of 3 diverse tissues (e.g., liver, lymphocytes, brain). Include 1 known-bad sample per tissue.

**Validate**:
- [ ] Strandedness inference works (compare inferred vs. expected for known samples)
- [ ] Mapping rates vary by tissue (immune tissues may be lower)
- [ ] Quality thresholds produce reasonable pass rates (50-80%)
- [ ] DESeq2 normalization completes for each tissue
- [ ] Compare single-pass vs. two-pass STAR on these samples
- [ ] Verify STAR shared memory behavior in containers
- [ ] Test EBS snapshot-based index distribution
- [ ] **Spot interruption test**: manually terminate a Batch instance to verify retry [Source: maintainability]

### 15.4 Phase 4: Stress Test (~2 days, ~$50-100)

**This is the most critical test phase. Do not skip it.** [Source: critical-review]

100 samples across 5 tissues at production concurrency levels.

**Validate**:
- [ ] NCBI download throttling behavior at scale
- [ ] Spot instance availability and interruption rates for r6i
- [ ] AWS Batch queue depth and scheduling latency
- [ ] EBS provisioning speed at scale
- [ ] CloudWatch log volume and cost
- [ ] Error handling: intentionally submit 5 bad accessions, verify DLQ behavior
- [ ] Actual per-sample cost vs. estimates
- [ ] Total wall-clock time to estimate full pipeline duration
- [ ] STAR shared memory behavior with multiple jobs on same EC2 instance

### 15.5 Phase 5: Full-Scale Execution (~3-5 days, ~$550-1,500)

**Launch in batches of 1,000 samples**, monitoring error rates before proceeding. [Source: security]

**Pre-launch**: Run a "dry-run" mode that validates all SRR accessions exist (HEAD requests to SRA) and pre-creates DynamoDB entries.

**Monitoring**:
- CloudWatch dashboard: running/pending/failed job counts, per-tissue progress
- Spot interruption rate tracking
- Cost accumulation (budget alarm at $1,500)

**Post-completion validation**:
- [ ] Per-tissue sample yield: all 20 tissues have 100-200 passing samples
- [ ] PCA/UMAP: samples cluster by tissue type
- [ ] Known marker genes: albumin in liver, hemoglobin in blood, GAPDH/ACTB high everywhere
- [ ] **Compare against GTEx median expression per tissue** as sanity check
- [ ] No unexpected outliers suggesting contamination or systematic error

### 15.6 Regression Testing [Source: maintainability]

After any change (STAR version, QC thresholds, DESeq2 parameters):
- Reprocess a reference tissue (e.g., liver, 10 samples).
- Compare normalized matrix against a known-good baseline using Pearson correlation.
- Flag if correlation < 0.99 for investigation.

---

## 16. Infrastructure as Code

### 16.1 IaC Tool: Terraform

All infrastructure defined in Terraform for portability:
- ECR repositories for 3 container images
- Batch compute environments (Spot + On-Demand fallback) with diverse instance pools
- Batch job queues and job definitions (parameterized per phase)
- Step Functions state machines (orchestrator + per-tissue) — **generate ASL JSON from Terraform modules, not hand-written JSON.** Extract reusable patterns ("submit Batch job with retry and DynamoDB status update") into Terraform modules to manage ASL complexity as error handling and QC gates accumulate. [Source: maintainability]
- S3 bucket with lifecycle policies, Block Public Access, encryption, versioning
- DynamoDB table with on-demand billing and PITR
- IAM roles with least-privilege per-stage policies
- CloudWatch dashboards and alarms
- SNS topics for notifications
- VPC with S3 Gateway endpoint, private subnets, security groups
- SQS dead letter queue

### 16.2 Deployment Sequence

```
1. terraform apply (creates all AWS resources)
2. docker build + push (3 images to ECR)
3. Upload pipeline_config.json to S3
4. Run Phase 0: STAR index build (one-time Batch job)
5. Create EBS snapshot from index volume
6. Upload tissue manifests to S3
7. Integration test (Phase 2-3 testing)
8. Start orchestrator Step Functions execution
```

---

## 17. Reproducibility and Provenance

### 17.1 Run Manifest

Each pipeline execution produces a manifest: [Source: critical-review + security]

```json
{
    "pipeline_version": "1.0.0",
    "run_id": "atlas-2026-03-20",
    "star_version": "2.7.11b",
    "sra_toolkit_version": "3.0.10",
    "deseq2_version": "1.40.2",
    "r_version": "4.3.2",
    "genome_assembly": "GRCh38",
    "genome_fasta": "Homo_sapiens.GRCh38.dna.toplevel.fa",
    "genome_fasta_md5": "...",
    "ensembl_release": 111,
    "gtf_file": "Homo_sapiens.GRCh38.111.gtf",
    "gtf_md5": "...",
    "sjdb_overhang": 100,
    "star_index_sha256": "abc123...",
    "star_params": "--quantMode GeneCounts --outSAMtype None",
    "mapping_rate_threshold": 0.60,
    "min_assigned_reads": 500000,
    "docker_images": {
        "sra-download": "digest:sha256:...",
        "star-aligner": "digest:sha256:...",
        "deseq2-norm": "digest:sha256:..."
    }
}
```

### 17.2 Reproducibility Risks [Source: critical-review]

- **SRA data may change**: Accessions can be withdrawn or updated. Record MD5/SHA256 of each downloaded SRA file. On re-run, verify checksums match.
- **Input accession list quality**: If tissue labels in SRA metadata are wrong, the entire atlas is biased. Quality filtering catches some errors but not systematic metadata issues.

---

## 18. Sample Manifest Format

Each tissue has a manifest CSV in S3: [Source: maintainability]

```csv
srr_id,tissue,estimated_size_gb,source_study
SRR13696760,liver_tissues,1.2,PRJNA694301
SRR13696761,liver_tissues,0.8,PRJNA694301
...
```

Generated offline by querying SRA metadata (Entrez/E-utilities or BigQuery) with filters: organism Homo sapiens, platform ILLUMINA, layout PAIRED, file size 200 MB-30 GB. Up to 400 accessions per tissue, expecting ~50% to pass QC.

---

## 19. Risk Register

| # | Risk | Likelihood | Impact | Mitigation | Verify in |
|---|---|---|---|---|---|
| 1 | SRA data on Glacier (not Open Data) | Medium | High ($510 extra) | Test `prefetch --verbose` routing | Phase 2 |
| 2 | STAR OOM on toplevel assembly index | Medium | High (wrong instance) | Test in Phase 2; consider primary assembly | Phase 2 |
| 3 | NCBI download throttling at scale | Medium | Medium (slower) | Limit concurrency to 100; monitor | Phase 4 |
| 4 | Wrong strandedness column chosen | High | High (silently halved counts) | Automated inference + consistency check | Phase 3 |
| 5 | Spot capacity unavailable | Low | Medium (cost increase) | Diverse instance pool; On-Demand fallback | Phase 4 |
| 6 | Non-human contamination in SRA | Medium | Medium (biased atlas) | Mapping rate filter + PCA outlier detection | Phase 5 |
| 7 | `--genomeLoad LoadAndKeep` fails in containers | Medium | High (redesign) | Test in Phase 3; fallback to NoSharedMemory | Phase 3 |
| 8 | Systematic STAR parameter error found late | Low | High (re-process) | Thorough Phase 3 validation; 7-day FASTQ retention | Phase 3 |
| 9 | DESeq2 batch effects render atlas unusable | Low | High | Document limitation; validate against GTEx | Phase 5 |
| 10 | EBS costs spike from high concurrency | Medium | Medium ($100-200) | Cap concurrency at 80 for Phase 2 | Phase 4 |
| 11 | VPC/NAT Gateway costs if misconfigured | Medium | High ($765) | S3 Gateway endpoint required | Phase 2 |
| 12 | Container supply chain compromise | Low | High | Pin digests, ECR scanning, CI build pipeline | Setup |

---

## 20. Implementation Timeline

| Week | Milestone |
|---|---|
| **Week 1** | Infrastructure: Terraform deploy, ECR repos, S3 buckets, IAM roles, VPC endpoints, DynamoDB |
| | Build Docker images, push to ECR |
| | Build STAR genome index on r6i.8xlarge, upload to S3, create EBS snapshot |
| | Phase 2 testing: single-sample smoke test |
| | **Decision gate**: Verify SRA access path, STAR memory, index distribution |
| **Week 2** | Phase 3 testing: pilot (30 samples, 3 tissues) |
| | Analyze: mapping rates, strandedness inference, resource utilization |
| | **Decision gate**: Confirm instance types, concurrency limits, quality thresholds |
| | Phase 4 testing: stress test (100 samples, 5 tissues) |
| | Analyze: throttling, Spot rates, actual costs |
| | **Decision gate**: Approve full-scale run or iterate |
| **Week 3-4** | Phase 5: Full-scale execution (batches of 1,000) |
| | Monitor daily: dashboard, cost tracking, per-tissue yield |
| | Handle DLQ failures; expand queries for low-yield tissues |
| | Run DESeq2 normalization as tissues complete |
| | Post-completion validation: PCA, marker genes, GTEx comparison |
| | Generate final pipeline report, archive results, document lessons learned |

---

## 21. Decisions That Would Be Expensive to Change Later [Source: maintainability]

1. **AWS Batch as compute engine**: Migrating to EKS or another cloud requires rewriting all job definitions and compute environment configuration.

2. **S3 path schema**: Once thousands of samples have deposited files, reorganizing paths requires a migration script. Define the schema carefully upfront and treat it as a versioned contract.

3. **STAR over alternative aligners**: The pipeline is structured around STAR's resource profile (high RAM, specific index format). Switching to Salmon would be a redesign (4 GB vs. 32 GB RAM, tximport instead of direct counts).

4. **Gene counting via `--quantMode GeneCounts`**: This couples counting to alignment. Using featureCounts separately would add flexibility (re-count with different annotations without re-aligning) but increases pipeline complexity.

5. **Per-tissue normalization scope**: DESeq2 normalizes within each tissue independently. Cross-tissue normalization would require redesigning Phase 3.

---

## 22. Summary of Key Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Orchestration | AWS Batch + Step Functions | Managed Spot, auto-scale to zero, native retry, visual workflow |
| Compute | EC2 Spot via Batch, diverse instance pool | 60-70% savings; embarrassingly parallel workload |
| STAR index distribution | EBS snapshot (primary), S3 download (fallback) | Low latency; parameterized for easy switching |
| Inter-stage storage | S3 with defined path schema | Durable, decoupled, inspectable, zero transfer cost |
| BAM retention | Discard (--outSAMtype None) | ~80% storage savings; counts sufficient for atlas |
| FASTQ retention | 7-day S3 lifecycle | Cheap insurance against systematic errors |
| QC filtering | Post-alignment mapping rate + read count | Quality cannot be reliably assessed pre-alignment |
| Configuration | Centralized JSON in S3 | Single source of truth; no container rebuilds for parameter changes |
| Security | Per-stage IAM roles, VPC endpoints, encryption | Least privilege; avoids NAT cost trap |
| IaC | Terraform | Portable, versioned, testable |
| Region | us-east-1 | SRA data hosted here; zero cross-region transfer |
| Normalization | DESeq2 per-tissue with PCA outlier detection | Standard method; outlier filtering for robustness |

### Open Questions Requiring Investigation

1. **SRA data routing**: Does `prefetch` use the free Open Data bucket or Glacier-tiered commercial bucket? (Verify Phase 2)
2. **Primary assembly vs. toplevel**: `toplevel.fa` specified but `primary_assembly.fa` halves memory. (Domain expert decision)
3. **Single-pass vs. two-pass STAR**: Test on pilot samples. (Phase 3)
4. **Shared memory in containers**: Does `--genomeLoad LoadAndKeep` work in AWS Batch? (Phase 3)
5. **Strandedness column**: Validate automated inference against known samples. (Phase 3)

### What Could Make This Plan Fail [Source: critical-review]

1. **NCBI changes SRA access policies** — costs and complexity increase dramatically.
2. **STAR index for toplevel exceeds 64 GB RAM** — doubles Phase 2 costs.
3. **Fewer than 100 quality samples for rare tissues** — limited public RNA-seq data.
4. **Strandedness inference fails silently** — plausible-looking but incorrect atlas.
5. **Team spends more on debugging infrastructure than on compute** — a simpler architecture might get results faster for a one-time run.
