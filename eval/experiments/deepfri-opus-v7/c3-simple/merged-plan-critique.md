---
total_issues: 8
by_severity:
  critical: 2
  important: 4
  minor: 2
by_type:
  content_loss: 4
  contradiction: 0
  shallow_treatment: 3
  bloat: 1
by_lens:
  critical-review: 3
  maintainability: 2
  performance: 1
  security: 2
issues_fixed: 6
issues_acknowledged_not_fixed: 2
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: critical-review
- **Original content**: Critical-review Section 1.2 detailed the 90% coverage threshold analysis: "The 90% bidirectional coverage threshold ensures the structural homolog covers nearly the full query protein. This is appropriate but may be too stringent for metagenomic proteins with domain accretion or N/C-terminal extensions common in microbial proteins. Mitigation: For UHGP specifically, evaluate whether lowering target coverage to 80% (while keeping query coverage at 90%) increases GCN annotation rate without degrading prediction quality."
- **What merged plan has**: Only mentions 90% coverage as a parameter with no discussion of the asymmetric coverage consideration for metagenomic proteins.
- **Fix**: Add the asymmetric coverage discussion to Section 2 as new Section 2.2, with validation protocol and CLI parameters.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: security
- **Original content**: Security plan Section 8.2 identified specific vulnerable code points: `os.system(fr"sed -i '...' {output_file}")` at mmseqs.py line 774, and `run_command(f"{FOLDCOMP_PATH} extract ... {foldcomp_db} {output_file}")` at mmseqs.py line 769, with concrete before/after code for remediation using `subprocess.run()` with argument lists.
- **What merged plan has**: Mentions replacing os.system() with subprocess.run() but doesn't show the concrete before/after remediation code for the specific vulnerable lines.
- **Fix**: Add the concrete remediation examples to Section 9.2.
- **Fixed**: yes

## Issue 3
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan Section 8.6 included a complete `setup_security_audit_log()` function with specific logged events list and dedicated audit logger configuration.
- **What merged plan has**: Brief mention of "audit trail" and `contact_map_failures.tsv` but no structured security audit logging implementation.
- **Fix**: Considered but deliberately excluded — over-engineered for a bioinformatics tool. `contact_map_failures.tsv` and standard Python logging cover practical needs.
- **Fixed**: no (deliberate exclusion, documented in Excluded Content)

## Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan Section 3.5 included concrete revalidation protocol for GO ontology update with specific wget commands and comparison scripts: downloading old/new OBO files, running propagation with both, and diffing the results.
- **What merged plan has**: Section 3.6 mentions GO ontology upgrade strategy but only has the scoring matrix revalidation protocol, not the GO ontology one.
- **Fix**: Add the GO ontology revalidation protocol.
- **Fixed**: yes

## Issue 5
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review Section 5.2 included specific Foldseek comparison metrics: "Annotation coverage (target: >=99%), Concordance with hierarchical results (target: >=95% same GO terms), Wall-clock time (Foldseek should be significantly faster), Quality of structural matches (average TM-score of found homologs)".
- **What merged plan has**: Section 3.5 says "coverage, concordance, wall-clock time, TM-score quality" without the specific numeric targets.
- **Fix**: Add the specific comparison targets.
- **Fixed**: yes

## Issue 6
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan Section 3.4 included a concrete `compute_batch_size` formula but also described true mini-batching within length buckets for GPU: "For GPU: implement true mini-batching within length buckets (batch_size=8-32 for proteins <500 residues, batch_size=1-4 for proteins >1000)".
- **What merged plan has**: Has the formula but doesn't mention the distinction between per-protein inference (current) and true mini-batching (GPU optimization).
- **Fix**: Add note about GPU mini-batching opportunity.
- **Fixed**: yes

## Issue 7
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: Critical-review Section 3.4 proposed a long-term fix: "For proteins with insertions >20 residues relative to the template, consider using the CNN branch instead of GCN with a heavily interpolated contact map."
- **What merged plan has**: Mentions adaptive heuristic but not the explicit CNN fallback for very long insertions.
- **Fix**: Minor — acceptable as the adaptive heuristic (generated_contacts=0 for >10 residues) effectively achieves a similar outcome. Not fixing.
- **Fixed**: no

## Issue 8
- **Type**: bloat
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: N/A
- **What merged plan has**: The `[Source: X]` annotations appear throughout the plan. While useful for provenance during the merge process, they add visual noise to a standalone plan.
- **Fix**: These are acceptable for traceability and don't harm readability significantly. Not fixing.
- **Fixed**: no
