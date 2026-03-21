# Merged Plan Refinement Changelog

## Changes Applied

1. **Added §1.7 ESM-2 Tier 2 documentation** (Issue 1, critical/content_loss): The performance plan's ESM-2 predicted contact map tier was completely dropped from the merged plan. Added full documentation of the approach (ESM-2 model spec, quality gate, resource cost) as a deferred-but-documented future extension with clear adoption criteria. This preserves the performance plan's key insight while respecting the critical-review plan's validation concerns.

2. **Added §3.2.5 Memory Budget Analysis** (Issue 2, critical/content_loss): The performance plan's detailed per-component memory breakdown and laptop-specific memory-constrained strategy (memmap, per-ontology processing, stream every 1000 proteins) was missing. Added concrete memory numbers and a specific strategy for 8-16 GB RAM laptops.

3. **Added concrete bug example to §4.4** (Issue 3, important/content_loss): Strengthened the rationale for immutable QueryFile by citing the specific bug in mDeepFRI's existing API where `load_query_file` must be called twice due to in-place mutation.

4. **Added §9.3.1 Expected vs. Peak Load Profile** (Issue 4, important/shallow_treatment): Added the performance plan's UHGP-specific load profile (average protein length, contact map working set, peak scenarios) that was missing from resource requirements.

5. **Added §4.3.1 Residual Coupling Risks** (Issue 6, important/content_loss): Added the maintainability plan's table of 5 specific coupling risks that remain despite the modular decomposition, with mitigations.

6. **Added ESM-2 tradeoff note to §1.6** (Issue 9, important/contradiction): Explicitly documented the accuracy tradeoff of deferring ESM-2 Tier 2 (20% of proteins fall to CNN, 5-15% lower AUPR).

7. **Added --model flag to CLI** (Issue 10, minor/shallow_treatment): Added model version selection to CLI design decisions for runtime model management.

8. **Added macOS ARM64 technical notes to §4.7** (Issue 11, minor/content_loss): Added specific technical issues for macOS ARM64 (no onnxruntime-gpu, OpenMP requires libomp, Apple Clang limitations).

## Issues Acknowledged But Not Fixed

- **Issue 5** (maintainability architectural boundaries): Decisions already encoded in module structure; separate callout would add bloat.
- **Issue 7** (security P3 details): GPU memory side-channels and plugin sandboxing are P3 items adequately represented in controls matrix.
- **Issue 8** (source annotations): Required by merge instructions for provenance tracking.
- **Issue 12** (security overlap): Intentional defense-in-depth documentation pattern.
