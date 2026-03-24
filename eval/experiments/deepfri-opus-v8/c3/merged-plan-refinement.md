# Refinement Changelog

## Summary

- **Issues found**: 7 (1 critical, 4 important, 2 minor)
- **Issues fixed**: 5
- **Issues acknowledged, not fixed**: 2

## Fixes Applied

1. **[Critical] Added 6 concrete alignment unit tests to Section 12.1** — `test_perfect_match_preserves_contacts`, `test_single_insertion_generates_local_contacts`, `test_deletion_skips_template_residue`, `test_transfer_symmetry`, `test_high_insertion_ratio_flags_synthetic`, `test_vtml80_scoring_matrix_loaded` were lost from the maintainability plan during merge; restored with full assertions.
2. **[Important] Added threading.Event/Manager implementation detail to Section 4.2** — the overlapped execution strategy lacked the specific mechanism (`threading.Event` or `multiprocessing.Manager().dict()`) for sharing PDB failure status across stages; added inline.
3. **[Important] Added pipeline orchestrator code as new Section 3.5** — the `Pipeline.run()` method showing `ProcessPoolExecutor` orchestration, explicit stage sequencing, and `_filter_error_ids()` was present in the maintainability plan but missing from the merged plan; added as concrete implementation reference.
4. **[Important] Added structured human-readable annotation report as Section 8.4** — the performance plan had a specific report example with biological context (catalytic loop residues, known analogous proteins, confidence notes) that was reduced to only JSON output format; restored as a parallel human-readable format.
5. **[Important] Added `--group` flag to setup-database command (Sections 9.5, 10.2) and removed duplicate disagreement row from Appendix C** — the security plan's `--group` CLI flag for Unix group-based HPC access was missing; the duplicate "Error-ID storage format" / "Pickle vs. JSON" row in Appendix C was redundant bloat.

## Not Fixed (Acknowledged)

6. **[Minor] DatabaseConfig dataclass / DatabaseRegistry class** — the maintainability plan showed Python dataclass and registry implementations; the merged plan uses YAML config which is sufficient at plan level. Implementation details are adequately implied.
7. **[Minor] Duplicate disagreement row** — fixed above (combined with Issue 5 fix).
