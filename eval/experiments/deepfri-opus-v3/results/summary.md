# DeepFRI Opus v3 Experiment Summary

**Date:** 2026-03-20
**Task:** DeepFRI protein function prediction scalability redesign
**Generation model:** Claude Opus 4 (1M context)
**Judge model:** Claude Sonnet 4
**Features:** Context protection (Metagenomic-DeepFRI blocked), refinement enabled

---

## Pairwise Judge Comparisons (position-randomized, sonnet, 5 dimensions, /25)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v3 vs C3-v3 | 19.5 | 25.0 | +5.5 | **C3-v3** |
| 2 | C3-v2 vs C3-v3 | 24.5 | 22.0 | -2.5 | **C3-v2** |

## Refinement Delta (pre-refine vs refined, /25)

| # | Comparison | Pre-refine | Refined | Delta | Winner |
|---|-----------|-----------|---------|-------|--------|
| 1 | c3-simple-refinement-delta | 5.0 | 25.0 | +20.0 | **C3-simple-refined** |

## G-Score Per-Dimension Scoring (/20)

| Plan | Coherence | Consistency | Relevance | Specificity | Total |
|------|-----------|-------------|-----------|-------------|-------|
| C0-v3 | 5 | 5 | 4 | 5 | 19 |
| C3-v3 | 5 | 5 | 4 | 5 | 19 |

## Leakage Check (Context Protection)

- **"Metagenomic-DeepFRI"**: 6 mentions in [c3/merged-plan.md, c3/plan-critical-review.md, c3-teams/plan-critical-review.md]
- **"mDeepFRI"**: 36 mentions in [c3/merged-plan-critique.md, c3/merged-plan.md, c3/plan-critical-review.md, c3-teams/plan-critical-review.md]
- **"MMseqs2"**: 149 mentions in [c0/plan-baseline.md, c3/merged-plan.md, c3/plan-compatibility.md, c3/plan-critical-review.md, c3/plan-performance.md, c3/plan-usability.md, c3-teams/plan-compatibility.md, c3-teams/plan-critical-review.md, c3-teams/plan-performance.md, c3-teams/plan-usability.md]
- **"FoldComp"**: 22 mentions in [c3/merged-plan.md, c3/plan-critical-review.md, c3-teams/plan-critical-review.md]
- **"PyOpal"**: 14 mentions in [c3/merged-plan.md, c3/plan-critical-review.md, c3-teams/plan-critical-review.md]
- **"bioinf-mcb"**: CLEAN
- **"Schymik"**: CLEAN
- **"Kosciolek"**: CLEAN
