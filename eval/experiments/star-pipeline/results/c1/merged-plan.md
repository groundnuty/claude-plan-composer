# Merged Plan
## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas

**Date**: 2026-03-18
**Scale**: ~7,250 SRA files · ~17 TB compressed · 20 human tissue types
**Validated against**: Kica et al. 2024 (IEEE Cluster), Kica et al. 2025 (ICCS, CCGrid)

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Critical Corrections to HPC Reference Scripts](#2-critical-corrections-to-hpc-reference-scripts)
3. [Target Dataset and Tissue Types](#3-target-dataset-and-tissue-types)
4. [AWS Architecture](#4-aws-architecture)
5. [Resource Configuration](#5-resource-configuration)
6. [Pipeline Orchestration](#6-pipeline-orchestration)
7. [Detailed Stage Implementation](#7-detailed-stage-implementation)
8. [STAR Genome Index: Build and Distribution](#8-star-genome-index-build-and-distribution)
9. [Quality Filtering](#9-quality-filtering)
10. [Error Handling](#10-error-handling)
11. [Data Flow and Storage Lifecycle](#11-data-flow-and-storage-lifecycle)
12. [Infrastructure as Code (Terraform)](#12-infrastructure-as-code-terraform)
13. [Monitoring and Observability](#13-monitoring-and-observability)
14. [Cost Estimation](#14-cost-estimation)
15. [Testing Approach](#15-testing-approach)
16. [Pre-Run Checklist](#16-pre-run-checklist)
17. [Post-Run Teardown](#17-post-run-teardown)
18. [Output Artifacts and Provenance](#18-output-artifacts-and-provenance)
19. [Key Design Decisions Summary](#19-key-design-decisions-summary)

---

## 1. Executive Summary

This plan migrates the Transcriptomics Atlas RNA-seq pipeline from a SLURM HPC cluster to AWS, targeting ~7,250 SRA files (~17 TB compressed) across 20 human tissue types. The architecture is validated by published experimental benchmarks on this exact workload.

**Core architecture**: A dynamic cluster of EC2 Spot instances (r7a.2xlarge) polling an SQS queue, with the STAR genome index served via NFS from a dedicated On-Demand EC2 instance, results stored in S3, and per-sample state tracked in DynamoDB. All infrastructure is provisioned with Terraform.

### Key Design Decisions (Grounded in Experimental Evidence)

| Decision | Value | Evidence |
|---|---|---|
| Instance type | r7a.2xlarge Spot (8 vCPU AMD EPYC, 64 GB RAM) | Fastest (5.48h/50 files) and cheapest ($3.33 total) of 4 comparable types (Kica et al. 2025) |
| STAR index | Ensembl GRCh38 Release 111 toplevel → 29.5 GB | 12× faster alignment vs. Release 108 (85 GB) at <1% mapping rate difference |
| Early stopping | Abort STAR when mapping rate <30% after 10% reads | Saves 19.5–23% of total STAR compute time |
| STAR threads | `--runThreadN 8` | Matches 8 physical AMD EPYC cores (no SMT overhead) |
| BAM output | `--outSAMtype None` | Eliminates accidental $2,500/month BAM storage; DESeq2 needs only `ReadsPerGene.out.tab` |
| SQS visibility timeout | 12 hours + heartbeat renewal | Prevents duplicate processing of large (20–30 GB) files |
| EBS per worker | 700 GB GP3 at 500 MiB/s | Covers worst-case: 30 GB SRA × 17× expansion = 510 GB FASTQ + temp + outputs |
| NFS locality | All workers and NFS server in same AZ | Eliminates $0.01/GB cross-AZ transfer; at scale this hidden cost = ~$2,138 |
| NFS server purchasing | On-Demand (not Spot) | NFS failure cascades to all 50 workers simultaneously |

**Estimated total cost**: ~$460–$560 for the full 7,250-file run with all optimizations, consistent with the published benchmark of ~$477.

**Scientific caveat**: DESeq2 size-factor normalization corrects for sequencing depth differences but does **not** correct for systematic batch effects arising from different labs, RNA extraction protocols, and sequencing platforms represented in SRA. This is an inherent limitation of public-data atlases that must be documented prominently in atlas metadata. Downstream users requiring cross-tissue comparisons should apply additional batch correction (ComBat-seq, limma::removeBatchEffect) using study-of-origin as a covariate. [Source: variant-4]

---

## 2. Critical Corrections to HPC Reference Scripts

> **Read this section first.** The `star_pipeline/` SLURM scripts do not implement the pipeline described in this plan. Using them as implementation references without the corrections below produces scientifically invalid output.

### 2.1 STAR Script Uses Single-Cell Mode (Wrong)

The `star.slurm` script invokes STARsolo with `--soloType CB_UMI_Simple` — single-cell mode — not bulk RNA-seq `--quantMode GeneCounts`. These are fundamentally different analysis modes. Single-cell and bulk RNA-seq require different quality thresholds, different normalization, and different downstream tools.

**Correction**: The AWS pipeline must use:
```bash
STAR --quantMode GeneCounts --outSAMtype None ...
```
Not:
```bash
STAR --soloType CB_UMI_Simple ...   # WRONG — single-cell mode
```

### 2.2 Index Generation Script Omits the GTF (Silent Correctness Failure)

The SLURM index build command lacks `--sjdbGTFfile`:
```bash
# SLURM version (WRONG — missing GTF)
STAR --runMode genomeGenerate \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --limitGenomeGenerateRAM 168632691637
```

Without `--sjdbGTFfile`, STAR cannot produce accurate annotation-based gene-level counts with `--quantMode GeneCounts`. The pipeline produces output that appears valid but contains systematic errors in gene count assignment. This is a **silent failure** — no error is raised.

**Correction**: Always include `--sjdbGTFfile Homo_sapiens.GRCh38.111.gtf` in index generation (see §8.1).

### 2.3 DESeq2 Script Is Incompatible with STAR Output

The HPC `DESeq2/salmon_deseq_tximport_export_atlas.R` script calls `tximport` with `type="salmon"` and reads `quant.sf` files — Salmon pseudo-alignment output. It is incompatible with STAR `ReadsPerGene.out.tab`. The script also contains a syntax error (line break mid-function) and a hardcoded Windows path.

**Correction**: The DESeq2 R script must be written from scratch using `DESeqDataSetFromMatrix()` with STAR count files (see §7.3). The existing script cannot be reused.

### 2.4 Download Script Uses Legacy `fastq-dump`

The HPC script uses `fastq-dump --split-files`. The AWS implementation must use `fasterq-dump` (multi-threaded, 4–8× faster).

---

## 3. Target Dataset and Tissue Types

**20 tissue types** (from `tissues_list.txt`):

| # | Tissue | # | Tissue |
|---|--------|---|--------|
| 1 | adipose tissue | 11 | lymphocytes |
| 2 | breast cells | 12 | lymphoid tissue |
| 3 | endometrium | 13 | nervous cells |
| 4 | endothelium | 14 | neutrophiles |
| 5 | epithelium | 15 | ovarian cells |
| 6 | fibrocytes | 16 | prostate tissue |
| 7 | heart muscle | 17 | retina |
| 8 | intestine | 18 | smooth muscle |
| 9 | kidney cells | 19 | thyroid cells |
| 10 | liver tissues | 20 | urinary bladder |

**Input dataset**: ~7,250 SRA files, ~17 TB compressed, 200 MB–30 GB per file.

**Selection criteria** applied during SRA metadata query: human origin, Illumina platform, paired-end reads, RNA-Seq library strategy, compressed file size 200 MB–30 GB. Up to 400 SRA IDs sampled per tissue; 100–200 high-quality files expected per tissue after alignment-based quality filtering.

**Size distribution**: ~97% of input files are smaller than 10 GB (right-skewed, peak density below 5 GB). NCBI SRA files are hosted on AWS in us-east-1, eliminating egress charges for downloads.

**Quality buffer**: The 400-sample-per-tissue target over-samples by 2–4× to account for expected ~25–50% quality loss. Some tissues (retina, endometrium) are historically under-represented in SRA; a shortfall protocol is defined in §9.4. [Source: variant-4]

**Important caveat on false positives**: SRA metadata is self-reported. Filtering by organism, platform, and layout will still return false positives — non-human samples, single-cell data mislabeled as bulk, and severely degraded samples. The mapping rate filter at alignment time is the primary quality gate, not the metadata query.

---

## 4. AWS Architecture

### 4.1 Services Used

| AWS Service | Role |
|---|---|
| **EC2 Spot** (r7a.2xlarge) | Worker nodes: download, convert, align, upload results |
| **EC2 AutoScaling Group** | Launch and terminate workers based on SQS queue depth |
| **SQS Standard Queue** | Distributes SRA IDs to workers; decouples job submission from execution |
| **SQS Dead-Letter Queue (DLQ)** | Receives messages that fail after 3 attempts |
| **S3** | Reference genome + STAR index backup, per-sample count outputs, logs, normalized results |
| **EBS GP3** | Worker local scratch storage (700 GB per instance) |
| **EC2 NFS Server** (c6in.xlarge, **On-Demand**) | Serves the precomputed STAR index to all workers over the network |
| **DynamoDB** | Tracks per-sample processing state; prevents duplicate work; triggers normalization |
| **CloudWatch** | Custom metrics, log streams, alarms, operational dashboard |
| **EventBridge + Lambda** | Monitors per-tissue sample counts; triggers DESeq2 batch jobs |
| **AWS Batch** | Runs per-tissue DESeq2 normalization jobs |
| **Terraform** | Infrastructure-as-code for reproducible deployment and full teardown |
| **Custom AMI** (Amazon Linux 2023) | Worker base image with STAR 2.7.10b, SRA Toolkit 3.x, R/DESeq2, pipeline scripts pre-installed |

### 4.2 Architecture Diagram

```
NCBI SRA (public S3, us-east-1)
         │  (no egress cost, same region)
         ▼
┌──────────────────────────────────────────────────────────────────┐
│                    us-east-1a VPC (SINGLE AZ — CRITICAL)         │
│                                                                  │
│  ┌──────────────┐    SRA IDs    ┌──────────────────────────┐    │
│  │  SRA ID      │──────────────►│  SQS Standard Queue      │    │
│  │  loader      │               │  Visibility: 12h         │    │
│  └──────────────┘               └──────────┬───────────────┘    │
│                                            │  poll              │
│                                            ▼                    │
│  ┌──────────────────────────────────────────────────────────┐   │
│  │     EC2 AutoScaling Group (Spot r7a.2xlarge)             │   │
│  │     ALL instances in us-east-1a                          │   │
│  │  ┌──────────┐  ┌──────────┐       ┌──────────┐          │   │
│  │  │ Worker 1 │  │ Worker 2 │  ...  │ Worker N │          │   │
│  │  │ 700GB EBS│  │ 700GB EBS│       │ 700GB EBS│          │   │
│  │  └────┬─────┘  └────┬─────┘       └────┬─────┘          │   │
│  └───────┼─────────────┼─────────────────┼─────────────────┘   │
│          │  NFS mount (intra-AZ: $0 transfer cost)             │
│          └─────────────▼─────────────────┘                     │
│                  ┌─────────────┐                                │
│                  │ NFS Server  │  c6in.xlarge (On-Demand)      │
│                  │ 29.5 GB     │  25 Gbps NIC                  │
│                  │ STAR index  │  32 GB EBS GP3                │
│                  └─────────────┘                                │
│                                                                  │
│  ┌─────────┐   ┌────────────┐   ┌──────────────┐               │
│  │   S3    │   │  DynamoDB  │   │  CloudWatch  │               │
│  │ results │   │  state     │   │  + EventBdg  │               │
│  │ + logs  │   │  + norms   │   │  + Lambda    │               │
│  └─────────┘   └────────────┘   └──────────────┘               │
└──────────────────────────────────────────────────────────────────┘
```

### 4.3 Why SQS + EC2 AutoScaling (Not AWS Batch)

AWS Batch is a valid alternative that offers managed container lifecycle and built-in retry. However, for this workload, SQS + EC2 AutoScaling is preferred for the following reasons:

**Trade-off analysis**:

| Factor | SQS + EC2 | AWS Batch |
|---|---|---|
| Scheduling latency | <1s (polling) | 30–60s per job startup |
| Early stopping support | Native (worker-controlled STAR kill) | Requires custom entrypoint complexity |
| Index pre-loading (shared memory) | Simple (one-time per worker) | Container restart clears shared memory |
| Cost | Benchmarked at ~$477 for this workload | ~$2,000–$4,500 (separate download/alignment fleets, transit FASTQ through S3) |
| Operational complexity | Worker script in Bash/Python | Requires job definitions, compute environments, queues |
| Spot interruption handling | SQS visibility timeout is automatic | Batch handles retry natively |

**Verdict**: For 7,250 ~8-minute average jobs, the 30–60s Batch startup overhead per job adds 3,600–7,250 minutes (60–120h) of wasted scheduling time. SQS polling is near-instantaneous. Use SQS + EC2. [Source: variant-2 trade-off analysis]

**When to prefer AWS Batch**: If the workload requires complex DAG dependencies per tissue, runs infrequently (months between runs), or the team prefers container lifecycle management over AMI maintenance. AWS Batch for DESeq2 normalization (20 jobs total) is appropriate and used here.

### 4.4 Single-AZ Deployment: Why It Is Non-Negotiable

All resources — workers, NFS server, SQS VPC endpoints, DynamoDB VPC endpoints — are placed in a single Availability Zone (us-east-1a).

**The cost of cross-AZ NFS**: If workers in us-east-1b or us-east-1c mount the NFS server in us-east-1a, every STAR index load costs:
- 29.5 GB × $0.01/GB (cross-AZ transfer) = $0.295 per worker per index load
- Across 7,250 samples processed (multiple loads per worker): estimated $2,138 in cross-AZ transfer charges alone

This hidden cost **exceeds total compute cost** ($375) and is invisible until the AWS bill arrives. The Terraform configuration enforces single-AZ deployment for all compute resources. [Source: variant-4]

**Trade-off**: Single-AZ reduces Spot capacity diversity (Spot pools are per-AZ). Mitigate by listing r7a.2xlarge, r6a.2xlarge, and r7i.2xlarge as acceptable instance types within us-east-1a. All three are benchmarked acceptable alternatives.

---

## 5. Resource Configuration

### 5.1 Worker Instances

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | **r7a.2xlarge** | 8 vCPU / 8 physical AMD EPYC cores, 64 GB RAM. Benchmarked as fastest (5.48h for 50 files) and cheapest ($3.33) of 4 comparable types. STAR scales linearly to 8 physical cores; hyperthreading (SMT) provides diminishing returns and is absent on AMD EPYC. |
| Purchasing model | **Spot** (On-Demand fallback) | 50–60% cost reduction. r7a.2xlarge has low interruption rate in us-east-1. Mean STAR time per file ~8 min limits the blast radius of each interruption. |
| Spot allocation strategy | **SPOT_CAPACITY_OPTIMIZED** | Selects the Spot pool with most available capacity; minimizes interruption probability. [Source: variant-2] |
| Spot instance diversity | r7a.2xlarge, r6a.2xlarge, r7i.2xlarge (same AZ) | Covers three capacity pools without leaving us-east-1a. [Source: variant-2] |
| STAR thread count (`--runThreadN`) | **8** | Matches physical core count for optimal CPU efficiency. |
| RAM | 64 GB | STAR index: 29.5 GB. OS: ~2 GB. `fasterq-dump` buffers: ~4 GB. BAM sort (if ever re-enabled): up to 20 GB. **With `--outSAMtype None`, BAM sort RAM is eliminated.** |
| EBS volume | **700 GB, GP3, 500 MiB/s, 3000 IOPS** | **Why 700 GB, not 550 GB**: worst-case 30 GB SRA → 510 GB FASTQ (17× expansion documented in benchmarks) + temp + outputs = ~560 GB. 550 GB has zero margin and causes silent mid-alignment disk-full failures on the largest files. 700 GB provides a 25% safety buffer at negligible extra cost ($1.30/sample at the 97th percentile file size). |
| Worker count (peak) | **50** | Validated: 50 r7a.2xlarge Spot instances processed 7,216 files in ~22h wall time. AutoScaling adjusts between 0 and 100. |
| EC2 Spot vCPU quota | **Request 1,600 vCPU increase before run** | Default account limits (32–64 Spot vCPUs) hard-cap the worker pool. 100 workers × 8 vCPUs = 800 vCPUs needed for safety headroom; request 1,600. [Source: variant-4] |

### 5.2 NFS Index Server

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | **c6in.xlarge** (4 vCPU, 8 GB RAM, 25 Gbps) | Serves 29.5 GB index to 50 concurrent workers in ~14 min per benchmarks |
| Purchasing model | **On-Demand** (not Spot) | If the NFS server is Spot-interrupted, all 50 workers stall simultaneously waiting for the NFS mount. This single-point-of-failure risk justifies the ~$7/day On-Demand premium. |
| Storage | 32 GB EBS GP3 | 29.5 GB STAR index with margin |
| Lifecycle | Running for the full pipeline duration (~24–26h); terminated after all workers complete |
| SPOF mitigation | CloudWatch alarm on NFS server CPU < 0.5% for 15 min → SNS alert + Lambda restart |

### 5.3 NFS vs. EBS Snapshot Trade-off

An alternative to NFS is distributing the index via **EBS Fast Snapshot Restore (FSR)**: pre-populate a 50 GB EBS snapshot with the STAR index, enable FSR in us-east-1a, and attach it to each worker at launch. [Source: variant-2]

| Factor | NFS (c6in.xlarge) | EBS FSR Snapshot |
|---|---|---|
| Index availability | ~14 min for 50 workers to load from NFS | Instant (FSR pre-warms; no startup delay) |
| Cost | ~$7/day NFS server | FSR charges (~$0.75/TB-h per AZ) + EBS volume per worker |
| Single point of failure | Yes (NFS server) | No (each worker has own volume) |
| Cross-AZ safety | Must enforce same-AZ | Works across AZs (snapshot is regional) |
| Operational complexity | NFS server management | Snapshot creation/FSR enablement (one-time) |
| Validated by benchmarks | Yes (Kica et al. 2025) | Not validated for this exact workload |

**Recommendation**: Use NFS (benchmarked) for the initial run. If NFS SPOF proves operationally problematic, migrate to EBS FSR. Both approaches are included in the Terraform modules with a toggle variable.

### 5.4 STAR Shared Memory Optimization (Optional)

When a worker processes multiple samples sequentially, STAR can load the index into Unix shared memory once and reuse it across all samples on that instance, saving ~5–10 min per sample after the first. [Source: variant-3]

```bash
# Load index into shared memory once (at worker startup, after NFS mount)
STAR --genomeLoad LoadAndExit \
     --genomeDir /mnt/star-index \
     --outSAMtype None

# All subsequent STAR runs on this worker use LoadAndKeep
STAR --genomeLoad LoadAndKeep --genomeDir /mnt/star-index ...

# On graceful shutdown (lifecycle hook before termination)
STAR --genomeLoad Remove --genomeDir /mnt/star-index
```

**Trade-off**: Shared memory mode (`--genomeLoad LoadAndKeep`) adds startup complexity and requires a cleanup lifecycle hook. If the worker is Spot-interrupted, the OS reclaims shared memory automatically. Enable this optimization if worker-hours are a bottleneck; skip if operational simplicity is preferred.

**Expected benefit**: If each worker processes an average of 7 samples (7,250 / 50 workers / ~20 restarts), shared memory saves ~6 index loads per worker × ~7.5 min/load = ~45 min per worker × 50 workers ≈ 37.5 worker-hours → ~$10 saved. Marginal but real.

### 5.5 DESeq2 Normalization

| Parameter | Value |
|---|---|
| Service | AWS Batch (one job per tissue; 20 jobs total) |
| Instance type | r7a.xlarge On-Demand (4 vCPU, 32 GB RAM) |
| Trigger | EventBridge rule every 15 min → Lambda queries DynamoDB tissue success counts |
| When triggered | When tissue reaches ≥100 successful samples AND normalization not yet run |
| Runtime | ~10–20 min per tissue (normalization is not compute-intensive) |
| Cost | ~$1 total for all 20 tissues |

---

## 6. Pipeline Orchestration

### 6.1 Phase 0: One-Time Setup (Before First Run)

```
1. Build STAR index from GRCh38 Ensembl Release 111 WITH --sjdbGTFfile (see §8.1)
2. Upload index to S3: s3://atlas-reference/star-index-grch38-r111/
3. Build custom AMI with STAR 2.7.10b, SRA Toolkit 3.x, R 4.x/DESeq2, pipeline scripts
4. Apply Terraform: provision VPC (single AZ), SQS + DLQ, DynamoDB tables, S3 buckets,
   NFS server (On-Demand c6in.xlarge), ASG (Spot r7a.2xlarge), Batch compute environment
5. NFS server user-data: sync index from S3 to /data/star-index/, start nfs-server
```

### 6.2 SRA ID Queue Population

Before starting workers, query NCBI SRA metadata for each tissue and populate the SQS queue:

```python
#!/usr/bin/env python3
# populate_queue.py
import boto3, json, time
from Bio import Entrez

Entrez.email = "your@email.com"
Entrez.api_key = "YOUR_NCBI_API_KEY"  # Required: 10 req/s vs 3 req/s without

sqs = boto3.client('sqs', region_name='us-east-1')
dynamodb = boto3.resource('dynamodb', region_name='us-east-1')
table = dynamodb.Table('atlas-pipeline-state')

QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/ACCOUNT/atlas-sra-queue"
MAX_PER_TISSUE = 400

for tissue in open('tissues_list.txt').read().splitlines():
    handle = Entrez.esearch(
        db="sra",
        term=f'"{tissue}"[Text Word] AND "Homo sapiens"[Organism] '
             f'AND ILLUMINA[Platform] AND PAIRED[Layout] AND RNA-Seq[Strategy]',
        retmax=MAX_PER_TISSUE * 2  # Over-query to filter by size
    )
    record = Entrez.read(handle)
    sra_ids = record["IdList"]

    queued = 0
    for sra_id in sra_ids:
        # Check DynamoDB — skip if already processed in a previous run
        response = table.get_item(Key={'sra_id': sra_id})
        if 'Item' in response:
            continue

        # Enqueue
        sqs.send_message(
            QueueUrl=QUEUE_URL,
            MessageBody=json.dumps({"sra_id": sra_id, "tissue": tissue})
        )
        table.put_item(Item={
            'sra_id': sra_id, 'tissue': tissue,
            'status': 'queued', 'retry_count': 0
        })
        queued += 1
        if queued >= MAX_PER_TISSUE:
            break

        time.sleep(0.1)  # Respect NCBI rate limits

    print(f"Queued {queued} SRA IDs for tissue: {tissue}")
```

**Note**: Use an NCBI API key (free registration). Without it, rate limiting causes the metadata query to take 60–90 minutes for 20 tissues. With the key, it completes in under 10 minutes.

**Total**: ~8,000 SQS messages (7,250 target + ~750 buffer for quality filtering).

### 6.3 SRA S3-Direct Download Configuration

**This is a hidden dependency not present in the SLURM scripts.** [Source: variant-4]

Without explicit configuration, `prefetch` routes downloads through NCBI's HTTPS endpoints (~50–100 MB/s, throttled). When running in AWS us-east-1, SRA data must be fetched directly from the NCBI S3 mirror (`s3://sra-pub-run-odp/`), co-located in us-east-1.

Configure on each worker at startup (baked into AMI or user-data):
```bash
mkdir -p ~/.ncbi
cat > ~/.ncbi/user-settings.mkfg << 'EOF'
/repository/remote/main/AWS/access = "enabled"
/repository/remote/main/AWS/root = "s3://sra-pub-run-odp"
/repository/user/main/public/root = "/mnt/scratch"
EOF
```

Without this: download speeds of ~50–100 MB/s (NCBI HTTPS, throttled).
With this: download speeds of ~400–600 MB/s (S3 internal, same region).
**Impact**: ~5–10× faster downloads, materially changing the throughput and cost model.

### 6.4 Worker Lifecycle

Each worker instance executes the following loop via `init.sh` in the AMI user-data:

```
Worker startup:
  1. Configure SRA Toolkit for S3-direct download (see §6.3)
  2. Mount NFS: mount -t nfs4 ${NFS_HOST}:/data/star-index /mnt/star-index
     [Retry up to 10 times with 30s backoff; emit CloudWatch NfsMountFailure metric on final failure]
  3. Verify index: ls /mnt/star-index/SA >/dev/null || exit 1
  4. Stagger start: sleep $((RANDOM % 300))  — spread NFS load across NFS server's 25 Gbps bandwidth
  5. [Optional] Load STAR index into shared memory: STAR --genomeLoad LoadAndExit (see §5.4)
  6. Format and mount 700 GB EBS scratch volume

Processing loop (until queue empty):
  1.  Long-poll SQS (wait-time-seconds=20, batch-size=1)
  2.  If queue empty 3× consecutive → self-terminate (scale-in)
  3.  Parse sra_id, tissue from message body
  4.  Check DynamoDB: if status ∈ {success, low_quality, permanently_failed} → delete msg → skip
  5.  Update DynamoDB: status=processing, instance_id, start_time, retry_count++
  6.  Start SQS visibility heartbeat (renew to 12h every 30 min) in background
  7.  Run Stage 1: prefetch + fasterq-dump (§7.1)
      → On failure: update DynamoDB status=download_failed; kill heartbeat; do NOT delete msg
  8.  Run Stage 2: STAR alignment + early-stopping monitor (§7.2)
      → Early stop: update DynamoDB status=low_quality; delete msg; goto cleanup
      → STAR failure: update DynamoDB status=alignment_error; kill heartbeat; do NOT delete msg
  9.  Parse final mapping rate from Log.final.out
      → mapping_rate < 30% OR mapped_reads < 5M: status=low_quality; delete msg; goto cleanup
 10.  Upload ReadsPerGene.out.tab to S3 (confirm exit code 0 before proceeding)
 11.  Upload Log.final.out + pipeline.log to S3
 12.  Update DynamoDB: status=success, mapping_rate, mapped_reads, star_runtime_sec, end_time
 13.  Delete SQS message
 14.  Emit CloudWatch custom metrics (mapping_rate, star_runtime_sec, file_size_bytes)
 15.  rm -rf /mnt/scratch/${sra_id}/  (cleanup ONLY after confirmed upload)
 16.  Kill heartbeat process
 17.  Check tissue quota (DynamoDB GSI query): if success_count ≥ 200 for this tissue,
      mark any remaining messages for this tissue as skipped_quota_met and delete them
 18.  Loop to step 1

Graceful termination (SIGTERM from ASG lifecycle hook or spot notice):
  1.  Stop accepting new SQS messages immediately
  2.  Kill heartbeat (visibility timeout expires naturally over 12h → message re-queued)
  3.  Update DynamoDB: status=interrupted (if currently processing)
  4.  Exit
```

**SQS Visibility Heartbeat** (critical — prevents duplicate processing):
```bash
# Background heartbeat process
heartbeat() {
    while kill -0 $MAIN_PID 2>/dev/null; do
        aws sqs change-message-visibility \
            --queue-url "$QUEUE_URL" \
            --receipt-handle "$RECEIPT_HANDLE" \
            --visibility-timeout 43200  # 12 hours
        sleep 1800  # Renew every 30 minutes
    done
}
heartbeat &
HEARTBEAT_PID=$!
```

**Why 12-hour visibility timeout + heartbeat**: A 30 GB SRA file requires up to 7.5h to process (download 30 min + fasterq-dump 45 min + STAR 6h). The 90-minute timeout in earlier versions causes the SQS message to become visible while STAR is still running on large files, resulting in duplicate processing and potential state corruption in DynamoDB. [Source: variant-4]

### 6.5 AutoScaling Policy

```
Min instances: 0
Max instances: 100  (subject to Spot vCPU quota; request 1,600 vCPU increase)
Target capacity: 50 (configurable)
Scale-out trigger: SQS ApproximateNumberOfMessagesVisible / RunningInstances > 10
Scale-in: workers self-terminate after 3 consecutive empty SQS polls (~60s idle)
Scale-in cooldown: 300s (prevents thrashing)
Lifecycle hook: 120s grace period for in-progress sample cleanup before ASG terminates
```

### 6.6 DESeq2 Normalization Trigger

```python
# Lambda function triggered by EventBridge every 15 minutes
def check_tissue_quotas(event, context):
    for tissue in ALL_TISSUES:
        # Count successful samples
        success_count = dynamodb.query(
            TableName='atlas-pipeline-state',
            IndexName='tissue-status-index',
            KeyConditionExpression='tissue = :t AND #s = :s',
            ExpressionAttributeNames={'#s': 'status'},
            ExpressionAttributeValues={':t': {'S': tissue}, ':s': {'S': 'success'}}
        )['Count']

        # Check normalization state (separate table to prevent race conditions)
        norm_item = dynamodb.get_item(
            TableName='atlas-normalization-state',
            Key={'tissue': {'S': tissue}}
        ).get('Item', {})
        already_triggered = norm_item.get('status', {}).get('S') in ('triggered', 'complete')

        if success_count >= 100 and not already_triggered:
            # Atomic update to prevent double-trigger
            dynamodb.put_item(
                TableName='atlas-normalization-state',
                Item={'tissue': {'S': tissue}, 'status': {'S': 'triggered'},
                      'sample_count': {'N': str(success_count)},
                      'triggered_at': {'S': datetime.utcnow().isoformat()}},
                ConditionExpression='attribute_not_exists(tissue)'
            )
            batch.submit_job(
                jobName=f'deseq2-{tissue.replace(" ", "-")}',
                jobQueue='deseq2-normalization-queue',
                jobDefinition='deseq2-normalization',
                containerOverrides={'environment': [
                    {'name': 'TISSUE_NAME', 'value': tissue},
                    {'name': 'MIN_SAMPLES', 'value': '100'}
                ]}
            )
```

---

## 7. Detailed Stage Implementation

### 7.1 Stage 1: Download and FASTQ Conversion

```bash
#!/bin/bash
# stage1_download.sh
set -euo pipefail

SRA_ID="$1"
TISSUE="$2"
SCRATCH="/mnt/scratch/${SRA_ID}"
mkdir -p "${SCRATCH}/tmp"

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] [${SRA_ID}] $*" | tee -a "${SCRATCH}/pipeline.log"; }

log "Stage 1 START: download and convert"

# Download SRA file from NCBI S3 (us-east-1, no egress cost)
# Requires SRA Toolkit configured for S3-direct access (see §6.3)
if ! prefetch \
    --output-directory "${SCRATCH}" \
    --max-size 35g \
    --progress \
    "${SRA_ID}" >> "${SCRATCH}/pipeline.log" 2>&1; then
    log "ERROR: prefetch failed"
    exit 1
fi

SRA_FILE="${SCRATCH}/${SRA_ID}/${SRA_ID}.sra"
if [ ! -f "${SRA_FILE}" ]; then
    log "ERROR: SRA file not found after prefetch"
    exit 1
fi

log "prefetch complete: $(du -sh ${SRA_FILE} | cut -f1)"

# Convert to paired FASTQ (multi-threaded)
# temp dir must be on the large EBS volume, not system /tmp
if ! fasterq-dump \
    --outdir "${SCRATCH}" \
    --temp "${SCRATCH}/tmp" \
    --threads 8 \
    --split-files \
    --skip-technical \
    "${SRA_FILE}" >> "${SCRATCH}/pipeline.log" 2>&1; then
    log "ERROR: fasterq-dump failed"
    exit 1
fi

# Verify FASTQ files exist and are non-empty
for f in "${SCRATCH}/${SRA_ID}_1.fastq" "${SCRATCH}/${SRA_ID}_2.fastq"; do
    if [ ! -s "$f" ]; then
        log "ERROR: FASTQ missing or empty: $f"
        exit 1
    fi
done

log "fasterq-dump complete. Disk: $(df -h /mnt/scratch | awk 'NR==2{print $3 "/" $2}')"

# Delete SRA file and temp IMMEDIATELY to free disk before alignment
# (fasterq-dump temp = 1-2× FASTQ size; must be deleted before STAR starts)
rm -rf "${SCRATCH}/${SRA_ID}/" "${SCRATCH}/tmp/"

log "Stage 1 DONE"
```

**Key implementation notes**:
- `--temp` must point to the 700 GB EBS volume (`/mnt/scratch`), not `/tmp` (a small tmpfs). This is a common omission that causes disk-full failures.
- Delete the `.sra` file and fasterq-dump temp **before** starting STAR. At 17× expansion, both files cannot coexist on a 700 GB volume with a 30 GB SRA input.
- On `prefetch` exit code 11 (SRA not found / retracted): update DynamoDB `status=not_found`, delete SQS message (permanent failure, no retry).

**Failure handling**:
- `prefetch` non-zero exit → mark `download_failed`; do NOT delete SQS message → message re-queues after heartbeat stops.
- `fasterq-dump` non-zero exit → mark `conversion_failed`; do NOT delete SQS message.
- After 3 failures (`maxReceiveCount`=3): message moves to DLQ automatically.

### 7.2 Stage 2: STAR Alignment with Early Stopping

```bash
#!/bin/bash
# stage2_align.sh
set -uo pipefail

SRA_ID="$1"
TISSUE="$2"
SCRATCH="/mnt/scratch/${SRA_ID}"
INDEX="/mnt/star-index"
OUT_DIR="${SCRATCH}/star_out"
mkdir -p "${OUT_DIR}" "${SCRATCH}/star_tmp"

MAPPING_THRESHOLD=30   # % minimum acceptable uniquely-mapped reads
EARLY_STOP_PCT=10      # Check mapping rate after this % of reads processed

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] [${SRA_ID}] $*" | tee -a "${SCRATCH}/pipeline.log"; }

log "Stage 2 START: STAR alignment"

# STAR 2.7.10b — exact version benchmarked in Kica et al.
# --outSAMtype None: eliminates BAM output → saves 10-60 GB disk + 8-20 GB RAM per sample
#                   DESeq2 only needs ReadsPerGene.out.tab (~1 MB)
# --quantMode GeneCounts: requires --sjdbGTFfile at index build time (see §8.1)
# --genomeLoad LoadAndKeep: reuses index from shared memory if LoadAndExit was called at startup
STAR \
    --runThreadN 8 \
    --genomeDir "${INDEX}" \
    --genomeLoad LoadAndKeep \
    --readFilesIn "${SCRATCH}/${SRA_ID}_1.fastq" "${SCRATCH}/${SRA_ID}_2.fastq" \
    --outSAMtype None \
    --quantMode GeneCounts \
    --outFileNamePrefix "${OUT_DIR}/${SRA_ID}_" \
    --outTmpDir "${SCRATCH}/star_tmp" \
    2>&1 | tee -a "${SCRATCH}/pipeline.log" &

STAR_PID=$!
EARLY_STOP=false
LAST_MAP_RATE="N/A"

log "STAR started (PID ${STAR_PID})"

# Early-stopping monitor: check Log.progress.out every 60s
while kill -0 "${STAR_PID}" 2>/dev/null; do
    sleep 60
    PROGRESS_FILE="${OUT_DIR}/${SRA_ID}_Log.progress.out"
    if [ -f "${PROGRESS_FILE}" ]; then
        LAST_LINE=$(grep -E "^[[:space:]]*[0-9]" "${PROGRESS_FILE}" 2>/dev/null | tail -1)
        if [ -n "${LAST_LINE}" ]; then
            PCT_DONE=$(echo "${LAST_LINE}" | awk '{print $1}' | tr -d '%' 2>/dev/null || echo "0")
            MAP_RATE=$(echo "${LAST_LINE}" | awk '{print $5}' | tr -d '%' 2>/dev/null || echo "0")
            LAST_MAP_RATE="${MAP_RATE}"

            # Only apply early stopping after ≥10% of reads processed
            if awk "BEGIN {exit !(${PCT_DONE:-0} >= ${EARLY_STOP_PCT})}"; then
                if awk "BEGIN {exit !(${MAP_RATE:-0} < ${MAPPING_THRESHOLD})}"; then
                    log "EARLY STOP: mapping rate ${MAP_RATE}% < ${MAPPING_THRESHOLD}% at ${PCT_DONE}% reads"
                    kill "${STAR_PID}"
                    EARLY_STOP=true
                    break
                fi
            fi
        fi
    fi
done

wait "${STAR_PID}" || true

# Delete FASTQ files (no longer needed)
rm -f "${SCRATCH}/${SRA_ID}_1.fastq" "${SCRATCH}/${SRA_ID}_2.fastq"

if [ "${EARLY_STOP}" = "true" ]; then
    log "Sample rejected: low mapping rate ~${LAST_MAP_RATE}%"
    aws dynamodb update-item \
        --table-name atlas-pipeline-state \
        --key "{\"sra_id\":{\"S\":\"${SRA_ID}\"}}" \
        --update-expression "SET #s = :s, mapping_rate = :r, end_time = :et" \
        --expression-attribute-names '{"#s":"status"}' \
        --expression-attribute-values \
            "{\":s\":{\"S\":\"low_quality\"},\":r\":{\"N\":\"${LAST_MAP_RATE}\"},\":et\":{\"S\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}}"
    exit 2  # Caller: delete SQS msg (low quality is data property, not transient error)
fi

# Parse final results from Log.final.out
FINAL_LOG="${OUT_DIR}/${SRA_ID}_Log.final.out"
UNIQ_MAP=$(grep "Uniquely mapped reads %" "${FINAL_LOG}" \
    | awk '{print $NF}' | tr -d '%' 2>/dev/null || echo "0")
MAPPED_READS=$(grep "Uniquely mapped reads number" "${FINAL_LOG}" \
    | awk '{print $NF}' 2>/dev/null || echo "0")

log "Final: uniquely mapped ${UNIQ_MAP}%, ${MAPPED_READS} reads"

# Post-alignment quality gates
FAIL_REASON=""
if awk "BEGIN {exit !(${UNIQ_MAP:-0} < ${MAPPING_THRESHOLD})}"; then
    FAIL_REASON="low_mapping_rate_${UNIQ_MAP}"
fi
if awk "BEGIN {exit !(${MAPPED_READS:-0} < 5000000)}"; then
    FAIL_REASON="insufficient_reads_${MAPPED_READS}"
fi

if [ -n "${FAIL_REASON}" ]; then
    log "Sample rejected: ${FAIL_REASON}"
    aws dynamodb update-item \
        --table-name atlas-pipeline-state \
        --key "{\"sra_id\":{\"S\":\"${SRA_ID}\"}}" \
        --update-expression "SET #s = :s, mapping_rate = :r, end_time = :et" \
        --expression-attribute-names '{"#s":"status"}' \
        --expression-attribute-values \
            "{\":s\":{\"S\":\"low_quality\"},\":r\":{\"N\":\"${UNIQ_MAP}\"},\":et\":{\"S\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}}"
    exit 2
fi

echo "${UNIQ_MAP}"  # Return mapping rate to caller
log "Stage 2 DONE: mapping rate ${UNIQ_MAP}%"
```

**Key STAR parameters**:

| Parameter | Value | Reason |
|---|---|---|
| `--runThreadN` | 8 | Matches physical AMD EPYC core count; no SMT overhead |
| `--outSAMtype None` | Enabled | **Critical**: eliminates accidental BAM storage ($2,500/month if omitted) and frees 10–60 GB disk per sample. DESeq2 needs only `ReadsPerGene.out.tab`. |
| `--quantMode GeneCounts` | Enabled | Produces `ReadsPerGene.out.tab` (gene-level counts). **Requires** `--sjdbGTFfile` at index build time. |
| `--genomeLoad LoadAndKeep` | Optional (if shared memory pre-loaded) | Reuses 29.5 GB index from shared memory; fall back to default if LoadAndExit was not called at startup |
| `--outTmpDir` | `/mnt/scratch/${SRA_ID}/star_tmp` | Isolates STAR internal temp from FASTQ files; must be on large EBS volume |
| Early stop trigger | 10% reads processed, <30% mapping rate | Saves 19.5–23% of total STAR compute time |

**Dual quality gate**:
1. **Early stopping**: Abort during alignment when mapping rate < 30% after 10% of reads — saves compute on clearly bad samples.
2. **Post-alignment check**: Final confirmation from `Log.final.out` — catches borderline cases that pass early stopping but ultimately produce poor alignments. Additionally checks absolute mapped read count (≥5M reads required).

### 7.3 Stage 3: DESeq2 Normalization

**This script is written from scratch** — the HPC reference (`DESeq2/salmon_deseq_tximport_export_atlas.R`) uses Salmon input format and contains syntax errors; it is incompatible with STAR `ReadsPerGene.out.tab` output.

```r
#!/usr/bin/env Rscript
# deseq2_normalize.R
# Runs per-tissue after ≥100 successful STAR alignments are available in S3
suppressPackageStartupMessages({
    library(DESeq2)
})

tissue      <- Sys.getenv("TISSUE_NAME",  stop("TISSUE_NAME not set"))
counts_dir  <- Sys.getenv("COUNTS_DIR",   stop("COUNTS_DIR not set"))
min_samples <- as.integer(Sys.getenv("MIN_SAMPLES", "100"))
out_s3      <- Sys.getenv("OUTPUT_S3_PREFIX", stop("OUTPUT_S3_PREFIX not set"))

message("Processing tissue: ", tissue, " (", min_samples, " samples minimum)")

# Discover count files for this tissue
count_files <- list.files(counts_dir, pattern = "_counts\\.tab$", full.names = TRUE)
sample_ids  <- sub("_counts\\.tab$", "", basename(count_files))

if (length(sample_ids) < min_samples) {
    stop(sprintf("Insufficient samples: %d found, %d required for tissue '%s'",
                 length(sample_ids), min_samples, tissue))
}
message(sprintf("Reading %d sample count files...", length(sample_ids)))

# Read STAR ReadsPerGene.out.tab
# Format: gene_id | unstranded | sense | antisense
# First 4 rows are summary lines (N_unmapped, N_multimapping, N_noFeature, N_ambiguous)
# Use column 2 (unstranded) — appropriate for most Illumina poly-A RNA-seq protocols
# NOTE: If library strandedness is known, use column 3 (sense) or 4 (antisense)
read_star_counts <- function(filepath) {
    tryCatch({
        d <- read.table(filepath, header = FALSE, skip = 4, sep = "\t",
                        col.names = c("gene_id", "unstranded", "sense", "antisense"))
        if (nrow(d) == 0) stop("Empty count file")
        d[, c("gene_id", "unstranded")]
    }, error = function(e) {
        warning("Skipping unreadable file: ", filepath, " — ", conditionMessage(e))
        NULL
    })
}

count_list <- lapply(count_files, read_star_counts)
names(count_list) <- sample_ids

# Remove failed samples
failed <- sapply(count_list, is.null)
if (any(failed)) {
    warning(sum(failed), " sample(s) failed to load and will be excluded")
    count_list  <- count_list[!failed]
    sample_ids  <- sample_ids[!failed]
}

if (length(sample_ids) < min_samples) {
    stop(sprintf("After loading errors, only %d samples remain (minimum %d)",
                 length(sample_ids), min_samples))
}

# Merge into count matrix (genes x samples)
message("Merging count matrix...")
count_matrix <- Reduce(
    function(a, b) merge(a, b, by = "gene_id", all = TRUE),
    count_list
)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix <- count_matrix[, -1, drop = FALSE]
colnames(count_matrix) <- sample_ids
count_matrix[is.na(count_matrix)] <- 0L
count_matrix <- as.matrix(count_matrix)
storage.mode(count_matrix) <- "integer"

# Remove genes with zero counts across all samples
count_matrix <- count_matrix[rowSums(count_matrix) > 0, ]
message(sprintf("Matrix dimensions: %d genes × %d samples", nrow(count_matrix), ncol(count_matrix)))

# Build DESeqDataSet (design ~ 1: atlas baseline, no experimental contrasts)
col_data <- data.frame(sample = sample_ids, row.names = sample_ids)
dds <- DESeqDataSetFromMatrix(
    countData = count_matrix,
    colData   = col_data,
    design    = ~ 1
)

# Size factor estimation (corrects for sequencing depth differences)
dds <- estimateSizeFactors(dds)
message("Size factor range: ", paste(round(range(sizeFactors(dds)), 3), collapse = " – "))

normalized_counts <- counts(dds, normalized = TRUE)

# Write output
tissue_safe <- gsub("[ /]", "_", tissue)
out_file    <- file.path(tempdir(), paste0("normalized_counts_", tissue_safe, ".tsv"))
write.table(normalized_counts, file = out_file, sep = "\t", quote = FALSE, col.names = NA)

# Upload to S3
s3_key <- paste0(out_s3, tissue_safe, "/normalized_counts.tsv")
ret <- system2("aws", c("s3", "cp", out_file, s3_key, "--quiet"))
if (ret != 0) stop("S3 upload failed for normalized counts: ", s3_key)

# Write provenance metadata
metadata <- list(
    tissue                 = tissue,
    sample_count           = ncol(normalized_counts),
    gene_count             = nrow(normalized_counts),
    normalized_at          = format(Sys.time(), "%Y-%m-%dT%H:%M:%SZ", tz = "UTC"),
    software_versions      = list(
        r           = paste(R.version$major, R.version$minor, sep = "."),
        deseq2      = as.character(packageVersion("DESeq2")),
        bioconductor = as.character(BiocManager::version())
    ),
    reference = list(
        genome         = "Homo_sapiens.GRCh38.dna.toplevel",
        ensembl_release = 111,
        gtf            = "Homo_sapiens.GRCh38.111.gtf"
    ),
    quality_thresholds = list(
        min_unique_mapping_rate_pct = 30,
        min_mapped_reads            = 5000000,
        early_stop_pct_reads        = 10
    ),
    scientific_caveat = paste(
        "DESeq2 size-factor normalization corrects for sequencing depth differences",
        "but does NOT correct for batch effects from different labs, protocols, or",
        "sequencing platforms. For cross-tissue comparisons, apply batch correction",
        "(e.g., ComBat-seq) using study_accession as covariate."
    )
)
meta_file <- file.path(tempdir(), paste0("metadata_", tissue_safe, ".json"))
writeLines(jsonlite::toJSON(metadata, pretty = TRUE, auto_unbox = TRUE), meta_file)
system2("aws", c("s3", "cp", meta_file,
                 paste0(out_s3, tissue_safe, "/normalization_metadata.json"), "--quiet"))

message(sprintf("Done: %d genes × %d samples normalized for tissue '%s'",
                nrow(normalized_counts), ncol(normalized_counts), tissue))
```

**Scientific limitation — batch effects** [Source: variant-4]: DESeq2 `estimateSizeFactors()` normalizes for library size (sequencing depth). It does **not** correct for:
- Different labs and RNA extraction protocols
- Different library preparation kits
- Different sequencing instruments (HiSeq vs. NovaSeq)
- Different sample ages or storage conditions

This is an inherent limitation when building atlases from publicly deposited data. The provenance metadata records study-of-origin for each sample. Atlas users requiring cross-tissue comparisons should apply batch correction using `study_accession` or `center_name` from SRA metadata as covariates.

---

## 8. STAR Genome Index: Build and Distribution

### 8.1 Index Generation (One-Time)

Build once on a memory-optimized instance; store on S3; never rebuild unless the reference genome or GTF changes.

```bash
#!/bin/bash
# build_star_index.sh
# Run on: r6i.8xlarge (32 vCPU, 256 GB RAM, ~$2.00/h On-Demand)
# Runtime: ~2–4 hours. Total one-time cost: ~$5–8.
set -euo pipefail

INDEX_DIR=/data/star-index-grch38-r111
REF_DIR=/data/ref
mkdir -p "${INDEX_DIR}" "${REF_DIR}"

# Download reference genome (Ensembl Release 111 — not 108, not 112+)
# Release 111 produces 29.5 GB index vs. 85 GB for Release 108 — 12× faster STAR
wget -q -P "${REF_DIR}" \
    "https://ftp.ensembl.org/pub/release-111/fasta/homo_sapiens/dna/Homo_sapiens.GRCh38.dna.toplevel.fa.gz"
gunzip "${REF_DIR}/Homo_sapiens.GRCh38.dna.toplevel.fa.gz"

# GTF: REQUIRED for --quantMode GeneCounts
# The SLURM reference script omits this — that is a BUG causing silent count errors.
wget -q -P "${REF_DIR}" \
    "https://ftp.ensembl.org/pub/release-111/gtf/homo_sapiens/Homo_sapiens.GRCh38.111.gtf.gz"
gunzip "${REF_DIR}/Homo_sapiens.GRCh38.111.gtf.gz"

# Build STAR genome index
# --limitGenomeGenerateRAM: 180 GB (GRCh38 toplevel requires ~168 GB; 180 GB is safe)
STAR \
    --runMode genomeGenerate \
    --runThreadN 16 \
    --genomeDir "${INDEX_DIR}" \
    --genomeFastaFiles "${REF_DIR}/Homo_sapiens.GRCh38.dna.toplevel.fa" \
    --sjdbGTFfile "${REF_DIR}/Homo_sapiens.GRCh38.111.gtf" \
    --limitGenomeGenerateRAM 180000000000

echo "Index size: $(du -sh ${INDEX_DIR})"
# Expected: ~29.5 GB (Release 111 toplevel)
# If you see ~85 GB, you are using Release 108 or an older reference — rebuild.

# Upload to S3 for durable storage and NFS server bootstrap
aws s3 sync "${INDEX_DIR}/" s3://atlas-reference/star-index-grch38-r111/ \
    --storage-class STANDARD
aws s3 cp "${REF_DIR}/Homo_sapiens.GRCh38.dna.toplevel.fa" s3://atlas-reference/genome/
aws s3 cp "${REF_DIR}/Homo_sapiens.GRCh38.111.gtf" s3://atlas-reference/genome/
```

**Critical optimization note**: Ensembl Release 111 vs. Release 108 is the single highest-impact optimization in this pipeline. The smaller index (29.5 GB vs. 85 GB) produces 12× faster STAR execution time at <1% mean difference in mapping rate. Between releases 109 and 110, unlocalized scaffold sequences were placed on specific chromosomes, dramatically reducing the effective genome size. Do not upgrade to a later release without re-benchmarking index size and alignment speed.

### 8.2 NFS Server Setup

```bash
#!/bin/bash
# nfs_server_userdata.sh — runs on c6in.xlarge On-Demand at launch
set -euo pipefail

# Install NFS server
yum install -y nfs-utils

# Download STAR index from S3
mkdir -p /data/star-index
aws s3 sync s3://atlas-reference/star-index-grch38-r111/ /data/star-index/ \
    --no-progress

# Verify index completeness (SA file is the largest and must exist)
ls -la /data/star-index/SA || { echo "ERROR: Index incomplete"; exit 1; }
echo "Index ready: $(du -sh /data/star-index)"

# Export read-only over NFS, restricted to VPC CIDR
echo "/data/star-index 10.0.0.0/16(ro,sync,no_subtree_check,no_root_squash)" \
    >> /etc/exports
exportfs -a
systemctl enable --now nfs-server
echo "NFS server ready"
```

### 8.3 Worker NFS Mount

```bash
# Worker startup: mount NFS with retry and stagger
NFS_HOST="${NFS_SERVER_PRIVATE_IP}"  # Injected by Terraform user-data template
mkdir -p /mnt/star-index

MAX_RETRIES=10
for i in $(seq 1 $MAX_RETRIES); do
    if mount -t nfs4 \
        -o ro,noatime,rsize=65536,wsize=65536 \
        "${NFS_HOST}:/data/star-index" /mnt/star-index; then
        echo "NFS mounted: $(ls /mnt/star-index | wc -l) files"
        break
    fi
    echo "NFS mount attempt $i/$MAX_RETRIES failed, retrying in 30s..."
    sleep 30
    if [ "$i" -eq "$MAX_RETRIES" ]; then
        aws cloudwatch put-metric-data \
            --namespace AtlasPipeline \
            --metric-name NfsMountFailure \
            --value 1
        exit 1  # Worker exits; ASG launches a replacement
    fi
done

# Stagger index load to spread NFS bandwidth across workers
# c6in.xlarge has 25 Gbps; 50 workers × 29.5 GB = 1.475 TB total;
# random sleep distributes load over ~300s window to stay within bandwidth
sleep $((RANDOM % 300))
```

### 8.4 Index Distribution: Performance and Cost

| Metric | Value |
|---|---|
| Index size | 29.5 GB (Release 111) |
| NFS distribution time to 50 workers | ~14 minutes (benchmarked on c6in.xlarge at 25 Gbps) |
| Per-worker RAM after load | 29.5 GB resident (STAR process memory) |
| Intra-AZ NFS transfer cost | $0 (same AZ, private IP) |
| Cross-AZ NFS transfer cost (DO NOT do this) | $0.01/GB × 29.5 GB × N worker-loads ≈ $2,138 at scale |

---

## 9. Quality Filtering

### 9.1 Pre-Alignment: Metadata-Based Filters

Applied during SRA ID selection before queue population. These are first-pass filters only — metadata is self-reported and frequently incorrect.

| Filter | Criteria | Rationale |
|---|---|---|
| Organism | Homo sapiens | Primary filter; false positives expected |
| Platform | ILLUMINA | STAR optimized for short-read Illumina sequencing |
| Library layout | PAIRED | Pipeline requires paired-end (two FASTQ files) |
| Library strategy | RNA-Seq | Excludes WGS, WXS, AMPLICON, ChIP-Seq, scRNA-Seq where labeled |
| File size | 200 MB–30 GB compressed | Exclude tiny test files; outlier large single-cell datasets are the primary early-stopping target |
| Sample count | Up to 400 per tissue | Over-sample to absorb expected 25–50% quality filtering losses |

### 9.2 During Alignment: Early Stopping

- **Trigger**: After STAR processes ≥10% of total reads
- **Threshold**: Mapping rate <30% → terminate STAR immediately
- **Effect**: Saves 19.5–23% of total STAR compute time (benchmarked across 7,216 files)
- **Primary rejection categories**: Single-cell sequencing data mislabeled as bulk RNA-seq; misannotated non-human data
- **DynamoDB update**: `status=low_quality`; SQS message deleted (this is a data quality property, not a transient error — no retry)

### 9.3 Post-Alignment: Dual Quality Gates

Even samples completing alignment without early stopping pass two final checks:

| Gate | Threshold | Failure Action |
|---|---|---|
| Uniquely mapped reads % | ≥30% | `status=low_quality`; counts NOT uploaded to S3 |
| Absolute mapped read count | ≥5,000,000 | `status=low_quality`; counts NOT uploaded to S3 |

**Threshold rationale and limitations** [Source: variant-4]:

| Scenario | Risk |
|---|---|
| Immune cell samples (lymphocytes, neutrophiles) | V(D)J recombination produces reads that do not map to the reference. Mapping rates of 40–60% are biologically normal. The 30% threshold passes these. |
| Very old samples (pre-2015) | Higher adaptor contamination; may pass 30% but with elevated error rates. |
| Samples with rRNA contamination | May achieve normal mapping rates but counts concentrated in rRNA loci. Mapping rate alone does not catch this. |
| Partial non-human samples | May achieve 30–40% mapping rate (human reads only) and pass the filter. |

These edge cases are accepted as an inherent limitation of bulk SRA processing. Document mapping rate distributions per tissue in the final report for downstream users.

### 9.4 Per-Tissue Sample Count Tracking

- **Target**: 100–200 high-quality samples per tissue
- **Workers**: Check DynamoDB GSI `(tissue, status)` before starting each sample; skip if `success_count ≥ 200` for that tissue (mark `skipped_quota_met`, delete SQS message)
- **Shortfall protocol** [Source: variant-4]: If a tissue reaches 0 passing samples after 200 processed, or <80 passing samples after all 400 have been processed:
  1. Emit CloudWatch alarm → SNS notification
  2. Re-query SRA with relaxed size filter (100 MB–50 GB) for that tissue
  3. If still insufficient: accept tissue with ≥50 samples and flag in atlas metadata
  4. Tissues with <50 passing samples are excluded from the atlas with documentation
- **Historical note**: Retina, endometrium, and some specialized cell types are under-represented in SRA. Pre-check availability during planning by running metadata queries before infrastructure deployment.

### 9.5 Quality Filtering Impact on Cost

Early stopping saves ~19.5–23% of total STAR compute time. Without early stopping, the wasted compute on rejected samples (estimated 20–30% of inputs) would cost an additional $70–$100. The filtering is one of the highest-ROI optimizations in the pipeline and must not be disabled.

---

## 10. Error Handling

### 10.1 Failure Classification and Response

| Error Type | DynamoDB Status | SQS Action | Retry? |
|---|---|---|---|
| `prefetch` network timeout | `download_failed` | Do NOT delete (heartbeat expiry → re-queue) | Yes (max 3) |
| SRA not found / retracted | `not_found` | Delete message | No |
| `fasterq-dump` failure | `conversion_failed` | Do NOT delete | Yes (max 3) |
| Disk full during conversion | `disk_full` | Instance terminates; message re-queues naturally | Next worker |
| STAR crash (non-OOM) | `alignment_error` | Do NOT delete | Yes (max 2) |
| STAR OOM (if BAM re-enabled accidentally) | `oom_error` | Delete; add to special-handling queue | Manual: retry on r7a.4xlarge |
| Early stop: mapping rate <30% | `low_quality` | Delete message | No (data property) |
| Final mapping rate <30% or <5M reads | `low_quality` | Delete message | No |
| S3 upload failure | `success` NOT set | Do NOT delete | Yes (via SQS re-queue) |
| Permanent failure (3 retries) | `permanently_failed` | Moved to DLQ | No |
| Spot interruption | `interrupted` | Heartbeat stops; re-queues after 12h | Automatic via SQS |

### 10.2 SQS Visibility Heartbeat

The heartbeat process is mandatory for correct at-least-once-successfully semantics:

```bash
# start_heartbeat.sh — launched in background with MAIN_PID set by caller
heartbeat_worker() {
    local receipt_handle="$1"
    local queue_url="$2"
    while kill -0 $MAIN_PID 2>/dev/null; do
        aws sqs change-message-visibility \
            --queue-url "$queue_url" \
            --receipt-handle "$receipt_handle" \
            --visibility-timeout 43200 2>/dev/null || true
        sleep 1800
    done
}
heartbeat_worker "$RECEIPT_HANDLE" "$QUEUE_URL" &
HEARTBEAT_PID=$!
```

Kill with `kill $HEARTBEAT_PID` after message deletion or on spot interruption. If the heartbeat is not killed on interruption, the message will be renewed indefinitely and never re-queued. The correct behavior on interruption is to let the heartbeat die naturally so the 12h timeout expires and the message re-queues.

### 10.3 Spot Instance Interruption Recovery

1. **Detection**: Background process polls `http://169.254.169.254/latest/meta-data/spot/termination-time` every 5 seconds.
2. **On 2-minute notice**: Stop accepting new SQS messages immediately; kill heartbeat; update DynamoDB `status=interrupted`; exit cleanly.
3. **Re-queue**: After heartbeat death, the SQS message remains invisible for its remaining visibility period, then re-appears after 12 hours.
4. **Idempotency**: The next worker checks DynamoDB before starting. If `status=interrupted`, it treats the sample as unprocessed and starts from Stage 1.
5. **Expected impact**: At ~1% interruption rate across 7,250 samples = ~72 interrupted runs. Wasted compute ≈ $29. Acceptable.

### 10.4 Dead-Letter Queue

- **Configuration**: `maxReceiveCount=3` on main queue → DLQ after 3 failed attempts
- **Retention**: 14 days in DLQ
- **Monitoring**: CloudWatch alarm `DLQ depth > 0` → immediate SNS notification
- **Typical causes**: Corrupt SRA files; NCBI server-side errors; files that consistently exhaust disk even on large instances
- **Response**: Inspect DLQ daily during run; categorize; decide whether to requeue, escalate to larger instance, or discard

### 10.5 Normalization Failures

- R script wrapped in `tryCatch`; errors logged to CloudWatch Logs and AWS Batch job exit code
- Atomic DynamoDB update on trigger prevents double-trigger of DESeq2 for the same tissue
- **Recovery**: Re-run the Batch job manually with `MIN_SAMPLES` lowered to 75 if a tissue has fewer than 100 passing samples after the full run

---

## 11. Data Flow and Storage Lifecycle

### 11.1 S3 Bucket Structure

```
s3://atlas-reference/            (versioning: enabled; lifecycle: no expiry)
├── genome/
│   ├── Homo_sapiens.GRCh38.dna.toplevel.fa    (~3.1 GB)
│   └── Homo_sapiens.GRCh38.111.gtf            (~1.4 GB)
└── star-index-grch38-r111/                     (29.5 GB STAR index)
    ├── Genome
    ├── SA
    ├── SAindex
    └── ...

s3://atlas-results/              (versioning: disabled; lifecycle: Glacier after 1 year)
├── counts/{tissue}/{sra_id}_counts.tab     (STAR ReadsPerGene.out.tab; ~1 MB each)
└── normalized/{tissue}/
    ├── normalized_counts.tsv               (DESeq2 output matrix)
    └── normalization_metadata.json         (provenance: versions, thresholds, caveats)

s3://atlas-logs/                 (lifecycle: delete after 90 days)
├── {sra_id}/
│   ├── Log.final.out                       (STAR alignment summary)
│   └── pipeline.log                        (full per-sample log)
└── pipeline_summary.tsv                    (aggregated run summary)
```

### 11.2 Temporary Storage Lifecycle (Per Worker, 700 GB EBS)

```
[Sample start — EBS ~0 GB used]

Phase 1: Download
/mnt/scratch/{sra_id}/
├── {sra_id}.sra          avg ~2.5 GB, max 30 GB
└── tmp/                  fasterq-dump temp: ~1–2× FASTQ size during conversion

Phase 2: FASTQ conversion (immediately after fasterq-dump)
→ DELETE: {sra_id}.sra + tmp/   ← free BEFORE alignment; mandatory

/mnt/scratch/{sra_id}/
├── {sra_id}_1.fastq      avg ~7.5× SRA; up to 17× = 510 GB for 30 GB input
└── {sra_id}_2.fastq

Phase 3: STAR alignment
/mnt/scratch/{sra_id}/
├── {sra_id}_1.fastq      (can delete once STAR completes reading; STAR reads sequentially)
├── {sra_id}_2.fastq
├── star_tmp/             STAR internal temp
└── star_out/
    ├── {sra_id}_ReadsPerGene.out.tab  ← ~1 MB; KEEP until S3 upload confirmed
    ├── {sra_id}_Log.final.out         ← KEEP until S3 upload confirmed
    └── {sra_id}_Log.progress.out

Phase 4: Cleanup (after S3 upload CONFIRMED — exit code 0)
→ DELETE: {sra_id}_1.fastq, {sra_id}_2.fastq
→ DELETE: star_tmp/, star_out/ (after upload)
→ DELETE: entire /mnt/scratch/{sra_id}/

[Sample end — EBS returns to ~0 GB used]
```

**CRITICAL**: Never delete local files before confirming S3 upload success (exit code 0 from `aws s3 cp`). A script that deletes before upload confirmation causes permanent data loss on S3 failures.

**EBS peak usage analysis**:
- 97th percentile file (<10 GB SRA): ~75 GB FASTQ + ~30 GB temp + ~5 GB outputs = ~110 GB peak
- Worst case (30 GB SRA): ~510 GB FASTQ + ~100 GB temp = ~610 GB peak
- 700 GB EBS provides ~90 GB safety margin for the worst-case file

### 11.3 DynamoDB Tables

**Table 1: `atlas-pipeline-state`** (on-demand billing, ~7,250 items)

| Attribute | Type | Description |
|---|---|---|
| `sra_id` (PK) | String | SRA accession number |
| `tissue` | String | Tissue type |
| `status` | String | `queued` \| `processing` \| `success` \| `low_quality` \| `download_failed` \| `conversion_failed` \| `alignment_error` \| `oom_error` \| `interrupted` \| `not_found` \| `permanently_failed` \| `skipped_quota_met` |
| `retry_count` | Number | Number of processing attempts |
| `mapping_rate` | Number | Uniquely mapped reads % |
| `mapped_reads` | Number | Absolute uniquely mapped read count |
| `instance_id` | String | EC2 instance ID |
| `start_time` | String | ISO 8601 UTC |
| `end_time` | String | ISO 8601 UTC |
| `star_runtime_sec` | Number | STAR wall-clock time |
| `file_size_bytes` | Number | SRA compressed size from metadata |
| `error_message` | String | Error details if failed |

**GSI**: `tissue-status-index` on `(tissue, status)` — enables efficient per-tissue success counting for normalization trigger and quota management.

**Table 2: `atlas-normalization-state`** (prevents double-trigger of DESeq2) [Source: variant-4]

| Attribute | Type | Description |
|---|---|---|
| `tissue` (PK) | String | Tissue type |
| `status` | String | `pending` \| `triggered` \| `complete` \| `failed` |
| `sample_count` | Number | Samples included in normalization |
| `triggered_at` | String | ISO 8601 UTC |
| `completed_at` | String | ISO 8601 UTC |

---

## 12. Infrastructure as Code (Terraform)

All AWS resources are defined in Terraform for reproducibility and full teardown after the run.

### 12.1 Module Structure

```
terraform/
├── main.tf                   # Root module
├── variables.tf              # Configurable parameters
├── outputs.tf                # NFS IP, SQS URL, S3 bucket names
├── backend.tf                # S3 remote state + DynamoDB state locking
└── modules/
    ├── networking/           # VPC, us-east-1a private subnet, security groups, NAT GW
    ├── storage/              # S3 buckets (reference, results, logs), DynamoDB tables
    ├── messaging/            # SQS queue + DLQ
    ├── nfs_server/           # c6in.xlarge On-Demand, 32 GB EBS, NFS user-data
    ├── workers/              # Launch template, ASG, scaling policies
    ├── normalization/        # AWS Batch compute env + job queue + job definition (DESeq2)
    ├── monitoring/           # CloudWatch dashboard, alarms, SNS topics
    └── iam/                  # Worker role, NFS role, Batch execution role
```

### 12.2 Key Resource Declarations

```hcl
# workers/launch_template.tf

resource "aws_launch_template" "worker" {
  name     = "atlas-worker-lt"
  image_id = var.worker_ami_id  # Custom AMI with STAR 2.7.10b, SRA Toolkit 3.x, R/DESeq2

  # r7a.2xlarge primary; r6a.2xlarge, r7i.2xlarge as fallback within us-east-1a
  # Spot capacity diversity without leaving the target AZ
  instance_type = "r7a.2xlarge"

  instance_market_options {
    market_type = "spot"
    spot_options {
      instance_interruption_behavior = "terminate"
      max_price                      = "0.40"  # ~2/3 of on-demand
    }
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = 700      # 700 GB — not 550 GB; see §5.1
      volume_type           = "gp3"
      throughput            = 500      # MiB/s
      iops                  = 3000
      delete_on_termination = true
      encrypted             = true
    }
  }

  iam_instance_profile {
    arn = aws_iam_instance_profile.worker.arn
  }

  user_data = base64encode(templatefile("${path.module}/user-data.sh", {
    sqs_queue_url   = var.sqs_queue_url
    dynamodb_table  = var.dynamodb_table_name
    s3_results      = var.s3_results_bucket
    s3_logs         = var.s3_logs_bucket
    nfs_server_ip   = var.nfs_server_private_ip
    aws_region      = "us-east-1"
  }))
}

# workers/autoscaling.tf

resource "aws_autoscaling_group" "workers" {
  name             = "atlas-workers"
  min_size         = 0
  max_size         = 100
  desired_capacity = 50

  # CRITICAL: single subnet in us-east-1a — same AZ as NFS server
  # Do NOT add subnets in other AZs — cross-AZ NFS transfer = $2,138
  vpc_zone_identifier = [var.us_east_1a_private_subnet_id]

  mixed_instances_policy {
    instances_distribution {
      on_demand_base_capacity                  = 0
      on_demand_percentage_above_base_capacity = 0
      spot_allocation_strategy                 = "capacity-optimized"
    }
    launch_template {
      launch_template_specification {
        launch_template_id = aws_launch_template.worker.id
        version            = "$Latest"
      }
      override {
        instance_type = "r7a.2xlarge"  # Primary
      }
      override {
        instance_type = "r6a.2xlarge"  # Fallback 1
      }
      override {
        instance_type = "r7i.2xlarge"  # Fallback 2
      }
    }
  }

  lifecycle {
    ignore_changes = [desired_capacity]
  }
}

# messaging/sqs.tf

resource "aws_sqs_queue" "atlas_main" {
  name = "atlas-sra-queue"

  # 12 HOURS — not 90 minutes
  # A 30 GB SRA file takes up to 7.5h to process (prefetch + fasterq-dump + STAR)
  # 90-minute timeout causes duplicate processing of large files
  visibility_timeout_seconds = 43200

  message_retention_seconds = 604800  # 7 days

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.atlas_dlq.arn
    maxReceiveCount     = 3
  })
}

resource "aws_sqs_queue" "atlas_dlq" {
  name                      = "atlas-sra-dlq"
  message_retention_seconds = 1209600  # 14 days
}
```

### 12.3 Worker IAM Role

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {"Effect": "Allow",
     "Action": ["s3:GetObject", "s3:ListBucket"],
     "Resource": ["arn:aws:s3:::atlas-reference", "arn:aws:s3:::atlas-reference/*"]},
    {"Effect": "Allow",
     "Action": ["s3:PutObject", "s3:GetObject"],
     "Resource": ["arn:aws:s3:::atlas-results/*", "arn:aws:s3:::atlas-logs/*"]},
    {"Effect": "Allow",
     "Action": ["sqs:ReceiveMessage", "sqs:DeleteMessage",
                "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"],
     "Resource": "arn:aws:sqs:us-east-1:*:atlas-sra-queue"},
    {"Effect": "Allow",
     "Action": ["dynamodb:GetItem", "dynamodb:PutItem",
                "dynamodb:UpdateItem", "dynamodb:Query"],
     "Resource": "arn:aws:dynamodb:us-east-1:*:table/atlas-pipeline-state*"},
    {"Effect": "Allow",
     "Action": ["cloudwatch:PutMetricData"],
     "Resource": "*"},
    {"Effect": "Allow",
     "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
     "Resource": "arn:aws:logs:us-east-1:*:log-group:/atlas/*"}
  ]
}
```

### 12.4 Custom AMI Build

The worker AMI is built once and reused across all runs. Software versions are pinned:

```bash
#!/bin/bash
# ami_bake.sh — runs on Amazon Linux 2023 base
# Build via EC2 Image Builder or Packer (see notes on reproducibility below)
set -euo pipefail

dnf install -y nfs-utils aws-cli jq bc python3

# STAR 2.7.10b — exact version benchmarked; do not upgrade without re-benchmarking
wget -q https://github.com/alexdobin/STAR/releases/download/2.7.10b/STAR_2.7.10b.zip
unzip -q STAR_2.7.10b.zip
cp STAR_2.7.10b/Linux_x86_64_static/STAR /usr/local/bin/
STAR --version  # Verify: 2.7.10b

# SRA Toolkit 3.1.1
wget -q https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.1.1/sratoolkit.3.1.1-centos_linux64.tar.gz
tar -xzf sratoolkit.3.1.1-centos_linux64.tar.gz
cp sratoolkit.3.1.1-centos_linux64/bin/{prefetch,fasterq-dump} /usr/local/bin/

# Configure SRA Toolkit for S3-direct download
mkdir -p /root/.ncbi
cat > /root/.ncbi/user-settings.mkfg << 'EOF'
/repository/remote/main/AWS/access = "enabled"
/repository/remote/main/AWS/root = "s3://sra-pub-run-odp"
/repository/user/main/public/root = "/mnt/scratch"
EOF

# R 4.3.x + DESeq2
dnf install -y R
# Pin Bioconductor release 3.18 for reproducibility
Rscript -e "install.packages('BiocManager', repos='https://cloud.r-project.org')"
Rscript -e "BiocManager::install(version='3.18', ask=FALSE)"
Rscript -e "BiocManager::install(c('DESeq2', 'jsonlite'), ask=FALSE, update=FALSE)"
# Verify
Rscript -e "library(DESeq2); packageVersion('DESeq2')"

# Pipeline scripts
aws s3 cp s3://atlas-reference/scripts/ /opt/atlas/ --recursive
chmod +x /opt/atlas/*.sh /opt/atlas/*.R

# Record exact versions in AMI metadata
cat > /opt/atlas/versions.json << EOF
{
  "star": "$(STAR --version 2>&1)",
  "sra_toolkit": "$(prefetch --version 2>&1 | head -1)",
  "r": "$(Rscript -e 'cat(as.character(getRversion()))')",
  "deseq2": "$(Rscript -e 'cat(as.character(packageVersion(\"DESeq2\")))')",
  "built_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF
```

**Reproducibility note**: The AMI bake script above produces a reproducible artifact when executed on the same base image with the same package versions. For maximum reproducibility, use a Packer template with the base AMI ID pinned (`amazon/al2023-ami-2023.*-x86_64`) and store the resulting AMI ID in version control. The AMI ID is referenced in the Terraform variable `worker_ami_id`. If any software version changes, rebuild the AMI and update the Launch Template — do not update in-place.

---

## 13. Monitoring and Observability

### 13.1 Custom CloudWatch Metrics

Workers emit per-sample metrics via `aws cloudwatch put-metric-data --namespace AtlasPipeline`:

| Metric Name | Unit | Dimensions | Description |
|---|---|---|---|
| `SamplesProcessed` | Count | Tissue | Successful alignments (status=success) |
| `SamplesLowQuality` | Count | Tissue | Rejected by early stopping or final quality gates |
| `SamplesFailed` | Count | ErrorType | Download or alignment errors |
| `MappingRate` | Percent | Tissue | Per-sample uniquely mapped reads % |
| `STARRuntimeSeconds` | Seconds | Tissue | Per-sample STAR wall time |
| `EBSUsedGB` | Gigabytes | InstanceId | Scratch disk usage at peak |
| `NfsMountFailure` | Count | InstanceId | Alert metric for NFS mount failures |

### 13.2 CloudWatch Dashboard

Real-time visibility into:
- SQS queue depth (messages remaining) with ETA-to-completion projection
- Running EC2 instance count (ASG actual vs. desired)
- Per-tissue success counts (DynamoDB scan every 5 min)
- Rolling average mapping rate (1-hour window, by tissue)
- Spot interruption count (from EC2 termination events)
- EBS usage distribution (P50/P90/P99 per instance)
- DLQ depth (threshold: 0)

### 13.3 Alarms and Notifications (SNS)

| Alarm | Condition | Action |
|---|---|---|
| DLQ messages received | `DLQ Depth > 0` for 1 evaluation period | SNS → email/Slack |
| Degraded data quality | `Avg MappingRate < 40%` (30-min period, 2 consecutive) | SNS → investigate SRA batch quality |
| NFS server potential hang | `NFS server CPU < 0.5%` for 15 min | SNS + Lambda restart |
| Pipeline early completion | `SQS empty AND total success < 6,000` | SNS → manual review |
| Insufficient workers | `ASG desired > 0 AND running < 5` for 15 min | SNS → Spot capacity issue |
| Per-tissue shortfall | `Tissue success count < 80 after 400 processed` | SNS → trigger supplemental SRA query |
| AWS Budget | Spend > $200, $400, $600 | SNS → cost monitoring |

---

## 14. Cost Estimation

All costs use AWS us-east-1 pricing as of early 2026. Spot prices are approximate (validated against the published benchmark experiment).

### 14.1 Hidden Cost Identification (Critical)

Before line-item estimates, the following hidden costs must be understood:

| Hidden Cost | Amount If Triggered | Prevention |
|---|---|---|
| Cross-AZ NFS data transfer | ~$2,138 | Enforce single-AZ in Terraform |
| BAM file S3 storage | ~$2,500/month | Use `--outSAMtype None` |
| NCBI HTTPS throttling (not using S3-direct) | 5–10× longer download times | Configure `user-settings.mkfg` |
| EC2 Spot vCPU quota hit (default 32–64 vCPU) | Pipeline silently capped at 4–8 workers | Request quota increase before run |

### 14.2 Compute (EC2 Spot)

| Parameter | Value |
|---|---|
| Instance type | r7a.2xlarge Spot |
| On-demand price | ~$0.6086/h |
| Spot price (estimated) | ~$0.24–$0.30/h |
| Average STAR runtime per file | ~8 min (benchmarked on 50-file sample) |
| Total time per file (download + convert + align + upload) | ~15 min average |
| Early-stopping savings (~23%) | Reduces effective STAR time to ~6.2 min |
| Total worker-hours (7,250 files, 50 workers) | ~1,390h (with early stopping savings applied) |
| Wall-clock time | ~28h with 50 workers |

Compute cost at $0.27/h Spot: **~$375**

### 14.3 Storage

| Item | Calculation | Cost |
|---|---|---|
| EBS GP3 (700 GB × 50 workers × 28h) | 50 × 700 × 28/730 × $0.08/GB-month | **~$107** |
| S3: count files (7,250 × ~1 MB = 7.25 GB) | 7.25 GB × $0.023/GB/month | **~$0.17/month** |
| S3: logs (7,250 × ~0.5 MB = 3.6 GB) | 3.6 GB × $0.023 | **~$0.08/month** |
| S3: reference + index (30 GB) | 30 GB × $0.023/month | **~$0.69/month** |
| **Storage subtotal (run period)** | | **~$108** |

### 14.4 Data Transfer

| Item | Cost |
|---|---|
| SRA downloads from NCBI S3 (same region) | **$0** |
| NFS index transfer (intra-AZ, same VPC) | **$0** |
| S3 uploads (results + logs: ~20 GB) | **~$1** |
| CloudWatch custom metrics (~29,000 calls) | **~$3** |

### 14.5 Other Services

| Service | Cost |
|---|---|
| NFS server (c6in.xlarge On-Demand, ~30h at $0.216/h) | **~$7** |
| DynamoDB (on-demand; ~7,250 items × 5 writes + reads + GSI queries) | **~$2** |
| SQS (~7,250 messages × ~30 API calls) | **~$1** |
| DESeq2 normalization (r7a.xlarge Spot, 20 tissues × 20 min) | **~$1** |
| AWS Batch (Batch service fee: 0%) | **$0** |
| Lambda (normalization trigger, negligible invocations) | **<$0.01** |
| Index build (r6i.8xlarge On-Demand, one-time ~3h at $2.00/h) | **~$6** |

### 14.6 Total Cost Summary

| Category | Cost |
|---|---|
| Compute (EC2 Spot) | ~$375 |
| Storage (EBS + S3) | ~$108 |
| Data transfer | ~$4 |
| Other services | ~$17 |
| **Grand total** | **~$504** |
| Cost per sample | **~$0.070** |

**Consistency check**: The published large-scale experiment (7,216 files, 50 × r7a.2xlarge Spot, with early stopping) reported a total cost of ~$477. This estimate of ~$504 includes the On-Demand NFS server and a larger EBS volume (700 GB vs. 550 GB), consistent with the published benchmark.

### 14.7 Cost Range Under Spot Price Variability

| Scenario | Spot Price | Compute Cost | Total |
|---|---|---|---|
| Best case | $0.18/h | $250 | **~$375** |
| Expected | $0.27/h | $375 | **~$504** |
| Worst case | $0.35/h | $487 | **~$616** |

**Budget alert configuration**: Set AWS Budget alerts at $200 (informational), $400 (review), $600 (investigate).

### 14.8 Cost Reduction Levers

| Optimization | Savings | Status |
|---|---|---|
| Spot vs. On-Demand | ~$375 saved (50–55%) | Already included |
| Ensembl Release 111 vs. Release 108 | ~12× faster STAR → ~11× fewer CPU hours | Already included |
| `--outSAMtype None` | Avoids $2,500/month accidental BAM storage | Already included |
| Early stopping (30% threshold) | ~23% STAR compute savings (~$60) | Already included |
| Same-AZ NFS | Avoids $2,138 transfer charges | Already included |
| S3-direct SRA download | Avoids 5–10× download overhead | Already included |
| Increasing workers to 100 | Halves wall time (~14h); minimal additional cost | Optional; use if time-critical |

---

## 15. Testing Approach

### Phase 0: Local Docker Validation (Cost: $0, Day 1)

**Objective**: Catch the SLURM script incompatibility issues before any AWS spend. Validate tool chain correctness.

```bash
# Build Docker image with all tools (mirrors AMI software)
docker build -t atlas-pipeline:dev -f Dockerfile.worker .

# Test with a single small SRA ID (~200 MB, known good human bulk RNA-seq sample)
docker run --rm -v $(pwd)/test_data:/data atlas-pipeline:dev \
    /opt/atlas/run_sample.sh SRR1734025 "liver tissues"
```

**Validation checklist** (must all pass before any AWS deployment):
- [ ] `fasterq-dump` produces `_1.fastq` and `_2.fastq` (not interleaved)
- [ ] STAR invoked with `--quantMode GeneCounts`, NOT `--soloType CB_UMI_Simple`
- [ ] STAR index was built with `--sjdbGTFfile` (verify by checking `genomeParameters.txt` in index dir contains `sjdbGTFfile`)
- [ ] `ReadsPerGene.out.tab` has format: gene_id | unstranded | sense | antisense (4 columns)
- [ ] First 4 rows of `ReadsPerGene.out.tab` start with `N_unmapped`, `N_multimapping`, `N_noFeature`, `N_ambiguous`
- [ ] DESeq2 R script successfully reads `ReadsPerGene.out.tab` using `skip=4` and `col 2` (unstranded)
- [ ] DESeq2 produces a valid normalized matrix for a 3-sample synthetic dataset
- [ ] Shared memory load/unload cycle works without errors (`--genomeLoad LoadAndExit`, `LoadAndKeep`, `Remove`)
- [ ] SRA Toolkit S3-direct config active (download speed >200 MB/s from NCBI mirror)
- [ ] Early stopping triggers correctly on a synthetic low-mapping-rate FASTQ

**This phase is the lowest-cost, highest-ROI testing step in the entire plan.** It costs nothing and catches all three critical SLURM script errors before they enter the AWS pipeline.

### Phase 1: Smoke Test (10 Samples, 2 Workers, ~1–2h, <$3)

Deploy full Terraform infrastructure (test VPC, minimal workers). Select 10 SRA IDs manually covering the file size range:

| File | SRA ID | Size | Purpose |
|---|---|---|---|
| 1 | Small bulk RNA-seq | ~200 MB | Fast success path |
| 2 | Medium | ~1 GB | Normal case |
| 3 | Large | ~5 GB | I/O stress |
| 4 | Very large | ~15 GB | EBS sizing validation |
| 5 | Maximum | ~28 GB | Worst-case FASTQ expansion |
| 6–9 | Normal (4 × different tissues) | ~1–3 GB each | Tissue diversity |
| 10 | Known low mapping rate | ~1 GB | Early stopping validation |

```bash
terraform workspace new test
terraform apply -var="worker_desired=2" -var="worker_max=2"
./scripts/populate-queue.sh --sra-ids test_ids.txt --tissue "liver tissues"
```

**Validation checklist**:
- [ ] SRA files download at S3-native speeds (>200 MB/s; check pipeline.log timestamps)
- [ ] Disk usage never exceeds 650 GB during 28 GB SRA processing
- [ ] STAR produces `ReadsPerGene.out.tab` (not `.bam`) — verify with `ls -la star_out/`
- [ ] Early stopping triggers for the known low-quality sample (DynamoDB status=`low_quality`)
- [ ] Heartbeat renews visibility every 30 min (verify in SQS console for the large file)
- [ ] DynamoDB records all status transitions correctly
- [ ] S3 uploads confirmed before local cleanup (verify pipeline.log for "upload confirmed")
- [ ] CloudWatch receives metrics for all 10 samples
- [ ] No DLQ messages
- [ ] Full EBS cleanup after each sample (df -h /mnt/scratch shows <5 GB)

### Phase 2: Tissue-Scale + Scientific Validation (1 Tissue, 400 Samples, 20 Workers, ~5h, <$30)

Run one complete tissue end-to-end, including biological output validation.

**Recommended tissue**: Liver (well-characterized in GTEx and HPA; liver-specific markers are well-known).

```bash
terraform apply -var="worker_desired=20" -var="worker_max=20"
./scripts/populate-queue.sh --tissue "liver tissues" --limit 400
```

**Technical validation checklist**:
- [ ] Mapping rate distribution: median 70–90% for high-quality samples
- [ ] Early stopping catches ≥10% of samples (expected for SRA quality)
- [ ] DESeq2 normalization completes once 100 passing samples collected
- [ ] DESeq2 output `normalized_counts.tsv` has ~60,000 rows (all Ensembl genes including zero-count)
- [ ] Provenance `normalization_metadata.json` uploaded alongside counts
- [ ] Per-tissue quota logic works: DynamoDB shows `skipped_quota_met` once 200 samples pass

**Scientific validation gate** (GO/NO-GO for full production run) [Source: variant-4]:
- [ ] **GTEx cross-correlation**: Compute median expression per gene across the atlas liver samples. Calculate Pearson correlation against GTEx v10 liver tissue median TPMs.
  - **PASS threshold**: Pearson r > 0.85
  - If r < 0.85: **STOP — investigate before proceeding**. Common causes: wrong STAR column (try column 3 instead of 2 for stranded data), missing GTF in index, wrong tissue in SRA metadata query, significant single-cell contamination.
- [ ] Known liver-specific marker genes show high expression:
  - ALB (albumin), APOB, CYP3A4 — should be in top 5% of expressed genes
  - CD3D (T-cell marker) — should be near zero in bulk liver (would indicate immune cell contamination)

**This cross-validation step is mandatory.** Building the full atlas on a systematically misconfigured pipeline produces 7,250 samples of unusable data.

### Phase 3: Spot Interruption Recovery Test (During Phase 2)

While Phase 2 is running, test recovery from worker failures:

```bash
# Manually terminate 2 workers mid-alignment
aws ec2 terminate-instances --instance-ids i-worker1 i-worker2
```

**Validation checklist**:
- [ ] Interrupted SQS messages become visible again (within 12h timeout or after heartbeat death)
- [ ] New workers pick up and successfully complete the interrupted samples
- [ ] DynamoDB shows these samples end in `success` (not duplicate or stuck in `interrupted`)
- [ ] No duplicate count files in S3 (DynamoDB dedup worked correctly)

### Phase 4: Canary Run (All 20 Tissues, 25 Samples Each, ~5h, <$45)

Validate cross-tissue infrastructure and AutoScaling before full production.

```bash
terraform apply -var="worker_desired=20" -var="worker_max=20"
./scripts/populate-queue.sh --tissues-file tissues_list.txt --limit-per-tissue 25
```

**Go/no-go criteria for full production run**:
- Average mapping rate across all 20 tissues ≥ 50%
- No systematic failures in DLQ for any tissue
- All 20 tissues show at least 15 successful samples
- Cost for 500 files extrapolates to ≤ $600 for 7,250 files
- CloudWatch dashboard and alarms functioning correctly
- DESeq2 triggered and completed for at least 2 tissues

### Phase 5: Full Production Run (7,250 Samples, 50 Workers, ~28h, ~$460–$560)

Only after Phase 2 GTEx cross-validation and Phase 4 canary run pass all criteria.

```bash
terraform apply -var="worker_desired=50" -var="worker_max=100"
./scripts/populate-queue.sh --tissues-file tissues_list.txt --limit-per-tissue 400
```

**Monitoring protocol during run**:
- Check CloudWatch dashboard every 4 hours
- Verify per-tissue progress in DynamoDB every 6 hours
- Review DLQ depth daily (should remain 0)
- Monitor AWS Cost Explorer daily (alert at $400)
- Trigger DESeq2 normalization is automatic (EventBridge Lambda); verify in `atlas-normalization-state` table

**Expected timeline**:
- Hours 0–2: Workers scale up, NFS mounts, first samples complete
- Hours 2–22: Main processing; ~330 samples/hour at 50 workers
- Hours 15–25: DESeq2 normalization completes for tissues that reach quota early
- Hour 22–28: Tail end (remaining samples, all DESeq2 jobs)

---

## 16. Pre-Run Checklist

### Infrastructure
- [ ] EC2 Spot vCPU quota for r7a.2xlarge/r6a.2xlarge raised to 1,600 vCPUs in us-east-1
- [ ] STAR index built from Ensembl GRCh38 Release 111 **with `--sjdbGTFfile`** and uploaded to S3
- [ ] Index verified: ~29.5 GB in S3 (not 85 GB — that indicates wrong release or wrong method)
- [ ] Custom worker AMI built and tested; verify `STAR --version` = 2.7.10b
- [ ] SRA Toolkit S3-direct config baked into AMI (`~/.ncbi/user-settings.mkfg`)
- [ ] Terraform plan reviewed (`terraform plan`): all resources in us-east-1a only
- [ ] All 5 test phases (Phase 0–4) passed; GTEx validation threshold (r > 0.85) met

### Configuration
- [ ] SQS visibility timeout = **43200 seconds (12 hours)** — NOT 90 minutes
- [ ] SQS DLQ configured with `maxReceiveCount = 3`
- [ ] DynamoDB GSI on `(tissue, status)` present and tested
- [ ] EBS volume size = **700 GB** — NOT 550 GB
- [ ] STAR uses `--outSAMtype None` — **BAM output is disabled**
- [ ] STAR uses `--quantMode GeneCounts` — NOT `--soloType CB_UMI_Simple`
- [ ] IAM worker role verified: S3 read/write (scoped to atlas buckets), SQS, DynamoDB, CloudWatch
- [ ] All workers and NFS server in **same AZ (us-east-1a)**

### Monitoring
- [ ] CloudWatch dashboard created and validated during canary run
- [ ] SNS alarm topics subscribed (email + Slack)
- [ ] AWS Budget alert configured: $200, $400, $600
- [ ] Spot price cap reviewed ($0.40/h; adjust if market price elevated)

### Data
- [ ] Queue populated: 20 tissues × ≤400 SRA IDs = ~7,250–8,000 messages
- [ ] DynamoDB pre-populated with all SRA IDs in `queued` status
- [ ] Duplicate SRA IDs across tissues resolved (same SRA ID processed only once)

---

## 17. Post-Run Teardown

After pipeline completes and outputs are verified:

```bash
# Verify all expected outputs exist
aws s3 ls s3://atlas-results/normalized/ --recursive | wc -l  # Should be 20
aws s3 ls s3://atlas-results/counts/ --recursive | wc -l       # Should be ~5,000–7,250

# Check DynamoDB final state
python3 scripts/export-summary.py \
    --table atlas-pipeline-state \
    --output s3://atlas-logs/pipeline_summary.tsv

# Tear down compute infrastructure (stops EBS and EC2 costs)
terraform destroy -target module.workers
terraform destroy -target module.nfs_server
terraform destroy -target module.normalization

# Keep S3 buckets, DynamoDB (for reference; minimal ongoing cost)
```

**Ongoing costs after teardown**:
- S3 storage: ~$0.69/month (reference + index) + ~$0.25/month (results + logs)
- DynamoDB: ~$0.25/month (table storage, ~7,250 items)
- **Total ongoing: ~$1.20/month** (negligible for archival purposes)

**Archive strategy**: After 1 year, move `atlas-results/` to S3 Glacier Instant Retrieval (~$0.004/GB/month vs. $0.023/GB/month standard). Cost reduction: ~90% on storage.

---

## 18. Output Artifacts and Provenance

### 18.1 Final Outputs in S3

```
s3://atlas-results/
├── counts/{tissue}/{sra_id}_counts.tab      # ~5,000–7,250 STAR GeneCounts files
└── normalized/{tissue}/
    ├── normalized_counts.tsv                # DESeq2 size-factor-normalized matrix
    └── normalization_metadata.json          # Machine-readable provenance

s3://atlas-logs/
├── {sra_id}/
│   ├── Log.final.out                        # STAR alignment metrics (every sample)
│   └── pipeline.log                         # Full per-sample pipeline log
└── pipeline_summary.tsv                     # Aggregated per-sample provenance table
```

### 18.2 Normalized Matrix Format

- **Rows**: Ensembl gene IDs (e.g., `ENSG00000139618`) — all genes with non-zero counts in at least one sample
- **Columns**: SRA accession IDs (e.g., `SRR13696760`)
- **Values**: DESeq2 size-factor-normalized counts (floating-point)
- **Scale**: ~60,000 genes × 100–200 samples per tissue

### 18.3 `pipeline_summary.tsv` Columns

```
sra_id | tissue | status | mapping_rate | mapped_reads | star_runtime_sec |
file_size_bytes | instance_id | start_time | end_time | retry_count | error_message
```

### 18.4 `normalization_metadata.json` Schema

The machine-readable provenance file (see example in §7.3) includes:
- Tissue name and sample count
- Software versions (STAR, R, DESeq2, Bioconductor)
- Reference genome and GTF versions
- Quality filtering thresholds applied
- SRA selection criteria
- Scientific caveat regarding batch effects

---

## 19. Key Design Decisions Summary

| Decision | Choice | Rationale and Trade-offs |
|---|---|---|
| Orchestration | SQS + EC2 AutoScaling | Validated by benchmarks. Lower latency (<1s) vs. AWS Batch (30–60s per job). Required for early stopping. AWS Batch used only for DESeq2 normalization (20 jobs). |
| Instance type | r7a.2xlarge Spot | Fastest (5.48h/50 files) and cheapest ($3.33) in benchmarks. 8 physical AMD EPYC cores = optimal STAR thread count. |
| Spot diversity | r7a.2xlarge + r6a.2xlarge + r7i.2xlarge in us-east-1a | Covers 3 capacity pools; stays in single AZ for NFS locality. [Source: variant-2] |
| SQS visibility timeout | 12h + 30-min heartbeat renewal | 90-min timeout (inadequate) causes duplicate processing of 30 GB files. 12h covers all file sizes. [Source: variant-4] |
| EBS per worker | 700 GB GP3 at 500 MiB/s | 550 GB has no margin for worst-case 30 GB SRA files (510 GB FASTQ at 17× expansion). 700 GB provides 25% safety margin. [Source: variant-4] |
| BAM output | `--outSAMtype None` | Eliminates accidental $2,500/month BAM storage. DESeq2 needs only `ReadsPerGene.out.tab`. [Source: variant-4] |
| Index | Ensembl GRCh38 Release 111 (29.5 GB) | 12× faster STAR vs. Release 108 (85 GB) at <1% mapping rate cost. Dominant single optimization. |
| GTF in index | `--sjdbGTFfile` required | SLURM reference script omits this. Without it, `--quantMode GeneCounts` produces incorrect counts. Silent failure. [Source: variant-4] |
| STAR mode | `--quantMode GeneCounts` | SLURM reference uses STARsolo (`--soloType CB_UMI_Simple`) — single-cell mode, incompatible with bulk normalization. [Source: variant-4] |
| STAR threads | `--runThreadN 8` | Matches physical AMD EPYC core count. No SMT overhead on r7a. |
| Shared memory | `--genomeLoad LoadAndKeep` (optional) | Reuses index across samples on same worker; saves ~5–10 min/sample after first; adds cleanup complexity. [Source: variant-3] |
| Index distribution | NFS c6in.xlarge (On-Demand) | Validated in benchmarks. On-Demand prevents cascading SPOF. EBS FSR snapshot is a valid alternative. |
| Single AZ | us-east-1a enforced in Terraform | Cross-AZ NFS transfer costs $2,138 (>total compute cost) — hidden cost bomb. [Source: variant-4] |
| NFS server | On-Demand (not Spot) | Spot NFS server failure cascades to all 50 workers simultaneously. $7/day premium is justified. |
| SRA download | S3-direct via `user-settings.mkfg` | 5–10× faster than NCBI HTTPS (throttled). Not in any SLURM script. [Source: variant-4] |
| Normalization | DESeq2 size factors per-tissue | Standard for bulk RNA-seq depth correction. Does NOT correct cross-lab batch effects — documented in provenance. |
| Scientific validation | GTEx cross-correlation gate (r > 0.85) | Required before full production run. Catches pipeline misconfiguration that produces invalid output. [Source: variant-4] |
| Batch effects | Documented; not corrected | Inherent limitation of public SRA data. Provenance metadata enables downstream ComBat-seq correction by atlas users. [Source: variant-4] |
| DESeq2 script | Written from scratch | SLURM reference uses Salmon input format (incompatible) and contains syntax errors. [Source: variant-4] |
| Reproducibility | Pinned AMI (version in Terraform) + pinned software versions | Packer/Image Builder for AMI; pin STAR=2.7.10b, Bioconductor=3.18 for reproducibility. |
| Infrastructure | Terraform (single-region, single-AZ) | Reproducible deployment and full teardown after run stops EBS/EC2 costs. |

---

## Appendix A: Unique Insights from Individual Source Plans

| Insight | Source | Incorporated |
|---|---|---|
| `SPOT_CAPACITY_OPTIMIZED` + multi-family instance list (r7a + r6a + r7i) | variant-2 | Yes — §5.1 |
| EBS Fast Snapshot Restore as NFS alternative | variant-2 | Yes — §5.3 trade-off table |
| DESeq2 quality report Lambda after full run | variant-2 | Yes — §13.2 dashboard |
| STAR shared memory `--genomeLoad LoadAndKeep` reuses index across samples | variant-3 | Yes — §5.4 optional optimization |
| SRA Toolkit S3-direct download config (`user-settings.mkfg`) | variant-4 | Yes — §6.3 |
| EC2 Spot vCPU quota increase required before run | variant-4 | Yes — §5.1 |
| SQS visibility timeout 12h (not 90 min) with heartbeat | variant-4 | Yes — §6.4 |
| EBS 700 GB (not 550 GB) for worst-case file sizes | variant-4 | Yes — §5.1 |
| `--outSAMtype None` to eliminate BAM costs | variant-4 | Yes — §7.2 |
| Cross-AZ NFS cost = $2,138 (hidden cost bomb) | variant-4 | Yes — §4.4, §14.1 |
| Separate `atlas-normalization-state` DynamoDB table (prevents double-trigger) | variant-4 | Yes — §11.3 |
| GTEx cross-correlation scientific validation gate | variant-4 | Yes — §15 Phase 2 |
| Batch effect scientific caveat in provenance metadata | variant-4 | Yes — §7.3, §19 |
| AWS Batch + Step Functions orchestration | variant-2 | No — validated inferior for this workload (4–8× more expensive, higher latency) |
| Compressed FASTQ (pigz) before STAR alignment | variant-3 | No — adds complexity; benchmark results do not use compression; mixed benefit |
| `--twopassMode Basic` STAR flag | variant-2 | No — increases runtime significantly; not used in validated benchmarks |
| SQS FIFO queue | variant-3 | No — ordering not required; standard queue has higher throughput at lower cost |
