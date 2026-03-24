# Merged Plan Refinement Changelog

## Changes Applied

1. **Section 1.5 — Added PDB vs AlphaFold scenario and UHGP coverage quantification** (Issue 1, critical, content_loss from critical-review): Added illustrative scenario showing when AlphaFold at 90% identity outperforms PDB at 55% identity. Added quantified UHGP coverage trade-offs at 50% vs 30% thresholds (180K vs 194K GCN predictions, with 2-3K potentially degraded).

2. **Section 5.2 — Added composite confidence score formula** (Issue 2, critical, content_loss from performance): Added continuous composite confidence score combining model prediction score, evidence source tier weights (GCN-PDB=1.0, GCN-AF=0.9, GCN-ESM=0.8, CNN=0.6), sequence identity, and quality proxy (pLDDT/resolution). This complements the discrete tier system.

3. **Section 9.3 (new) — Added concrete unit test examples for contact map alignment** (Issue 3, important, shallow_treatment from maintainability): Added 3 concrete test functions: test_perfect_match_preserves_contacts, test_single_insertion_generates_local_contacts, test_transfer_symmetry. Renumbered subsequent test sections (9.4–9.7).

4. **Section 2.6 — Added security rationale for header normalization** (Issue 4, important, content_loss from security): Added explanation that sed patterns are hardcoded (not from user/database content) to prevent injection, and suffix-sniffing probes fixed known entries rather than trusting metadata.

5. **Section 1.6 — Added overlapped execution implementation detail** (Issue 5, important, content_loss from performance): Added specific threading.Event / multiprocessing.Manager().dict() mechanism for sharing failure status between alignment pool and main thread.

6. **Section 10.4 — Added rationale for 5000 vs 10000 residue limit** (Issue 7, important, contradiction between security and performance): Added note explaining 5000 chosen over security plan's 10000 because DeepFRI was not trained on proteins >5000, making predictions unreliable regardless of memory capacity.

## Issues Acknowledged But Not Fixed

- Issue 8 (minor, bloat): Foldseek Appendix B detail from critical-review — appropriate for implementation docs, not merged plan
- Issue 9 (minor, content_loss): pyproject.toml platform markers from maintainability — implementation detail
- Issue 10 (minor, shallow_treatment): Functional site cross-referencing (Pfam domains, conservation scoring) from critical-review — better as Phase 7 extension
- Issue 11 (minor, bloat): Multi-tenant HPC recommendations kept as-is — unique security contribution
- Issue 12 (minor, content_loss): Python API return type specification from performance — implementation detail
