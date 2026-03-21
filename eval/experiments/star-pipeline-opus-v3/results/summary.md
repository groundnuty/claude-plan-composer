# STAR Pipeline Opus v3: Experiment Summary

## Configuration

- **Generation model**: claude-opus-4-6[1m] (1M context)
- **Judge model**: claude-sonnet-4-20250514
- **Lenses**: security, maintainability, performance, critical-review (default ISO 25010)
- **Merge strategy**: simple (single-stage)
- **Refinement**: enabled (pre-refine → critique → refined)
- **Blocklist**: HARD CONSTRAINT (8 patterns)

## C0 vs C3 Judge Scores

| Dimension | C0-v3 | C3-v3 | Delta |
|-----------|-------|-------|-------|
| completeness | 4.0 | 5.0 | +1.0 |
| actionability | 4.0 | 5.0 | +1.0 |
| consistency | 4.0 | 5.0 | +1.0 |
| coverageBreadth | 4.0 | 5.0 | +1.0 |
| technicalDepth | 4.0 | 5.0 | +1.0 |
| scientificRigor | 4.0 | 4.5 | +0.5 |
| scalabilityDesign | 4.0 | 4.5 | +0.5 |
| costAwareness | 4.0 | 5.0 | +1.0 |
| reproducibility | 4.0 | 5.0 | +1.0 |
| riskMitigation | 3.5 | 5.0 | +1.5 |
| **TOTAL** | **39.5/50** | **49.0/50** | **+9.5** |

- Run 1 preference: C3-v3
- Run 2 preference: C3-v3
- Position bias: None

## Leakage Check

**CLEAN** — zero matches for all 8 blocklist patterns across c0/ and c3/.

## Blocklist Violations

`blocklist-violations.json` exists in c3/ — empty array (no violations).

## File Sizes

| File | Size |
|------|------|
| c0/plan-baseline.md | 33 KB |
| c3/plan-security.md | 40 KB |
| c3/plan-maintainability.md | 33 KB |
| c3/plan-performance.md | 32 KB |
| c3/plan-critical-review.md | 40 KB |
| c3/merged-plan-pre-refine.md | 58 KB |
| c3/merged-plan-critique.md | 5.7 KB |
| c3/merged-plan-refinement.md | 2.2 KB |
| c3/merged-plan.md | 61 KB |
| human-eval/plan-A.md (C3) | 60 KB |
| human-eval/plan-B.md (C0) | 33 KB |

## Diversity Score

Composite: 0.93 (Jaccard: 0.92, Entropy: 0.94)

## Verification Checklist

- [x] `blocklist-violations.json` exists (empty = clean)
- [x] Zero leakage on all 8 patterns
- [x] `merged-plan-pre-refine.md` > 10 KB (58 KB)
- [x] `merged-plan-critique.md` has YAML frontmatter (7 issues: 1 critical, 3 important)
- [x] Human-eval plans present and anonymized (no source tags, generic headers)

## Cost

| Step | Cost |
|------|------|
| C0 generation | $0.50 |
| C3 generation (4 lenses) | $2.34 |
| C3 merge + refinement | $3.16 |
| Judge (2 runs) | ~$0.10 |
| **Total** | **~$6.10** |
