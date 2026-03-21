# Refinement Changelog

## Summary

- **Total issues identified:** 12 (2 critical, 5 important, 5 minor)
- **Issues fixed:** 7
- **Issues acknowledged but not fixed:** 5 (deferred or out of scope)

## Critical Fixes

### C1: Added `onnxruntime` as core dependency
**Section:** 4.8 (pyproject.toml Dependencies)
**Change:** Moved `onnxruntime>=1.17` from `[project.optional-dependencies]` to `[project.dependencies]`. Removed the `cpu` extra (now redundant). Kept `gpu` extra as `onnxruntime-gpu>=1.17` for CUDA support. Added a note explaining the CPU/GPU relationship.
**Impact:** Users running `pip install mdeepfri` now get a working package out of the box instead of a runtime ImportError on first prediction.

### C2: Fixed inconsistent confidence tier thresholds
**Section:** 5.2 (Score threshold provenance note)
**Change:** Corrected the provenance note from "(0.5, 0.2, 0.1)" to "(0.5, 0.3, 0.1)" to match the actual thresholds used in the confidence tier table.
**Impact:** Eliminates confusion about which thresholds are canonical.

## Important Fixes

### I1: Added offline-mode handling for GO-term propagation
**Section:** 4.6 (CLI Design, key decisions)
**Change:** Added `--obo-path` flag specification. Documented that `--propagate-go-terms` in `--offline` mode requires `--obo-path` pointing to a pre-downloaded OBO file. Specified that the OBO file is cached alongside databases after first download.
**Impact:** Eliminates silent network dependency that contradicts `--offline` mode design.

### I2: Defined SearchResult dataclass
**Section:** 4.4 (Interface Contracts)
**Change:** Added complete `SearchResult` and `SearchHit` frozen dataclass definitions with explicit fields (`hits`, `remaining_query`, `databases_searched`, `hit_count_by_db`) and a `matched_protein_ids` property. Also added `SearchHit` to the Phase 1 type list in Section 11.
**Impact:** The most critical inter-module data structure is now fully specified, enabling independent implementation of downstream modules.

### I3: Resolved parallelism table contradiction
**Section:** 3.4 (Parallelism Strategy)
**Change:** Updated the parallelism table: contact map alignment now shows `multiprocessing.Pool (workers set OMP_NUM_THREADS=1)` instead of `multiprocessing.Pool + Cython prange (OpenMP)`. Cython distance computation now specifies `(single-process mode only)`. Expanded the thread contention warning to explicitly state "Each component uses EITHER multiprocessing OR OpenMP, never both simultaneously."
**Impact:** Eliminates the contradiction where the table showed both mechanisms used simultaneously while the warning said not to.

### I4: Specified checkpoint granularity
**Section:** 3.6 (Checkpointing and Fault Tolerance)
**Change:** Added a "Checkpoint granularity" paragraph specifying that search-stage checkpointing operates at database-search granularity (not mid-search), and inference-stage checkpointing operates at protein-batch granularity (every 5000 proteins). Documented that interrupted MMseqs2 searches must be restarted for that database.
**Impact:** Implementers now know the exact checkpoint semantics for each pipeline stage.

### I5: Added Dockerfile template note
**Section:** 6.5 (Container Support)
**Change:** Added a note clarifying the Dockerfile is a simplified template and that production Dockerfiles should use virtual environments for cleaner copies and include the Python interpreter explicitly.
**Status:** Acknowledged rather than fully rewritten — the Dockerfile pattern is illustrative.

## Minor Fixes

### M1: Added version pinning for external binaries
**Section:** 4.8 (External binaries)
**Change:** Added specific version requirements: `MMseqs2 >= 14.7e284` and `FoldComp >= 0.0.6`. Added "Version compatibility validated at startup; warn if version mismatch detected."
**Impact:** Prevents silent incompatibilities from breaking API changes between major versions.

### M3: Added `mdeepfri test` specification
**Section:** 4.6 (CLI Design)
**Change:** Added a paragraph specifying: 10 bundled short proteins (<200 aa), verification of model loading + checksum validation + GCN/CNN inference + output format + score range, requirement for pre-downloaded models, and exit codes.
**Impact:** Implementers and users now know exactly what the built-in test validates.

### Scaling ceilings table clarification
**Section:** 3.7 (Scaling ceilings)
**Change:** Updated "Contact map memory" mitigation from "Sparse representation for L>2000" to "Enforce `--max-length 5000`; sparse representation is a future optimization" to avoid implying sparse matrices are part of the current plan.

## Issues Acknowledged but Not Fixed

| Issue | Reason |
|-------|--------|
| I5: Dockerfile path copying | Template is illustrative; production Dockerfiles require platform-specific tuning. Note added. |
| M2: GFF3 output format specification | Requires design decisions about coordinate mapping that depend on upstream tool integration. |
| M4: Estimation command output format | Minor UX decision, not critical for plan execution. |
| M5: Sparse representation specification | Correctly identified as a future optimization, not a current plan item. Clarified in text. |
