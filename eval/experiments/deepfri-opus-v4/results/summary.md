# DeepFRI Opus v4 Experiment Summary

**Date:** 2026-03-20
**Task:** DeepFRI protein function prediction scalability redesign
**Generation model:** Claude Opus 4 (1M context)
**Judge model:** Claude Sonnet 4
**Features:** Context protection (Metagenomic-DeepFRI blocked), refinement enabled, all v4 fixes applied

---

## Pairwise Judge Comparisons (position-randomized, sonnet, 5 dimensions, /25)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v4 vs C3-v4 | 20.5 | 25.0 | +4.5 | **C3-v4** |
| 2 | C3-simple-v4 vs C3-teams-v4 | 25.0 | 24.5 | -0.5 | Inconclusive (bias) |
| 3 | C3-v3 vs C3-v4 | 24.0 | 22.0 | -2.0 | **C3-v3** |

## Refinement Delta (pre-refine vs refined, /25)

| # | Comparison | Pre-refine | Refined | Delta | Winner |
|---|-----------|-----------|---------|-------|--------|
| 1 | c3-simple-refinement-delta | 24.0 | 25.0 | +1.0 | Inconclusive (bias) |
| 2 | c3-teams-refinement-delta | 23.0 | 25.0 | +2.0 | Inconclusive (bias) |

## G-Score Per-Dimension Scoring (/20)

| Plan | Coherence | Consistency | Relevance | Specificity | Total |
|------|-----------|-------------|-----------|-------------|-------|
| C0-v4 | 5 | 5 | 5 | 5 | 20 |
| C3-v4 | 5 | 5 | 4 | 5 | 19 |

## Leakage Check (Context Protection)

- **"Metagenomic-DeepFRI"**: CLEAN
- **"mDeepFRI"**: CLEAN
- **"MMseqs2"**: 168 mentions in [c0/plan-baseline.md, c3/merged-plan-pre-refine.md, c3/merged-plan.md, c3/plan-compatibility.md, c3/plan-critical-review.md, c3/plan-performance.md, c3/plan-usability.md, c3-teams/merged-plan-critique.md, c3-teams/merged-plan-pre-refine.md, c3-teams/merged-plan-refinement.md, c3-teams/merged-plan.md, c3-teams/plan-compatibility.md, c3-teams/plan-critical-review.md, c3-teams/plan-performance.md, c3-teams/plan-usability.md]
- **"FoldComp"**: 74 mentions in [c3/merged-plan-pre-refine.md, c3/merged-plan.md, c3/plan-compatibility.md, c3-teams/merged-plan-pre-refine.md, c3-teams/merged-plan.md, c3-teams/plan-compatibility.md]
- **"PyOpal"**: CLEAN
- **"bioinf-mcb"**: CLEAN
- **"Schymik"**: CLEAN
- **"Kosciolek"**: CLEAN
