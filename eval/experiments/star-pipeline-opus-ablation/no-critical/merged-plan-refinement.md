# Refinement Changelog

## Fix 1: NAT Gateway cost contradiction (Issue 1 — important/contradiction)
Replaced contradictory "$35 for 17 TB" NAT Gateway estimate with dual-scenario cost table: ~$35 when using AWS Open Data SRA mirror (recommended) vs ~$765 when downloading via NCBI HTTPS. Added NAT Gateway cost risk to §17 Risk Register. Elevated SRA download source choice to §18 Design Decisions table with rationale.

## Fix 2: Missing STAR aggregate RAM cost figure (Issue 2 — important/content_loss)
Added concrete scaling cost to §11.2 bottleneck #1: "At 100 concurrent STAR workers × 128 GB each = 12.8 TB of aggregate RAM, costing ~$30/hour at Spot pricing." This makes the scaling ceiling tangible for capacity planning.

## Fix 3: Missing `--soloType` departure note (Issue 3 — minor/content_loss)
Added bullet to §4.4 explaining that the original `star.slurm` used `--soloType CB_UMI_Simple` (single-cell RNA-seq mode), which is incorrect for this bulk RNA-seq atlas. The merged plan uses `--quantMode GeneCounts` for standard paired-end alignment instead.

## Not fixed (acknowledged)
- **Issue 4**: Operational runbook format (shallow_treatment/minor) — content is fully covered in §8 error handling tables, just in a different format.
- **Issue 5**: Appendix A comparison analysis bloat (bloat/important) — correctly placed at end, labeled as comparison analysis, doesn't interfere with operational plan.
