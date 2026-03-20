---
total_issues: 7
by_severity:
  critical: 1
  important: 3
  minor: 3
by_type:
  content_loss: 3
  contradiction: 1
  shallow_treatment: 2
  bloat: 1
by_lens:
  critical-review: 3
  performance: 2
  security: 2
issues_fixed: 4
issues_acknowledged_not_fixed: 3
---

## Issue 1: Missing Dockerfile for fused container

- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan provides complete Dockerfiles for all three containers (SRA download, STAR alignment, DESeq2), including base images, package installation, and entrypoint configuration. The critical-review plan also specifies Docker image contents.
- **What merged plan has**: Only mentions "Docker container: Ubuntu 22.04 + SRA Toolkit 3.0.x + STAR 2.7.11b + AWS CLI + pigz" without a Dockerfile.
- **Fix**: Add a Dockerfile for the fused container and DESeq2 container.
- **Fixed**: yes

## Issue 2: Missing vdb-config cloud setup in container

- **Type**: content_loss
- **Severity**: critical
- **Lens**: critical-review
- **Original content**: Critical-review §2.1 Risk 3: "SRA Toolkit's cloud configuration (`vdb-config --cloud-identity`) must be properly set in the container, or it may default to downloading from NCBI servers over the internet." §5.3 mentions `vdb-config --set /repository/user/main/public/root` but this is in the throttling section, not in the Dockerfile/container setup.
- **What merged plan has**: vdb-config mentioned only in §5.3 (throttling protection) but not in the actual container setup script or Dockerfile.
- **Fix**: Add vdb-config cloud setup to the Dockerfile and/or the job script's initialization.
- **Fixed**: yes

## Issue 3: Missing NAT Gateway cost in cost estimation

- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: The pipeline requires a NAT Gateway for SRA downloads. NAT Gateway costs $0.045/hr + $0.045/GB processed. With ~17 TB of SRA downloads, data processing costs alone would be ~$765. However, with S3 VPC endpoint, S3 traffic is free through the gateway endpoint — only SRA download traffic goes through NAT.
- **What merged plan has**: Cost estimation lists data transfer as $0 but doesn't account for NAT Gateway hourly charges or data processing charges for SRA downloads through NAT.
- **Fix**: Add NAT Gateway cost to the cost estimation. Note: SRA data in us-east-1 may be accessible via VPC without NAT if using AWS Open Data S3 paths, but if going through NCBI HTTPS, NAT Gateway charges apply.
- **Fixed**: yes

## Issue 4: Batch wrapper script doesn't handle per-sample failure gracefully

- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan's batch wrapper processes samples sequentially. If one sample fails in the middle, `set -euo pipefail` would terminate the entire batch, losing remaining unprocessed samples.
- **What merged plan has**: The batch_wrapper.sh uses `set -euo pipefail` implicitly (from the individual script) but doesn't show error handling between samples in the batch loop.
- **Fix**: Add per-sample error handling in the batch wrapper to continue processing remaining samples after a failure.
- **Fixed**: yes

## Issue 5: Operational runbook missing

- **Type**: content_loss (minor)
- **Severity**: minor
- **Lens**: security
- **Original content**: Security plan §12.2 provides a "Common Failure Scenarios" operational runbook with detection/response for Spot capacity unavailable, SRA rate limiting, STAR OOM, S3 throttling, and tissue under minimum samples.
- **What merged plan has**: These scenarios are covered across §5 (error handling) and §12 (monitoring) but not consolidated into an operational runbook format.
- **Fix**: Not fixing — the information is present, just organized differently. The error handling table in §5.1 serves this purpose.
- **Fixed**: no

## Issue 6: S3 Object Lock on atlas/ prefix not mentioned in storage section

- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: security
- **Original content**: Security plan mentions S3 Object Lock (governance mode) on the `atlas/` prefix for final outputs, and S3 versioning on the entire bucket.
- **What merged plan has**: Terraform IaC mentions "Object Lock on atlas/" in a comment in the file layout, but the storage lifecycle section (§7.4) and security section (§8) don't mention it.
- **Fix**: Not fixing — the IaC comment captures the intent, and this is a minor implementation detail.
- **Fixed**: no

## Issue 7: DynamoDB Streams not mentioned

- **Type**: bloat (actually minor content_loss)
- **Severity**: minor
- **Lens**: security
- **Original content**: Security plan mentions DynamoDB Streams for change capture on the tracking table.
- **What merged plan has**: Not mentioned.
- **Fix**: Not fixing — DynamoDB Streams for change capture is optional and adds complexity without clear benefit for this pipeline's audit requirements. CloudTrail already captures DynamoDB API calls.
- **Fixed**: no
