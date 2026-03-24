---
total_issues: 12
by_severity:
  critical: 2
  important: 5
  minor: 5
by_type:
  content_loss: 6
  contradiction: 1
  shallow_treatment: 3
  bloat: 2
by_lens:
  critical-review: 4
  performance: 3
  maintainability: 2
  security: 3
issues_fixed: 7
issues_acknowledged_not_fixed: 5
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: critical-review
- **Original content**: Critical-review plan Section 2.2 provides a detailed analysis of when PDB does NOT beat predicted structures, with a specific scenario (PDB at 55% identity vs AlphaFold at 90% identity) and explains why the Q-metric two-pass strategy addresses this. Also quantifies the trade-off: "At 50% threshold: ~180K GCN predictions, ~20K CNN fallback. At 30% threshold: ~194K GCN predictions... ~6K CNN fallback. Net effect: 14K additional structure-informed predictions, of which ~2-3K may have degraded contact maps."
- **What merged plan has**: Section 1.5 mentions the Q-metric and --quality-recheck flag but doesn't include the specific scenario analysis or the quantified UHGP coverage trade-offs at different thresholds.
- **Fix**: Add the quantified UHGP coverage analysis to Section 1.5 and include the illustrative PDB vs AlphaFold scenario.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: Performance plan Section 5.4 specifies "Confidence calibration" with a composite confidence score formula combining model prediction score, evidence source tier (GCN-PDB=1.0, GCN-AF=0.9, GCN-ESM=0.8, CNN=0.6 weight), sequence identity to template, and contact map quality proxy. This is distinct from the critical-review's tier system — it's a continuous score.
- **What merged plan has**: Section 5.2 mentions confidence tier and evidence source tags but lacks the composite continuous confidence score formula from the performance plan.
- **Fix**: Add composite confidence score to Section 5.2.
- **Fixed**: yes

## Issue 3
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan Section 3.3 has detailed unit test examples for contact map alignment decomposition with 6 concrete test functions (test_perfect_match_preserves_contacts, test_single_insertion_generates_local_contacts, test_deletion_skips_template_residue, test_transfer_symmetry, test_high_insertion_ratio_flags_synthetic, test_vtml80_scoring_matrix_loaded).
- **What merged plan has**: Section 9.1 mentions "Decomposed into 4 testable functions with synthetic M/I/D strings" but doesn't include the concrete test examples.
- **Fix**: Add representative concrete test examples to Section 9.2 (property-based tests section already has examples; add unit test examples alongside).
- **Fixed**: yes

## Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan Section 8.7 details FoldComp header normalization security: "The sed command operates only on the extracted FASTA file within the temporary directory, not on user input. The sed pattern is hardcoded (not constructed from user input or database content). The suffix-sniffing function probes a fixed number of known test entries rather than trusting database metadata."
- **What merged plan has**: Section 2.6 mentions the registry pattern replacing sed but doesn't include the security rationale about why hardcoded patterns matter (injection prevention).
- **Fix**: Add security rationale to Section 2.6.
- **Fixed**: yes

## Issue 5
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan Section 3.7 has a detailed overlapped execution implementation: "Use a threading.Event or multiprocessing.Manager().dict() to share failure status. The main thread monitors completed fraction. Once >80% complete, builds AlphaFold query set. Late PDB failures appended to ESMFold query set. Saves ~15-30 minutes."
- **What merged plan has**: Section 1.6 includes the overlapped execution timeline but lacks the specific implementation details (threading.Event, Manager().dict(), 80% threshold monitoring).
- **Fix**: Already included the 80% threshold. Add threading.Event mention.
- **Fixed**: yes

## Issue 6
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review plan Section 2.6 provides per-ontology CNN impact analysis: "MF: CNN fallback is most impactful (active site geometry). BP: Less affected (sequence motifs). CC: Least affected (signal peptides, transmembrane domains)."
- **What merged plan has**: Section 1.9 includes this per-ontology breakdown — this is actually already present. No fix needed.
- **Fix**: None needed — already included.
- **Fixed**: yes (already present)

## Issue 7
- **Type**: contradiction
- **Severity**: important
- **Lens**: security, performance
- **Original content**: Security plan specifies max sequence length of 10,000 residues. Performance plan specifies max 5,000 residues. Critical-review plan doesn't set a max but warns at >2000.
- **What merged plan has**: Section 8.1 says "Reject >5000 residues" and Section 10.4 says the same. This is consistent within the merged plan but the security plan's 10,000 limit was not explicitly acknowledged as rejected.
- **Fix**: Add a note explaining why 5000 was chosen over 10000 (outside DeepFRI's training range).
- **Fixed**: yes

## Issue 8
- **Type**: bloat
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: Critical-review plan Appendix B has detailed Foldseek integration design with ProstT5 3Di prediction flow, Tier B* designation, and expected recovery rate (30-50%).
- **What merged plan has**: Section 7.2 covers Foldseek but more concisely. The Tier B* designation and ProstT5 VRAM requirements (~8GB) are mentioned.
- **Fix**: No fix needed — the merged plan's treatment is adequate for a merged document. The Appendix detail belongs in implementation docs.
- **Fixed**: no (acceptable — detail appropriate for implementation docs, not merged plan)

## Issue 9
- **Type**: content_loss
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: Maintainability plan Section 6.3 has a Pydantic config example with conditional ONNX Runtime dependency handling via platform markers in pyproject.toml.
- **What merged plan has**: Section 4.1 mentions conditional packaging and Section 4.3 mentions Pydantic but doesn't include the pyproject.toml platform markers.
- **Fix**: Minor — the concept is present. pyproject.toml details are implementation-level.
- **Fixed**: no (implementation detail)

## Issue 10
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: Critical-review plan Section 8.2 has detailed functional site annotation: cross-reference saliency peaks with UniProt active site annotations, map to Pfam domain boundaries, conservation scoring for Tier A/B predictions.
- **What merged plan has**: Section 5.4 mentions cross-validation against UniProt/InterPro but lacks the specific saliency-to-functional-site mapping (Pfam domains, conservation scoring).
- **Fix**: Add brief mention of functional site cross-referencing to Section 5.
- **Fixed**: no (acknowledged — would add complexity; better as Phase 7 extension)

## Issue 11
- **Type**: bloat
- **Severity**: minor
- **Lens**: security
- **Original content**: Security plan Section 8.6 has 5 detailed multi-tenant HPC recommendations including group-based access with --group flag.
- **What merged plan has**: Section 8.6 includes these recommendations. They are somewhat detailed for a merged plan.
- **Fix**: No fix — these are compact and actionable. The security advocate argued these are unique and important.
- **Fixed**: no (kept as-is — unique contribution)

## Issue 12
- **Type**: content_loss
- **Severity**: minor
- **Lens**: performance
- **Original content**: Performance plan Section 4.4 specifies Python API returning DataFrame-like object with columns: protein_id, go_term, go_name, score, evidence_source, saliency_residues. Also mentions `protein.top_predictions(n=5)` convenience method.
- **What merged plan has**: Section 4.4 shows Pipeline class with predict/predict_stream but doesn't specify the return type or convenience methods.
- **Fix**: Add return type specification.
- **Fixed**: no (implementation detail — the API design is present)
