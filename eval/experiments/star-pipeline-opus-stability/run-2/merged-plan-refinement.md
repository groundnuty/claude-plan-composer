# Merged Plan Refinement Changelog

## Fixes Applied (4 of 7 issues)

1. **[CRITICAL] Instance-level STAR index caching** (Issue 1, performance): Added check in `orchestrator.sh` to skip S3 index download if `/scratch/star_index/Genome` and `SA` already exist on the instance; cleanup() preserves index directory. Eliminates redundant downloads when AWS Batch reuses instances across jobs.

2. **[IMPORTANT] Security findings table** (Issue 2, security): Added Section 11.7 "Security Findings and Recommendations" with 7 prioritized findings from the security plan, including MFA gate for production, DynamoDB LeadingKeys conditions, and container supply-chain checksum verification.

3. **[IMPORTANT] Wall time calculation clarity** (Issue 3, performance): Added explicit formula in Section 13.4: `7,250 samples / 100 workers = 72.5 batches × 25 min = ~30 hours`. Clarifies that combined stages eliminate the need for stage overlap modeling.

4. **[IMPORTANT] Kraken2 contamination pre-screen** (Issue 4, critical-review): Added Section 9.2 "Optional: Species Contamination Pre-Screen" recommending Kraken2/BLAST on 100K-read subsample (~2 min/sample, ~240 CPU-hours total) for datasets with suspected high contamination rates.

## Issues Acknowledged but Not Fixed (3 of 7)

5. **[MINOR] Aligner abstraction bloat** (Issue 5): Kept as-is — appendix material clearly labeled as future-proofing.
6. **[MINOR] readFilesCommand omission** (Issue 6): Not actually an issue — correctly omitted since combined stages use uncompressed local FASTQ.
7. **[MINOR] VPC Flow Logs cost** (Issue 7): Kept for completeness — low security value noted but acceptable for audit trail.
