# DeepFRI v6: Rich Knowledge Base — Judge Results

**Date:** 2026-03-21
**Task:** DeepFRI protein function prediction scalability redesign
**Generation model:** Claude Opus 4 (1M context)
**Judge model:** Claude Sonnet 4
**Scale:** 1-10 per dimension (max 100)
**v6 change:** Domain knowledge added to work_dir (papers, architecture docs, key source files)

---

## Pairwise Judge Comparisons (position-randomized, 2 runs, 10 dimensions, /100)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v6 vs C3-v6-simple | 67.5 | 91.5 | +24.0 | **C3-v6-simple** |
| 2 | C3-simple-v6 vs C3-teams-v6 | 87.0 | 89.5 | +2.5 | Inconclusive (bias) |
| 3 | C3-v5-noknowledge vs C3-v6-richknowledge | 80.5 | 88.0 | +7.5 | **C3-v6-richknowledge** |

## Dimension Breakdown

### C0-v6 vs C3-v6-simple

| Dimension | C0-v6 | C3-v6-simple | Delta |
|-----------|--------|---------|-------|
| completeness | 7.5 | 9.5 | +2.0 |
| actionability | 7.5 | 9.0 | +1.5 |
| consistency | 7.0 | 9.0 | +2.0 |
| coverageBreadth | 6.0 | 10.0 | +4.0 |
| technicalDepth | 7.0 | 9.0 | +2.0 |
| scientificRigor | 7.0 | 8.5 | +1.5 |
| scalabilityDesign | 7.0 | 9.0 | +2.0 |
| costAwareness | 7.0 | 8.5 | +1.5 |
| reproducibility | 6.0 | 9.5 | +3.5 |
| riskMitigation | 5.5 | 9.5 | +4.0 |
| **TOTAL** | **67.5** | **91.5** | **+24.0** |

Preference: Run 1 = C3-v6-simple, Run 2 = C3-v6-simple

### C3-simple-v6 vs C3-teams-v6

| Dimension | C3-simple-v6 | C3-teams-v6 | Delta |
|-----------|--------|---------|-------|
| completeness | 9.0 | 9.0 | 0.0 |
| actionability | 8.5 | 9.0 | +0.5 |
| consistency | 8.5 | 8.5 | 0.0 |
| coverageBreadth | 9.0 | 9.5 | +0.5 |
| technicalDepth | 8.5 | 8.5 | 0.0 |
| scientificRigor | 8.5 | 8.5 | 0.0 |
| scalabilityDesign | 9.0 | 9.5 | +0.5 |
| costAwareness | 8.0 | 8.5 | +0.5 |
| reproducibility | 9.0 | 9.5 | +0.5 |
| riskMitigation | 9.0 | 9.0 | 0.0 |
| **TOTAL** | **87.0** | **89.5** | **+2.5** |

Preference: Run 1 = C3-simple-v6, Run 2 = C3-teams-v6 (position bias detected)

### C3-v5-noknowledge vs C3-v6-richknowledge

| Dimension | C3-v5-noknowledge | C3-v6-richknowledge | Delta |
|-----------|--------|---------|-------|
| completeness | 8.5 | 9.5 | +1.0 |
| actionability | 8.5 | 9.0 | +0.5 |
| consistency | 7.5 | 8.0 | +0.5 |
| coverageBreadth | 8.5 | 9.5 | +1.0 |
| technicalDepth | 8.5 | 9.0 | +0.5 |
| scientificRigor | 7.5 | 8.0 | +0.5 |
| scalabilityDesign | 8.5 | 9.0 | +0.5 |
| costAwareness | 7.5 | 8.0 | +0.5 |
| reproducibility | 8.0 | 9.0 | +1.0 |
| riskMitigation | 7.5 | 9.0 | +1.5 |
| **TOTAL** | **80.5** | **88.0** | **+7.5** |

Preference: Run 1 = C3-v6-richknowledge, Run 2 = C3-v6-richknowledge
