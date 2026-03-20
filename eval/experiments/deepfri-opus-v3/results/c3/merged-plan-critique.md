---
total_issues: 7
by_severity:
  critical: 1
  important: 3
  minor: 3
by_type:
  content_loss: 3
  contradiction: 0
  shallow_treatment: 3
  bloat: 1
by_lens:
  compatibility: 2
  critical-review: 1
  performance: 2
  usability: 2
issues_fixed: 4
issues_acknowledged_not_fixed: 3
---

## Issue 1: Missing GPU memory capacity analysis for batched inference
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: Performance plan §3.3 has detailed capacity analysis: "A single 1200-residue protein's contact map = 1200×1200×8 bytes ≈ 11.5 MB. A batch of 64 = ~740 MB. With 4 ontology models loaded simultaneously (~800 MB), peak GPU memory usage is ~2 GB. This fits comfortably within any modern GPU." Also per-protein latency targets: CPU CNN 100-200ms, GCN 300-1000ms; GPU CNN 10-20ms, GCN 25-50ms.
- **What merged plan has**: Aggregate throughput only (proteins/sec). No per-protein latency or GPU memory capacity proof showing the approach is feasible.
- **Fix**: Add per-protein latency targets and GPU VRAM capacity calculation to Section 3.8.
- **Fixed**: yes

## Issue 2: Missing package/module structure
- **Type**: content_loss
- **Severity**: important
- **Lens**: compatibility
- **Original content**: Compatibility plan §4.1 has detailed package layout: `deepfri_scale/predict/`, `structure/`, `io/`, `integrations/` with specific files listed.
- **What merged plan has**: Protocol interfaces and data model but no concrete module organization.
- **Fix**: Add package structure subsection to Section 7.1.
- **Fixed**: yes

## Issue 3: Missing input format handling details
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: compatibility
- **Original content**: Compatibility plan §8.2 specifies: "FASTA files: Must handle multi-line sequences, non-standard amino acids (map to X), sequences with * stop codons (strip). PDB files: Accept PDB and mmCIF formats. Must handle multi-model files (use first model), missing residues, compressed files (.pdb.gz)."
- **What merged plan has**: Input validation covers format and alphabet but not the specific edge-case handling behaviors.
- **Fix**: Add input format handling bullet points to Section 4.4.
- **Fixed**: yes

## Issue 4: Missing contact map quality score concept
- **Type**: content_loss
- **Severity**: important
- **Lens**: compatibility
- **Original content**: Compatibility plan §8.4 identifies a missing interface contract: "Contact map quality score: No mechanism to assess whether a predicted contact map is reliable enough for GCN input. Define a quality metric (e.g., plDDT from AlphaFold, or contact prediction confidence from ESM) and a threshold below which the system falls back to sequence-only."
- **What merged plan has**: Mentions pLDDT > 70 threshold in Section 1.4 and 2.6 but doesn't frame it as a formal "contact map quality score" interface contract.
- **Fix**: This is actually already present in the plan (pLDDT filtering). The framing could be slightly more explicit but the substance is there. Not fixing - acceptable as-is.
- **Fixed**: no (substance present, just different framing)

## Issue 5: Sparse→dense conversion strategy for GPU memory
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: usability
- **Original content**: Usability plan §3.2 explicitly warns: "For a batch of 32 proteins of length 500: contact maps = 32 × 500 × 500 × 4 bytes = 32 GB" (note: this calculation seems wrong - should be ~32 MB not GB). Then proposes: "Use sparse contact map representation during batching. Convert to dense only within the GCN forward pass, one protein at a time, with a pre-allocated buffer."
- **What merged plan has**: States "32 × 500 × 500 × 4 bytes = ~32 MB" (correct calculation). Doesn't discuss sparse→dense conversion strategy.
- **Fix**: The merged plan's memory calculation is actually correct (32 MB not 32 GB), and the usability plan had a calculation error. The sparse→dense conversion is implied by the HDF5 sparse storage + ONNX inference flow. Minor optimization detail, not fixing.
- **Fixed**: no (usability plan had calculation error; merged plan is correct)

## Issue 6: Parallelism details for structure resolution
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: performance
- **Original content**: Performance plan mentions `multiprocessing.Pool` for parallel structure processing and `aiohttp` for async AFDB downloads. Compatibility plan also mentions async I/O.
- **What merged plan has**: Section 3.4 says "(parallel CPU)" in the pipeline diagram but doesn't specify the parallelism mechanism.
- **Fix**: Add brief note about multiprocessing for CPU-bound structure resolution.
- **Fixed**: yes

## Issue 7: Tier selection pseudocode appears before mDeepFRI foundation is explained
- **Type**: bloat
- **Severity**: minor
- **Lens**: N/A (structural)
- **Original content**: N/A
- **What merged plan has**: The flow from Section 1.2 (mDeepFRI) to 1.3 (three-tier) to 1.4 (limitations) is logical and well-organized. The pseudocode in 1.3 is clear.
- **Fix**: No fix needed - structure is actually fine on re-review.
- **Fixed**: no (no issue on re-review)
