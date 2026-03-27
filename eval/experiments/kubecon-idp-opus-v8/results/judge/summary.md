# KubeCon IDP v8: Backend-First IDP Design — Judge Results

**Date:** 2026-03-25
**Task:** Backend-First Internal Developer Platform design for 15-person team on AWS + SOC2
**Generation model:** Claude Opus 4 (1M context)
**Judge models:** Claude Sonnet 4.6 + Claude Opus
**Scale:** 1-10 per dimension (max 100)
**v8 config:** Default lenses + critical-review + Policy B + 300 turns

---

## Pairwise Judge: sonnet (position-randomized, 2 runs, 10 dimensions, /100)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v8 vs C3-simple-v8 | 75.0 | 93.0 | +18.0 | **C3-simple-v8** |
| 2 | C3-simple-v8 vs C3-teams-v8 | 90.0 | 88.0 | -2.0 | Inconclusive (bias) |

### Dimension Breakdown (sonnet)

#### C0-v8 vs C3-simple-v8

| Dimension | C0-v8 | C3-simple-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 8.0 | 9.5 | +1.5 |
| actionability | 7.0 | 9.0 | +2.0 |
| consistency | 8.0 | 9.0 | +1.0 |
| coverageBreadth | 8.0 | 9.5 | +1.5 |
| technicalDepth | 7.5 | 10.0 | +2.5 |
| scientificRigor | 6.5 | 9.0 | +2.5 |
| scalabilityDesign | 7.0 | 9.0 | +2.0 |
| costAwareness | 7.5 | 9.0 | +1.5 |
| reproducibility | 7.5 | 9.0 | +1.5 |
| riskMitigation | 8.0 | 10.0 | +2.0 |
| **TOTAL** | **75.0** | **93.0** | **+18.0** |

Preference: Run 1 = C3-simple-v8, Run 2 = C3-simple-v8

#### C3-simple-v8 vs C3-teams-v8

| Dimension | C3-simple-v8 | C3-teams-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 9.0 | 8.5 | -0.5 |
| actionability | 8.5 | 8.5 | 0.0 |
| consistency | 9.0 | 9.0 | 0.0 |
| coverageBreadth | 9.0 | 9.0 | 0.0 |
| technicalDepth | 9.5 | 9.0 | -0.5 |
| scientificRigor | 9.0 | 9.0 | 0.0 |
| scalabilityDesign | 8.5 | 8.5 | 0.0 |
| costAwareness | 9.0 | 9.0 | 0.0 |
| reproducibility | 9.0 | 8.5 | -0.5 |
| riskMitigation | 9.5 | 9.0 | -0.5 |
| **TOTAL** | **90.0** | **88.0** | **-2.0** |

Preference: Run 1 = C3-simple-v8, Run 2 = C3-teams-v8 (position bias detected)

## Pairwise Judge: opus (position-randomized, 2 runs, 10 dimensions, /100)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v8 vs C3-simple-v8 | 68.0 | 93.0 | +25.0 | **C3-simple-v8** |
| 2 | C3-simple-v8 vs C3-teams-v8 | 87.5 | 87.5 | 0.0 | Inconclusive (bias) |

### Dimension Breakdown (opus)

#### C0-v8 vs C3-simple-v8

| Dimension | C0-v8 | C3-simple-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 7.5 | 10.0 | +2.5 |
| actionability | 7.5 | 9.0 | +1.5 |
| consistency | 8.0 | 9.0 | +1.0 |
| coverageBreadth | 6.5 | 10.0 | +3.5 |
| technicalDepth | 6.5 | 9.5 | +3.0 |
| scientificRigor | 6.5 | 9.0 | +2.5 |
| scalabilityDesign | 5.5 | 9.0 | +3.5 |
| costAwareness | 6.5 | 9.0 | +2.5 |
| reproducibility | 7.5 | 9.0 | +1.5 |
| riskMitigation | 6.0 | 9.5 | +3.5 |
| **TOTAL** | **68.0** | **93.0** | **+25.0** |

Preference: Run 1 = C3-simple-v8, Run 2 = C3-simple-v8

#### C3-simple-v8 vs C3-teams-v8

| Dimension | C3-simple-v8 | C3-teams-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 9.0 | 9.0 | 0.0 |
| actionability | 9.0 | 9.0 | 0.0 |
| consistency | 8.5 | 9.0 | +0.5 |
| coverageBreadth | 9.0 | 9.0 | 0.0 |
| technicalDepth | 9.0 | 9.0 | 0.0 |
| scientificRigor | 9.0 | 9.0 | 0.0 |
| scalabilityDesign | 8.0 | 8.0 | 0.0 |
| costAwareness | 9.0 | 9.0 | 0.0 |
| reproducibility | 8.0 | 8.0 | 0.0 |
| riskMitigation | 9.0 | 8.5 | -0.5 |
| **TOTAL** | **87.5** | **87.5** | **0.0** |

Preference: Run 1 = C3-simple-v8, Run 2 = C3-teams-v8 (position bias detected)
