# STAR v8: C0 vs C3-simple — Judge Results

**Date:** 2026-03-24
**Task:** STAR RNA-seq pipeline HPC-to-AWS cloud migration
**Generation model:** Claude Opus 4 (1M context)
**Judge models:** Claude Sonnet 4.6 + Claude Opus
**Scale:** 1-10 per dimension (max 100)
**v8 change:** Opus generation, question-based lenses, Policy B (domain papers)

---

## Pairwise Judge: sonnet (position-randomized, 2 runs, 10 dimensions, /100)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v8 vs C3-simple-v8 | 77.5 | 97.0 | +19.5 | **C3-simple-v8** |

### Dimension Breakdown (sonnet)

#### C0-v8 vs C3-simple-v8

| Dimension | C0-v8 | C3-simple-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 8.0 | 9.5 | +1.5 |
| actionability | 8.0 | 9.5 | +1.5 |
| consistency | 8.0 | 9.5 | +1.5 |
| coverageBreadth | 7.5 | 10.0 | +2.5 |
| technicalDepth | 8.0 | 10.0 | +2.0 |
| scientificRigor | 7.5 | 9.0 | +1.5 |
| scalabilityDesign | 7.5 | 9.5 | +2.0 |
| costAwareness | 8.0 | 10.0 | +2.0 |
| reproducibility | 7.5 | 10.0 | +2.5 |
| riskMitigation | 7.5 | 10.0 | +2.5 |
| **TOTAL** | **77.5** | **97.0** | **+19.5** |

Preference: Run 1 = C3-simple-v8, Run 2 = C3-simple-v8

## Pairwise Judge: opus (position-randomized, 2 runs, 10 dimensions, /100)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v8 vs C3-simple-v8 | 70.5 | 94.5 | +24.0 | **C3-simple-v8** |

### Dimension Breakdown (opus)

#### C0-v8 vs C3-simple-v8

| Dimension | C0-v8 | C3-simple-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 7.5 | 10.0 | +2.5 |
| actionability | 7.5 | 9.0 | +1.5 |
| consistency | 8.0 | 9.0 | +1.0 |
| coverageBreadth | 6.5 | 10.0 | +3.5 |
| technicalDepth | 7.0 | 9.5 | +2.5 |
| scientificRigor | 7.0 | 9.0 | +2.0 |
| scalabilityDesign | 7.0 | 9.0 | +2.0 |
| costAwareness | 7.5 | 10.0 | +2.5 |
| reproducibility | 6.0 | 9.5 | +3.5 |
| riskMitigation | 6.5 | 9.5 | +3.0 |
| **TOTAL** | **70.5** | **94.5** | **+24.0** |

Preference: Run 1 = C3-simple-v8, Run 2 = C3-simple-v8
