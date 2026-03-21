# Merged Plan Refinement Changelog

## Changes Applied

1. **Download script: Added S3-hosted SRA as primary download method** (Issue #3, important, critical-review content_loss)
   - Added `s3://sra-pub-run-odp/sra/${SRR_ID}/${SRR_ID}` as the primary download path with `aws s3 cp`
   - `prefetch` is now the fallback when the accession is not available in the S3 mirror
   - Updated key design notes to explain the S3-first approach and its cost/throttling benefits
   - Updated data transfer costs section (7.3) to reference the specific S3 path
   - Updated IAM role for Stage 1 to include `s3:GetObject` on `sra-pub-run-odp` bucket

2. **STAR alignment: Added `--genomeLoad LoadAndKeep` optimization note** (Issue #1, critical, performance content_loss)
   - Added paragraph after the align.sh script explaining `--genomeLoad LoadAndKeep` for multi-sample-per-instance scenarios
   - Noted this is not applicable in the default one-sample-per-container configuration
   - Included cleanup instruction (`STAR --genomeLoad Remove`)

3. **Container security: Added hardening specifics** (Issue #2, important, security content_loss)
   - Added `USER nonroot` recommendation to Section 10.4
   - Added `readonlyRootFilesystem: true` with writable mount guidance
   - Added `privileged: false` requirement

4. **Testing: Added missing benchmarks list** (Issue #4, important, performance shallow_treatment)
   - Added new Section 12.6 "Missing Benchmarks to Measure During Testing" with 7 specific benchmarks
   - Benchmarks cover fasterq-dump throughput, STAR index load time, Spot interruption rates, NCBI throttling, memory high-water marks, S3 upload throughput, and DESeq2 scaling

## Issues Acknowledged but Not Fixed

- Issue #5 (minor): Step Functions coupling risk and STAR version pinning guidance omitted — lower priority, plan already covers top 3 coupling risks
- Issue #6 (minor): Minor redundancy in merged download+align discussion — serves different purposes in each location
- Issue #7 (minor): S3 checksums and MFA-delete recommendations omitted — defensive-in-depth for public data, adds complexity without proportional benefit
