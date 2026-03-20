# Refinement Changelog

## Fixes Applied (4/7 issues)

1. **Section 5.3 — Added `BatchPredictor` class** (Issue 1, important/content_loss): Restored concrete code example from compatibility plan showing ONNX/TF backend abstraction with `predict_batch` method, padded adjacency matrix handling, and mask management.

2. **Section 5.2 — Added `tf2onnx` conversion command** (Issue 2, minor/content_loss): Added the exact `python -m tf2onnx.convert --saved-model deepfri_saved_model/ --output deepfri_gcn_mf.onnx --opset 13` command from critical-review plan.

3. **Section 5.7 — Clarified 2-4 day performance estimate** (Issue 3, important/contradiction): Added note explaining the 2-4 day "with structures" estimate includes ESM-2 Tier 3 running on CPU for the ~20-40% of proteins without database hits.

4. **Section 6.4 — Scoped merge utility** (Issue 5, important/shallow_treatment): Added explicit scoping from critical-review: v1 merge is simple join-on-protein-ID with side-by-side columns and a consensus column, not algorithmic conflict resolution.

## Issues Acknowledged, Not Fixed (3/7)

- **Issue 4** (minor): NGL/Mol* 3D viewer in interpretability report — deferred to v1.1, adds significant complexity.
- **Issue 6** (minor): RFC references in data flow protocols — interface contracts table is sufficient and more readable.
- **Issue 7** (minor): Scattered operability features — keeping them in-context per section is better for implementation.
