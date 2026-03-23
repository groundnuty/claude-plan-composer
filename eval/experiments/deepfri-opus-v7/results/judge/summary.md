# DeepFRI v7: Full Harness + Rich Knowledge + Question Lenses — Judge Results

**Date:** 2026-03-23
**Task:** DeepFRI protein function prediction scalability redesign
**Generation model:** Claude Opus 4 (1M context)
**Judge models:** Claude Sonnet 4.6 + Claude Opus
**Scale:** 1-10 per dimension (max 100)
**v7 change:** Question-based enriched lenses + full harness merge + Filip's paper plan

---

## Pairwise Judge: sonnet (position-randomized, 2 runs, 10 dimensions, /100)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v7 vs C3-v7-simple | 68.0 | 95.0 | +27.0 | **C3-v7-simple** |
| 2 | C0-v7 vs C3-v7-full-harness | 78.0 | 94.0 | +16.0 | **C3-v7-full-harness** |
| 3 | C3-v7-simple vs C3-v7-full-harness | 94.0 | 91.0 | -3.0 | Inconclusive (bias) |

### Dimension Breakdown (sonnet)

#### C0-v7 vs C3-v7-simple

| Dimension | C0-v7 | C3-v7-simple | Delta |
|-----------|--------|---------|-------|
| completeness | 7.5 | 10.0 | +2.5 |
| actionability | 7.0 | 9.5 | +2.5 |
| consistency | 7.0 | 9.0 | +2.0 |
| coverageBreadth | 6.5 | 10.0 | +3.5 |
| technicalDepth | 7.0 | 10.0 | +3.0 |
| scientificRigor | 7.5 | 9.5 | +2.0 |
| scalabilityDesign | 7.0 | 9.5 | +2.5 |
| costAwareness | 7.0 | 8.5 | +1.5 |
| reproducibility | 6.0 | 9.0 | +3.0 |
| riskMitigation | 5.5 | 10.0 | +4.5 |
| **TOTAL** | **68.0** | **95.0** | **+27.0** |

Preference: Run 1 = C3-v7-simple, Run 2 = C3-v7-simple

#### C0-v7 vs C3-v7-full-harness

| Dimension | C0-v7 | C3-v7-full-harness | Delta |
|-----------|--------|---------|-------|
| completeness | 8.5 | 10.0 | +1.5 |
| actionability | 8.0 | 9.5 | +1.5 |
| consistency | 8.5 | 8.5 | 0.0 |
| coverageBreadth | 7.5 | 10.0 | +2.5 |
| technicalDepth | 8.0 | 9.5 | +1.5 |
| scientificRigor | 8.0 | 9.0 | +1.0 |
| scalabilityDesign | 8.0 | 9.5 | +1.5 |
| costAwareness | 7.5 | 8.5 | +1.0 |
| reproducibility | 7.0 | 9.5 | +2.5 |
| riskMitigation | 7.0 | 10.0 | +3.0 |
| **TOTAL** | **78.0** | **94.0** | **+16.0** |

Preference: Run 1 = C3-v7-full-harness, Run 2 = C3-v7-full-harness

#### C3-v7-simple vs C3-v7-full-harness

| Dimension | C3-v7-simple | C3-v7-full-harness | Delta |
|-----------|--------|---------|-------|
| completeness | 9.5 | 9.5 | 0.0 |
| actionability | 9.0 | 8.5 | -0.5 |
| consistency | 8.5 | 9.0 | +0.5 |
| coverageBreadth | 10.0 | 9.5 | -0.5 |
| technicalDepth | 10.0 | 9.5 | -0.5 |
| scientificRigor | 10.0 | 9.5 | -0.5 |
| scalabilityDesign | 9.5 | 9.0 | -0.5 |
| costAwareness | 9.0 | 8.5 | -0.5 |
| reproducibility | 9.0 | 9.0 | 0.0 |
| riskMitigation | 9.5 | 9.0 | -0.5 |
| **TOTAL** | **94.0** | **91.0** | **-3.0** |

Preference: Run 1 = C3-v7-simple, Run 2 = C3-v7-full-harness (position bias detected)

## Pairwise Judge: opus (position-randomized, 2 runs, 10 dimensions, /100)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v7 vs C3-v7-simple | 70.0 | 90.5 | +20.5 | **C3-v7-simple** |
| 2 | C0-v7 vs C3-v7-full-harness | 74.0 | 89.5 | +15.5 | **C3-v7-full-harness** |
| 3 | C3-v7-simple vs C3-v7-full-harness | 87.5 | 88.5 | +1.0 | Inconclusive (bias) |

### Dimension Breakdown (opus)

#### C0-v7 vs C3-v7-simple

| Dimension | C0-v7 | C3-v7-simple | Delta |
|-----------|--------|---------|-------|
| completeness | 7.5 | 9.0 | +1.5 |
| actionability | 7.5 | 9.0 | +1.5 |
| consistency | 8.5 | 9.0 | +0.5 |
| coverageBreadth | 6.5 | 10.0 | +3.5 |
| technicalDepth | 7.0 | 9.0 | +2.0 |
| scientificRigor | 7.5 | 9.0 | +1.5 |
| scalabilityDesign | 6.5 | 9.0 | +2.5 |
| costAwareness | 7.5 | 8.0 | +0.5 |
| reproducibility | 6.0 | 9.0 | +3.0 |
| riskMitigation | 5.5 | 9.5 | +4.0 |
| **TOTAL** | **70.0** | **90.5** | **+20.5** |

Preference: Run 1 = C3-v7-simple, Run 2 = C3-v7-simple

#### C0-v7 vs C3-v7-full-harness

| Dimension | C0-v7 | C3-v7-full-harness | Delta |
|-----------|--------|---------|-------|
| completeness | 8.0 | 9.0 | +1.0 |
| actionability | 8.0 | 9.0 | +1.0 |
| consistency | 8.5 | 8.5 | 0.0 |
| coverageBreadth | 7.0 | 9.5 | +2.5 |
| technicalDepth | 7.5 | 9.5 | +2.0 |
| scientificRigor | 7.5 | 9.0 | +1.5 |
| scalabilityDesign | 7.0 | 9.0 | +2.0 |
| costAwareness | 8.0 | 8.0 | 0.0 |
| reproducibility | 6.5 | 8.5 | +2.0 |
| riskMitigation | 6.0 | 9.5 | +3.5 |
| **TOTAL** | **74.0** | **89.5** | **+15.5** |

Preference: Run 1 = C3-v7-full-harness, Run 2 = C3-v7-full-harness

#### C3-v7-simple vs C3-v7-full-harness

| Dimension | C3-v7-simple | C3-v7-full-harness | Delta |
|-----------|--------|---------|-------|
| completeness | 9.0 | 9.0 | 0.0 |
| actionability | 8.5 | 9.0 | +0.5 |
| consistency | 8.5 | 9.0 | +0.5 |
| coverageBreadth | 9.0 | 9.0 | 0.0 |
| technicalDepth | 9.0 | 9.0 | 0.0 |
| scientificRigor | 9.0 | 9.0 | 0.0 |
| scalabilityDesign | 9.0 | 9.0 | 0.0 |
| costAwareness | 8.5 | 8.5 | 0.0 |
| reproducibility | 8.0 | 8.0 | 0.0 |
| riskMitigation | 9.0 | 9.0 | 0.0 |
| **TOTAL** | **87.5** | **88.5** | **+1.0** |

Preference: Run 1 = C3-v7-full-harness, Run 2 = C3-v7-simple (position bias detected)
