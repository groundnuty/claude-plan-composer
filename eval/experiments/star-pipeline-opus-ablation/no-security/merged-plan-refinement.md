# Merged Plan Refinement Changelog

## Fixes Applied

1. **§2.1 Orchestration — Map state batching (critical)**: Changed Map state from "per sample" to "per batch group of 7-10 samples". Added "Generate Sample Batches" Lambda step. Updated diagram to show batch_wrapper.sh processing multiple samples per Batch job. Added explanation of why batch groups (not per-sample jobs) are necessary to make multi-sample batching work with `--genomeLoad LoadAndKeep`. Adjusted maxConcurrency from 100 to 15 per tissue (since each branch now processes 7-10 samples). This was a fundamental contradiction between the orchestration design and the multi-sample batching optimization.

2. **§7.2 Mouse xenograft contamination (important)**: Added paragraph explaining that mouse xenograft samples can pass the 60% mapping rate threshold due to mouse-human sequence conservation (50-70% mapping rate possible). Documented as a known limitation. Added to §19 Weakest Parts as item 7.

3. **§3.2 and §4 Index build instance sizing (important)**: Changed Stage 0 instance specification from a single "r5.4xlarge" to "r5.4xlarge (primary assembly) or r5.8xlarge (toplevel)" with explicit note that primary assembly needs ~100 GB RAM while toplevel needs ~160 GB. Referenced original SLURM script's `--limitGenomeGenerateRAM 168632691637` as evidence.

4. **§12 LocalStack for local testing (important)**: Added new "Local Development Testing" section before Phase 1, describing how to test Docker containers locally with LocalStack for S3/DynamoDB mocking before incurring any AWS costs.

## Additional Minor Improvements During Fixing

- Added STAR version verification logic to batch_wrapper.sh (§3.4) — validates that `STAR --version` matches the index version before proceeding
- Moved `trap` handler to the top of batch_wrapper.sh for better error handling coverage
- Added `set -euo pipefail` to batch_wrapper.sh for safety
- Added per-sub-step timing breakdown table in §2.3 (from performance plan's detailed analysis)
- Clarified Spot interruption handling for batched jobs: only the current sample needs restart, not the entire batch (if DynamoDB tracking is used for idempotency)

## Issues Acknowledged but Not Fixed

- **Per-sub-step timing in §2.3**: Added the breakdown table as a bonus improvement rather than leaving as aggregate-only
- **Appendix bloat**: Retained as merge provenance documentation; low cost, useful for reviewers understanding which lens contributed what
