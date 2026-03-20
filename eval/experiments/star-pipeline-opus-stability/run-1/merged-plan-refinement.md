# Refinement Changelog

## Fixes Applied (4 of 7 issues)

1. **§4.5 Peak Load Behavior** (Issue #2, important/performance) — Added aggregate resource summary and cost burn rate analysis at peak: 50× r6i.2xlarge = 400 vCPU, 1.6 TB RAM; $19/hr Spot, $50.40/hr On-Demand fallback.
2. **§7.2 EFS Cold-Start Note** (Issue #3, important/maintainability) — Added paragraph on cold-start behavior when 100 instances simultaneously read the 27 GB STAR index from EFS, recommending EFS Provisioned Throughput ≥ 3 GB/s or staggered launch.
3. **§6.6 Strandedness Alternative** (Issue #4, important/critical-review) — Added note about alternative approach of normalizing stranded and unstranded samples separately, then checking compatibility via PCA before combining.
4. **§18 Risk Register entries #13–#14** (Issue #1, critical/security) — Added "Compromised container image" (mitigated by digest pinning, ECR immutable tags, Trivy scanning) and "SSRF credential theft on Spot instances" (mitigated by IMDSv2 enforcement, hop limit = 1).

## Issues Acknowledged but Not Fixed (3 of 7)

- **Issue #5** (minor/performance): STAR using 8 threads on 8 vCPUs — standard practice; OS scheduler handles system tasks during I/O waits.
- **Issue #6** (minor/critical-review): Constitutional Review section redundancy — retained because it was explicitly requested in the task requirements.
- **Issue #7** (minor/security): CIDR-restricted outbound rules for NCBI/Ensembl — not fixed because these CIDRs change frequently; HTTPS-only outbound is sufficient.
