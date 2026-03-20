# Merged Plan Refinement Changelog

## Changes Made

1. **Added Dockerfiles for both containers (§4.3)** — Added complete Dockerfile for `star-aligner` (fused Stage 1+2) and `deseq2-normalizer` (Stage 3) containers with pinned package versions, non-root user, and proper SRA Toolkit cloud configuration. [Fixes Issue #1: content_loss/important]

2. **Added vdb-config cloud-native SRA access to Dockerfile (§4.3)** — The Dockerfile now configures SRA Toolkit to use AWS cloud-native S3 paths for SRA data, which avoids downloading through NCBI HTTPS servers. This is critical both for performance (faster downloads) and cost (avoids NAT Gateway data processing charges on ~17 TB). [Fixes Issue #2: content_loss/critical]

3. **Added NAT Gateway cost to cost estimation (§10.3)** — Added NAT Gateway hourly charges (~$16) and data processing charges (~$50 with cloud-native SRA access, up to ~$765 without). Updated total cost from ~$1,358 to ~$1,422 and budget recommendation from $1,500–$2,000 to $1,500–$2,500. Added NAT Gateway sensitivity row to §10.5. Added NAT Gateway monitoring to CloudWatch dashboard (§12.1). Added NAT verification step to Phase 1 testing (§11.1). [Fixes Issue #3: content_loss/important]

4. **Fixed batch wrapper per-sample error handling (§4.5)** — Changed `batch_wrapper.sh` to use `set -uo pipefail` (without `-e`) and wrapped `process_sample.sh` calls in `if ! ... ; then` blocks to continue processing remaining samples after a failure. Added cleanup of partial data on failure. Batch exits with failure only if ALL samples fail. [Fixes Issue #4: shallow_treatment/important]

5. **Restructured §4.3-4.5** — Separated container definitions (§4.3) from the process_sample.sh script (§4.4) and batch_wrapper.sh (§4.5), renumbering Stage 3 to §4.6. This improves readability and makes the Dockerfile-to-script relationship clear.
