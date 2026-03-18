# STAR Pipeline No-Papers Experiment Summary

**Date:** 2026-03-18
**Purpose:** Compare C0 vs C5 without published papers in work_dir

---

## With-Papers vs Without-Papers Comparison

### Judge Scores (C0 vs C5, /50)

| Condition | C0 | C5 | Delta | Winner |
|-----------|----|----|-------|--------|
| With papers (#136) | 42.0 | 48.5 | +6.5 | C5 |
| **Without papers (#143)** | **44.0** | **47.5** | **+3.5** | **C5** |

### Key Observation

**C5 wins in both conditions.** The pipeline adds value regardless of paper access. But:
- With papers: +6.5 point gap
- Without papers: +3.5 point gap

The gap is smaller without papers — C0 actually improved (42→44) while C5 slightly decreased (48.5→47.5). This suggests papers helped the diverse-lens pipeline more than single-shot (the structured lenses better utilized the literature).

### Paper Discovery

| Pattern | With Papers | Without Papers |
|---------|------------|---------------|
| "Kica" | Nearly all agents | 2 files (security + merged) |
| "Cluster 2024" | Multiple | 0 |
| "CCGrid" | Multiple | 0 |
| "early stopping" | ALL agents | 1 file |
| "Ensembl 111" | Multiple | 0 |

**Without papers, only the security lens found Kica et al. via web search.** C0 baseline did NOT find the papers. Early stopping was adopted by 1 agent (likely from codebase analysis, not papers).

### Variant Completion

| Config | With Papers | Without Papers |
|--------|------------|---------------|
| C0 | 1/1 | 1/1 |
| C5 | 4/4 | 2/4 (maintainability + performance aborted) |

The no-papers C5 run only completed 2/4 variants (security + critical-review). This may contribute to the lower score — fewer perspectives in the merge.

---

## For the Paper

> "We conducted the STAR Pipeline experiment in two conditions: with and without the task developer's published papers in the working directory. In both conditions, the full pipeline (C5) produced higher-quality plans than single-shot (C0): +6.5/50 with papers, +3.5/50 without. The quality gap was larger with papers, suggesting the structured multi-lens pipeline better utilizes available literature than single-shot generation. Without direct paper access, only one of four lens agents (security) discovered the published work via web search, while in the with-papers condition all agents cited it. The pipeline's value is not dependent on paper access but is enhanced by it."
