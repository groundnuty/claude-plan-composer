# Merged Plan Refinement Changelog

## Changes Applied

1. **Section 3.1 — Fixed incorrect BAM sorting memory justification (critical)**: Replaced "BAM sorting buffers and working memory, total usage can reach 50–60 GB" with accurate description for `--outSAMtype None` mode: "alignment working memory (read buffering, splice junction tables, thread-local storage), totaling ~40–45 GB". The 128 GB instance is still justified but the rationale now correctly reflects the no-BAM configuration used in this plan.

2. **Section 3.3 — Added EBS snapshot lazy-loading warning (important)**: Added paragraph explaining that EBS volumes from snapshots use lazy loading, which can slow the first STAR job on fresh instances. Included two mitigations: (a) EBS Fast Snapshot Restore at ~$72 for a 48-hour run, and (b) a `dd` warmup step. Also added the FSR cost to the cost estimation table in Section 10.2.

3. **Section 9.5 — Added compute isolation / Fargate option (important)**: Added new subsection 9.5 "Compute Isolation" explaining that Fargate provides higher isolation (micro-VM per task) but doesn't support EBS snapshot mounts. For this pipeline with public SRA data, the default EC2 launch type is acceptable. Renumbered former 9.5 to 9.6.

4. **Section 10.2 — Updated storage cost table**: Added EBS Fast Snapshot Restore as an optional line item (~$72), updated storage total to show range ($226–$298) reflecting the optional FSR cost. Propagated to grand total.
