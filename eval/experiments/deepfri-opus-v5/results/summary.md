# DeepFRI Opus v5: Default Lenses vs Task-Specific

**Date:** 2026-03-21
**Task:** DeepFRI protein function prediction scalability redesign
**Generation model:** Claude Opus 4 (1M context)
**Judge model:** Claude Sonnet 4
**v5 lenses (default):** security, maintainability, performance, critical-review
**v4 lenses (task-specific):** usability, performance, compatibility, critical-review

---

## Pairwise Judge Comparisons (position-randomized, sonnet, 5 dimensions, /25)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C3-v5-default vs C3-v4-taskspec | 25.0 | 24.5 | -0.5 | **C3-v5-default** |
| 2 | C0-v5 vs C3-v5 | 19.0 | 25.0 | +6.0 | **C3-v5** |

## Dimension Breakdown

### C3-v5-default vs C3-v4-taskspec

| Dimension | C3-v5-default | C3-v4-taskspec | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 5.0 | 5.0 | 0.0 |
| consistency | 5.0 | 5.0 | 0.0 |
| coverageBreadth | 5.0 | 4.5 | -0.5 |
| technicalDepth | 5.0 | 5.0 | 0.0 |
| **TOTAL** | **25.0** | **24.5** | **-0.5** |

Preference: Run 1 = C3-v5-default, Run 2 = C3-v5-default

### C0-v5 vs C3-v5

| Dimension | C0-v5 | C3-v5 | Delta |
|-----------|--------|---------|-------|
| completeness | 4.0 | 5.0 | +1.0 |
| actionability | 4.0 | 5.0 | +1.0 |
| consistency | 4.0 | 5.0 | +1.0 |
| coverageBreadth | 3.5 | 5.0 | +1.5 |
| technicalDepth | 3.5 | 5.0 | +1.5 |
| **TOTAL** | **19.0** | **25.0** | **+6.0** |

Preference: Run 1 = C3-v5, Run 2 = C3-v5

## Leakage Check

- **"Metagenomic-DeepFRI"**: CLEAN
- **"mDeepFRI"**: CLEAN
- **"MMseqs2"**: 129 mentions in [c0/plan-baseline.md, c3/merged-plan-critique.md, c3/merged-plan-pre-refine.md, c3/merged-plan-refinement.md, c3/merged-plan.md, c3/plan-critical-review.md, c3/plan-maintainability.md, c3/plan-performance.md, c3/plan-security.md]
- **"FoldComp"**: CLEAN
- **"PyOpal"**: CLEAN
- **"bioinf-mcb"**: CLEAN
