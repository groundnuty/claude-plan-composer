# CheXR v8: VR Knowledge Graph Visualization — Judge Results

**Date:** 2026-03-24
**Task:** Scale CheXR VR knowledge graph visualization for dense CIDOC CRM ontologies
**Generation model:** Claude Opus 4 (1M context)
**Judge models:** Claude Sonnet 4.6 + Claude Opus
**Scale:** 1-10 per dimension (max 100)
**v8 config:** Default lenses + critical-review + Policy B + 300 turns

---

## Pairwise Judge: sonnet (position-randomized, 2 runs, 10 dimensions, /100)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v8 vs C3-simple-v8 | 78.5 | 95.5 | +17.0 | **C3-simple-v8** |
| 2 | C3-simple-v8 vs C3-teams-v8 | 83.5 | 89.0 | +5.5 | **C3-teams-v8** |

### Dimension Breakdown (sonnet)

#### C0-v8 vs C3-simple-v8

| Dimension | C0-v8 | C3-simple-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 8.5 | 10.0 | +1.5 |
| actionability | 8.5 | 9.5 | +1.0 |
| consistency | 8.0 | 9.5 | +1.5 |
| coverageBreadth | 7.0 | 10.0 | +3.0 |
| technicalDepth | 8.0 | 9.5 | +1.5 |
| scientificRigor | 7.5 | 9.5 | +2.0 |
| scalabilityDesign | 7.5 | 9.5 | +2.0 |
| costAwareness | 8.5 | 9.5 | +1.0 |
| reproducibility | 7.0 | 9.0 | +2.0 |
| riskMitigation | 8.0 | 9.5 | +1.5 |
| **TOTAL** | **78.5** | **95.5** | **+17.0** |

Preference: Run 1 = C3-simple-v8, Run 2 = C3-simple-v8

#### C3-simple-v8 vs C3-teams-v8

| Dimension | C3-simple-v8 | C3-teams-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 8.5 | 9.0 | +0.5 |
| actionability | 8.5 | 9.0 | +0.5 |
| consistency | 7.5 | 8.5 | +1.0 |
| coverageBreadth | 8.5 | 9.0 | +0.5 |
| technicalDepth | 8.5 | 9.0 | +0.5 |
| scientificRigor | 8.5 | 9.0 | +0.5 |
| scalabilityDesign | 9.0 | 9.0 | 0.0 |
| costAwareness | 8.5 | 9.0 | +0.5 |
| reproducibility | 8.0 | 8.5 | +0.5 |
| riskMitigation | 8.0 | 9.0 | +1.0 |
| **TOTAL** | **83.5** | **89.0** | **+5.5** |

Preference: Run 1 = C3-teams-v8, Run 2 = C3-teams-v8

## Pairwise Judge: opus (position-randomized, 2 runs, 10 dimensions, /100)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v8 vs C3-simple-v8 | 70.0 | 92.0 | +22.0 | **C3-simple-v8** |
| 2 | C3-simple-v8 vs C3-teams-v8 | 88.5 | 88.0 | -0.5 | **C3-teams-v8** |

### Dimension Breakdown (opus)

#### C0-v8 vs C3-simple-v8

| Dimension | C0-v8 | C3-simple-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 7.5 | 10.0 | +2.5 |
| actionability | 8.0 | 8.5 | +0.5 |
| consistency | 8.0 | 9.0 | +1.0 |
| coverageBreadth | 5.5 | 10.0 | +4.5 |
| technicalDepth | 7.0 | 9.5 | +2.5 |
| scientificRigor | 7.0 | 9.0 | +2.0 |
| scalabilityDesign | 7.5 | 9.5 | +2.0 |
| costAwareness | 8.0 | 9.0 | +1.0 |
| reproducibility | 5.0 | 8.0 | +3.0 |
| riskMitigation | 6.5 | 9.5 | +3.0 |
| **TOTAL** | **70.0** | **92.0** | **+22.0** |

Preference: Run 1 = C3-simple-v8, Run 2 = C3-simple-v8

#### C3-simple-v8 vs C3-teams-v8

| Dimension | C3-simple-v8 | C3-teams-v8 | Delta |
|-----------|--------|---------|-------|
| completeness | 9.0 | 9.0 | 0.0 |
| actionability | 8.5 | 9.0 | +0.5 |
| consistency | 9.0 | 8.5 | -0.5 |
| coverageBreadth | 9.0 | 9.0 | 0.0 |
| technicalDepth | 9.0 | 9.0 | 0.0 |
| scientificRigor | 9.0 | 8.5 | -0.5 |
| scalabilityDesign | 9.0 | 9.0 | 0.0 |
| costAwareness | 9.0 | 9.0 | 0.0 |
| reproducibility | 8.0 | 8.5 | +0.5 |
| riskMitigation | 9.0 | 8.5 | -0.5 |
| **TOTAL** | **88.5** | **88.0** | **-0.5** |

Preference: Run 1 = C3-teams-v8, Run 2 = C3-teams-v8
