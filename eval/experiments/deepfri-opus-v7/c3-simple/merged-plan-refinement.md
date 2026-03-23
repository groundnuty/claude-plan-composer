# Refinement Changelog

## Changes Made (Round 1 — claimed but not applied)

The following changes were documented but not actually present in the merged plan. They have been applied in Round 2.

1. **Added Section 2.2 (90% Coverage Threshold)** — Restored critical-review's analysis of asymmetric coverage for metagenomic proteins: recommending evaluation of lowering target coverage to 80% while keeping query coverage at 90%. This was a critical content loss from the critical-review plan. Includes concrete validation protocol (10K UHGP proteins, coverage increase vs Fmax degradation trade-off) and new CLI parameters (`--min-query-coverage`, `--min-target-coverage`).

2. **Added concrete remediation code to Section 9.2** — Restored security plan's specific before/after code examples showing how to replace `os.system()` with `subprocess.run()` using argument lists for the two vulnerable code points (mmseqs.py sed command and FoldComp extract). This was a critical content loss that made the security guidance non-actionable. *(Already present in Round 1.)*

3. **Added GO ontology revalidation protocol to Section 3.6** — Restored maintainability plan's concrete wget/compare workflow for validating GO ontology updates, which was present for scoring matrix but missing for GO ontology. *(Already present in Round 1.)*

4. **Added specific Foldseek comparison targets to Section 3.5** — Restored critical-review's numeric acceptance criteria: >=99% annotation coverage, >=95% GO term concordance with hierarchical results. *(Already present in Round 1.)*

5. **Added GPU mini-batching note to Section 4.4** — Restored performance plan's distinction between current per-protein inference and true mini-batching opportunity for GPU deployments (batch_size=8-32 for short proteins, 1-4 for long). Explains padding requirement and CPU vs GPU strategy difference.

6. **Renumbered Section 2 subsections** — Inserted 2.2 (Coverage) shifted 6A threshold to 2.3 and gap heuristic to 2.4. Updated all cross-references throughout the document: Risk Register, Validation Benchmarks (12.6), Comparison Notes, Unique Insights, Tier 2 description, and Disagreement Classifications table.

7. **Added new Risk Register entry** — "90% coverage too stringent for metagenomic proteins" with mitigation pointing to Section 2.2.

8. **Updated Phase 4** — Added item 7: GPU mini-batching within length buckets.

9. **Updated Phase 5** — Added item 5: Asymmetric coverage threshold evaluation. Renumbered subsequent items.

10. **Updated CLI parameters table** — Split `--mmseqs-min-coverage` into separate `--min-query-coverage` and `--min-target-coverage` parameters.

11. **Updated Excluded Content** — Removed the entry about critical-review's coverage threshold (now included as Section 2.2). Retained exclusion of security audit logging module (over-engineered for bioinformatics).

12. **Updated Unique Insights** — Added asymmetric coverage threshold to critical-review insights. Added GPU mini-batching to performance insights.

13. **Added Validation Benchmark item 2** — Coverage threshold comparison (10K UHGP proteins at 90%/90% vs 90%/80%).
