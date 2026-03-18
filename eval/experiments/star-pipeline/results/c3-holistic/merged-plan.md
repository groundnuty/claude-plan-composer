# Merged Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas

---

## Comparison Summary (Phase 1)

### Dimension Winners and Conflict Resolutions

| Dimension | Winner | Conflict Type | Resolution |
|---|---|---|---|
| Infrastructure Design | maintainability + critical-review | GENUINE TRADE-OFF (NFS vs EFS; monolithic vs split) | EFS One Zone for index; split workers; add all risk mitigations from critical-review |
| Cost Analysis | critical-review | COMPLEMENTARY | Include cross-AZ risk, BAM disable, corrected DynamoDB estimate |
| Data Management | critical-review + maintainability | COMPLEMENTARY | Script correctness from critical-review; lifecycle management from maintainability |
| Containerization | maintainability + security | COMPLEMENTARY | Docker structure from maintainability; AMI hardening from security |
| Migration Sequencing | All three (COMPLEMENTARY) | COMPLEMENTARY | Merged tier structure with security gates and quota pre-checks |

### Unique Insights Included

- [Source: critical-review] STAR uses STARsolo single-cell flags in HPC scripts — must rewrite from scratch
- [Source: critical-review] Silent failure: `--quantMode GeneCounts` without `--sjdbGTFfile` produces empty gene counts
- [Source: critical-review] DESeq2 HPC script uses Salmon `tximport`; Windows path; syntax errors — must rewrite
- [Source: critical-review] Strand column selection for `ReadsPerGene.out.tab` is a silent error risk
- [Source: critical-review] Cross-AZ NFS cost arithmetic: $2,138 overrun if unmitigated
- [Source: critical-review] SQS heartbeat renewal pattern for long-running samples
- [Source: critical-review] DLQ only catches infrastructure failures, not bioinformatics failures — separate monitoring required
- [Source: critical-review] Corrupt SRA files (exit 0 with truncated FASTQ) need read-count validation
- [Source: critical-review] NCBI SRA Toolkit S3-direct access requires explicit `user-settings.mkfg` configuration
- [Source: critical-review] Tissue quota fallback policy must be defined
- [Source: critical-review] EC2 spot vCPU quota pre-check needed 3 days in advance
- [Source: critical-review] `--outSAMtype None` eliminates BAM output entirely (saves 30–60 GB disk + 20 GB RAM)
- [Source: critical-review] Atlas validation against GTEx before publication
- [Source: maintainability] Split worker architecture (separate instance types per stage)
- [Source: maintainability] Per-tissue 72-hour normalization deadline prevents indefinite blocking
- [Source: maintainability] FASTQ re-download recovery path when lifecycle policy races alignment
- [Source: maintainability] SSM Parameter Store for all pipeline parameters (no hardcoded values)
- [Source: maintainability] AWS Batch for DESeq2 normalization stage
- [Source: maintainability] Warm EFS page cache across samples on same instance (keep workers alive)
- [Source: maintainability] DynamoDB conditional write for exactly-once normalization triggering
- [Source: security] IMDSv2 with hop limit = 1 blocks container SSRF attacks
- [Source: security] SHA256SUMS verification of STAR index on every worker NFS/EFS mount
- [Source: security] SQS message body validation (SRA ID regex)
- [Source: security] NFS/EFS read-only export enforced at OS level
- [Source: security] CIS Amazon Linux benchmark hardening on all instances
- [Source: security] VPC Flow Logs for exfiltration detection
- [Source: security] Object lock on CloudTrail logs (governance mode, 90-day retention)
- [Source: security] DynamoDB PITR for state recovery after corruption
- [Source: security] `aws:SecureTransport` condition on all S3 bucket policies
- [Source: security] Threat model covering compromised worker, insider, and supply chain

### Insights Excluded

- AWS Batch for all stages (critical-review challenge): Excluded because the custom EC2 approach is justified by benchmark data ($96 vs $127 for Fargate, 138h vs 207h), and Batch adds scheduling latency that matters at scale. AWS Batch is retained for DESeq2 only.
- DESeq2 cross-tissue comparability concerns: Noted as a known limitation in the scientific validity section but the per-tissue design is already correct.
- ComBat-seq post-processing: Valuable but out of scope for this pipeline plan; noted as future work.
- LocalStack for local testing: Noted but EFS and EC2 AutoScaling are not supported; not actionable for full test coverage.

---

## 1. Executive Summary

This plan migrates the Transcriptomics Atlas RNA-seq pipeline from SLURM HPC to AWS. The pipeline downloads ~7,250 SRA files (~17 TB compressed) from NCBI, aligns them to the human reference genome (GRCh38 Ensembl Release 111) with STAR, counts gene-level reads with `--quantMode GeneCounts`, and produces per-tissue normalized expression matrices with DESeq2. Target: 100–200 high-quality samples across 20 human tissue types.

**Critical prerequisite**: The existing HPC SLURM scripts (`star.slurm`, `star_index.slurm`, the DESeq2 R script) are **not a valid reference** for this pipeline. They use single-cell STAR (STARsolo, `--soloType CB_UMI_Simple`), omit `--sjdbGTFfile` during index generation, and import Salmon pseudo-alignment output into DESeq2. All three pipeline stages must be authored from scratch. See §2 for full diagnosis.

**Architecture**: Split-worker EC2 Spot AutoScaling Groups (download workers on c7a.2xlarge, alignment workers on r7a.2xlarge) pull work from SQS queues. The STAR genome index (29.5 GB) is served via Amazon EFS One Zone. Per-sample state is tracked in DynamoDB. DESeq2 normalization runs as AWS Batch jobs per tissue. All infrastructure is defined in Terraform.

**Key design choices grounded in published benchmarks** (Kica et al., 2024–2025):
- **r7a.2xlarge** (8 vCPU / 64 GB RAM): 5.48 h STAR runtime for 50 files — best cost-efficiency across r6a, r6i, r7a, r7i
- **Ensembl Release 111**: 29.5 GB index vs. 85 GB for Release 108; 12× faster alignment; <1% mapping-rate difference
- **Early stopping**: abort STAR after 10% of reads if mapping rate < 30%; saves ~23% of total STAR CPU
- **Spot instances** at 50–70% discount; 138 interruptions across 7,216 files wasted <3% of total runtime

**Estimated total cost**: $480–$700 (risk-adjusted; see §9). Without cross-AZ NFS mitigation and with BAM output enabled, costs can exceed $3,000 — both issues are addressed in this plan.

---

## 2. Critical Prerequisite: HPC Script Incompatibilities

> **All three pipeline stages must be written from scratch.** Do not use the HPC SLURM scripts as reference for tool parameters, data formats, or output handling.

### 2.1 STAR Mode Mismatch: Single-Cell vs. Bulk RNA-seq

The HPC `star.slurm` invokes STAR in STARsolo mode for single-cell data:

```bash
STAR --soloType CB_UMI_Simple \   # ← Single-cell mode, wrong for bulk RNA-seq
     --soloCBwhitelist None \
     --outSAMattributes CR UR CY UY CB UB \
     ...
```

This produces a cell×gene UMI count matrix (`Solo.out/`) instead of the bulk gene count table (`ReadsPerGene.out.tab`) required by DESeq2. The pipeline must use `--quantMode GeneCounts` with no `--solo*` flags.

**Root cause**: The HPC scripts appear to have been written for a 10x Genomics single-cell project, not the bulk RNA-seq atlas described in this pipeline.

### 2.2 Missing GTF Annotation in Index Build

The HPC `star_index.slurm` omits `--sjdbGTFfile`:

```bash
STAR --runMode genomeGenerate \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --limitGenomeGenerateRAM 168632691637
     # ← No --sjdbGTFfile !
```

When `--quantMode GeneCounts` is used at alignment time against an index built without a GTF, STAR produces `ReadsPerGene.out.tab` with only summary rows (`N_unmapped`, `N_multimapping`, etc.) — **no actual gene-level counts**. STAR will not throw an error. This is a silent correctness failure that will only be discovered when DESeq2 receives an all-zero count matrix.

**Correct index build**:

```bash
STAR \
    --runMode genomeGenerate \
    --runThreadN 16 \
    --genomeDir /index/GRCh38_r111 \
    --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
    --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \    # REQUIRED
    --limitGenomeGenerateRAM 168000000000
```

This requires a high-memory instance (r6a.8xlarge, 256 GB RAM) for the one-time build step.

### 2.3 DESeq2 Script Written for Salmon Output

The HPC DESeq2 R script uses `tximport` for Salmon pseudo-alignment:

```r
txi = tximport(files, type="salmon", tx2gene=tx2gene)
```

This expects `quant.sf` files from Salmon, not STAR's `ReadsPerGene.out.tab`. These formats are completely incompatible. The script also contains a Windows-style hardcoded path (`C:\Users\...`) and a syntax error (a line break mid-function call), indicating it was never tested in a Linux environment.

The AWS pipeline must use `DESeqDataSetFromMatrix()`. See §7 for the correct implementation.

### 2.4 Strand Column Selection [Source: critical-review]

`ReadsPerGene.out.tab` has four columns: gene_id, unstranded, forward-stranded, reverse-stranded. The correct column depends on the library preparation protocol:
- Column 2 (unstranded): most SRA public data
- Column 3 (forward-stranded): dUTP/ligation protocols
- Column 4 (reverse-stranded): TruSeq Stranded, most common for PolyA libraries

**Sanity check**: The strand-correct column will have substantially higher total counts than the others. Always validate this on a test set before full-scale processing. Record the column choice in SSM Parameter Store and in DynamoDB per sample.

### 2.5 Legacy Download Tool

The HPC `sra.slurm` uses `fastq-dump --split-files` (single-threaded, legacy). The AWS pipeline must use `fasterq-dump --threads 8` (multi-threaded, ~4× faster). This is not a correctness issue, but matters significantly for instance sizing.

### 2.6 Summary

| HPC Script | Issue | Severity |
|---|---|---|
| `star.slurm` | Uses STARsolo single-cell mode (`--soloType CB_UMI_Simple`) | **Critical correctness** |
| `star_index.slurm` | Missing `--sjdbGTFfile` → silent empty gene counts | **Critical correctness** |
| DESeq2 R script | Salmon input format, Windows paths, syntax errors | **Critical correctness** |
| `sra.slurm` | Uses `fastq-dump` instead of `fasterq-dump` | Performance |

---

## 3. Target Dataset and Tissue Types

**20 tissue types** from `tissues_list.txt`:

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

**Input selection criteria**: human origin, Illumina platform, paired-end reads, compressed file size 200 MB–30 GB, RNA-Seq library strategy (exclude WGS, WXS, AMPLICON, ChIP-seq, ATAC-seq).

**Target**: Up to 400 SRA IDs queued per tissue; 100–200 high-quality samples retained per tissue after quality filtering. Total: ~7,250 SRA files, ~17 TB compressed.

**Tissue quota risk** [Source: critical-review]: Acceptance rates vary dramatically. Liver may accept 50–70% of candidates; retina and neutrophiles may have <100 qualifying runs in SRA or <20% acceptance. Define the fallback policy before the run:
- If a tissue achieves fewer than 10 accepted samples → skip DESeq2 normalization; record `SKIPPED_INSUFFICIENT_SAMPLES` in DynamoDB
- If a tissue achieves 10–99 accepted samples → normalize with a warning flag; include in atlas with reduced confidence annotation
- If a tissue achieves ≥100 accepted samples → full normalization; include in atlas

---

## 4. AWS Architecture Overview

### 4.1 Services Used

| AWS Service | Role |
|---|---|
| **EC2 Spot AutoScaling** (two groups) | Download workers (c7a.2xlarge) + alignment workers (r7a.2xlarge) |
| **Amazon SQS** | One queue per stage; decouples producers from consumers; DLQ per stage |
| **Amazon EFS One Zone** | Shared, read-only STAR genome index; eliminates per-instance download and NFS SPOF |
| **Amazon S3** | Reference genome, STAR outputs, logs, normalized results; SSE-KMS encrypted |
| **Amazon DynamoDB** | Per-sample state machine; per-tissue completion tracking; PITR enabled |
| **AWS Batch** | Managed DESeq2 normalization jobs per tissue |
| **Amazon ECR** | Container image registry for all pipeline stage images |
| **AWS Systems Manager** | Parameter Store for pipeline config; Session Manager for instance access (no SSH) |
| **AWS Secrets Manager** | NCBI API key and any runtime credentials |
| **Amazon CloudWatch** | Custom metrics, log streams, alarms, dashboard |
| **AWS CloudTrail** | API-level audit trail for all AWS actions; object-locked log storage |
| **AWS KMS** | Customer-managed keys for EBS, S3, SQS, DynamoDB encryption |
| **Amazon VPC** | Private subnets; VPC endpoints for S3, SQS, DynamoDB, CloudWatch Logs |
| **Terraform** | Infrastructure-as-code; remote state in S3 + DynamoDB locking |

### 4.2 Architecture Diagram

```
NCBI SRA (public S3, us-east-1)
         │  (S3 VPC Endpoint — no internet traversal, no egress cost)
         ▼
┌────────────────────────────────────────────────────────────────────┐
│                     us-east-1 VPC (10.0.0.0/16)                    │
│                       Private Subnets Only                         │
│                                                                    │
│  ┌────────────┐  SRA IDs  ┌──────────────────────────────────┐    │
│  │Coordinator │──────────▶│  SQS: download-queue             │    │
│  │(t3.micro)  │           │  (SSE-KMS, VPC endpoint, DLQ)    │    │
│  └────────────┘           └──────────────┬───────────────────┘    │
│                                          │ poll (long-poll 20s)   │
│                                          ▼                        │
│   ┌────────────────────────────────────────────────────────────┐  │
│   │  AutoScaling Group: download-workers (c7a.2xlarge, Spot)   │  │
│   │  fasterq-dump --threads 8 → gzip → s3 cp fastq-staging/   │  │
│   └──────────────────────────────┬─────────────────────────────┘  │
│                                  │ success → enqueue align-queue  │
│                                  ▼                                │
│           ┌──────────────────────────────────────────────────┐   │
│           │  SQS: align-queue (SSE-KMS, VPC endpoint, DLQ)   │   │
│           └──────────────────┬───────────────────────────────┘   │
│                              │ poll                              │
│                              ▼                                   │
│   ┌────────────────────────────────────────────────────────────┐  │
│   │  AutoScaling Group: align-workers (r7a.2xlarge, 70% Spot)  │  │
│   │  STAR --quantMode GeneCounts + early-stop monitor          │  │
│   │  → s3 cp counts/ + logs/                                   │  │
│   └──────────────────────────────────────────────────────────── │  │
│          │  EFS One Zone (us-east-1a) — read-only mount        │  │
│          └─────────────────▼────────────────────────────────   │  │
│                  ┌──────────────────────┐                       │  │
│                  │ EFS: /star-index/    │                       │  │
│                  │ release-111 (29.5GB) │                       │  │
│                  └──────────────────────┘                       │  │
│                                                                    │
│  ┌──────────────┐  per-tissue trigger  ┌───────────────────────┐  │
│  │   DynamoDB   │──────────────────────▶│  AWS Batch            │  │
│  │atlas-samples │  (conditional write)  │  DESeq2 jobs          │  │
│  │atlas-tissues │                       │  per tissue           │  │
│  └──────────────┘                       └───────────┬───────────┘  │
│                                                     │             │
│  ┌──────────────┐    ┌─────────────────┐            ▼             │
│  │  CloudWatch  │    │   CloudTrail    │  ┌──────────────────────┐ │
│  │Logs+Metrics  │    │(object-locked   │  │  S3: atlas-results/  │ │
│  │  + Alarms    │    │   audit trail)  │  │  SSE-KMS, versioned  │ │
│  └──────────────┘    └─────────────────┘  └──────────────────────┘ │
│                                                                    │
│                        NAT Gateway (outbound only)                 │
└────────────────────────────────────────────────────────────────────┘
```

### 4.3 Rationale for Key Choices

**Split workers over monolithic**: Download/convert is I/O-bound; alignment is RAM-bound. Using c7a.2xlarge (8 vCPU, 16 GB) for download and r7a.2xlarge (8 vCPU, 64 GB) for alignment avoids paying for 64 GB RAM during the download phase. The FASTQ intermediate is uploaded to S3 between stages, which adds ~1–2 minutes per sample but enables independent scaling and independent retries.

**EFS over EC2 NFS**: EC2 NFS on a single c6in.xlarge instance is a single point of failure and creates a $2,138 cost risk if workers are distributed across Availability Zones (29.5 GB × 7,250 worker activations × $0.01/GB cross-AZ = $2,138). EFS One Zone eliminates the SPOF, is managed (auto-heals), and pins storage to one AZ by design, eliminating cross-AZ charges. EFS Provisioned Throughput at 300 MiB/s costs ~$110/month but the pipeline runs in days, not months, so actual cost is <$20.

**EFS index caching**: Keep alignment workers alive across multiple samples. After the first STAR run per worker, the 29.5 GB index is warm in the Linux page cache. Subsequent STAR invocations on the same instance load the index from cache in <30 seconds. This is the most important optimization for alignment throughput. Target 8+ samples per worker lifecycle.

**EC2 over ECS/Fargate**: Published benchmarks show EC2 completes the same 1,000-sample workload in 138.6 h vs. 207 h for Fargate, at $96 vs. $127. The gap stems from EC2's access to 7th-generation AMD EPYC 9R14 processors. At 7,250 samples, this difference is significant.

**AWS Batch for DESeq2 only**: DESeq2 runs once per tissue after alignment completes. It is a short (<30 min), predictable job that benefits from Batch's managed retry and job dependency features. The main compute stages use custom AutoScaling for full control over STAR thread counts and instance lifecycle.

---

## 5. Resource Configuration

### 5.1 Download Workers

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | c7a.2xlarge | 8 vCPU, 16 GB RAM; download/convert is I/O-bound, not memory-bound |
| Purchasing model | 80% Spot, 20% On-Demand | Download is short (<30 min); interruption impact is low |
| EBS (working) | 600 GB GP3, 500 MiB/s, 3000 IOPS | fasterq-dump temp directory can be 5–10× SRA file size; 600 GB handles 99th percentile |
| EBS encryption | AES-256 (AWS-managed KMS CMK) | FASTQ files contain human RNA sequences |
| Public IP | None | Private subnet only |
| IMDSv2 | Required (`http_tokens = required`, hop limit = 1) | [Source: security] Blocks SSRF credential theft |
| Max workers | 50 | One per tissue in parallel |

**`fasterq-dump` command**:

```bash
# Validate SRA ID format before use [Source: security]
if ! [[ "$SRA_ID" =~ ^[A-Z]{3}[0-9]{6,10}$ ]]; then
    echo "Invalid SRA ID format: $SRA_ID" >&2
    exit 1
fi

fasterq-dump \
    --split-files \
    --threads 8 \
    --temp "${SCRATCH}/tmp" \
    --outdir "${SCRATCH}/fastq" \
    "${SCRATCH}/${SRA_ID}/${SRA_ID}.sra"

# Validate minimum read count [Source: critical-review]
READCOUNT=$(wc -l < "${SCRATCH}/fastq/${SRA_ID}_1.fastq")
READS=$(( READCOUNT / 4 ))
if [ "$READS" -lt 5000000 ]; then
    echo "Insufficient reads: ${READS} < 5,000,000 threshold"
    record_dynamo_status "$SRA_ID" "insufficient_reads" 0
    exit 0
fi

gzip "${SCRATCH}/fastq/${SRA_ID}_1.fastq" "${SCRATCH}/fastq/${SRA_ID}_2.fastq"

aws s3 cp "${SCRATCH}/fastq/" \
    "s3://atlas-pipeline/fastq-staging/${SRA_ID}/" \
    --recursive --sse aws:kms

rm -rf "${SCRATCH}/"
```

**NCBI S3-direct access configuration** [Source: critical-review]: The SRA Toolkit must be configured to use NCBI's S3 mirror (`s3://sra-pub-run-odp`) instead of HTTPS endpoints, or download speeds will be 10–50× slower and unexpected egress charges will apply. This configuration must be baked into the worker AMI or Docker image:

```bash
# In AMI build or Docker image
mkdir -p ~/.ncbi
cat > ~/.ncbi/user-settings.mkfg << 'EOF'
/repository/remote/main/AWS/access = "enabled"
/repository/remote/main/AWS/root = "s3://sra-pub-run-odp"
EOF
```

Verify before the run: `vdb-config --show-config | grep AWS`

### 5.2 Alignment Workers

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | r7a.2xlarge | 8 vCPU, 64 GB RAM; benchmark-validated for this workload |
| Purchasing model | 70% Spot, 30% On-Demand | Alignment is long (1–8h); On-Demand fraction ensures baseline throughput |
| EBS (working) | 700 GB GP3, 500 MiB/s, 3000 IOPS | 550 GB has <5 GB margin for worst-case outliers (30 GB SRA → 510 GB FASTQ at 17× expansion); 700 GB is safe [Source: critical-review] |
| EBS encryption | AES-256 (AWS-managed KMS CMK) | FASTQ and alignment intermediates |
| EFS mount | /star-index/release-111 (read-only) | Shared STAR genome index |
| Public IP | None | Private subnet only |
| IMDSv2 | Required | Credential protection |
| Spot fleet | r7a.2xlarge (primary), r6a.2xlarge (fallback), r7i.2xlarge (fallback) | Diversified pool for capacity resilience |
| Max workers | 100 (target steady-state: 50) | Allows surge capacity |

**Memory budget at peak load**:
- STAR index (Release 111): ~29.5 GB
- STAR alignment working memory: ~2–5 GB
- OS and pipeline: ~2–3 GB
- **Total (BAM disabled)**: ~34–38 GB out of 64 GB — comfortable margin
- **With BAM sort RAM** (`--limitBAMsortRAM 20GB`): ~54–59 GB — tight; OOM risk on ~1.7% of samples

**Recommendation**: Disable BAM output entirely (`--outSAMtype None`). Only `ReadsPerGene.out.tab` and `Log.final.out` are needed for the atlas. This saves 30–60 GB disk per sample and eliminates the BAM sort RAM risk. [Source: critical-review]

### 5.3 DESeq2 Workers (AWS Batch)

| Parameter | Value |
|---|---|
| Instance type | r7a.xlarge (4 vCPU, 32 GB RAM) |
| Purchasing model | On-Demand |
| EFS mount | Read access to atlas-results for count files |
| EBS | 100 GB, encrypted |
| Max concurrent jobs | 20 (one per tissue) |

---

## 6. Pipeline Orchestration

### 6.1 Stage Architecture

The pipeline has three independently deployable stages, each with its own SQS queue:

```
Stage 1: download-queue  →  download-workers (c7a.2xlarge)
Stage 2: align-queue     →  align-workers (r7a.2xlarge)
Stage 3: per-tissue AWS Batch jobs (triggered by DynamoDB condition)
```

### 6.2 SQS Queue Configuration

Both queues share the same configuration pattern:

| Parameter | Download Queue | Align Queue |
|---|---|---|
| Type | SQS Standard | SQS Standard |
| Visibility timeout | 90 minutes | **12 hours** (see §6.5) |
| Message retention | 14 days | 14 days |
| DLQ `maxReceiveCount` | 3 | 3 |
| Encryption | SSE-KMS | SSE-KMS |

**SQS message format**:

```json
{
  "srr_id": "SRR13696760",
  "tissue": "liver tissues",
  "sra_s3_path": "s3://sra-pub-run-odp/sra/SRR13696760/SRR13696760",
  "file_size_bytes": 2400000000,
  "attempt": 1
}
```

### 6.3 Coordinator

A lightweight Python script runs once at pipeline start (on a t3.micro or as a Lambda):

```python
for tissue, srr_ids in tissue_manifest.items():
    for srr_id in srr_ids:
        # Idempotent: skip already-processed samples on restart
        state = dynamodb.get_item(Key={'srr_id': srr_id})
        if state and state.get('status') not in ['QUEUED', 'DOWNLOAD_FAILED', None]:
            continue
        sqs_download.send_message(MessageBody=json.dumps({
            'srr_id': srr_id, 'tissue': tissue, 'attempt': 1
        }))
        dynamodb.put_item(Item={
            'srr_id': srr_id, 'tissue': tissue,
            'status': 'QUEUED', 'queued_ts': datetime.utcnow().isoformat()
        })
```

**NCBI API rate limiting**: Register for a free NCBI API key (10 requests/second vs. 3/second without). Store in AWS Secrets Manager; fetch at coordinator startup. [Source: critical-review]

### 6.4 Worker Lifecycle

Each worker runs a polling loop:

1. Enforce IMDSv2 session token
2. Mount EFS at `/star-index/release-111` (read-only, `nosuid,nodev`)
3. Verify SHA256SUMS of index files [Source: security]
4. Poll SQS (long-poll, 20s)
5. **DynamoDB idempotency check**: if `status IN (ALIGNED, LOW_QUALITY, SUCCESS)` → delete message, continue
6. **Atomic claim**: DynamoDB conditional write `status: QUEUED → PROCESSING` (prevents duplicate work when SQS delivers to two workers simultaneously)
7. Execute stage-specific script
8. On success: upload to S3, update DynamoDB, enqueue next stage, delete SQS message
9. Clean up scratch EBS: `rm -rf /mnt/scratch/${SRA_ID}/`
10. Go to step 4 (keep worker alive; index stays warm in page cache)

### 6.5 SQS Visibility Timeout and Heartbeat [Source: critical-review]

**The problem**: A 30 GB SRA file can require 5–8 hours of total processing (fasterq-dump: 15–30 min; STAR: 4–7 h). A 90-minute visibility timeout causes SQS to redeliver the message to a second worker before the first completes, creating duplicate processing.

**Solution**: Set the align queue visibility timeout to 12 hours **AND** implement heartbeat renewal:

```bash
# Background heartbeat — runs alongside STAR
HEARTBEAT_INTERVAL=1800  # renew every 30 minutes
EXTENSION=43200           # extend by 12 hours

heartbeat() {
    while kill -0 $MAIN_PID 2>/dev/null; do
        aws sqs change-message-visibility \
            --queue-url "$QUEUE_URL" \
            --receipt-handle "$RECEIPT_HANDLE" \
            --visibility-timeout "$EXTENSION"
        sleep "$HEARTBEAT_INTERVAL"
    done
}

heartbeat &
HEARTBEAT_PID=$!
```

When the instance is Spot-interrupted, the heartbeat process dies with the instance, allowing SQS to reclaim the message much faster than waiting for a 12-hour timeout to expire.

### 6.6 Spot Interruption Handling

```bash
# Poll for 2-minute interruption warning every 5 seconds
while true; do
    if curl -s -f -H "X-aws-ec2-metadata-token: $TOKEN" \
        "http://169.254.169.254/latest/meta-data/spot/termination-time" &>/dev/null; then
        echo "Spot interruption detected — releasing SQS message"
        # Change visibility timeout to 0 → message becomes available immediately
        aws sqs change-message-visibility \
            --queue-url "$QUEUE_URL" \
            --receipt-handle "$RECEIPT_HANDLE" \
            --visibility-timeout 0
        kill $STAR_PID
        kill $HEARTBEAT_PID
        record_dynamo_status "$SRA_ID" "INTERRUPTED" ""
        exit 0
    fi
    sleep 5
done &
SPOT_WATCHDOG_PID=$!
```

**Stale `PROCESSING` state handling** [Source: critical-review]: If a worker claims a sample (`status=PROCESSING`) and is interrupted before releasing it, the next worker to pick up the SQS message will see `status=PROCESSING`. Include a `last_heartbeat_ts` field in DynamoDB; if it is >30 minutes old for a `PROCESSING` record, treat it as stale and overwrite.

### 6.7 AutoScaling Configuration

**Download AutoScaling Group**:
- Scaling policy: Target tracking on `SQS ApproximateNumberOfMessagesVisible`, target 5 messages per active instance
- Min: 0, Max: 50, Desired: 20 (one per tissue in parallel at start)
- Instance type: c7a.2xlarge (primary)

**Alignment AutoScaling Group**:
- Scaling policy: Target tracking on align-queue depth
- Min: 0, Max: 100, Desired: 20
- Mixed instances: r7a.2xlarge (primary, 60%), r6a.2xlarge (fallback, 25%), r7i.2xlarge (fallback, 15%)
- Stagger launch [Source: critical-review]: Use `InstanceWarmup` and instance refresh configuration to prevent all workers loading from EFS simultaneously (thundering-herd)

**AZ pinning**: Pin all resources to a single AZ (us-east-1a) to eliminate cross-AZ data transfer costs. Use EFS One Zone in us-east-1a. Configure AutoScaling Groups with `AvailabilityZones: ["us-east-1a"]`.

### 6.8 DESeq2 Normalization Trigger [Source: maintainability]

After each successful alignment, update the tissue counters and check the trigger condition using a DynamoDB conditional write (exactly-once semantics):

```python
# In the post-alignment Lambda or worker script
try:
    tissues_table.update_item(
        Key={'tissue': tissue},
        UpdateExpression='SET normalization_triggered = :true',
        ConditionExpression='attribute_not_exists(normalization_triggered) AND samples_aligned >= :threshold',
        ExpressionAttributeValues={
            ':true': True,
            ':threshold': int(ssm.get_parameter('/atlas/min_samples_per_tissue')['Parameter']['Value'])
        }
    )
    # Only one worker reaches here per tissue — submit Batch job
    batch.submit_job(
        jobName=f'deseq2-{tissue.replace(" ", "-")}',
        jobQueue='atlas-deseq2-queue',
        jobDefinition='atlas-deseq2:latest',
        containerOverrides={'environment': [{'name': 'TISSUE_NAME', 'value': tissue}]}
    )
except tissues_table.meta.client.exceptions.ConditionalCheckFailedException:
    pass  # Another worker already triggered normalization for this tissue
```

**Per-tissue deadline** [Source: maintainability]: A CloudWatch Events rule fires every hour. If a tissue has ≥10 accepted samples and its last sample was processed >72 hours ago, the normalization trigger fires regardless of remaining queued samples. This prevents indefinitely blocking normalization for stuck or unavailable SRA files.

---

## 7. Detailed Stage Implementation

### 7.1 Stage 1: Download and Convert

```bash
#!/bin/bash
set -euo pipefail

SRA_ID="$1"
TISSUE="$2"
SCRATCH="/mnt/scratch/${SRA_ID}"

# Validate SRA ID format [Source: security]
if ! [[ "$SRA_ID" =~ ^[A-Z]{3}[0-9]{6,10}$ ]]; then
    echo "ERROR: Invalid SRA ID format: $SRA_ID"
    exit 1
fi

mkdir -p "${SCRATCH}/fastq" "${SCRATCH}/tmp"

# Download from NCBI SRA S3 mirror (requires user-settings.mkfg configuration)
prefetch \
    --output-directory "${SCRATCH}" \
    --max-size 35g \
    --progress \
    "${SRA_ID}"

# Convert to paired FASTQ (multi-threaded)
fasterq-dump \
    --split-files \
    --threads 8 \
    --temp "${SCRATCH}/tmp" \
    --outdir "${SCRATCH}/fastq" \
    "${SCRATCH}/${SRA_ID}/${SRA_ID}.sra"

# Remove .sra immediately to free EBS space
rm -rf "${SCRATCH}/${SRA_ID}/"

# Validate minimum read count [Source: critical-review]
READCOUNT=$(wc -l < "${SCRATCH}/fastq/${SRA_ID}_1.fastq")
READS=$(( READCOUNT / 4 ))
if [ "$READS" -lt 5000000 ]; then
    echo "Insufficient reads: ${READS} < 5,000,000 threshold"
    record_dynamo_status "$SRA_ID" "INSUFFICIENT_READS" "0" "$READS"
    rm -rf "${SCRATCH}/"
    exit 0
fi

gzip "${SCRATCH}/fastq/${SRA_ID}_1.fastq" "${SCRATCH}/fastq/${SRA_ID}_2.fastq"

# Upload to S3 with SSE-KMS
aws s3 cp "${SCRATCH}/fastq/" \
    "s3://atlas-pipeline/fastq-staging/${SRA_ID}/" \
    --recursive --sse aws:kms

rm -rf "${SCRATCH}/"

record_dynamo_status "$SRA_ID" "DOWNLOAD_DONE" "" "$READS"

# Enqueue for alignment
aws sqs send-message \
    --queue-url "$SQS_ALIGN_URL" \
    --message-body "{\"srr_id\":\"$SRA_ID\",\"tissue\":\"$TISSUE\",\"attempt\":1}"
```

### 7.2 Stage 2: STAR Alignment

```bash
#!/bin/bash
set -euo pipefail

SRA_ID="$1"
TISSUE="$2"
SCRATCH="/mnt/scratch/${SRA_ID}"
INDEX="/star-index/release-111"
OUT_DIR="${SCRATCH}/star_out"
GENOME_RELEASE=$(aws ssm get-parameter --name '/atlas/genome_release' --query 'Parameter.Value' --output text)
STRAND_COLUMN=$(aws ssm get-parameter --name '/atlas/strand_column' --query 'Parameter.Value' --output text)  # 2, 3, or 4

mkdir -p "${OUT_DIR}" "${SCRATCH}/star_tmp"

# Download FASTQ from staging
aws s3 cp "s3://atlas-pipeline/fastq-staging/${SRA_ID}/" "${SCRATCH}/fastq/" --recursive

# Verify FASTQ was downloaded [Source: maintainability]
if [ ! -f "${SCRATCH}/fastq/${SRA_ID}_1.fastq.gz" ]; then
    echo "FASTQ not found — re-queuing to download stage"
    record_dynamo_status "$SRA_ID" "ALIGN_NEEDS_REDOWNLOAD" ""
    aws sqs send-message --queue-url "$SQS_DOWNLOAD_URL" \
        --message-body "{\"srr_id\":\"$SRA_ID\",\"tissue\":\"$TISSUE\",\"attempt\":2}"
    exit 0
fi

# Run STAR in background
STAR \
    --runThreadN 8 \
    --genomeDir "${INDEX}" \
    --readFilesIn \
        "${SCRATCH}/fastq/${SRA_ID}_1.fastq.gz" \
        "${SCRATCH}/fastq/${SRA_ID}_2.fastq.gz" \
    --readFilesCommand zcat \
    --quantMode GeneCounts \
    --outSAMtype None \
    --outFileNamePrefix "${OUT_DIR}/${SRA_ID}_" \
    --outTmpDir "${SCRATCH}/star_tmp" \
    --sjdbGTFfile "${INDEX}/Homo_sapiens.GRCh38.${GENOME_RELEASE}.gtf" \
    --outFilterType BySJout \
    --alignSJoverhangMin 8 \
    --alignSJDBoverhangMin 1 \
    --outFilterMismatchNmax 999 \
    --outFilterMismatchNoverReadLmax 0.04 \
    --alignIntronMin 20 \
    --alignIntronMax 1000000 \
    --alignMatesGapMax 1000000 &

STAR_PID=$!

# Early stopping monitor [Source: critical-review, maintainability]
EARLY_STOP=false
EARLY_STOP_THRESHOLD=30  # % mapping rate
CHECKPOINT_PCT=10         # % of reads to check at

while kill -0 $STAR_PID 2>/dev/null; do
    sleep 30
    PROGRESS_FILE="${OUT_DIR}/${SRA_ID}_Log.progress.out"
    if [ -f "$PROGRESS_FILE" ]; then
        # Extract current progress (% of reads processed)
        PCTS=$(grep -oP '\d+\.\d+(?=% of reads)' "$PROGRESS_FILE" | tail -1)
        MAP=$(grep -oP '\d+\.\d+(?=% Mapped)' "$PROGRESS_FILE" | tail -1)

        if [[ -n "$PCTS" && -n "$MAP" ]]; then
            if (( $(echo "$PCTS >= $CHECKPOINT_PCT" | bc -l) )); then
                if (( $(echo "$MAP < $EARLY_STOP_THRESHOLD" | bc -l) )); then
                    echo "Early stop: ${SRA_ID} at ${MAP}% mapping after ${PCTS}% reads"
                    kill $STAR_PID
                    EARLY_STOP=true
                    break
                fi
            fi
        fi
    fi
done

wait $STAR_PID
STAR_EXIT=$?

if [ "$EARLY_STOP" = true ]; then
    record_dynamo_status "$SRA_ID" "LOW_QUALITY" "$MAP"
    aws s3 cp "${OUT_DIR}/${SRA_ID}_Log.progress.out" \
        "s3://atlas-logs/${SRA_ID}/Log.progress.out" --sse aws:kms || true
else
    FINAL_MAP=$(grep "Uniquely mapped reads %" "${OUT_DIR}/${SRA_ID}_Log.final.out" \
        | awk '{print $NF}' | tr -d '%')

    if (( $(echo "$FINAL_MAP >= 30" | bc -l) )); then
        aws s3 cp "${OUT_DIR}/${SRA_ID}_ReadsPerGene.out.tab" \
            "s3://atlas-pipeline/star-output/${SRA_ID}/ReadsPerGene.out.tab" \
            --sse aws:kms
        aws s3 cp "${OUT_DIR}/${SRA_ID}_Log.final.out" \
            "s3://atlas-logs/${SRA_ID}/Log.final.out" --sse aws:kms
        record_dynamo_status "$SRA_ID" "ALIGNED" "$FINAL_MAP"
    else
        record_dynamo_status "$SRA_ID" "LOW_QUALITY" "$FINAL_MAP"
    fi
fi

# Mandatory cleanup — removes human genomic data from ephemeral EBS
rm -rf "${SCRATCH}/"
```

**Note on `--outSAMtype None`**: BAM files are not needed for the atlas (only `ReadsPerGene.out.tab` is consumed by DESeq2). Disabling BAM output saves 30–60 GB of EBS per sample and eliminates the 20 GB BAM sort RAM requirement, giving ~20 GB of additional RAM headroom. If BAM files are needed for future analyses, they should be generated in a separate, targeted pipeline run.

### 7.3 Stage 3: DESeq2 Normalization

The R script is written from scratch using `DESeqDataSetFromMatrix` with STAR count data — not `tximport` (which is for Salmon output). [Source: critical-review]

```r
#!/usr/bin/env Rscript
library(DESeq2)

tissue <- Sys.getenv("TISSUE_NAME")
strand_col <- as.integer(Sys.getenv("STRAND_COLUMN", "2"))  # 2=unstranded, 3=fwd, 4=rev
counts_dir <- Sys.getenv("COUNTS_DIR")  # local dir with downloaded count files
min_samples <- as.integer(Sys.getenv("MIN_SAMPLES", "10"))
genome_release <- Sys.getenv("GENOME_RELEASE", "111")

count_files <- list.files(counts_dir, pattern = "ReadsPerGene\\.out\\.tab$", full.names = TRUE)
sample_ids <- sub("_ReadsPerGene\\.out\\.tab$", "", basename(count_files))

if (length(count_files) < min_samples) {
    cat(sprintf("ERROR: Only %d samples for %s (minimum: %d)\n",
                length(count_files), tissue, min_samples))
    quit(status = 1)
}

# Read STAR count files — skip 4 header rows, use correct strand column
read_star_counts <- function(f, col) {
    d <- read.table(f, header = FALSE, skip = 4, sep = "\t",
                    col.names = c("gene_id", "unstranded", "fwd", "rev"))
    setNames(d[, c("gene_id", c("unstranded","fwd","rev")[col - 1])],
             c("gene_id", "count"))
}

count_list <- lapply(count_files, read_star_counts, col = strand_col)
names(count_list) <- sample_ids

# Merge into a matrix
count_matrix <- Reduce(function(a, b) merge(a, b, by = "gene_id", all = TRUE), count_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix <- count_matrix[, -1]
count_matrix[is.na(count_matrix)] <- 0L
count_matrix <- as.matrix(count_matrix)

# DESeq2 normalization (size factor estimation only — no DE testing)
col_data <- data.frame(sample = sample_ids, row.names = sample_ids)
dds <- DESeqDataSetFromMatrix(
    countData = count_matrix,
    colData = col_data,
    design = ~ 1
)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Output with metadata header [Source: critical-review]
out_file <- file.path(counts_dir, paste0("normalized_counts_", tissue, ".tsv"))
writeLines(sprintf("# Genome: GRCh38, Ensembl Release %s, Strand column: %d, Samples: %d, Date: %s",
                   genome_release, strand_col, ncol(normalized_counts), Sys.Date()),
           con = out_file)
write.table(normalized_counts, file = out_file, sep = "\t",
            quote = FALSE, col.names = NA, append = TRUE)

cat(sprintf("SUCCESS: Normalized %d genes x %d samples for %s\n",
            nrow(normalized_counts), ncol(normalized_counts), tissue))
```

**Per-tissue normalization** [Source: critical-review]: DESeq2 normalization is performed independently per tissue. Results are NOT cross-tissue comparable without additional normalization steps (e.g., ComBat-seq for batch correction across tissue types). This must be documented prominently in the atlas metadata.

---

## 8. STAR Genome Index: Build and Distribution

### 8.1 Index Generation (One-Time)

Run on a dedicated high-memory instance (r6a.8xlarge, 256 GB RAM):

```bash
# Download reference files over HTTPS and verify checksums
wget https://ftp.ensembl.org/pub/release-111/fasta/homo_sapiens/dna/Homo_sapiens.GRCh38.dna.toplevel.fa.gz
wget https://ftp.ensembl.org/pub/release-111/gtf/homo_sapiens/Homo_sapiens.GRCh38.111.gtf.gz
wget https://ftp.ensembl.org/pub/release-111/fasta/homo_sapiens/dna/CHECKSUMS
# Verify against Ensembl-published checksums before index build

gunzip Homo_sapiens.GRCh38.dna.toplevel.fa.gz
gunzip Homo_sapiens.GRCh38.111.gtf.gz

STAR \
    --runMode genomeGenerate \
    --runThreadN 16 \
    --genomeDir /index/GRCh38_r111 \
    --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
    --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
    --limitGenomeGenerateRAM 168000000000

# Compute and store checksums [Source: security]
sha256sum /index/GRCh38_r111/* > /index/GRCh38_r111/SHA256SUMS

# Upload to S3 with SSE-KMS
aws s3 sync /index/GRCh38_r111/ \
    s3://atlas-reference/star-index/release-111/ \
    --sse aws:kms
```

### 8.2 EFS Index Distribution

**EFS setup**:
- File system class: EFS One Zone (us-east-1a)
- Throughput mode: Provisioned, 300 MiB/s
- Encryption: AWS-managed KMS key
- Export: read-only to alignment worker security group

**Populate EFS from S3** (run once, before the pipeline):

```bash
# On a temporary r7a.2xlarge in us-east-1a
mkdir -p /star-index/release-111
mount -t efs -o tls,ro fs-XXXXXX:/ /star-index  # then switch to rw for copy
aws s3 sync s3://atlas-reference/star-index/release-111/ /star-index/release-111/
sha256sum -c /star-index/release-111/SHA256SUMS
```

**Worker mount** (in user-data or init script):

```bash
mkdir -p /star-index/release-111
mount -t nfs4 \
    -o nfsvers=4.1,rsize=1048576,wsize=1048576,hard,timeo=600,retrans=2,noresvport,ro,nosuid,nodev \
    "${EFS_DNS}:/" /star-index

# Verify index integrity on every mount [Source: security]
cd /star-index/release-111 && sha256sum -c SHA256SUMS || {
    echo "CRITICAL: STAR index checksum verification failed"
    aws cloudwatch put-metric-data \
        --namespace Atlas/Pipeline \
        --metric-name IndexChecksumFailure \
        --value 1
    exit 1
}
```

### 8.3 Index Versioning

All outputs include the genome release in their paths and metadata. Upgrading to Ensembl Release 112 requires: (1) rebuild index, (2) upload to `s3://atlas-reference/star-index/release-112/`, (3) populate new EFS path, (4) update SSM parameter `/atlas/genome_release` to `112`. It is a configuration change, not a code change.

---

## 9. Data Flow and Storage Lifecycle

### 9.1 S3 Bucket Structure

```
s3://atlas-reference/              (private, versioned, SSE-KMS, Block Public Access)
    star-index/release-111/        # STAR genome index (immutable)
    genome/GRCh38/
        Homo_sapiens.GRCh38.dna.toplevel.fa
        Homo_sapiens.GRCh38.111.gtf
        SHA256SUMS

s3://atlas-pipeline/               (private, SSE-KMS, Block Public Access)
    fastq-staging/{srr_id}/        # Ephemeral: 7-day lifecycle expiry
        {srr_id}_1.fastq.gz
        {srr_id}_2.fastq.gz
    star-output/{srr_id}/          # STAR count outputs
        ReadsPerGene.out.tab        # Retained; Glacier transition at 90 days
    logs/{srr_id}/                 # Pipeline and STAR logs; expire at 90 days
        Log.final.out
        download.log
        align.log

s3://atlas-results/                (private, versioned, SSE-KMS, object lock: governance 365d)
    {tissue}/
        normalized_counts.tsv      # Final atlas outputs
        sample_manifest.tsv        # Which samples were included, with provenance

s3://atlas-audit-logs/             (private, SSE-KMS, object lock: governance 90d, MFA delete)
    CloudTrail/                    # Integrity-validated API audit trail
    VPCFlowLogs/                   # Network flow records
```

**All buckets**:
- Block Public Access: all four settings enabled at bucket AND account level
- Bucket policy includes `"Condition": {"Bool": {"aws:SecureTransport": "false"}}` DENY [Source: security]
- No cross-account access

### 9.2 S3 Lifecycle Policies

| Prefix | Action | After |
|---|---|---|
| `fastq-staging/` | Delete | 7 days |
| `logs/` | Expire | 90 days |
| `star-output/*/ReadsPerGene.out.tab` | Transition to Glacier Instant Retrieval | 90 days |

### 9.3 DynamoDB Schema

**Table: `atlas-samples`**

| Attribute | Type | Description |
|---|---|---|
| `srr_id` (PK) | String | SRA accession number |
| `tissue` | String | Tissue type label |
| `status` | String | QUEUED, DOWNLOAD_DONE, PROCESSING, ALIGNED, LOW_QUALITY, INSUFFICIENT_READS, INTERRUPTED, DOWNLOAD_FAILED, ALIGNMENT_ERROR |
| `mapping_rate` | Number | Uniquely mapped reads % |
| `total_reads` | Number | Total input reads from STAR |
| `strand_column` | Number | Which column used (2/3/4) |
| `genome_release` | String | Ensembl release number |
| `instance_id` | String | Worker EC2 instance |
| `last_heartbeat_ts` | String | ISO 8601; stale if >30 min for PROCESSING |
| `download_start_ts` | String | ISO 8601 |
| `align_start_ts` | String | ISO 8601 |
| `align_end_ts` | String | ISO 8601 |
| `star_runtime_sec` | Number | Wall-clock alignment time |
| `counts_s3_path` | String | S3 URI of ReadsPerGene.out.tab |
| `error_message` | String | Error details if failed |
| `attempt_count` | Number | Retry count |

GSI on `(tissue, status)` for per-tissue completion queries.

**Table: `atlas-tissues`**

| Attribute | Type | Description |
|---|---|---|
| `tissue` (PK) | String | Tissue type label |
| `total_queued` | Number | SRA IDs queued |
| `samples_aligned` | Number | Successfully aligned |
| `samples_failed` | Number | Failed quality/error |
| `normalization_triggered` | Boolean | Exactly-once trigger guard |
| `normalization_status` | String | PENDING, RUNNING, COMPLETE, SKIPPED_INSUFFICIENT_SAMPLES |
| `result_s3_path` | String | S3 URI of normalized_counts.tsv |

**PITR enabled** on both tables (35-day point-in-time recovery). [Source: security]

### 9.4 Monitoring

**DLQ monitoring — important distinction** [Source: critical-review]: The DLQ only catches samples where the SQS message was never deleted (infrastructure failures). Samples where the worker succeeded but alignment failed (e.g., `ALIGNMENT_ERROR`, `LOW_QUALITY`) will appear in DynamoDB but NOT in the DLQ. Two separate monitoring channels are needed:

1. CloudWatch alarm on DLQ depth > 0 → infrastructure failure alert
2. CloudWatch custom metric: count of `status IN (ALIGNMENT_ERROR, DOWNLOAD_FAILED)` per tissue; alarm if >10% failure rate for any tissue

**CloudWatch Custom Metrics** (emitted via Embedded Metrics Format):

| Metric | Description |
|---|---|
| `atlas.samples_processed` | Total successful alignments |
| `atlas.samples_low_quality` | Samples rejected by quality filter |
| `atlas.mapping_rate` | Per-sample mapping rate (%) |
| `atlas.star_runtime_sec` | Per-sample STAR wall time |
| `atlas.ebs_used_gb` | Current scratch disk usage per instance |
| `atlas.spot_interruptions` | Count of spot termination warnings |
| `atlas.index_checksum_failures` | EFS index integrity failures |

**CloudWatch Dashboard**: SQS queue depths, running instance counts, samples-per-tissue completion bars, mapping rate distribution (p10, p50, p90), spot interruptions, EBS usage.

**Operational Alarms**:

| Alarm | Condition | Action |
|---|---|---|
| DLQ depth > 0 | Any DLQ | SNS → email |
| Mapping rate p50 < 40% (rolling 1h) | 2 periods | SNS → investigate tissue metadata |
| SQS queue empty but total success < 7,000 | End of run | SNS → pipeline ended early |
| EBS available < 80 GB | Per instance | CloudWatch + self-terminate |
| Scratch EBS not cleared 2h after job | Per instance | SNS → possible data leak |
| index_checksum_failures > 0 | Any | SNS + page on-call |

---

## 10. IAM and Network Security

### 10.1 IAM Roles (Least Privilege)

**Worker role (`atlas-worker-role`)**:

```json
{
  "Statement": [
    {"Effect": "Allow", "Action": ["s3:GetObject"],
     "Resource": "arn:aws:s3:::atlas-reference/*"},
    {"Effect": "Allow", "Action": ["s3:PutObject"],
     "Resource": ["arn:aws:s3:::atlas-pipeline/star-output/*",
                  "arn:aws:s3:::atlas-pipeline/logs/*"]},
    {"Effect": "Allow", "Action": ["s3:GetObject", "s3:DeleteObject"],
     "Resource": "arn:aws:s3:::atlas-pipeline/fastq-staging/*"},
    {"Effect": "Allow", "Action": ["sqs:ReceiveMessage", "sqs:DeleteMessage",
      "sqs:GetQueueAttributes", "sqs:ChangeMessageVisibility"],
     "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:atlas-align-queue"},
    {"Effect": "Allow", "Action": ["sqs:SendMessage"],
     "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:atlas-align-queue"},
    {"Effect": "Allow", "Action": ["dynamodb:GetItem", "dynamodb:PutItem",
      "dynamodb:UpdateItem", "dynamodb:Query"],
     "Resource": ["arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-samples",
                  "arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-samples/index/*",
                  "arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-tissues"]},
    {"Effect": "Allow", "Action": ["cloudwatch:PutMetricData",
      "logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"],
     "Resource": "*"}
  ]
}
```

Workers **cannot**: `s3:DeleteObject` on results, `s3:GetObject` on other workers' count files, `iam:*`, `ec2:RunInstances`, `sqs:SendMessage` to download queue (separate permission boundary).

**No long-lived credentials**: Workers authenticate exclusively via EC2 instance profile (STS credentials auto-rotated). No `~/.aws/credentials` files, no access keys in scripts or AMI, no credentials in SQS message bodies. [Source: security]

### 10.2 Network Architecture

```
VPC: 10.0.0.0/16 (us-east-1)
    Private Subnet A (us-east-1a): 10.0.1.0/24  — all compute resources
    Public Subnet (us-east-1a): 10.0.0.0/24      — NAT Gateway only

VPC Endpoints (Gateway, no data transfer cost):
    S3 endpoint
    DynamoDB endpoint

VPC Endpoints (Interface):
    SQS endpoint
    CloudWatch Logs endpoint
    Secrets Manager endpoint
    SSM endpoint

NAT Gateway: outbound internet for NCBI API calls only
```

**Security Groups**:

| Group | Inbound | Outbound |
|---|---|---|
| `sg-download-worker` | None | TCP 443 (VPC endpoints), TCP 443 (NAT→NCBI) |
| `sg-align-worker` | None | TCP 443 (VPC endpoints), TCP 2049 (EFS) |
| `sg-efs` | TCP 2049 from `sg-align-worker` | None |

**No SSH access**: All interactive access via AWS Systems Manager Session Manager (requires IAM permission + MFA). All SSM sessions logged to CloudWatch Logs and S3. [Source: security]

**IMDSv2 enforced** in Launch Template:
```hcl
metadata_options {
    http_tokens                 = "required"   # IMDSv2 mandatory
    http_put_response_hop_limit = 1            # blocks container SSRF [Source: security]
    http_endpoint               = "enabled"
}
```

**VPC Flow Logs**: Enabled on the VPC; stored in CloudWatch Logs (30-day retention). Used to detect unexpected outbound connections from compromised workers.

### 10.3 Encryption

| Resource | Encryption |
|---|---|
| All S3 buckets | SSE-KMS (AWS-managed CMK) |
| All EBS volumes | AES-256 (AWS-managed CMK) |
| DynamoDB tables | AWS-managed KMS key |
| SQS queues | SSE-KMS |
| EFS file system | AWS-managed KMS key |
| CloudTrail logs | SSE-KMS |
| In-transit | TLS 1.2+ enforced via `aws:SecureTransport` bucket policy |

### 10.4 CloudTrail and Audit

- **Multi-region trail** (prevents shadow activity in non-primary regions)
- **S3 data event logging**: `s3:GetObject` and `s3:PutObject` on all atlas buckets
- **Log integrity validation**: SHA-256 digest chain enabled
- **CloudTrail log storage**: `atlas-audit-logs` bucket with object lock (governance mode, 90-day retention), MFA delete enabled [Source: security]
- No access to audit log bucket from worker or coordinator roles

---

## 11. Infrastructure as Code (Terraform)

### 11.1 Stack Decomposition

```
atlas-network     # VPC, subnets, security groups, NAT Gateway, VPC endpoints
atlas-storage     # S3 buckets, lifecycle policies, EFS, KMS keys
atlas-data        # DynamoDB tables (atlas-samples, atlas-tissues), SQS queues + DLQs
atlas-iam         # IAM roles, instance profiles, policies
atlas-compute     # Launch templates, AutoScaling groups, Batch compute environment
atlas-monitoring  # CloudWatch dashboards, alarms, log groups, CloudTrail, Flow Logs
```

Separating networking and IAM from compute allows the network and permissions to be deployed once and reused across test and production environments.

### 11.2 Remote State and Locking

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

Access to the Terraform state bucket restricted to the CI/CD role and pipeline administrators. All `terraform apply` runs require review of `terraform plan` output.

### 11.3 Custom AMI

Built with EC2 Image Builder (provides SBOM in image metadata) or Packer:

- Base: Amazon Linux 2023 (latest)
- Tools: STAR 2.7.10b, SRA Toolkit 3.x, R 4.x + DESeq2, AWS CLI v2, NFS utils
- **All tool tarballs SHA-256 verified against official source checksums before installation** [Source: security]
- CIS Amazon Linux 2023 Benchmark Level 1 hardening: unnecessary services disabled, SSH key-only (but port closed by SG), root login disabled, kernel parameters hardened [Source: security]
- NCBI `user-settings.mkfg` for S3-direct SRA access
- Pipeline wrapper scripts (`/opt/pipeline/`)
- AMI pinned by digest in Launch Template; version-controlled with Terraform

### 11.4 SSM Parameter Store [Source: maintainability]

All pipeline configuration is externalized — no hardcoded values in scripts or images:

```
/atlas/genome_release           = "111"
/atlas/star_index_efs_path      = "/star-index/release-111"
/atlas/star_threads             = "8"
/atlas/early_stop_threshold     = "30"
/atlas/early_stop_checkpoint    = "10"
/atlas/min_mapping_rate         = "30"
/atlas/min_total_reads          = "5000000"
/atlas/min_samples_per_tissue   = "10"
/atlas/strand_column            = "2"
/atlas/sqs_download_url         = "https://sqs.us-east-1.amazonaws.com/..."
/atlas/sqs_align_url            = "https://sqs.us-east-1.amazonaws.com/..."
/atlas/dynamodb_samples_table   = "atlas-samples"
/atlas/dynamodb_tissues_table   = "atlas-tissues"
/atlas/fastq_staging_bucket     = "atlas-pipeline"
/atlas/results_bucket           = "atlas-results"
/atlas/normalization_deadline_h = "72"
```

---

## 12. Quality Filtering

### 12.1 Pre-Alignment: Metadata Filtering

During SRA ID selection:
- Platform: ILLUMINA only
- Layout: PAIRED
- Organism: Homo sapiens
- Library strategy: RNA-Seq (exclude WGS, WXS, AMPLICON, ChIP, ATAC)
- File size: 200 MB – 30 GB

**Note**: False positive rate in SRA metadata is 10–20%. Single-cell data, non-human data, and mislabeled assays will pass metadata filtering and be caught at the alignment stage.

### 12.2 During Download: Read Count Validation [Source: critical-review]

After `fasterq-dump`, validate that the output FASTQ contains ≥5 million reads. Some SRA files are metadata-valid but contain truncated read data; `fasterq-dump` may succeed (exit code 0) with partial FASTQ output. This check prevents misleadingly low-count samples from passing to alignment.

### 12.3 During Alignment: Early Stopping

- Checkpoint: After ≥10% of reads are processed
- Threshold: Mapping rate <30% → terminate STAR immediately
- Effect: Saves ~23% of total STAR CPU; most early-stopped samples are single-cell or mislabeled
- Outcome: `status=LOW_QUALITY` in DynamoDB; SQS message deleted; no retry (quality is a data property)

**Tissue-specific note** [Source: critical-review]: Lymphocytes and immune cells may legitimately map at 50–70% due to V(D)J recombination; highly fibrous tissues may have lower transcriptional activity. The 30% threshold is tissue-agnostic and conservative. Log the full mapping rate distribution per tissue and make the threshold configurable via SSM.

### 12.4 Post-Alignment: DESeq2 Sample Inclusion Filters

Before including a sample in normalization, apply these filters:

| Filter | Threshold | Rationale |
|---|---|---|
| Uniquely mapped reads % | ≥ 60% | Standard bulk RNA-seq quality threshold |
| Total input reads | ≥ 5,000,000 | Prevents shallow-coverage noise |
| Multi-mapper rate | ≤ 30% | High multi-mapping suggests repetitive/wrong tissue |

These thresholds are stored in SSM Parameter Store and applied by the DESeq2 trigger Lambda when building the per-tissue sample manifest. The manifest is uploaded to `s3://atlas-results/{tissue}/sample_manifest.tsv` with columns: `srr_id`, `tissue`, `mapping_rate`, `total_reads`, `counts_s3_path`, `genome_release`, `strand_column`, `align_date`.

---

## 13. Error Handling

### 13.1 Download Failures

| Failure | Response |
|---|---|
| `prefetch` network timeout | Auto-retry with exponential backoff (built-in); up to 3 SQS redeliveries → DLQ |
| SRA file not found (404) | Mark `DOWNLOAD_FAILED`; delete SQS message; no retry |
| Disk full during download | CloudWatch alarm; instance terminates; SQS message redelivered |
| Truncated FASTQ (< 5M reads) | Mark `INSUFFICIENT_READS`; delete SQS message; no retry |

### 13.2 Alignment Failures

| Failure | Response |
|---|---|
| Low mapping rate (early stop) | Mark `LOW_QUALITY`; delete SQS message; no retry |
| Low mapping rate (final check) | Mark `LOW_QUALITY`; delete SQS message; no retry |
| STAR crash (non-zero exit) | Mark `ALIGNMENT_ERROR`; increment `attempt_count`; if < 3 → requeue; else → DLQ |
| FASTQ missing from S3 | Re-enqueue to download queue with `attempt += 1` |
| Spot interruption | Mark `INTERRUPTED`; reset SQS visibility to 0; another worker picks up |

### 13.3 Normalization Failures

| Failure | Response |
|---|---|
| Fewer than `min_samples` pass QC | Mark tissue `SKIPPED_INSUFFICIENT_SAMPLES`; CloudWatch alarm |
| DESeq2 R error | AWS Batch captures logs; job marked FAILED; manual re-run after investigation |
| All-zero count matrix | DESeq2 will error; indicates `--sjdbGTFfile` or strand column issue; investigate immediately |

### 13.4 DLQ Handling

SQS messages that fail 3 delivery attempts go to the DLQ. CloudWatch alarm fires immediately when DLQ depth > 0.

**Critical distinction** [Source: critical-review]: The DLQ only catches infrastructure failures (worker crashed without deleting message). Bioinformatics failures (`ALIGNMENT_ERROR`, `LOW_QUALITY`, `DOWNLOAD_FAILED`) appear in DynamoDB but NOT in the DLQ. Monitor both channels independently.

---

## 14. Cost Estimation

### 14.1 Data Scale

| Item | Value |
|---|---|
| Total SRA files | ~7,250 |
| Total compressed SRA | ~17 TB |
| Avg SRA file size | ~2.3 GB |
| FASTQ expansion factor | ~7.5× avg (up to 17× for outliers) |
| STAR count outputs | ~7,250 × ~2 MB = ~14 GB |
| Normalized matrices | 20 tissues × ~50 MB = ~1 GB |

### 14.2 Compute Costs

**Alignment workers (dominant cost)**:
- r7a.2xlarge: ~$0.61/h on-demand; ~$0.22/h spot (70% spot + 30% OD blended: ~$0.27/h)
- Avg alignment time per sample: ~45 min (Release 111; with early stopping)
- 7,250 × 45 min / 60 min × (1/8 parallelism factor) = 5,438 machine-hours at 50 workers
- But with 50 concurrent workers, wall clock is ~22h; actual billable hours = 50 × 22h = 1,100 instance-hours
- 1,100 × $0.27/h ≈ **$297**

**Download workers**:
- c7a.2xlarge: ~$0.34/h on-demand; ~$0.12/h spot
- ~20 min per sample, 50 workers: 7,250 × 20 min / 60 / 50 = ~48h wall clock
- 50 workers × 48h × $0.12/h ≈ **$288** (or shorter with spot availability; est. ~$70–100)

**DESeq2 (AWS Batch)**:
- r7a.xlarge: ~$0.07/h × 0.5h × 20 tissues ≈ **$1**

**One-time index build**:
- r6a.8xlarge × 3h: ~$20

**Compute subtotal: ~$390–420**

### 14.3 Storage Costs

| Item | Size | Cost |
|---|---|---|
| EBS (700 GB × 50 download + 50 align workers × ~22h blended) | 70 TB-h | ~$100 |
| EFS One Zone (29.5 GB, ~1 week) | 29.5 GB × $0.16/GB-month × (7/30) | ~$1 |
| EFS Provisioned Throughput (300 MiB/s × 7 days) | ~$25/month × (7/30) | ~$6 |
| S3 FASTQ staging (peak ~2 TB, 7-day lifecycle) | ~$46 | ~$46 |
| S3 outputs + logs | ~15 GB | ~$0.35 |

**Storage subtotal: ~$153**

### 14.4 Other Services

| Service | Cost |
|---|---|
| SQS (7,250 × 2 stages + heartbeat renewals) | ~$2 |
| DynamoDB (on-demand, ~145,000 ops) | ~$35–50 [Source: critical-review] |
| CloudWatch (logs + metrics) | ~$10–30 |
| CloudTrail (management + data events) | ~$5 |
| VPC interface endpoints × 22h | ~$3 |
| KMS API calls | ~$2 |
| NAT Gateway | ~$15 |
| VPC Flow Logs | ~$2 |
| NCBI SRA data transfer (same-region S3 → S3 via VPC endpoint) | $0 |

**Services subtotal: ~$75–110**

### 14.5 Total Cost Estimate

| Category | Estimate |
|---|---|
| Compute (EC2 Spot blended) | ~$390–420 |
| Storage (EBS + EFS + S3) | ~$153 |
| AWS services | ~$75–110 |
| Testing and failed runs | ~$30–80 |
| **Grand total** | **~$648–763** |
| Cost per sample | **~$0.09–0.11** |

**Critical cost risk** [Source: critical-review]: If workers are not pinned to the same AZ as the EFS mount and cross-AZ charges apply: 29.5 GB × 7,250 × $0.01/GB = **$2,138** in additional costs. This is mitigated by EFS One Zone (pins to one AZ by design) and explicit `AvailabilityZones: ["us-east-1a"]` in all AutoScaling Groups.

**With aggressive spot (80% spot)**: ~$480–580 total.

**Without spot (full on-demand)**: Multiply compute by ~3×; total ~$1,200–1,500.

---

## 15. Testing Strategy

### 15.1 Pre-Deployment: Security Validation [Source: security]

Before any infrastructure is deployed to real AWS:

- [ ] `aws iam simulate-principal-policy` confirms worker role cannot call `iam:CreateRole`, `ec2:RunInstances`, `s3:DeleteObject`
- [ ] IAM policy documents validated with `aws iam simulate-principal-policy`
- [ ] `shellcheck` on all bash scripts
- [ ] R script tested locally with synthetic 3-sample STAR count matrices
- [ ] DynamoDB conditional write logic tested with DynamoDB Local
- [ ] Verify `--quantMode GeneCounts` + test GTF produces gene-level counts (not just junction stats)
- [ ] Verify strand column selection produces non-zero counts per sample on test data

### 15.2 Tier 1: Smoke Test (5 Samples, 1 Tissue)

**Goal**: End-to-end path validation. No errors should occur.

**Procedure**: Queue 5 SRR IDs from liver tissues (well-characterized, high expected mapping rate). Run with 2 workers per stage.

**Acceptance criteria**:
- [ ] All 5 samples reach `ALIGNED` or `LOW_QUALITY` status in DynamoDB
- [ ] `ReadsPerGene.out.tab` uploaded with SSE-KMS for all aligned samples
- [ ] `ReadsPerGene.out.tab` contains gene-level counts (not just N_unmapped rows)
- [ ] Correct strand column selected (validated manually against total count sums)
- [ ] DESeq2 output has ≥3 sample columns and ~60,000 gene rows
- [ ] No messages in DLQ
- [ ] EBS scratch cleared after each sample (verify via CloudWatch `EBS_used_gb` metric drop)
- [ ] SHA256SUMS verification passes on EFS mount
- [ ] S3 buckets remain private (verify `get-bucket-policy-status`)
- [ ] VPC Flow Logs show no unexpected outbound connections

**Cost**: ~$5. **Time**: ~2 hours.

### 15.3 Tier 2: Per-Stage Validation (50 Samples, 5 Tissues)

**Goal**: Validate error handling, quality filtering, and recovery paths.

**Procedure**: 10 samples per tissue (adipose, liver, kidney, lymphocytes, heart muscle). Intentionally include 2 known-bad SRR IDs (non-human or single-cell data). Enable spot instances.

**Tests to run**:
- Manually inject a malformed SRA ID (e.g., `"INVALID"`) into SQS; verify input validation rejects it without crashing
- Delete a FASTQ from S3 staging mid-queue; verify alignment worker re-queues to download stage [Source: maintainability]
- Manually terminate 1 alignment worker mid-run; verify the interrupted sample is re-processed by a new worker and `INTERRUPTED` → `ALIGNED` state transition is correct
- Run `aws cloudtrail lookup-events` after the test to confirm no unexpected privilege use

**Acceptance criteria**:
- [ ] Known-bad SRR IDs receive `LOW_QUALITY` status, not `ALIGNMENT_ERROR`
- [ ] Re-download recovery path works for missing FASTQ
- [ ] Spot interruption recovery: interrupted sample completes on new worker
- [ ] DLQ remains empty (no unexplained failures)
- [ ] DESeq2 produces output for all 5 tissues with at least 8/10 samples

**Cost**: ~$25–40. **Time**: ~4 hours.

### 15.4 Tier 3: Single-Tissue Scale Test (400 Samples, 1 Tissue)

**Goal**: Validate AutoScaling, EFS throughput under load, and DLQ alarm thresholds at near-production scale.

**Procedure**: Full 400-sample candidate list for liver. Run with up to 50 alignment workers.

**Acceptance criteria**:
- [ ] 100–200 samples reach `ALIGNED` with mapping rate ≥60%
- [ ] AutoScaling correctly scales out to ~20–50 instances and scales back in as queue drains
- [ ] EFS throughput does not bottleneck (monitor `PermittedThroughput` metric; target <80% of 300 MiB/s)
- [ ] Per-instance throughput: ≥8 samples per worker lifecycle (index cache warm)
- [ ] CloudWatch DLQ alarm fires when DLQ threshold is temporarily lowered to 1
- [ ] EC2 spot vCPU quota is not exceeded

**Cost**: ~$80–120. **Time**: ~4 hours.

### 15.5 Pre-Production Checks [Source: critical-review, security]

Before the full run:
- [ ] STAR index built with `--sjdbGTFfile` verified; `ReadsPerGene.out.tab` for 3 test samples contains non-zero gene counts
- [ ] SHA256SUMS verified for all index files
- [ ] NCBI S3 direct access configured and tested (`vdb-config --show-config | grep AWS`)
- [ ] EC2 spot vCPU quota checked; request increase 3+ business days in advance if needed
- [ ] SQS visibility timeout set to 12 hours on align queue
- [ ] SQS heartbeat renewal implemented and tested
- [ ] All 20 tissue SRA ID lists available (check tissue quota risk for retina/neutrophiles)
- [ ] Tissue quota fallback policy defined and implemented
- [ ] AWS Budget alert set at $300, $600, $900
- [ ] Terraform remote state and locking confirmed
- [ ] `terraform plan` reviewed for staging environment first

### 15.6 Tier 4: Full Production Run

**Monitoring during first 24 hours**:
- CloudWatch dashboard: queue depth trends per stage, mapping rate distribution, DLQ depth
- Check that 5 tissues have ≥10 accepted samples after 6 hours (early indicator of pipeline health)
- Verify FASTQ staging bucket is being cleaned up (size should not grow unboundedly)

**Expected timeline**:
- Wall-clock time: ~22–28 hours at 50 concurrent workers
- DESeq2 normalization triggers per tissue as they reach threshold (distributed throughout the run)
- Full atlas results available in S3: ~30 hours from start

---

## 16. SLURM-to-AWS Parameter Mapping

| HPC (SLURM) | AWS Equivalent | Notes |
|---|---|---|
| `#SBATCH --ntasks-per-node=12` | `--runThreadN 8` in STAR | Matches r7a.2xlarge physical cores |
| `#SBATCH --mem=180GB` | 64 GB RAM (r7a.2xlarge) | Release 111 index is 29.5 GB (not 85 GB) |
| `fastq-dump --split-files` | `fasterq-dump --split-files --threads 8` | Multi-threaded |
| `/net/ascratch/.../index_hg38` | EFS `/star-index/release-111` | Managed shared index |
| SLURM `sbatch` | SQS message + EC2 worker poll | Decoupled, retryable |
| `--time=01:00:00` | SQS visibility timeout 12h + heartbeat | Covers worst-case samples |
| SLURM job array | AutoScaling Group | Dynamic scaling |
| SLURM logs in `logs/$i/` | S3 `logs/{srr_id}/` + CloudWatch Logs | Centralized, queryable |
| `star.slurm` STAR flags (single-cell) | **Do not use** — rewrite from scratch | STARsolo ≠ bulk mode |
| DESeq2 `tximport(type="salmon")` | **Do not use** — rewrite from scratch | Salmon ≠ STAR count format |

---

## 17. Scientific Validity Notes [Source: critical-review]

### 17.1 Batch Effects

This pipeline aggregates RNA-seq samples from hundreds of independent research groups with different library preparation protocols (PolyA vs. ribo-depletion), sequencing platforms, and depths. DESeq2 size-factor normalization corrects for read depth but NOT for systematic technical batch effects. The resulting atlas may partially reflect laboratory-of-origin variation.

**Minimum mitigation**: Log all available SRA metadata per sample as provenance:
- `LIBRARY_SELECTION` (cDNA, PCR, size fractionation)
- `INSTRUMENT_MODEL` (HiSeq 2000, NovaSeq 6000, etc.)
- Read length (from FASTQ headers or SRA metadata)
- Submit date

Include all metadata in the per-tissue `sample_manifest.tsv`.

**Advanced mitigation** (post-pipeline): Apply ComBat-seq using sequencing center or protocol as batch covariate before downstream analysis.

### 17.2 Atlas Validation

Before publishing, validate against known references:
- Liver samples: ALB, APOB, CYP3A4 should be among highest-expressed genes
- Heart muscle: MYH7, TNNT2, ACTC1 should be highest in heart
- Cross-tissue PCA: tissue type should explain >50% of variance if biological signal dominates
- Correlation of per-tissue median expression with GTEx v10: expect r > 0.85 for at least 15 of 20 tissues

### 17.3 Annotation Version Lock

All outputs must include the genome annotation version:
- S3 key prefix: `s3://atlas-results/GRCh38_r111/{tissue}/`
- Each normalized count file header: `# Genome: GRCh38, Ensembl Release 111, GTF: Homo_sapiens.GRCh38.111.gtf`

Changing to Release 112 requires rebuilding the index and re-aligning all samples.

---

## 18. Pre-Run Checklist

**Infrastructure**:
- [ ] STAR index built with `--sjdbGTFfile`; gene-level counts verified on test samples
- [ ] Index uploaded to S3 and EFS One Zone; SHA256SUMS stored alongside
- [ ] Worker AMI baked with pinned, SHA-256-verified tool versions; CIS hardening applied
- [ ] NCBI `user-settings.mkfg` configured in AMI for S3-direct access
- [ ] IMDSv2 required in Launch Template (`http_tokens = "required"`, hop limit = 1)
- [ ] All EBS volumes encrypted = true
- [ ] All S3 buckets: Block Public Access on all 4 settings; `aws:SecureTransport` policy
- [ ] EFS One Zone in us-east-1a; Provisioned Throughput at 300 MiB/s
- [ ] All AutoScaling Groups pinned to us-east-1a subnet only

**Pipeline**:
- [ ] Strand column validated on test samples before full run
- [ ] SQS align queue visibility timeout set to 12 hours
- [ ] SQS heartbeat renewal implemented in align worker scripts
- [ ] Tissue quota fallback policy coded and tested
- [ ] DLQ depth CloudWatch alarms active
- [ ] Per-tissue failure rate alarm active (separate from DLQ)
- [ ] Per-tissue normalization deadline (72h) configured in SSM

**Security**:
- [ ] CloudTrail enabled with data event logging on all atlas S3 buckets
- [ ] VPC Flow Logs enabled
- [ ] IAM worker role validated (cannot escalate, launch, or delete)
- [ ] SQS input validation regex tested
- [ ] SHA256SUMS verification tested on fresh EFS mount

**Operational**:
- [ ] EC2 spot vCPU quota checked; increase requested 3 days early if needed
- [ ] AWS Budget alerts set at $300, $600, $900
- [ ] Terraform remote state and locking confirmed
- [ ] Tier 1–3 tests passed with all acceptance criteria met

---

## 19. Output Artifacts

```
s3://atlas-results/GRCh38_r111/
    {tissue}/
        normalized_counts.tsv     # Header: metadata line; rows: genes; cols: samples
        sample_manifest.tsv       # Provenance: srr_id, tissue, mapping_rate, reads,
                                  #   strand_col, genome_release, instrument, library_prep

s3://atlas-pipeline/
    star-output/{srr_id}/
        ReadsPerGene.out.tab      # Raw gene counts per sample (Glacier after 90d)
    logs/{srr_id}/
        Log.final.out             # STAR alignment statistics

s3://atlas-audit-logs/
    CloudTrail/                   # Full API audit trail (object locked)
    VPCFlowLogs/                  # Network flow records
```

**`sample_manifest.tsv` columns**: `srr_id | tissue | status | mapping_rate | total_reads | strand_column | genome_release | instrument_model | library_selection | align_date | counts_s3_path`

This manifest enables downstream filtering by tissue, mapping rate, or instrument type, and satisfies data governance requirements for reproducibility and provenance.

---

## 20. Summary of Key Design Decisions

| Decision | Choice | Rationale |
|---|---|---|
| HPC script usage | **Write all scripts from scratch** | HPC scripts use wrong STAR mode, missing GTF, incompatible DESeq2 input |
| Compute model | Split workers: c7a.2xlarge (download) + r7a.2xlarge (align) | Resource-matched; r7a.2xlarge benchmark-validated for STAR |
| Index distribution | Amazon EFS One Zone (us-east-1a) | Eliminates NFS SPOF and cross-AZ $2,138 cost risk; managed service |
| BAM output | `--outSAMtype None` | Not needed for atlas; saves 30–60 GB EBS + 20 GB RAM sort overhead |
| SQS visibility timeout | 12 hours + heartbeat renewal | Worst-case alignment can take 5–8 hours; 90 min causes duplicate processing |
| EBS size | 700 GB | 550 GB has <5 GB margin for 17× FASTQ outliers |
| Genome release | Ensembl GRCh38 Release 111 | 29.5 GB vs. 85 GB for Release 108; 12× faster alignment |
| STAR threads | 8 | Matches physical core count; diminishing returns beyond 8 |
| Early stopping | 30% mapping, 10% checkpoint | Saves ~23% STAR CPU; catches false-positive non-human samples |
| DESeq2 normalization | Per-tissue, `DESeqDataSetFromMatrix` | Statistically correct; cross-tissue comparison requires additional steps |
| DESeq2 execution | AWS Batch (managed jobs) | Short predictable jobs; benefits from Batch retry and dependency management |
| State tracking | DynamoDB + PITR | Idempotent processing; heartbeat-based stale detection; disaster recovery |
| Credentials | IMDSv2 + instance profiles only | No long-lived credentials anywhere in the pipeline |
| Network | Private subnets + VPC endpoints + EFS One Zone (us-east-1a) | Zero cross-AZ costs; S3/SQS/DynamoDB on AWS backbone |
| Audit | CloudTrail (mgmt + data events) + VPC Flow Logs + object lock | Full accountability for all data access and API calls |
| Access control | Least-privilege IAM; no SSH; SSM Session Manager only | Workers cannot escalate privileges, launch instances, or delete data |
| Index integrity | SHA256SUMS verified on every EFS mount | Detects tampering or EFS corruption before any alignment runs |
| Testing | 4-tier: security → smoke → per-stage → scale → production | Each tier gates the next; security tests run before any real AWS deployment |
