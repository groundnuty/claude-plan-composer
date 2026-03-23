# Merged Plan Refinement Changelog

## Fixes Applied (9 of 14 issues)

1. **Section 1.2 — Shrinking query failed_ids implementation** (Critical, content_loss, critical-review): Replaced simple shrinking-query loop with full `matched_ids`/`failed_ids` implementation including contact map extraction try/except and re-inclusion of proteins whose PDB contact map extraction failed.

2. **Section 2.1 — Coverage threshold asymmetric relaxation** (Critical, content_loss, critical-review): Added paragraph analyzing potential for lowering target coverage to 80% while keeping query coverage at 90% for UHGP-specific runs, noting that query protein must be well-covered but template can have extra residues.

3. **Section 3.3 — Model provenance verification implementation** (Critical, content_loss, security): Added `verify_model_checksum()` and `download_models_secure()` implementation code with two-phase verification (size check then SHA-256) and HTTPS-only enforcement.

4. **Section 3.4 — CUDA streams for high-VRAM workstations** (Important, content_loss, performance): Added bullet point about using separate CUDA streams for concurrent GCN/CNN execution on workstations with ≥16 GB VRAM.

5. **Section 8.3 — Predictor test examples with biological inputs** (Important, shallow_treatment, maintainability): Added `test_gcn_predictor_known_protein()` with synthetic 100-residue contact map and `test_cnn_predictor_known_protein()` with GFP fragment sequence.

6. **Section 7.1 — GradCAM-ONNX alternatives** (Important, shallow_treatment, critical-review): Added two long-term alternatives: pre-computed saliency lookup table and gradient-free occlusion-based attribution for ONNX.

7. **Section 3.2 — ONNX tolerance clarification** (Important, contradiction, critical-review/maintainability): Clarified the relationship between per-prediction typical deviation (<1e-5) and maximum absolute difference (<0.005), resolving the apparent contradiction.

8. **Section 6.4 — Secure write and pipeline integration** (Important, content_loss, security): Added `secure_write()` function with `os.open()` at 0o600 permissions and paragraph explaining how `--secure-tmpdir` propagates through the search hierarchy.

9. **Section 3.9 — StringIO for skip-matrix mode** (Minor, shallow_treatment, performance): Added detail that `--skip-matrix` uses `io.StringIO` buffers instead of disk files for intermediate score computations.

## Issues Acknowledged but Not Fixed (5)

10. **Section 16 monitoring granularity** (Important, content_loss, performance): Monitoring section adequately covers all topics; slightly less granular than performance plan original but appropriately concise for a merged plan.

11. **Section overlap/bloat** (Minor, bloat, all): Some topic overlap between sections (e.g., tiered strategy in 1.1 and contact map alignment in 2.4) — acceptable for readability and self-contained section reference.

12. **Scoring matrix upgrade protocols** (Minor, shallow_treatment, maintainability): Section 8.4 adequately covers upgrade protocols with specific commands.

13. **Source annotations visual noise** (Minor, bloat, all): `[Source: lens-name]` annotations required by task specification for provenance tracking.

14. **MultiGraphConv PPI detail** (Minor, content_loss, critical-review): Already present in Section 10.2 — no loss detected on re-review.
