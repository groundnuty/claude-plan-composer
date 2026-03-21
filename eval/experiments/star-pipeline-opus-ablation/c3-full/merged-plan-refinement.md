# Refinement Changelog

**Source**: `merged-plan-critique.md` (6 issues: 1 critical, 3 important, 2 minor)
**Fixed**: 4 of 6 (all critical + important); 2 minor acknowledged but not fixed.

1. **Added §4.4 "Batch Job Definition Parameters"** — Restored vCPUs=14, memory=120 GiB, sharedMemorySize=33000 MiB, timeout=6 h, retryStrategy=2 from performance plan §5.2. Rationale for vCPUs=14 (prevents Batch co-scheduling two jobs on a 16-vCPU instance) was missing entirely. *(Issue 2, important/performance)*
2. **Added §5.3 "Per-Sample Timing Model"** — Restored per-sample timing breakdown (typical/large/very-large) and aggregate throughput projections at 50/80/100/150 concurrency from performance plan §2.4. Merged plan only had coarse "1-4 hrs per batch" estimate. *(Issue 1, important/performance)*
3. **Added §10.1 "Launch Template User Data" for NVMe RAID-0** — Moved `mdadm --create` out of the container script into launch-template user data where it runs as root before the container starts. Container script now references pre-mounted `/local/nvme`. Previous placement required root/privileged container access. *(Issue 3, critical/performance)*
4. **Added §9.1 "Manifest Format"** — Specified CSV columns (`srr_id,tissue,estimated_size_gb,source_study`) and noted Lambda partitioning into batch assignments, restoring content from maintainability plan §12. *(Issue 4, important/maintainability)*

**Not fixed**:
- Issue 5 (minor/security): Idempotency check at container startup — implicit in DynamoDB status tracking; adding explicit check would require script changes beyond critique scope.
- Issue 6 (minor/bloat): Phase 1 Analysis and Phase 3 Constitutional Review sections retained as required by task format.
