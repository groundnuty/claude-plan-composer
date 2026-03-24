# Merged Plan Refinement Changelog

## Fixes Applied

1. **[Critical] Added BAM SortedByCoordinate memory budget** (Section 4.1): Added the full worst-case memory breakdown (59 GiB) for the BAM output configuration alongside the `--outSAMtype None` budget. Also added the `--outSAMtype BAM Unsorted` middle-ground option from the critical-review plan that was lost during merge.

2. **[Critical] Expanded scaling model** (Section 18.6): Replaced one-line cost sensitivity table with full component breakdown across 25/50/100 worker fleet sizes, showing how EBS, NFS, and compute costs change at each scale point. This was the performance plan's key unique contribution that was reduced to a shallow summary.

3. **[Important] Added FASTQ persistence trade-off** (Section 12.4): New subsection explaining why FASTQ files are not stored in S3 (~$3,000/month for 130 TB), the re-download trade-off (~5 min median), and the optional debug mode flag. This was a concrete analysis from the maintainability plan that was lost.

4. **[Important] Expanded STAR version upgrade process** (Section 14.2): Added the "store alongside, not replacing" detail for index versioning, specific validation criteria (Pearson r ≥ 0.99, mapping rate ±2%, detected genes), and parallel deployment specifics. These were in the maintainability plan's detailed upgrade process.

5. **[Important] Added SRA Toolkit credential handling** (Section 6.1): New block explaining that prefetch needs no auth for public data, how to use Secrets Manager for API keys when rate limiting is needed, and that the cache directory is on encrypted EBS. From the security plan.

6. **[Important] Added pricing variance note** (Section 18.1): Clarified that Spot pricing varies ($0.18–$0.30/hr), the estimate uses $0.27/hr mid-range, and actual costs depend on market conditions. Resolves the contradiction between plans using different Spot price assumptions.

7. **[Important] Added fasterq-dump temp space analysis** (Section 4.3): New analysis showing peak EBS usage during fasterq-dump (480 GiB for 30 GiB SRA file), justifying the 550 GiB large-file EBS size and the 200 GiB small-file EBS size. Also added routing recommendation (files > 8 GiB to large queue for safety). From the critical-review plan.

## Issues Acknowledged but Not Fixed

8. **[Minor] STAR integer-based reproducibility explanation**: The technical detail about suffix array lookups is accurate but not necessary for an implementation plan.

9. **[Minor] Alternative aligners section**: Brief and provides useful context for the STAR decision — not bloat.

10. **[Minor] SRA download time bottleneck analysis**: The S3 VPC endpoint optimization addresses the cost side; the time analysis (24-31% of execution) doesn't change architecture decisions.

11. **[Minor] Regulatory section verbosity**: Appropriately brief for compliance-conscious institutions.

12. **[Minor] Python controller "~500 lines" detail**: Adds concreteness but not critical for implementation.
