# DeepFRI v8: C3-simple vs C3-teams — Judge Results

**Date:** 2026-03-24
**Task:** DeepFRI protein function prediction scalability redesign
**Generation model:** Claude Opus 4 (1M context)
**Judge models:** Claude Sonnet 4.6 + Claude Opus
**Scale:** 1-10 per dimension (max 100)
**Comparison:** Simple merge vs Agent-teams merge (same lens plans)

---

## Pairwise Judge: sonnet (position-randomized, 2 runs, 10 dimensions, /100)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C3-simple-v8 vs C3-teams-v8 | 92.0 | 83.0 | -9.0 | **C3-simple-v8** |

### Dimension Breakdown (sonnet)

#### C3-simple-v8 vs C3-teams-v8

| Dimension | C3-simple-v8 | C3-teams-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 10.0 | 9.0 | -1.0 |
| actionability | 9.5 | 8.5 | -1.0 |
| consistency | 9.0 | 8.0 | -1.0 |
| coverageBreadth | 9.0 | 8.5 | -0.5 |
| technicalDepth | 9.5 | 8.5 | -1.0 |
| scientificRigor | 9.5 | 8.5 | -1.0 |
| scalabilityDesign | 9.0 | 8.0 | -1.0 |
| costAwareness | 8.5 | 8.0 | -0.5 |
| reproducibility | 9.0 | 8.0 | -1.0 |
| riskMitigation | 9.0 | 8.0 | -1.0 |
| **TOTAL** | **92.0** | **83.0** | **-9.0** |

Preference: Run 1 = C3-simple-v8, Run 2 = C3-simple-v8

## Pairwise Judge: opus (position-randomized, 2 runs, 10 dimensions, /100)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C3-simple-v8 vs C3-teams-v8 | 86.0 | 89.0 | +3.0 | **C3-teams-v8** |

### Dimension Breakdown (opus)

#### C3-simple-v8 vs C3-teams-v8

| Dimension | C3-simple-v8 | C3-teams-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 9.0 | 9.0 | 0.0 |
| actionability | 8.5 | 9.0 | +0.5 |
| consistency | 7.5 | 9.0 | +1.5 |
| coverageBreadth | 9.0 | 9.0 | 0.0 |
| technicalDepth | 9.0 | 9.0 | 0.0 |
| scientificRigor | 8.5 | 9.0 | +0.5 |
| scalabilityDesign | 9.0 | 9.0 | 0.0 |
| costAwareness | 8.0 | 8.5 | +0.5 |
| reproducibility | 8.5 | 8.5 | 0.0 |
| riskMitigation | 9.0 | 9.0 | 0.0 |
| **TOTAL** | **86.0** | **89.0** | **+3.0** |

Preference: Run 1 = C3-teams-v8, Run 2 = C3-teams-v8
