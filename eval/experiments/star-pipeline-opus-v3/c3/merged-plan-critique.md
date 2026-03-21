---
total_issues: 7
by_severity:
  critical: 1
  important: 3
  minor: 3
by_type:
  content_loss: 4
  contradiction: 0
  shallow_treatment: 2
  bloat: 1
by_lens:
  critical-review: 3
  maintainability: 1
  performance: 2
  security: 1
issues_fixed: 4
issues_acknowledged_not_fixed: 3
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: Performance plan §9.1 provides detailed per-sample timing breakdown for STAR index loading from EBS snapshot (2-3 min) vs S3 download, and §3.2 identifies "Genome index loading time" as a scaling ceiling: "Each new STAR instance must load the ~30 GB genome index from EBS into RAM. This takes 2–5 minutes." Also §5.1: "Use STAR's shared-memory mode (`--genomeLoad LoadAndKeep`) if running multiple samples per instance."
- **What merged plan has**: The merged plan mentions `--genomeLoad` nowhere. The STAR alignment script processes one sample per container invocation and always downloads the index fresh. No mention of `--genomeLoad LoadAndKeep` for multi-sample-per-instance scenarios or pre-populating page cache.
- **Fix**: Add a note about `--genomeLoad LoadAndKeep` as an optimization for running multiple samples per instance, and mention page cache pre-population.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan §9.4 provides a detailed VPC architecture diagram showing public/private subnets, NAT gateway, VPC endpoints (S3 Gateway, ECR Interface, CloudWatch, DynamoDB). Also §9.5 specifies container security: "No root processes: USER nonroot", "Read-only root filesystem: readonlyRootFilesystem: true", "No privileged containers: privileged: false".
- **What merged plan has**: Section 10.3 mentions private subnets, S3 Gateway VPC Endpoint, NAT, security groups, VPC Flow Logs but lacks the VPC architecture diagram. Section 10.4 mentions image pinning, ECR scanning, SRR validation, and Secrets Manager but omits the container hardening specifics (nonroot user, read-only root filesystem, privileged: false).
- **Fix**: Add container hardening specifics (nonroot user, read-only root filesystem, no privileged containers) to Section 10.4.
- **Fixed**: yes

## Issue 3
- **Type**: content_loss
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review §2 extensively discusses using S3-hosted SRA data directly: "NCBI provides SRA data directly in S3 (us-east-1). Using `aws s3 cp s3://sra-pub-run-odp/sra/${SRR_ID}/${SRR_ID} /scratch/` avoids the prefetch step entirely, eliminating the NCBI API bottleneck. **This is the recommended approach.**"
- **What merged plan has**: The merged plan mentions S3-hosted SRA data and `accept_aws_charges = true` in the SRA toolkit config, but doesn't provide the explicit S3 path (`s3://sra-pub-run-odp/`) in the download script or discuss when to use direct S3 copy vs prefetch.
- **Fix**: Add the explicit `s3://sra-pub-run-odp/` path as a primary download method with prefetch as fallback in the download script.
- **Fixed**: yes

## Issue 4
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan §9.3 provides a "Throughput Under Expected vs. Peak Load" table with 4 scenarios and §3.5 "Scaling Ceilings" identifies: (1) EBS provisioning latency at scale, (2) Download stage as pipeline bottleneck, (3) Spot interruption cascading. Also §8.5 lists specific "Missing Benchmarks to Measure During Testing" including actual fasterq-dump throughput, STAR index load time comparisons, NCBI throttling behavior, memory high-water mark.
- **What merged plan has**: Throughput table is included but only 3 scenarios. Missing benchmarks list and scaling ceilings analysis are not present.
- **Fix**: Add the "Missing Benchmarks to Measure" list to the testing section.
- **Fixed**: yes

## Issue 5
- **Type**: content_loss
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: Maintainability plan §11.2 identifies "Risk 4: Step Functions state machine tightly couples stage ordering" and discusses parameterized templates. Also notes that STAR version pinning in container images "is acceptable and actually desired" with guidance on upgrade procedure.
- **What merged plan has**: These specific coupling risks are omitted (only 3 of 5 risks included).
- **Fix**: Not fixing — these are lower-priority coupling risks. The plan already covers the 3 most important ones.
- **Fixed**: no

## Issue 6
- **Type**: bloat
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: N/A
- **What merged plan has**: Section 2.3 "Merged Download+Alignment Option" discusses the trade-off but then recommends against it. The same option is mentioned again in §11.5 cost optimization. Minor redundancy.
- **Fix**: Not fixing — the first mention provides rationale, the second is a brief reference in context of cost optimization. Both serve different purposes.
- **Fixed**: no

## Issue 7
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: security
- **Original content**: Security plan §9.7 lists specific security gaps: "No data integrity verification after S3 upload" with recommendation for S3 checksums (SHA-256), "No MFA-delete on S3 bucket" for normalized prefix.
- **What merged plan has**: These specific gap recommendations are not included.
- **Fix**: Not fixing — the plan is already comprehensive on security. MFA-delete and per-upload checksums are defensive-in-depth measures for public data that add complexity without proportional benefit.
- **Fixed**: no
