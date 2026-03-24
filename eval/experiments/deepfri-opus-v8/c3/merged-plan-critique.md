---
total_issues: 7
by_severity:
  critical: 1
  important: 4
  minor: 2
by_type:
  content_loss: 3
  contradiction: 0
  shallow_treatment: 3
  bloat: 1
by_lens:
  critical-review: 1
  maintainability: 3
  performance: 2
  security: 1
issues_fixed: 5
issues_acknowledged_not_fixed: 2
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: maintainability
- **Original content**: Maintainability plan Section 3.3 has detailed unit test examples for contact map alignment with synthetic M/I/D strings: `test_perfect_match_preserves_contacts`, `test_single_insertion_generates_local_contacts`, `test_deletion_skips_template_residue`, `test_transfer_symmetry`, `test_high_insertion_ratio_flags_synthetic`, `test_vtml80_scoring_matrix_loaded` — 6 concrete test functions with assertions.
- **What merged plan has**: Section 12.1 mentions unit tests in a table but does not include any of the concrete test implementations. Section 12.2 has 2 property-based tests but the 6 specific alignment tests are lost.
- **Fix**: Add the concrete alignment unit test examples from the maintainability plan to Section 12.1.
- **Fixed**: yes

## Issue 2
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan Section 3.7 has a detailed overlapped execution strategy with specific implementation details: using `threading.Event` or `multiprocessing.Manager().dict()` to share failure status, monitoring >80% completion threshold, and how late PDB failures are handled.
- **What merged plan has**: Section 4.2 includes the timeline diagram and describes the overlap concept but lacks the specific implementation mechanisms (threading.Event, Manager().dict()).
- **Fix**: Add the implementation detail about threading.Event/Manager for sharing failure status.
- **Fixed**: yes

## Issue 3
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan Section 5.5 has a detailed `Pipeline.run()` method showing orchestration with `ProcessPoolExecutor`, explicit stage sequencing, and error ID filtering step `_filter_error_ids()`.
- **What merged plan has**: The pipeline orchestrator is listed in the module structure but never shown. There is no concrete pipeline orchestration code.
- **Fix**: Add pipeline orchestration code showing how stages are wired together.
- **Fixed**: yes

## Issue 4
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan Section 5.3 has a structured annotation report example with specific biological context: "Key residues: D166, N171, D184 (catalytic loop)", "Known examples: PKC-alpha (P17252), CDK2 (P24941)", including confidence notes about structure transfer reliability.
- **What merged plan has**: Section 8.2 mentions analogous known proteins but doesn't show a concrete report example. Section 8.4 has JSON output format but not a human-readable report.
- **Fix**: Add the structured human-readable annotation report example from the performance plan.
- **Fixed**: yes

## Issue 5
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan Section 8.6 has specific recommendation for `--group` flag on setup command for Unix group-based access on shared HPC systems.
- **What merged plan has**: Section 9.5 mentions group-based access but doesn't include the `--group` CLI flag.
- **Fix**: Add `--group` flag mention to setup-database command.
- **Fixed**: yes

## Issue 6
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: Maintainability plan has a DatabaseConfig dataclass with explicit fields (name, tier, foldcomp_path, mmseqs_db_path, suffix_convention, header_normalizer, error_ids_path, priority) and a DatabaseRegistry class with `iter_databases()` and `add_database()` methods.
- **What merged plan has**: Shows YAML config but doesn't show the Python DatabaseConfig dataclass or DatabaseRegistry class implementation.
- **Fix**: Not fixing — the YAML config is sufficient for the plan level; implementation details are adequately implied.
- **Fixed**: no

## Issue 7
- **Type**: bloat
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: N/A
- **What merged plan has**: Appendix C duplicates the "Error-ID storage format" row with the "Pickle vs. JSON for error IDs" row in the disagreement resolutions table — same decision stated twice.
- **Fix**: Remove the duplicate row.
- **Fixed**: yes
