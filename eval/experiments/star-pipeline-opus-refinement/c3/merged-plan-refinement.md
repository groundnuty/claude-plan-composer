# Merged Plan Refinement Changelog

## Changes Applied

1. **Added §2.4 AWS Service Quotas and Limits** (Issue 1, critical): Added table documenting EC2 Spot vCPU quota (default 1,600), Batch array job size limit (10,000), and S3 request rate limits. Included required values and actions. Also added quota verification to Week 1 of implementation timeline.

2. **Enhanced Stage 2 quality gate script** (Issue 2, critical): Added extraction of `MISMATCH_PCT` and `TOO_SHORT_PCT` from STAR Log.final.out. Replaced single mapping-rate check with multi-metric quality gate that checks: mapping rate, mismatch rate (>10% = non-human), total read count (<1M = insufficient depth), and multi-mapping rate (>50% = ambiguous). Each filter reason is recorded in DynamoDB. Also added "High mismatch rate" row to Stage 2 error taxonomy table.

3. **Added resource utilization analysis to §4.1** (Issue 3, important): Added paragraph explaining expected memory utilization (~50-60% on 128 GB) and why the headroom is intentional (OOM kills are the most expensive failure mode). Added CPU utilization note (~85-95% during alignment, single-threaded during genome loading).

4. **Added §4.3 Container Security Settings** (Issue 4, important): Added Batch job definition JSON snippet showing `privileged: false`, `readonlyRootFilesystem: true`, and `capabilities.drop: ["ALL"]`. Explained that only `/scratch` mount is writable.

5. **Added --runThreadN rationale** (Issue 5, important): Added comment in STAR command explaining why 12 threads on 16-vCPU instance. Added paragraph in §4.1 explaining the 12-vs-16 thread decision (leaving headroom for S3 transfers, zcat, OS). Made STAR command use `${STAR_THREADS:-12}` for configurability.
