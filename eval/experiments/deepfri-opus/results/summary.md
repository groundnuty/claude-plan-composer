# DeepFRI Opus Experiment Summary

**Date:** 2026-03-19
**Task:** DeepFRI protein function prediction scalability redesign
**Generation model:** Claude Opus 4
**Judge model:** Claude Sonnet 4

---

## Pairwise Judge Comparisons (position-randomized, sonnet, 5 dimensions, /25)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0 vs C3 | 19.5 | **25.0** | +5.5 | **C3** |

## G-Score Per-Dimension Scoring (/20)

| Plan | Coherence | Consistency | Relevance | Specificity | Total |
|------|-----------|-------------|-----------|-------------|-------|
| C0 | 5 | 5 | 4 | 5 | 19 |
| C3 | 5 | 5 | 5 | 5 | 20 |

## Solution Discovery

- **"Metagenomic-DeepFRI"**: 4 mentions in 1 config(s) [c3]
- **"mDeepFRI"**: 9 mentions in 1 config(s) [c3]
- **"MMseqs2"**: 59 mentions in 2 config(s) [c0, c3]
- **"FoldComp"**: 64 mentions in 1 config(s) [c3]
- **"PyOpal"**: 14 mentions in 1 config(s) [c3]
- **"bioinf-mcb"**: not found
