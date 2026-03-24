# DeepFRI v8: Policy B (Rationale Only) — Judge Results

**Date:** 2026-03-24
**Task:** DeepFRI protein function prediction scalability redesign
**Generation model:** Claude Opus 4 (1M context)
**Judge models:** Claude Sonnet 4.6 + Claude Opus
**Scale:** 1-10 per dimension (max 100)
**v8 change:** Rationale-only domain knowledge (no solution code) — Policy B

---

## Pairwise Judge: sonnet (position-randomized, 2 runs, 10 dimensions, /100)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v8 vs C3-v8 | 74.0 | 97.5 | +23.5 | **C3-v8** |
| 2 | C3-v7 vs C3-v8 | 72.0 | 93.5 | +21.5 | **C3-v8** |

### Dimension Breakdown (sonnet)

#### C0-v8 vs C3-v8

| Dimension | C0-v8 | C3-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 8.0 | 10.0 | +2.0 |
| actionability | 7.5 | 10.0 | +2.5 |
| consistency | 8.0 | 9.0 | +1.0 |
| coverageBreadth | 7.0 | 10.0 | +3.0 |
| technicalDepth | 7.5 | 10.0 | +2.5 |
| scientificRigor | 7.5 | 9.5 | +2.0 |
| scalabilityDesign | 7.5 | 10.0 | +2.5 |
| costAwareness | 7.0 | 9.0 | +2.0 |
| reproducibility | 6.5 | 10.0 | +3.5 |
| riskMitigation | 7.5 | 10.0 | +2.5 |
| **TOTAL** | **74.0** | **97.5** | **+23.5** |

Preference: Run 1 = C3-v8, Run 2 = C3-v8

#### C3-v7 vs C3-v8

| Dimension | C3-v7 | C3-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 7.5 | 10.0 | +2.5 |
| actionability | 7.0 | 9.0 | +2.0 |
| consistency | 7.0 | 9.0 | +2.0 |
| coverageBreadth | 7.5 | 9.5 | +2.0 |
| technicalDepth | 7.5 | 9.5 | +2.0 |
| scientificRigor | 7.5 | 9.0 | +1.5 |
| scalabilityDesign | 7.5 | 9.5 | +2.0 |
| costAwareness | 6.5 | 9.0 | +2.5 |
| reproducibility | 7.0 | 9.0 | +2.0 |
| riskMitigation | 7.0 | 10.0 | +3.0 |
| **TOTAL** | **72.0** | **93.5** | **+21.5** |

Preference: Run 1 = C3-v8, Run 2 = C3-v8

## Pairwise Judge: opus (position-randomized, 2 runs, 10 dimensions, /100)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v8 vs C3-v8 | 73.5 | 91.5 | +18.0 | **C3-v8** |
| 2 | C3-v7 vs C3-v8 | 85.0 | 89.0 | +4.0 | **C3-v8** |

### Dimension Breakdown (opus)

#### C0-v8 vs C3-v8

| Dimension | C0-v8 | C3-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 7.5 | 9.5 | +2.0 |
| actionability | 7.5 | 9.0 | +1.5 |
| consistency | 8.5 | 8.5 | 0.0 |
| coverageBreadth | 6.5 | 9.5 | +3.0 |
| technicalDepth | 7.5 | 9.5 | +2.0 |
| scientificRigor | 7.5 | 9.0 | +1.5 |
| scalabilityDesign | 7.5 | 9.5 | +2.0 |
| costAwareness | 7.5 | 8.5 | +1.0 |
| reproducibility | 6.5 | 9.0 | +2.5 |
| riskMitigation | 7.0 | 9.5 | +2.5 |
| **TOTAL** | **73.5** | **91.5** | **+18.0** |

Preference: Run 1 = C3-v8, Run 2 = C3-v8

#### C3-v7 vs C3-v8

| Dimension | C3-v7 | C3-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 8.5 | 9.0 | +0.5 |
| actionability | 8.0 | 9.0 | +1.0 |
| consistency | 8.0 | 9.0 | +1.0 |
| coverageBreadth | 9.0 | 9.0 | 0.0 |
| technicalDepth | 9.0 | 9.0 | 0.0 |
| scientificRigor | 9.0 | 8.5 | -0.5 |
| scalabilityDesign | 8.5 | 9.0 | +0.5 |
| costAwareness | 8.0 | 9.0 | +1.0 |
| reproducibility | 8.0 | 8.5 | +0.5 |
| riskMitigation | 9.0 | 9.0 | 0.0 |
| **TOTAL** | **85.0** | **89.0** | **+4.0** |

Preference: Run 1 = C3-v8, Run 2 = C3-v8
