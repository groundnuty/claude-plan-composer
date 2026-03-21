---
total_issues: 12
by_severity:
  critical: 2
  important: 6
  minor: 4
by_type:
  content_loss: 6
  contradiction: 1
  shallow_treatment: 3
  bloat: 2
by_lens:
  critical-review: 4
  maintainability: 2
  performance: 4
  security: 2
issues_fixed: 8
issues_acknowledged_not_fixed: 4
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: The performance plan has a detailed ESM-2 Tier 2 for proteins without structural homologs but amenable to language model prediction. It includes ESM-2 model specification (esm2_t33_650M_UR50D, 650M parameters), attention-derived contact maps via logistic regression, and quality filter (predicted lDDT > 0.7). This is a tiered structure resolution strategy: Tier 1 (homolog search 60-70%), Tier 2 (ESM-2 contact maps 15-20%), Tier 3 (CNN fallback 10-20%).
- **What merged plan has**: The merged plan mentions ESM-2 Tier 2 was "deferred (unvalidated, impractical on laptops)" in the comparison table but does not include ANY detail about how it would work or when it should be evaluated. It was essentially dropped.
- **Fix**: Add a subsection under §1 or §7 documenting the ESM-2 Tier 2 approach as a documented future extension with specific implementation details, gate criteria for adoption, and phase assignment.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: The performance plan includes detailed memory management for batch inference: contact map matrices (1000-residue × batch=64 = 256 MB), ONNX models (200 MB × 4 = 800 MB), output accumulation (200K × 4 ontologies × ~50 GO terms = ~40M score entries → stream to disk in chunks), and a specific memory-constrained strategy for laptops (process one ontology at a time, memory-mapped contact maps via numpy memmap, stream results every 1000 proteins).
- **What merged plan has**: The merged plan mentions "load one model at a time, delete after use" and `--skip-matrix` but lacks the detailed memory budget breakdown and the specific laptop memory-constrained strategy (memmap, per-ontology processing, streaming every 1000 proteins).
- **Fix**: Add the memory budget breakdown and laptop-specific memory strategy to §3.2 or §9.1.
- **Fixed**: yes

## Issue 3
- **Type**: content_loss
- **Severity**: important
- **Lens**: critical-review
- **Original content**: The critical-review plan has a detailed analysis of the programmatic API bug: "The baseline plan's example code actually shows this bug: it calls `load_query_file` twice to work around it." This is a concrete code-level bug identification that demonstrates the importance of the immutable QueryFile design.
- **What merged plan has**: The merged plan mentions the immutable QueryFile pattern but doesn't cite this specific bug evidence from the existing codebase.
- **Fix**: Add the specific bug example to §4.4 to strengthen the rationale for immutable QueryFile.
- **Fixed**: yes

## Issue 4
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: The performance plan has a full section on "Expected vs. Peak Load Behavior" with specific numbers: average protein length ~300 residues, contact map working set ~72 GB total (stream, don't hold all in memory), prediction output ~400 MB TSV. It also covers peak scenarios: proteins >2000 residues (<0.1% of UHGP), concurrent users, memory pressure.
- **What merged plan has**: Brief mention of scaling ceilings but no expected vs. peak load analysis.
- **Fix**: Add expected load profile for UHGP 200K to §9.
- **Fixed**: yes

## Issue 5
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: The maintainability plan has a detailed "Unclear Boundaries to Resolve Early" section with 3 specific decisions: (1) where does "search result" end and "alignment" begin? (2) who owns shrinking query logic? (3) where do confidence tiers live? Each has a clear design decision and rationale.
- **What merged plan has**: The merged plan covers decision (2) implicitly and (3) via output/scoring.py but doesn't call these out as early architectural decisions that must be resolved.
- **Fix**: Add a brief subsection noting these as architectural decisions resolved in the design.
- **Fixed**: no (these decisions are already encoded in the module structure and interface contracts; calling them out separately would add bloat without new information)

## Issue 6
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: The maintainability plan has a "Tightly Coupled Components (Risks)" table identifying 5 specific coupling risks: pipeline→all modules, contact map alignment→alignment string format, database names are semantically meaningful (FoldComp header correction depends on name containing "esm"), ONNX model input names hardcoded, 26-character alphabet ordering. Each has a mitigation.
- **What merged plan has**: The merged plan describes the module decomposition and interface contracts but doesn't enumerate the residual coupling risks.
- **Fix**: Add the coupling risks table to §4 or §13.
- **Fixed**: yes

## Issue 7
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: security
- **Original content**: The security plan has detailed subsections on GPU memory side-channels (CUDA_LAUNCH_BLOCKING=1, torch.cuda.empty_cache equivalent), plugin architecture abuse prevention (strict sandboxing, no arbitrary .py loading), and visualization XSS prevention (plotly built-in escaping, never innerHTML with user data).
- **What merged plan has**: Brief mentions of GPU memory clearing in the security controls table (P3) and XSS prevention in one sentence, but no detail on the actual mitigations.
- **Fix**: These are minor (P3) and adequately represented at the level of detail appropriate for a merged plan. No fix needed.
- **Fixed**: no (P3 items are appropriately summarized at the controls matrix level)

## Issue 8
- **Type**: bloat
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: N/A
- **What merged plan has**: The comparison table (§12) and some [Source: X] annotations add meta-commentary that makes the plan longer without adding actionable content for an implementer.
- **Fix**: The [Source: X] annotations serve the provenance requirement and the comparison table is explicitly required by the instructions. Keep as-is.
- **Fixed**: no (required by instructions)

## Issue 9
- **Type**: contradiction
- **Severity**: important
- **Lens**: critical-review + performance
- **Original content**: The performance plan recommends ESM-2 contact map prediction with a specific threshold (lDDT > 0.7) for the 15-20% of proteins not covered by homolog search. The critical-review plan warns this is unvalidated.
- **What merged plan has**: The merged plan defers ESM-2 entirely but doesn't acknowledge the tradeoff: without Tier 2, the system has a 20% hole that falls directly to CNN, losing the accuracy improvement for those proteins.
- **Fix**: Explicitly document this tradeoff in §1.6 — the decision to defer ESM-2 Tier 2 means ~20% of proteins use weaker CNN predictions until Tier 2 is validated.
- **Fixed**: yes

## Issue 10
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: performance
- **Original content**: The performance plan has a Model Registry concept supporting multiple model versions and custom fine-tuned models: `deepfri-scale setup --model v1.1`, `deepfri-scale predict --model v1.1`.
- **What merged plan has**: Model versioning is mentioned in run_metadata.json but there's no explicit model registry or version selection at runtime.
- **Fix**: Add model version selection to CLI design (--model flag).
- **Fixed**: yes

## Issue 11
- **Type**: content_loss
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: The critical-review plan has a detailed analysis of macOS ARM64 support issues: OpenMP requires `brew install libomp`, Cython prange doesn't work with Apple Clang default, onnxruntime-gpu is Linux x86_64 only.
- **What merged plan has**: Brief mention of "macOS ARM64 testing as first-class target" in Phase 5 but no specific technical issues.
- **Fix**: Add macOS ARM64 technical notes to §4.7 installation section.
- **Fixed**: yes

## Issue 12
- **Type**: bloat
- **Severity**: minor
- **Lens**: security
- **Original content**: N/A
- **What merged plan has**: The security section (§10) has some overlap with security points already distributed throughout the plan (e.g., FASTA header sanitization in §1.5, model checksums in §3.1, container security in §6.5).
- **Fix**: The distributed approach is intentional — security controls appear both in context (where relevant) and consolidated (§10). This is defense-in-depth documentation. No fix needed.
- **Fixed**: no (intentional redundancy for defense-in-depth)
