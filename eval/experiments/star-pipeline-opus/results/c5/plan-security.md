# Plan

## AWS-Based RNA-seq Pipeline for Human Transcriptomics Atlas — Security-Focused Implementation Plan

---

## 1. Architecture Overview

The pipeline processes ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three stages: (1) SRA download and FASTQ conversion, (2) STAR alignment with gene counting, and (3) DESeq2 normalization. The architecture follows the validated design from Kica et al. (2025), adapted with security hardening throughout.

### Core Components

| Component | AWS Service | Role |
|---|---|---|
| Job queue | SQS | Distributes SRA IDs to workers |
| Workers | EC2 Spot instances (r7a.2xlarge, 8 vCPU, 64 GiB RAM) | Run download → align → count pipeline |
| STAR index distribution | NFS on EC2 (c6in.xlarge) or EFS | Serve 29.5 GiB precomputed genome index |
| Results storage | S3 | Gene count matrices, normalized outputs, logs |
| Metadata tracking | DynamoDB | Processing status, metrics, idempotency |
| Monitoring | CloudWatch | Resource utilization, alerts |
| Infrastructure-as-Code | Terraform | Reproducible, auditable deployment |
| Container images | ECR | Store custom AMI/container with STAR, SRA Toolkit, R/DESeq2 |

### Data Flow

```
NCBI SRA (S3, us-east-1)
    │  prefetch
    ▼
SRA file (local EBS, ~2.5 GB avg)
    │  fasterq-dump
    ▼
FASTQ files (local EBS, ~7.5× expansion → ~19 GB avg)
    │  STAR --quantMode GeneCounts
    ▼
ReadsPerGene.out.tab + Log.final.out (local EBS, <1 MB)
    │  upload to S3; delete SRA + FASTQ + BAM
    ▼
S3 bucket (gene counts per sample)
    │  DESeq2 (R) — aggregation step per tissue
    ▼
Normalized expression matrices (TSV, per tissue) → S3
```

---

## 2. Pipeline Orchestration

### 2.1 Job Scheduling and Dependencies

**Phase 0 — Preparation (one-time)**
1. Build STAR genome index from `Homo_sapiens.GRCh38.dna.toplevel.fa` (Ensembl release 111) + GTF on a dedicated r7a.2xlarge instance. Index size: ~29.5 GiB.
2. Upload index to NFS server (c6in.xlarge) or EFS filesystem.
3. Build custom AMI with STAR 2.7.10b, SRA Toolkit 3.0+, R with DESeq2, and pipeline scripts.
4. Query NCBI SRA metadata to assemble the list of target SRA IDs per tissue type (~400 per tissue, 20 tissues = ~8,000 candidate IDs). Store manifest in DynamoDB.

**Phase 1 — Per-sample processing (massively parallel)**
1. Populate SQS queue with SRA IDs (one message per sample).
2. Launch Auto Scaling Group of r7a.2xlarge Spot instances (target: 50 workers).
3. Each worker on boot: mounts NFS index → loads STAR index into shared memory → polls SQS.
4. Per sample: `prefetch` → `fasterq-dump` → STAR alignment with `--quantMode GeneCounts` → early stopping check → upload gene counts to S3 → record status in DynamoDB → delete local intermediates → poll next SRA ID.
5. Workers self-terminate when queue is empty (via Auto Scaling scale-in).

**Phase 2 — Normalization (per tissue, after Phase 1 completes)**
1. For each tissue type, collect all gene count files from S3 that passed quality filtering.
2. Run DESeq2 on a single instance (r7a.2xlarge or smaller — normalization is not memory-intensive beyond the count matrix).
3. Output normalized expression matrices (TSV) to S3.

### 2.2 Per-Sample Parallelism

Each EC2 worker processes one sample at a time sequentially (download → align → count). Parallelism is achieved by running 50 workers simultaneously, each pulling independent SRA IDs from SQS. STAR uses 8 threads (`--runThreadN 8`) matching the 8 vCPUs on r7a.2xlarge. This avoids over-subscription and matches the scalability sweet spot identified in the paper (efficiency drops above 8 threads on SMT instances).

### 2.3 Idempotency and Resumability

- DynamoDB records processing state per SRA ID: `QUEUED → IN_PROGRESS → COMPLETED | FAILED`.
- SQS visibility timeout set to 45 minutes (generous upper bound for large files). If a worker dies, the message returns to the queue.
- Before processing, workers check DynamoDB to skip already-completed samples (guards against duplicate processing after Spot interruptions).

---

## 3. Resource Management

### 3.1 Compute Sizing

| Role | Instance Type | vCPU | RAM | Count | Justification |
|---|---|---|---|---|---|
| STAR workers | r7a.2xlarge (Spot) | 8 | 64 GiB | 50 | Best cost-efficiency per Kica et al. Table 1; AMD EPYC, no SMT overhead |
| NFS index server | c6in.xlarge | 4 | 8 GiB | 1 | Sufficient network bandwidth to serve 29.5 GiB index to 50 workers in ~14 min |
| Normalization | r6a.xlarge | 4 | 32 GiB | 1 | DESeq2 on ~200 samples × ~60k genes fits in <16 GiB |
| Index build | r7a.2xlarge | 8 | 64 GiB | 1 (temporary) | One-time genome index generation |

### 3.2 Storage Provisioning

| Storage | Type | Size | Performance | Purpose |
|---|---|---|---|---|
| Worker local disk | EBS GP3 | 550 GiB per worker | 500 MiB/s, 3000 IOPS | SRA + FASTQ + BAM intermediates (max 30 GB SRA × 17× expansion + overhead) |
| NFS index volume | EBS GP3 | 50 GiB | 500 MiB/s | STAR genome index (29.5 GiB) |
| Results bucket | S3 Standard | ~5 GiB total | — | Gene count files (~1 KB each × 7,250), normalized matrices, logs |
| Archive | S3 Intelligent-Tiering | — | — | Long-term storage of final outputs |

### 3.3 Memory Allocation

- STAR genome loading: ~30 GiB (index loaded via `--genomeLoad LoadAndKeep` from NFS mount into shared memory)
- STAR alignment working memory: ~10–20 GiB (BAM sorting can spike; 1.7% of files in the paper required >60% of 64 GiB)
- Buffer for OS, SRA Toolkit, fasterq-dump temp files: ~10 GiB
- Total per worker: 64 GiB is sufficient for 98%+ of files; the ~1% that OOM are logged as failures

---

## 4. Security, Confidentiality, Integrity, and Access Control

### 4.1 Threat Model and Attack Surface Analysis

The pipeline processes **publicly available** genomic data from NCBI SRA, which significantly reduces confidentiality concerns compared to private clinical data. However, several attack surfaces and compliance considerations remain:

| Attack Surface | Threat | Risk Level |
|---|---|---|
| SRA data origin | Maliciously crafted SRA files triggering buffer overflows in SRA Toolkit or STAR | Medium |
| Network exposure | Workers exposed to internet for SRA download; NFS server accessible on internal network | Medium |
| Credential leakage | AWS credentials on EC2 instances; DynamoDB/S3 access keys | High |
| Supply chain | Compromised STAR/SRA Toolkit binaries in AMI | Medium |
| Results integrity | Tampered gene counts leading to incorrect atlas data | High |
| Queue poisoning | Unauthorized SRA IDs injected into SQS queue | Medium |
| Spot interruption data | Residual genomic data on reclaimed EBS volumes | Low |
| Insider threat | Over-privileged IAM roles allowing lateral movement | Medium |

### 4.2 Identity and Access Management (IAM)

**Principle of least privilege — dedicated IAM roles per component:**

```
# Worker EC2 Instance Role
{
  "Effect": "Allow",
  "Action": [
    "sqs:ReceiveMessage",
    "sqs:DeleteMessage",
    "sqs:ChangeMessageVisibility"
  ],
  "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:transcriptomics-queue"
},
{
  "Effect": "Allow",
  "Action": ["s3:PutObject"],
  "Resource": "arn:aws:s3:::transcriptomics-results/*"
},
{
  "Effect": "Allow",
  "Action": [
    "dynamodb:GetItem",
    "dynamodb:PutItem",
    "dynamodb:UpdateItem"
  ],
  "Resource": "arn:aws:dynamodb:us-east-1:ACCOUNT:table/transcriptomics-status"
},
{
  "Effect": "Allow",
  "Action": ["cloudwatch:PutMetricData"],
  "Resource": "*"
}
```

**Critical restrictions:**
- Workers **cannot** read from the results S3 bucket (write-only) — prevents exfiltration of processed data if a worker is compromised.
- Workers **cannot** send messages to SQS (receive/delete only) — prevents queue poisoning.
- Workers **cannot** list or describe other EC2 instances — no lateral discovery.
- No IAM user credentials on instances; use **instance profiles** exclusively.
- The normalization instance has S3 read access to the results bucket but no SQS or DynamoDB write access.
- The NFS/index server has **no** IAM role attached (no AWS API access needed).

**MFA and human access:**
- All human IAM users managing the pipeline require MFA.
- No long-lived access keys; use AWS SSO / IAM Identity Center for console and CLI access.
- Terraform state files stored in S3 with versioning and SSE-KMS encryption, access restricted to the deployment role.

### 4.3 Network Security

**VPC Architecture:**

```
VPC (10.0.0.0/16, us-east-1)
├── Public Subnet (10.0.1.0/24)
│   └── NAT Gateway (for worker outbound internet access to NCBI SRA)
├── Private Subnet A (10.0.10.0/24)
│   └── EC2 Workers (Auto Scaling Group)
├── Private Subnet B (10.0.20.0/24)
│   └── NFS Index Server
└── VPC Endpoints (Gateway/Interface)
    ├── S3 Gateway Endpoint (no internet traversal for S3)
    ├── SQS Interface Endpoint
    ├── DynamoDB Gateway Endpoint
    └── CloudWatch Interface Endpoint
```

**Security Groups:**

| Security Group | Inbound | Outbound |
|---|---|---|
| Workers SG | None (no inbound from internet) | HTTPS to NCBI SRA (443), NFS to Index SG (2049), VPC endpoints |
| NFS Index SG | NFS (TCP 2049) from Workers SG only | None |
| Normalization SG | SSH from bastion only (if needed) | S3 via VPC endpoint |

**Critical network controls:**
- **Workers have no public IP addresses** — all internet access (for SRA download) goes through NAT Gateway.
- **No SSH access to workers by default** — use SSM Session Manager for emergency debugging (no open port 22).
- **NFS server is not internet-accessible** — only reachable from the workers security group on port 2049.
- **VPC Flow Logs enabled** — all network traffic logged to CloudWatch Logs for forensic analysis.
- **S3 access via VPC Gateway Endpoint** — results never traverse the public internet.

**NCBI SRA access path:**
- SRA data is hosted on AWS in us-east-1. The `prefetch` tool accesses it via HTTPS.
- Workers must reach `sra-pub-run-odp.s3.amazonaws.com` (public S3 bucket) — this is via NAT Gateway since VPC endpoints only work for buckets in the same account.
- **Risk**: NAT Gateway is a chokepoint for 50 workers downloading simultaneously. Provision a NAT Gateway per AZ if throughput is insufficient (~45 Gbps per NAT Gateway should suffice).

### 4.4 Data Protection

**Encryption at rest:**
- S3 results bucket: SSE-S3 (AES-256) as default encryption. Use SSE-KMS if audit requirements demand key rotation tracking.
- EBS volumes on workers: encrypted with AWS-managed KMS key (default EBS encryption enabled at account level).
- DynamoDB: encryption at rest enabled by default (AWS-owned key; upgrade to customer-managed KMS if needed).

**Encryption in transit:**
- All AWS API calls use TLS 1.2+.
- SRA Toolkit `prefetch` downloads via HTTPS.
- NFS traffic between workers and index server traverses the private VPC — **unencrypted by default**. If the index is considered sensitive (it is derived from the public reference genome, so it is not), use EFS with in-transit encryption instead.

**Data residency:**
- All processing and storage in us-east-1 — no cross-region data transfer.
- S3 bucket policy explicitly denies access from outside us-east-1 if data residency is a concern.

**Data lifecycle and cleanup:**
- Worker EBS volumes contain transient intermediates (SRA, FASTQ, BAM) that are deleted after each sample. Volumes are terminated with instances.
- EBS volumes use encryption, so reclaimed Spot instance storage is cryptographically inaccessible.
- S3 bucket lifecycle rule: move results to Intelligent-Tiering after 90 days; delete processing logs after 1 year.

### 4.5 Supply Chain Security

**AMI and software integrity:**
- Build AMI using a reproducible pipeline (Packer or EC2 Image Builder).
- Pin exact versions of all tools:
  - STAR 2.7.10b (verify SHA256 checksum of binary from GitHub releases)
  - SRA Toolkit 3.0.x (verify checksum from NCBI)
  - R 4.x with DESeq2 from Bioconductor (pin Bioconductor release version)
- Store AMI build scripts in version control; tag AMI with build commit hash.
- **Do not install unnecessary packages** — minimal AMI surface.
- Scan AMI with Amazon Inspector for CVEs before deployment.
- Use ECR image scanning if using container-based deployment (ECS Fargate alternative).

**Reference genome integrity:**
- Download `Homo_sapiens.GRCh38.dna.toplevel.fa` from Ensembl FTP over HTTPS.
- Verify MD5/SHA256 checksum against Ensembl-published checksums.
- Record the exact Ensembl release (111) and checksum in the pipeline manifest.
- STAR index is deterministic given the same FASTA + parameters — store the index checksum for reproducibility.

### 4.6 Integrity and Accountability

**Result integrity:**
- Each gene count file uploaded to S3 includes an S3 Content-MD5 header to detect corruption during upload.
- S3 bucket versioning enabled — prevents accidental or malicious overwriting of results.
- S3 Object Lock (Governance mode) can be enabled for final normalized matrices to prevent deletion.

**Audit trail:**
- DynamoDB records per sample: SRA ID, tissue type, start time, end time, worker instance ID, mapping rate, outcome (success/fail/filtered), STAR version, index checksum.
- CloudTrail enabled for all AWS API calls — captures who created/modified/deleted resources.
- S3 access logging enabled on the results bucket.
- All worker stdout/stderr streamed to CloudWatch Logs (log group per tissue type, log stream per SRA ID).

**Reproducibility as integrity:**
- The entire pipeline is defined in Terraform — infrastructure changes are code-reviewed and version-controlled.
- Pipeline parameters (STAR flags, early stopping threshold, quality filters) stored in a versioned configuration file, not hardcoded.

### 4.7 SQS Queue Security

- **Queue encryption**: SQS server-side encryption (SSE-SQS or SSE-KMS).
- **Queue access policy**: only the preparation step (Lambda or admin role) can `SendMessage`; only worker roles can `ReceiveMessage`/`DeleteMessage`.
- **Dead-letter queue (DLQ)**: after 3 failed processing attempts, messages move to DLQ for manual inspection. DLQ has its own alarm.
- **Message validation**: workers validate that the SRA ID matches the expected format (`SRR[0-9]+`) before processing — prevents injection of arbitrary commands if the queue is somehow poisoned.

### 4.8 Identified Gaps and Recommendations

| Gap | Risk | Recommendation |
|---|---|---|
| NFS traffic is unencrypted | Low (public reference data on private network) | Accept risk, or migrate to EFS with TLS |
| No runtime integrity monitoring on workers | Medium (compromised binary could exfiltrate data) | Deploy AWS Systems Manager with inventory and compliance checks |
| STAR/SRA Toolkit process untrusted input (SRA files from public repo) | Medium (potential for crafted files to exploit parser bugs) | Run tools in a restricted user context (non-root); consider seccomp profiles if containerized |
| No egress filtering beyond security groups | Medium (compromised worker could exfiltrate to arbitrary endpoints) | Add NAT Gateway with network firewall rules limiting outbound to NCBI domains and VPC endpoints only |
| Pipeline scripts may log sensitive info | Low (data is public, but instance metadata could leak) | Ensure IMDSv2 is enforced (disable IMDSv1) to prevent SSRF-based credential theft |
| Terraform state contains infrastructure secrets | High | Store state in S3 with KMS encryption, enable state locking with DynamoDB, restrict access |

**IMDSv2 enforcement** — critical for EC2 workers:
```hcl
metadata_options {
  http_endpoint               = "enabled"
  http_tokens                 = "required"  # Enforces IMDSv2
  http_put_response_hop_limit = 1
}
```

---

## 5. Error Handling

### 5.1 Download Failures

- `prefetch` failures (network timeout, file not found, SRA maintenance): retry up to 3 times with exponential backoff (30s, 120s, 480s).
- If all retries fail, mark as `DOWNLOAD_FAILED` in DynamoDB, delete message from SQS, move to next sample.
- **Corrupted downloads**: `vdb-validate` run after `prefetch` to verify SRA file integrity before conversion.

### 5.2 Alignment Failures

- **Out of memory**: STAR exits with non-zero code. Log the error, mark sample as `ALIGNMENT_FAILED` in DynamoDB. These are typically the ~1% of files that require excessive BAM sorting memory.
- **Early stopping** (mapping rate < 30% after 10% of reads): terminate STAR process, mark as `LOW_MAPPING_RATE` in DynamoDB. This saves ~23% of total STAR compute time.
  - Implementation: monitor `Log.progress.out` in a background thread; kill STAR if mapping rate drops below threshold after sufficient reads are processed.
- **Non-human data detected**: mapping rate near 0% triggers early stopping. Log as `NON_HUMAN_SUSPECTED`.

### 5.3 Spot Interruptions

- 2-minute warning from EC2 metadata endpoint.
- On interruption notice: abandon current sample (do not upload partial results), allow SQS visibility timeout to expire so the message returns to the queue.
- Auto Scaling Group automatically launches replacement instances.
- Empirical data: ~5 interruptions per 1,000 files with r7a.2xlarge, resulting in <1% lost compute time.
- **Diversify capacity**: configure ASG with multiple instance types (r7a.2xlarge, r7i.2xlarge, r6a.2xlarge) using capacity-optimized allocation strategy to reduce interruption frequency.

### 5.4 Worker Health Monitoring

- CloudWatch alarm: if a worker reports no DynamoDB updates for >60 minutes, trigger SNS notification.
- Dead-letter queue alarm: if DLQ depth > 0, alert operators.
- Auto Scaling health checks: replace instances that fail EC2 status checks.

---

## 6. Quality Filtering

### 6.1 Pre-alignment Filtering

- **SRA metadata validation**: verify organism is "Homo sapiens", platform is "ILLUMINA", library layout is "PAIRED" from metadata before queueing.
- **File size check**: reject SRA files outside 200 MB – 30 GB range (already applied during metadata query).
- **SRA ID format validation**: workers reject IDs not matching `^SRR\d+$`.

### 6.2 During Alignment (Early Stopping)

- Monitor `Log.progress.out` for intermediate mapping rate.
- After 10% of reads are processed (minimum threshold to get a stable mapping rate estimate), if mapping rate < 30%, terminate alignment.
- This catches: non-human data, single-cell data mislabeled as bulk RNA-seq, severely degraded samples.

### 6.3 Post-alignment Filtering

- Parse `Log.final.out` for final metrics:
  - **Uniquely mapped reads** < 30% → exclude from normalization.
  - **Total reads** < 1 million → exclude (insufficient depth).
  - **Multi-mapped reads** > 60% → flag for review (possible contamination).
- Record all metrics in DynamoDB for downstream quality analysis.

### 6.4 Per-tissue Quality Assurance

- Before normalization: verify at least 100 samples passed QC per tissue type. If fewer, review filtering thresholds or query additional SRA IDs.
- DESeq2 PCA and sample-to-sample distance plots to identify outliers within each tissue.
- Remove outliers (>3 SD from cluster centroid in PCA space) and re-normalize.

---

## 7. Index Distribution

### 7.1 NFS-Based Distribution (Primary Approach)

Per the validated architecture from Kica et al.:
1. Launch c6in.xlarge instance with 50 GiB EBS volume containing the 29.5 GiB STAR index.
2. Export via NFS (nfsd, exports restricted to worker subnet CIDR).
3. Workers mount NFS share read-only and load index via STAR `--genomeLoad LoadAndKeep` into shared memory (`/dev/shm`).
4. Index load time: ~5–10 minutes per worker; all 50 workers initialized within ~14 minutes.
5. Total NFS data transfer cost: 50 workers × 29.5 GiB = 1,475 GiB. Cross-AZ at $0.01/GB = $14.75 (keep workers in same AZ as NFS to minimize).

**Security consideration**: NFS server security group allows inbound TCP 2049 only from workers SG. NFS exports use `root_squash` and `ro` options.

### 7.2 Alternative: EFS with Encryption

- Amazon EFS provides managed NFS with TLS in-transit encryption.
- Higher cost per GB-month ($0.30/GB vs ~$0.08/GB for EBS) but eliminates NFS server management.
- Eliminates cross-AZ transfer cost concern (EFS is multi-AZ by default).
- Consider EFS One Zone for cost savings if all workers are in a single AZ.

### 7.3 Alternative: S3 Express One Zone

- Ultra-low-latency object storage in a single AZ.
- Workers download index directly from S3 Express to local EBS/tmpfs.
- Avoids maintaining an NFS server entirely.
- Higher per-request cost but simpler architecture.

---

## 8. STAR Alignment Parameters

Based on the existing SLURM scripts and the paper's validated configuration:

```bash
STAR \
  --runThreadN 8 \
  --genomeDir /mnt/nfs/star_index \
  --genomeLoad LoadAndKeep \
  --readFilesIn ${SAMPLE}_1.fastq ${SAMPLE}_2.fastq \
  --outSAMtype BAM SortedByCoordinate \
  --quantMode GeneCounts \
  --outFileNamePrefix STAR_${SAMPLE}_ \
  --limitBAMsortRAM 20000000000 \
  --outBAMsortingBinsN 100
```

Key differences from original SLURM scripts:
- Added `--quantMode GeneCounts` (the SLURM star.slurm used `--soloType` for single-cell; this atlas targets bulk RNA-seq).
- Added `--genomeLoad LoadAndKeep` (shared memory index, avoids reloading per sample).
- Added `--limitBAMsortRAM` to cap BAM sorting memory and prevent OOM kills.
- Removed `--soloType CB_UMI_Simple` and `--soloCBwhitelist` (not applicable to bulk RNA-seq).

---

## 9. Cost Estimation

### 9.1 Compute Costs

| Component | Calculation | Cost |
|---|---|---|
| STAR workers (Spot) | 50 × r7a.2xlarge × ~22 hours × $0.30/hr (Spot ~50% discount) | ~$330 |
| NFS index server (On-Demand) | 1 × c6in.xlarge × 24 hours × $0.252/hr | ~$6 |
| Normalization instance | 1 × r6a.xlarge × 4 hours × $0.226/hr | ~$1 |
| Index build instance | 1 × r7a.2xlarge × 1 hour × $0.609/hr | ~$1 |
| **Compute subtotal** | | **~$338** |

Note: The paper reports ~$477 total for 7,216 files with optimizations (compute 70%, storage 18.5%, data transfer 11.5%). With further optimization (same-AZ deployment, EBS sizing), we target ~$400.

### 9.2 Storage Costs

| Component | Calculation | Cost |
|---|---|---|
| EBS volumes (workers) | 50 × 550 GiB × 1 day × $0.08/GB-month / 30 | ~$73 |
| EBS volume (NFS) | 50 GiB × 1 day | ~$0.13 |
| S3 results (long-term) | ~5 GiB × $0.023/GB-month | ~$0.12/month |
| **Storage subtotal** | | **~$74** |

### 9.3 Data Transfer and Other

| Component | Calculation | Cost |
|---|---|---|
| NAT Gateway (SRA downloads) | 17 TB × $0.045/GB | ~$765 |
| NAT Gateway hourly | 24 hours × $0.045/hr | ~$1 |
| Cross-AZ NFS transfer | 1.5 TB × $0.01/GB (avoidable with same-AZ) | ~$15 |
| SQS, DynamoDB, CloudWatch | Minimal | ~$5 |
| **Transfer subtotal** | | **~$786** |

### 9.4 NAT Gateway Cost Mitigation

The NAT Gateway data processing charge ($765) is the dominant cost. Mitigations:
- **SRA data is on S3 in us-east-1**: Configure `prefetch` to use the S3 endpoint directly. If the SRA public bucket can be accessed via a VPC Gateway Endpoint (it's in a different AWS account, so this requires the bucket policy to allow VPC endpoint access — NCBI's public buckets do support this), the data transfer cost drops to **$0**.
- Alternative: Use an EC2 instance with a public IP in a public subnet instead of NAT Gateway. Less secure but eliminates the per-GB NAT charge. Mitigate by using strict security groups and network ACLs.
- **Recommended approach**: Place workers in a public subnet with public IPs but no inbound rules, combined with strict outbound security group rules. This eliminates NAT Gateway costs while maintaining reasonable security.

### 9.5 Total Estimated Cost

| Scenario | Total |
|---|---|
| Conservative (NAT Gateway, cross-AZ) | ~$1,200 |
| Optimized (direct S3 VPC endpoint, same-AZ, public subnet workers) | ~$420 |
| Paper's reported cost (with optimizations, 2025 prices) | ~$477 |

---

## 10. Testing Approach

### 10.1 Unit Testing (Day 1)

- Process 5 known-good SRA IDs manually on a single instance.
- Verify: download completes, FASTQ conversion produces paired files, STAR alignment succeeds with expected mapping rate, gene count file has expected format.
- Process 2 known-bad SRA IDs (e.g., non-human, single-cell) to verify early stopping works.

### 10.2 Integration Testing (Day 2)

- Deploy full infrastructure via Terraform in a test configuration (2 workers, 20 SRA IDs across 3 tissue types).
- Verify end-to-end: SQS → worker polling → processing → S3 upload → DynamoDB status → DESeq2 normalization.
- Test Spot interruption handling: manually terminate a worker mid-processing and verify the sample is reprocessed.
- Test DLQ: submit an invalid SRA ID and verify it lands in the dead-letter queue after 3 attempts.
- Validate security controls: attempt to access NFS from outside workers SG (should fail), verify S3 bucket policy blocks public access, verify workers cannot read from results bucket.

### 10.3 Medium-Scale Validation (Day 3–4)

- Process 50–100 SRA IDs per tissue for 3 tissue types (150–300 samples total).
- Validate: mapping rate distribution matches expectations (57–87% per tissue per the paper), cost per sample matches projections (~$0.066/file).
- Run DESeq2 normalization and verify output matrix dimensions and value ranges.
- Review CloudWatch metrics: CPU utilization ~58% pipeline-wide / ~78% during STAR, RAM utilization 45–55%.

### 10.4 Full-Scale Execution (Day 5+)

- Process all ~7,250 SRA IDs.
- Monitor via CloudWatch dashboard: active workers, queue depth, DLQ depth, processing rate.
- Expected duration: ~22 hours with 50 workers (based on 1,102 node-hours from the paper for 7,216 files).

### 10.5 Security Testing

- **IAM policy audit**: Run IAM Access Analyzer to identify overly permissive policies.
- **S3 bucket policy review**: Verify no public access, check for wildcard principals.
- **VPC endpoint policies**: Verify they restrict to the specific S3 bucket and DynamoDB table.
- **IMDSv2 verification**: Attempt IMDSv1 access from a worker (should fail).
- **NFS export verification**: Attempt mount from a non-worker IP (should fail).

---

## 11. Compliance and Regulatory Considerations

### 11.1 Data Classification

- **Input data**: Publicly available from NCBI SRA. No IRB approval needed for re-analysis of public data.
- **Output data**: Derived gene expression values. Not individually identifiable in aggregated form, but individual sample expression profiles could theoretically be re-identified via expression QTL analysis if combined with genotype data.
- **Recommendation**: Treat individual sample-level results as potentially re-identifiable. Apply access controls to raw gene count files. Only publish aggregated, normalized matrices per tissue.

### 11.2 HIPAA / GDPR

- Not directly applicable since SRA data is publicly consented. However:
  - If the pipeline is later extended to process private clinical RNA-seq data, the architecture must be HIPAA-hardened (BAA with AWS, PHI-specific encryption, access logging, etc.).
  - Design the DynamoDB schema to avoid storing personally identifiable metadata (use only SRA IDs, not patient IDs or sample donor information).

### 11.3 Research Reproducibility

- Full provenance chain: software versions, reference genome version/checksum, STAR parameters, quality filter thresholds, list of included/excluded samples, normalization method.
- All captured in version-controlled configuration + DynamoDB audit table.
- Enables any researcher to reproduce the exact atlas from the same inputs.

---

## 12. Operational Runbook

### 12.1 Deployment Sequence

```bash
# 1. Initialize Terraform
terraform init && terraform plan

# 2. Deploy infrastructure (VPC, SGs, IAM, S3, SQS, DynamoDB, NFS server)
terraform apply -target=module.networking
terraform apply -target=module.storage
terraform apply -target=module.nfs_server

# 3. Build and upload STAR index (one-time)
# SSH to index-build instance via SSM
STAR --runMode genomeGenerate --runThreadN 8 \
  --genomeDir /mnt/index \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf
# Copy index to NFS server EBS volume

# 4. Populate SQS queue
python3 scripts/populate_queue.py --tissue-list tissues_list.txt

# 5. Launch Auto Scaling Group
terraform apply -target=module.workers

# 6. Monitor
# CloudWatch dashboard, SQS queue depth, DLQ alerts

# 7. After queue is drained: run normalization
python3 scripts/run_normalization.py --tissue-list tissues_list.txt

# 8. Tear down workers and NFS server
terraform destroy -target=module.workers
terraform destroy -target=module.nfs_server
```

### 12.2 Incident Response

| Incident | Detection | Response |
|---|---|---|
| Mass Spot interruptions | ASG instance count drops below threshold | Switch to On-Demand instances or diversify instance types |
| NCBI SRA outage | Download failure rate spikes in CloudWatch | Pause queue processing; resume when SRA is back |
| Compromised worker (anomalous egress traffic) | VPC Flow Logs + CloudWatch anomaly detection | Isolate instance (remove from SG), forensic snapshot of EBS, terminate, rotate IAM role credentials |
| Queue poisoning detected | Invalid SRA IDs in DLQ | Investigate SQS access logs in CloudTrail, tighten queue policy |
| EBS volume full | CloudWatch disk utilization alarm at 85% | Worker self-heals by cleaning intermediates; if persistent, increase EBS size in launch template |

---

## Self-Assessment

### 1. Blind Spots

1. **Biological validity of quality thresholds**: The 30% mapping rate threshold and sample exclusion criteria are adopted from the paper without independent validation. A domain expert in transcriptomics should verify these thresholds are appropriate for all 20 tissue types — some tissues (e.g., immune cells with high somatic recombination) may have legitimately different mapping rate distributions.

2. **DESeq2 normalization methodology**: The plan treats normalization as a straightforward aggregation step, but cross-study batch effects from combining samples from different labs, sequencing depths, and library preparation protocols are a significant scientific concern. The plan does not address batch correction methods (e.g., ComBat, RUVseq) that may be needed for a meaningful atlas.

3. **Cost optimization for data transfer**: The NAT Gateway cost dominance was identified, but the exact mechanism for accessing NCBI's public S3 buckets via VPC endpoints (which depends on NCBI's bucket policy configuration) was not empirically verified. The $0 vs $765 cost difference is significant and should be tested before committing to an architecture.

### 2. Low Confidence

- **Spot instance interruption rates**: The <1% loss cited from the paper was measured in 2024–2025. Spot market conditions in us-east-1 for r7a.2xlarge may differ at execution time. The capacity-optimized strategy with instance type diversification mitigates this but the exact savings are uncertain.
- **EBS volume sizing at 550 GiB**: Based on the paper's estimate for worst-case FASTQ expansion (17× for a 30 GB SRA file = 510 GB + overhead). If fasterq-dump requires additional temporary space beyond this, workers could run out of disk. The paper reports this as sufficient, but edge cases may exist.
- **NFS server adequacy for 50+ concurrent workers**: The c6in.xlarge is validated for 50 workers in the paper. Scaling beyond this (e.g., to speed up processing) requires a larger NFS server or migration to EFS/S3 Express.
- **Egress filtering specificity**: Recommending NAT-less architecture (public subnet workers) trades cost for security surface. The actual risk depends on how NCBI's SRA bucket is configured and whether VPC endpoint access is supported.

### 3. Suggestions for Other Analytical Perspectives

- **Performance perspective**: Should examine STAR `--genomeLoad` shared memory behavior under Spot interruption (does shared memory segment persist if STAR crashes? Memory leak risk?), optimal EBS IOPS/throughput for fasterq-dump workload, and whether GP3 baseline performance is sufficient or if io2 is needed for the largest files.
- **Maintainability perspective**: Should examine the operational burden of managing AMI updates (STAR version bumps, security patches), Terraform state management across multiple pipeline runs, and whether a workflow manager (Step Functions, Nextflow, Snakemake) would reduce the custom scripting needed for orchestration logic.
- **Cost perspective**: Should perform a detailed analysis of S3 Express One Zone vs EFS vs NFS for index distribution at various worker counts, and evaluate whether AWS Batch would simplify the infrastructure while providing equivalent cost control compared to the custom ASG + SQS approach.
