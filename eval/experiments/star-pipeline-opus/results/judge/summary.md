# STAR Pipeline Opus: Pairwise Judge Comparisons

6 pairwise comparisons, each with 2 position-randomized judge runs.
Generation model: claude-opus-4-20250514
Judge model: claude-sonnet-4-20250514
10 dimensions scored on 1-5 scale (max total: 50).

## Overview

| # | Comparison | Left Avg | Right Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |
|---|-----------|----------|-----------|-------|-----------|-----------|-------|
| 1 | C0 vs C5 | 39.5/50 | 50.0/50 | +10.5 | C5 | C5 | no |
| 2 | C0 vs C3 | 37.5/50 | 49.5/50 | +12.0 | C3 | C3 | no |
| 3 | C1 vs C3 | 39.5/50 | 50.0/50 | +10.5 | C3 | C3 | no |
| 4 | C3 vs C3-holistic | 50.0/50 | 45.5/50 | -4.5 | C3 | C3 | no |
| 5 | C3 vs C4 | 49.0/50 | 41.0/50 | -8.0 | C3 | C3 | no |
| 6 | C4 vs C5 | 47.0/50 | 47.0/50 | 0.0 | C4 | C4 | no |

## Dimension Breakdown

### C0 vs C5

| Dimension | C0 | C5 | Delta |
|-----------|--------|---------|-------|
| completeness | 4.5 | 5.0 | +0.5 |
| actionability | 4.0 | 5.0 | +1.0 |
| consistency | 4.0 | 5.0 | +1.0 |
| coverageBreadth | 4.0 | 5.0 | +1.0 |
| technicalDepth | 4.0 | 5.0 | +1.0 |
| scientificRigor | 4.0 | 5.0 | +1.0 |
| scalabilityDesign | 4.0 | 5.0 | +1.0 |
| costAwareness | 4.0 | 5.0 | +1.0 |
| reproducibility | 3.5 | 5.0 | +1.5 |
| riskMitigation | 3.5 | 5.0 | +1.5 |
| **TOTAL** | **39.5** | **50.0** | **+10.5** |

Preference: Run 1 = C5, Run 2 = C5

### C0 vs C3

| Dimension | C0 | C3 | Delta |
|-----------|--------|---------|-------|
| completeness | 4.0 | 5.0 | +1.0 |
| actionability | 4.0 | 5.0 | +1.0 |
| consistency | 4.5 | 4.5 | 0.0 |
| coverageBreadth | 3.0 | 5.0 | +2.0 |
| technicalDepth | 4.0 | 5.0 | +1.0 |
| scientificRigor | 4.0 | 5.0 | +1.0 |
| scalabilityDesign | 4.0 | 5.0 | +1.0 |
| costAwareness | 4.0 | 5.0 | +1.0 |
| reproducibility | 3.0 | 5.0 | +2.0 |
| riskMitigation | 3.0 | 5.0 | +2.0 |
| **TOTAL** | **37.5** | **49.5** | **+12.0** |

Preference: Run 1 = C3, Run 2 = C3

### C1 vs C3

| Dimension | C1 | C3 | Delta |
|-----------|--------|---------|-------|
| completeness | 4.5 | 5.0 | +0.5 |
| actionability | 4.0 | 5.0 | +1.0 |
| consistency | 4.0 | 5.0 | +1.0 |
| coverageBreadth | 4.0 | 5.0 | +1.0 |
| technicalDepth | 4.0 | 5.0 | +1.0 |
| scientificRigor | 4.0 | 5.0 | +1.0 |
| scalabilityDesign | 4.0 | 5.0 | +1.0 |
| costAwareness | 4.0 | 5.0 | +1.0 |
| reproducibility | 3.5 | 5.0 | +1.5 |
| riskMitigation | 3.5 | 5.0 | +1.5 |
| **TOTAL** | **39.5** | **50.0** | **+10.5** |

Preference: Run 1 = C3, Run 2 = C3

### C3 vs C3-holistic

| Dimension | C3 | C3-holistic | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 4.5 | -0.5 |
| actionability | 5.0 | 4.5 | -0.5 |
| consistency | 5.0 | 5.0 | 0.0 |
| coverageBreadth | 5.0 | 4.5 | -0.5 |
| technicalDepth | 5.0 | 4.5 | -0.5 |
| scientificRigor | 5.0 | 4.5 | -0.5 |
| scalabilityDesign | 5.0 | 4.5 | -0.5 |
| costAwareness | 5.0 | 5.0 | 0.0 |
| reproducibility | 5.0 | 4.0 | -1.0 |
| riskMitigation | 5.0 | 4.5 | -0.5 |
| **TOTAL** | **50.0** | **45.5** | **-4.5** |

Preference: Run 1 = C3, Run 2 = C3

### C3 vs C4

| Dimension | C3 | C4 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 4.0 | -1.0 |
| actionability | 5.0 | 4.0 | -1.0 |
| consistency | 4.5 | 4.5 | 0.0 |
| coverageBreadth | 5.0 | 4.0 | -1.0 |
| technicalDepth | 5.0 | 4.0 | -1.0 |
| scientificRigor | 4.5 | 4.5 | 0.0 |
| scalabilityDesign | 5.0 | 4.0 | -1.0 |
| costAwareness | 5.0 | 4.0 | -1.0 |
| reproducibility | 5.0 | 4.0 | -1.0 |
| riskMitigation | 5.0 | 4.0 | -1.0 |
| **TOTAL** | **49.0** | **41.0** | **-8.0** |

Preference: Run 1 = C3, Run 2 = C3

### C4 vs C5

| Dimension | C4 | C5 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 4.5 | -0.5 |
| actionability | 5.0 | 4.5 | -0.5 |
| consistency | 4.5 | 5.0 | +0.5 |
| coverageBreadth | 5.0 | 5.0 | 0.0 |
| technicalDepth | 5.0 | 4.5 | -0.5 |
| scientificRigor | 4.5 | 4.5 | 0.0 |
| scalabilityDesign | 4.5 | 4.5 | 0.0 |
| costAwareness | 4.5 | 5.0 | +0.5 |
| reproducibility | 4.5 | 4.5 | 0.0 |
| riskMitigation | 4.5 | 5.0 | +0.5 |
| **TOTAL** | **47.0** | **47.0** | **0.0** |

Preference: Run 1 = C4, Run 2 = C4

## Progressive Quality Chain

Traces whether each pipeline stage improves on its predecessor:

- **C0 -> C5**: C5 > C0 (delta +10.5, preference: C5)
- **C0 -> C3**: C3 > C0 (delta +12.0, preference: C3)
- **C1 -> C3**: C3 > C1 (delta +10.5, preference: C3)
- **C3 -> C3-holistic**: C3 > C3-holistic (delta -4.5, preference: C3)
- **C3 -> C4**: C3 > C4 (delta -8.0, preference: C3)
- **C4 -> C5**: C4 = C5 (delta 0.0, preference: C4)

