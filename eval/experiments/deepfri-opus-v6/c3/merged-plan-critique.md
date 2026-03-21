---
total_issues: 12
by_severity:
  critical: 2
  important: 5
  minor: 5
by_type:
  missing_content: 3
  internal_inconsistency: 3
  vagueness: 2
  structural: 2
  technical_error: 2
by_lens:
  architecture: 3
  usability: 2
  ml_pipeline: 2
  integration: 2
  testing: 3
issues_fixed: 7
issues_acknowledged_not_fixed: 5
---

# Self-Critique of Merged Plan

## Critical Issues

### C1: Missing ONNX Runtime as a core dependency (technical_error, ml_pipeline)
**Location:** Section 4.8 (pyproject.toml Dependencies)
**Problem:** `onnxruntime` is listed only under `[project.optional-dependencies]` as either `gpu = ["onnxruntime-gpu"]` or `cpu = ["onnxruntime"]`. But ONNX inference is the CORE prediction mechanism — the pipeline literally cannot produce predictions without one of these packages. A user who runs `pip install mdeepfri` gets a package that fails at runtime with an ImportError when attempting prediction.
**Fix:** Add `onnxruntime` to the main `dependencies` list as the default, and keep `onnxruntime-gpu` as the `gpu` extra that replaces it. The CPU variant should be the baseline, not optional.
**Status:** FIXED

### C2: Confidence tier thresholds inconsistent between sections (internal_inconsistency, usability)
**Location:** Section 5.2 (Layer 4: Composite confidence stratification) vs Section 5.2 (Score threshold provenance)
**Problem:** The confidence tier table uses thresholds 0.5, 0.3, 0.1 for HIGH/MEDIUM/LOW. But the critical-review provenance note references thresholds "(0.5, 0.2, 0.1)" — the MEDIUM tier uses 0.2 in the provenance note but 0.3 in the actual table. This creates confusion about which thresholds are actually being used.
**Fix:** Correct the provenance note to reference the actual thresholds used in the table (0.5, 0.3, 0.1).
**Status:** FIXED

## Important Issues

### I1: No error handling for missing go-basic.obo download (missing_content, usability)
**Location:** Section 1.2 (Pipeline stages, step 7) and Section 4.6 (CLI Design)
**Problem:** GO-term propagation via obonet requires downloading `go-basic.obo` (~30 MB). The plan mentions auto-download in Section 14 (Phase 4) but doesn't specify what happens when: (a) the download fails; (b) the user is in `--offline` mode; (c) the OBO file is stale. The `--propagate-go-terms` flag silently depends on network access, which contradicts the `--offline` mode design.
**Fix:** Add explicit handling: in `--offline` mode, `--propagate-go-terms` requires a pre-downloaded OBO file via `--obo-path`; fail with clear error if not provided. Cache the OBO file alongside databases.
**Status:** FIXED

### I2: SearchResult type returned by HomologSearcher is underspecified (vagueness, architecture)
**Location:** Section 4.4 (Interface Contracts)
**Problem:** `HomologSearcher.search()` returns `SearchResult`, but this type is never defined. The docstring says it contains "per-database hit lists and the shrunk QueryFile" but the actual fields, their types, and invariants are not specified. This is the most critical inter-module data structure — it flows from search to alignment to contact map building. Without a clear definition, downstream modules cannot be implemented correctly.
**Fix:** Add a `SearchResult` dataclass definition with explicit fields.
**Status:** FIXED

### I3: Thread allocation example contradicts parallelism strategy table (internal_inconsistency, architecture)
**Location:** Section 3.4 (Parallelism Strategy) vs Section 3.4 (Thread contention warning)
**Problem:** The parallelism strategy table says PyOpal uses `multiprocessing.Pool` and Cython distance computation uses `prange` with OpenMP. But the thread contention warning says "Either use multiprocessing OR OpenMP for each component, not both." The table contradicts the warning for contact map alignment, which is listed as using BOTH `multiprocessing.Pool` AND `prange` (OpenMP).
**Fix:** Clarify that contact map alignment uses multiprocessing.Pool only (each worker runs single-threaded Cython), OR uses OpenMP prange only (single process, multiple threads). Update the table to reflect the chosen approach.
**Status:** FIXED

### I4: No specification for how checkpoint.json handles multiple database searches (missing_content, architecture)
**Location:** Section 3.6 (Checkpointing and Fault Tolerance)
**Problem:** The checkpoint description says it contains "completed database searches" but doesn't specify the granularity. If a crash occurs DURING the MMseqs2 search of afdb_rep_v4 (which can take 30-60 minutes), does the checkpoint allow resuming from the middle of that search, or must the entire database search be restarted? MMseqs2 itself doesn't support checkpointing.
**Fix:** Specify that checkpointing is at database-search granularity (not mid-search). If a search is interrupted, it must be restarted for that database, but completed database results are preserved.
**Status:** FIXED

### I5: Dockerfile copies wrong path for Python packages (technical_error, integration)
**Location:** Section 6.5 (Container Support)
**Problem:** The Dockerfile uses `COPY --from=builder /usr/local/lib/python3.12 /usr/local/lib/python3.12` which copies the entire Python standard library along with site-packages. This bloats the image unnecessarily and may copy build-time-only packages. Additionally, the `COPY --from=builder /usr/local/bin/mdeepfri` misses the Python interpreter itself.
**Fix:** Use a more targeted copy pattern or switch to a virtual environment approach in the builder stage. Add explicit Python interpreter copy.
**Status:** ACKNOWLEDGED — The Dockerfile is a template showing the pattern; production Dockerfiles require platform-specific tuning. Adding a note about this.

## Minor Issues

### M1: Missing version pinning for external binaries (missing_content, integration)
**Location:** Section 4.8 (External binaries)
**Problem:** MMseqs2 and FoldComp are described as "bundled" but no specific versions are pinned. These tools have breaking API changes between major versions (e.g., MMseqs2 v14 vs v15 changed index format). Without pinning, users with different versions may get silently different results.
**Fix:** Add specific version requirements (e.g., MMseqs2 >= 14.7e284, FoldComp >= 0.0.6).
**Status:** FIXED

### M2: GFF3 output format lacks specification (vagueness, testing)
**Location:** Section 6.2 (Output formats)
**Problem:** GFF3 output is mentioned as `--format tsv gff3` but there's no specification of what GFF3 fields map to which prediction attributes. GFF3 is a genome-level format (chromosomal coordinates) but DeepFRI operates on protein sequences. How are protein-level GO annotations represented in GFF3?
**Fix:** Add a note clarifying that GFF3 output maps GO terms as protein features with sequence coordinates, suitable for genome browsers when protein coordinates are available from the upstream gene prediction step.
**Status:** ACKNOWLEDGED — Requires design decisions about coordinate mapping that depend on upstream tool integration.

### M3: `mdeepfri test` command lacks specification (structural, testing)
**Location:** Section 4.6 (CLI Design)
**Problem:** The `mdeepfri test` command is mentioned as running "built-in test on 10 example proteins" but there's no specification of: what proteins are used, what assertions are checked, what happens if models aren't downloaded yet, or how test data is distributed.
**Fix:** Add specification: test uses 10 bundled short proteins (<200 aa), verifies model loading, inference execution, and output format. Requires models to be pre-downloaded.
**Status:** FIXED

### M4: Resource estimation command output format unspecified (structural, testing)
**Location:** Section 4.6 (CLI Design, `estimate` command)
**Problem:** The `estimate` command shows example output as a human-readable string, but doesn't specify whether it also produces machine-readable output (JSON) for workflow integration, or how it handles unknown database sizes.
**Fix:** Add `--format json` option for machine-readable estimation output.
**Status:** ACKNOWLEDGED — Minor UX decision, not critical for plan execution.

### M5: Sparse representation for large proteins mentioned but not specified (internal_inconsistency, ml_pipeline)
**Location:** Section 3.7 (Scaling ceilings)
**Problem:** The scaling ceilings table mentions "Sparse representation for L>2000" as a mitigation for contact map memory, but sparse contact maps are never mentioned elsewhere in the plan. The contact map builder (Section 1.2, step 5) always produces dense NxN binary arrays. The GCN model may not accept sparse inputs.
**Fix:** Clarify that sparse representation is a future optimization, not part of the current plan. The current plan handles large proteins via the `--max-length 5000` limit.
**Status:** ACKNOWLEDGED — Correctly identified as a future optimization, not a current plan item.
