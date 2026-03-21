# Merged Plan Refinement Changelog

## Changes Applied

1. **Removed duplicate risk entry** (§15): "EC2 vCPU service quota limits" was a duplicate of "AWS vCPU service quota" — removed the redundant row.

2. **Added STAR shared memory mode** (§4.1): Added `--genomeLoad LoadAndKeep` optimization note for running multiple samples per instance, sourced from performance and security plans.

3. **Added Fargate alternative** (§4.1): Added note about using AWS Fargate for Stages 1 and 3 as a simpler alternative to EC2, with trade-off analysis. Sourced from security plan.

4. **Added implementation timeline** (§12.6): Added 7-week implementation schedule from critical-review plan, covering sample curation through validation.

5. **Added strandedness auto-detection code** (§3.3): Added concrete R function `detect_strandedness()` with majority-vote logic to replace hardcoded column 2. Critical correctness fix sourced from critical-review plan.

6. **Made SRA S3 direct access primary** (§3.1): Download script now tries `s3://sra-pub-run-odp/` first (bypasses NCBI API throttling entirely), with prefetch as fallback. Critical performance fix sourced from critical-review plan.

7. **Added --outTmpDir to STAR command** (§3.2): Added `--outTmpDir "$SCRATCH/star_tmp"` to control temp file location, preventing writes to uncontrolled directories. Sourced from performance and security plans.

8. **Added benchmarks-to-measure section** (§12.7): Added 7 specific benchmarks to measure during Phase 2-3 testing to validate cost and performance assumptions. Sourced from performance plan.

## Issues Acknowledged but Not Fixed

- **S3 cross-region replication**: Minor; S3 versioning provides sufficient protection for derived data.
- **QC threshold contradiction (40% vs 30%)**: Both statements are present with sufficient context — 30% is an explicit exception for rare tissues.
- **Versioned runs detail**: Recommendation is included as a forward-looking bullet point; detailed re-processing design is out of scope.
- **Comparison table placement**: Required by the merge process; provides provenance transparency.
