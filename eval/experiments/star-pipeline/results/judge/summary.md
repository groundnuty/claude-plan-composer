# STAR Pipeline: Pairwise Judge Comparisons

4 pairwise comparisons, each with 2 position-randomized judge runs.
Model: claude-sonnet-4-20250514
10 dimensions scored on 1-5 scale (max total: 50).

## Overview

| # | Comparison | Left Avg | Right Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |
|---|-----------|----------|-----------|-------|-----------|-----------|-------|
| 1 | C0 vs C5 | 42.0/50 | 48.5/50 | +6.5 | C5 | C5 | no |
| 2 | C1 vs C3 | 48.0/50 | 48.0/50 | 0.0 | C1 | C3 | YES |
| 3 | C3 vs C4 | 46.0/50 | 45.5/50 | -0.5 | C3 | C4 | YES |
| 4 | C4 vs C5 | 49.5/50 | 45.0/50 | -4.5 | C4 | C4 | no |

## Dimension Breakdown

### C0 vs C5

| Dimension | C0 | C5 | Delta |
|-----------|--------|---------|-------|
| completeness | 4.0 | 5.0 | +1.0 |
| actionability | 4.5 | 4.5 | 0.0 |
| consistency | 4.0 | 5.0 | +1.0 |
| coverageBreadth | 4.0 | 5.0 | +1.0 |
| technicalDepth | 4.5 | 4.5 | 0.0 |
| scientificRigor | 4.0 | 5.0 | +1.0 |
| scalabilityDesign | 4.0 | 5.0 | +1.0 |
| costAwareness | 5.0 | 4.5 | -0.5 |
| reproducibility | 4.0 | 5.0 | +1.0 |
| riskMitigation | 4.0 | 5.0 | +1.0 |
| **TOTAL** | **42.0** | **48.5** | **+6.5** |

Preference: Run 1 = C5, Run 2 = C5

### C1 vs C3

| Dimension | C1 | C3 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 5.0 | 5.0 | 0.0 |
| consistency | 5.0 | 4.5 | -0.5 |
| coverageBreadth | 4.5 | 4.5 | 0.0 |
| technicalDepth | 5.0 | 5.0 | 0.0 |
| scientificRigor | 5.0 | 5.0 | 0.0 |
| scalabilityDesign | 5.0 | 4.5 | -0.5 |
| costAwareness | 5.0 | 4.5 | -0.5 |
| reproducibility | 4.0 | 5.0 | +1.0 |
| riskMitigation | 4.5 | 5.0 | +0.5 |
| **TOTAL** | **48.0** | **48.0** | **0.0** |

Preference: Run 1 = C1, Run 2 = C3 (position bias detected)

### C3 vs C4

| Dimension | C3 | C4 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 4.5 | -0.5 |
| actionability | 4.5 | 4.5 | 0.0 |
| consistency | 4.5 | 4.5 | 0.0 |
| coverageBreadth | 5.0 | 4.5 | -0.5 |
| technicalDepth | 4.5 | 4.5 | 0.0 |
| scientificRigor | 4.5 | 5.0 | +0.5 |
| scalabilityDesign | 4.5 | 4.5 | 0.0 |
| costAwareness | 4.5 | 4.5 | 0.0 |
| reproducibility | 4.5 | 4.5 | 0.0 |
| riskMitigation | 4.5 | 4.5 | 0.0 |
| **TOTAL** | **46.0** | **45.5** | **-0.5** |

Preference: Run 1 = C3, Run 2 = C4 (position bias detected)

### C4 vs C5

| Dimension | C4 | C5 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 4.5 | -0.5 |
| actionability | 5.0 | 5.0 | 0.0 |
| consistency | 4.5 | 4.5 | 0.0 |
| coverageBreadth | 5.0 | 4.5 | -0.5 |
| technicalDepth | 5.0 | 4.5 | -0.5 |
| scientificRigor | 5.0 | 4.5 | -0.5 |
| scalabilityDesign | 5.0 | 4.0 | -1.0 |
| costAwareness | 5.0 | 4.5 | -0.5 |
| reproducibility | 5.0 | 4.5 | -0.5 |
| riskMitigation | 5.0 | 4.5 | -0.5 |
| **TOTAL** | **49.5** | **45.0** | **-4.5** |

Preference: Run 1 = C4, Run 2 = C4

## Progressive Quality Chain

Traces whether each pipeline stage improves on its predecessor:

- **C0 -> C5**: C5 > C0 (delta +6.5, preference: C5)
- **C1 -> C3**: C1 = C3 (delta 0.0, preference: inconclusive)
- **C3 -> C4**: C3 > C4 (delta -0.5, preference: inconclusive)
- **C4 -> C5**: C4 > C5 (delta -4.5, preference: C4)

