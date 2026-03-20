---
total_issues: 7
by_severity:
  critical: 1
  important: 3
  minor: 3
by_type:
  content_loss: 3
  contradiction: 1
  shallow_treatment: 2
  bloat: 1
by_lens:
  compatibility: 2
  critical-review: 2
  performance: 1
  usability: 2
issues_fixed: 4
issues_acknowledged_not_fixed: 3
---

## Issue 1: Missing Compatibility Plan's Detailed BatchPredictor Implementation

- **Type**: content_loss
- **Severity**: important
- **Lens**: compatibility
- **Original content**: The compatibility plan includes a concrete `BatchPredictor` class showing how ONNX and TF backends are abstracted, with explicit `predict_batch` method showing padded adjacency matrix handling and mask management.
- **What merged plan has**: References batch inference but only has the `create_batches` bucketing function from performance plan. Missing the actual predictor class showing backend abstraction.
- **Fix**: Add a concrete BatchPredictor code example in Section 5.2 showing ONNX/TF backend switching.
- **Fixed**: yes

## Issue 2: Missing Critical-Review's Explicit ONNX Conversion Command

- **Type**: content_loss
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: Critical-review provides the exact tf2onnx conversion command: `python -m tf2onnx.convert --saved-model deepfri_saved_model/ --output deepfri_gcn_mf.onnx --opset 13`
- **What merged plan has**: Describes the strategy in prose but lacks the concrete command.
- **Fix**: Add the concrete conversion command example.
- **Fixed**: yes

## Issue 3: Performance Targets Inconsistency Between Sections

- **Type**: contradiction
- **Severity**: important
- **Lens**: performance
- **Original content**: Section 5.6 says "Minimal (CPU, seq-only)" is "~5-10 prot/sec" yielding "~8-16 hours", but Section 11.1 says "~5-10 prot/sec (CNN), ~2 prot/sec (with lookup)" and "8-16 hours (CNN fast mode) to 2-4 days". The CNN fast mode throughput of 5-10 prot/sec for 200K proteins should be 200000/7.5 = ~26,667 seconds = ~7.4 hours, which is consistent. But the "with structures" row says 2-5 prot/sec yielding 2-4 days — at 3.5 prot/sec that's ~16 hours, not 2-4 days. The 2-4 day estimate likely includes ESM-2 on CPU.
- **What merged plan has**: Both sections present slightly different framings but the numbers mostly align. The 2-4 day figure for "with structures" mode actually refers to running ESM-2 Tier 3 on CPU for unresolved proteins.
- **Fix**: Add clarifying note that the 2-4 day estimate includes ESM-2 Tier 3 on CPU for the ~20-40% of proteins without DB hits.
- **Fixed**: yes

## Issue 4: Missing Usability Plan's 3D Structure Viewer in Interpretability Report

- **Type**: content_loss
- **Severity**: minor
- **Lens**: usability
- **Original content**: Usability plan specifies "3D structure viewer (NGL/Mol*) with salient residues highlighted" as part of the HTML interpretability report.
- **What merged plan has**: Mentions "summary.html" but doesn't specify interactive 3D visualization.
- **Fix**: Add NGL/Mol* viewer mention to Level 3 interpretability report description.
- **Fixed**: no — This is a nice-to-have feature that significantly increases implementation complexity. Noted for v1.1 but not critical for the core plan.

## Issue 5: Shallow Treatment of Merge Utility Scope

- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review explicitly warns that the merge utility is "scope creep — it's a whole annotation reconciliation problem" and recommends keeping it simple: "just join on protein ID, output all annotations side by side with a consensus column."
- **What merged plan has**: Mentions `deepfri-scale merge` command but doesn't scope-limit it or explain the merge strategy.
- **Fix**: Add explicit scoping note: v1 merge is simple join-on-protein-ID with side-by-side columns, not algorithmic conflict resolution.
- **Fixed**: yes

## Issue 6: Missing Compatibility Plan's Data Flow Protocol Specification

- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: compatibility
- **Original content**: Compatibility plan has a formal "Data Flow Protocol Specification" section specifying input protocols (FASTA RFC-compliant, PDB v3.3, mmCIF), output protocols (RFC 4180 TSV, GAF 2.1, JSON RFC 8259, GFF3), internal protocols (SQLite 3.x WAL, Python multiprocessing.Queue, temp file cleanup).
- **What merged plan has**: Interface contracts are covered in Section 6.9 but less formally specified (no RFC references).
- **Fix**: Not fixing — the interface contracts table covers the same ground in a more readable way. RFC references are pedantic for this audience.
- **Fixed**: no

## Issue 7: Usability Plan's Operability Table Not Fully Integrated

- **Type**: bloat
- **Severity**: minor
- **Lens**: usability
- **Original content**: Usability plan has dedicated "Operability" table covering progress bars, logging, checkpointing, resource monitoring, reproducibility.
- **What merged plan has**: These features are mentioned across multiple sections (CLI, parallel processing, output structure) but scattered rather than consolidated.
- **Fix**: Not consolidating — scattering these across relevant sections is actually better for an implementation-focused plan since each feature is described where it's built.
- **Fixed**: no
