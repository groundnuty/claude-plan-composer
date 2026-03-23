---
total_issues: 14
by_severity:
  critical: 3
  important: 6
  minor: 5
by_type:
  content_loss: 7
  contradiction: 1
  shallow_treatment: 4
  bloat: 2
by_lens:
  critical-review: 5
  maintainability: 3
  performance: 3
  security: 3
issues_fixed: 9
issues_acknowledged_not_fixed: 5
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: critical-review
- **Original content**: Section 1.1 specifies "Note: PDB100 is searched first but NOT excluded from re-search if hits have high PDB formatting failure rate (~10%)" and Section 7.2 explicitly states "The shrinking query must handle the case where a protein finds a hit in Tier 1 (PDB100) but the contact map extraction fails. This protein must be re-added to the query set for Tier 2. Implementation: maintain a `failed_ids` set alongside `matched_ids`, and include `failed_ids` in subsequent searches."
- **What merged plan has**: Mentions the `failed_ids` concept in Section 1.2 but doesn't provide the concrete implementation code showing how `failed_ids` integrates with the shrinking query loop.
- **Fix**: Add explicit implementation code for the failed_ids re-search mechanism in Section 1.2.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: critical-review
- **Original content**: Section 1.1 provides specific coverage threshold analysis: "For UHGP specifically, evaluate whether lowering target coverage to 80% (while keeping query coverage at 90%) increases GCN annotation rate without degrading prediction quality. The key constraint is that the query protein must be well-covered — missing residues in the contact map lead to an incomplete graph — but the template can have extra residues that are simply ignored."
- **What merged plan has**: Only mentions "query and target coverage ≥90%" without the nuanced analysis of asymmetric coverage relaxation for UHGP.
- **Fix**: Add the coverage threshold analysis to Section 2.1, noting the potential for asymmetric coverage relaxation.
- **Fixed**: yes

## Issue 3
- **Type**: content_loss
- **Severity**: critical
- **Lens**: security
- **Original content**: Section 8.3 provides the full `verify_model_checksum()`, `verify_all_models()`, and `download_models_secure()` implementation with two-phase verification (size check first, then SHA-256), HTTPS-only enforcement, and `--verify-only` / `--no-verify` CLI options.
- **What merged plan has**: Section 3.3 mentions the concept and shows the JSON schema but omits the actual verification and download implementation code.
- **Fix**: Add the key verification function implementation to Section 3.3.
- **Fixed**: yes

## Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Section 3.3 provides detailed GPU utilization balancing including separate CUDA streams consideration for ≥16 GB VRAM workstations and specific CUDA provider options: `{"cudnn_conv_algo_search": "DEFAULT", "gpu_mem_limit": int(2 * 1024**3), "arena_extend_strategy": "kSameAsRequested"}`.
- **What merged plan has**: Section 3.4 includes the CUDA options but mentions "Use separate CUDA streams if ONNX Runtime supports it" was dropped.
- **Fix**: Add the CUDA streams consideration back to Section 3.4 for high-VRAM configurations.
- **Fixed**: yes

## Issue 5
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Section 3.4 provides complete independently testable predictor with both test functions: `test_gcn_predictor_known_protein()` with a synthetic 100-residue contact map (identity matrix + nearest neighbors) and `test_cnn_predictor_known_protein()` with a GFP-like sequence "MSKGEELFTGVVPILVELDGDVNGHKFSVSGEGEGDATYG".
- **What merged plan has**: Section 8.3 shows the predictor interface but omits the specific test implementations with biologically meaningful test inputs.
- **Fix**: Add the specific test code with biological test inputs to Section 11.2 or 8.3.
- **Fixed**: yes

## Issue 6
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Section 13 "Monitoring and Observability" provides detailed quality monitoring including "Distribution of prediction scores (histogram in log output)", "Fraction of proteins processed by GCN vs CNN", "Alignment identity distribution across databases", and resource monitoring with "Peak RSS memory logged per phase", "GPU utilization sampled during inference".
- **What merged plan has**: Section 16 covers monitoring but is somewhat thinner — it covers the same topics but at less granular detail.
- **Fix**: No fix needed — Section 16 adequately covers monitoring. The merged version is appropriately concise.
- **Fixed**: no (acknowledged — adequate coverage)

## Issue 7
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Section 10.3 "Critical Note on GradCAM with ONNX" provides three specific options: (1) Make TF optional dependency, (2) Pre-compute saliency for reference set and provide lookup, (3) Long-term: implement gradient-free attribution (occlusion-based) that works with ONNX.
- **What merged plan has**: Section 7.1 mentions TF as optional dependency but omits options 2 and 3 (pre-computed lookup and gradient-free attribution).
- **Fix**: Add the three GradCAM-ONNX options to Section 7.1.
- **Fixed**: yes

## Issue 8
- **Type**: contradiction
- **Severity**: important
- **Lens**: critical-review, maintainability
- **Original content**: Critical-review Section 6.3 acceptance criteria: "Max absolute difference < 0.005, threshold-crossing changes < 1%". Maintainability Section 4.1 and 10.5: "max absolute deviation < 1e-5".
- **What merged plan has**: Section 3.2 includes BOTH criteria (max abs diff < 0.005 AND per-prediction < 1e-5). This is technically a conjunction that may be too strict — 1e-5 per-prediction but 0.005 max overall is contradictory (1e-5 is stricter than 0.005).
- **Fix**: Clarify: per-prediction typical deviation < 1e-5; max absolute difference across all predictions < 0.005 (a small number of predictions may exceed 1e-5 but none should exceed 0.005).
- **Fixed**: yes

## Issue 9
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Section 8.5 provides the complete `create_secure_tmpdir()`, `secure_write()` with `os.open(filepath, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)`, and `secure_output_directory()` implementations plus integration with pipeline.py showing how `tmpdir_base` is passed through the search chain.
- **What merged plan has**: Section 6.4 shows `create_secure_tmpdir()` but omits `secure_write()` and the pipeline integration showing how secure_tmpdir flows through the search hierarchy.
- **Fix**: Add `secure_write()` and pipeline integration to Section 6.4.
- **Fixed**: yes

## Issue 10
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: Section 3.5 provides detailed scoring matrix upgrade protocol with specific commands and the key insight that "Only the alignment stage needs revalidation. The contact map alignment stage is unaffected." Also provides GO ontology upgrade with specific URL patterns for versioned OBO files.
- **What merged plan has**: Section 8.4 includes these protocols. Adequate coverage.
- **Fix**: No fix needed.
- **Fixed**: no (acknowledged — adequate)

## Issue 11
- **Type**: bloat
- **Severity**: minor
- **Lens**: all
- **Original content**: N/A
- **What merged plan has**: Some sections repeat information from different angles (e.g., the tiered strategy is described in Section 1.1, then contact map alignment in 2.4 re-describes the same flow). Also the performance targets appear in Section 12 but performance KPIs in Section 11.7.
- **Fix**: This is acceptable for a comprehensive plan — sections are organized by topic and some overlap aids readability. No change.
- **Fixed**: no (acknowledged — acceptable)

## Issue 12
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: performance
- **Original content**: Section 3.6 provides detailed "Tiered output with streaming writes" including specific StringIO buffer usage for skip-matrix mode and the 64KB buffer configuration.
- **What merged plan has**: Section 3.9 covers this adequately but drops the `io.StringIO` detail for skip-matrix mode.
- **Fix**: Add `io.StringIO` detail.
- **Fixed**: yes

## Issue 13
- **Type**: bloat
- **Severity**: minor
- **Lens**: all
- **Original content**: N/A
- **What merged plan has**: The `[Source: lens-name]` annotations, while useful for provenance, add visual noise. Some sections have many such annotations.
- **Fix**: No change — source annotations are required by the task specification for unique insights.
- **Fixed**: no (acknowledged — required by spec)

## Issue 14
- **Type**: content_loss
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: Section 12.2 "PPI Extension Path" item 3: "The `MultiGraphConv` layer in DeepFRI already supports multiple adjacency matrices" — this specific architectural detail.
- **What merged plan has**: Section 10.2 includes this detail. Adequate.
- **Fix**: No change needed.
- **Fixed**: no (acknowledged — already present)
