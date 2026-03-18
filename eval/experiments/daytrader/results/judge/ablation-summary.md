# DayTrader Ablation: Pairwise Judge Comparisons

5 pairwise comparisons, each with 2 position-randomized judge runs.
Model: claude-sonnet-4-20250514

## Overview

| # | Comparison | Left Avg | Right Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |
|---|-----------|----------|-----------|-------|-----------|-----------|-------|
| 1 | C0 vs C1 | 20.5/25 | 25.0/25 | +4.5 | C1 | C1 | no |
| 2 | C1 vs C2 | 25.0/25 | 22.0/25 | -3.0 | C1 | C1 | no |
| 3 | C2 vs C3 | 20.0/25 | 25.0/25 | +5.0 | C3 | C3 | no |
| 4 | C3 vs C4 | 24.5/25 | 24.0/25 | -0.5 | C4 | C3 | YES |
| 5 | C4 vs C5 | 24.0/25 | 21.0/25 | -3.0 | C5 | C4 | YES |

## Dimension Breakdown

### C0 vs C1

| Dimension | C0 | C1 | Delta |
|-----------|--------|---------|-------|
| completeness | 4.5 | 5.0 | +0.5 |
| actionability | 4.0 | 5.0 | +1.0 |
| consistency | 4.0 | 5.0 | +1.0 |
| coverageBreadth | 4.0 | 5.0 | +1.0 |
| technicalDepth | 4.0 | 5.0 | +1.0 |
| **TOTAL** | **20.5** | **25.0** | **+4.5** |

Preference: Run 1 = C1, Run 2 = C1

### C1 vs C2

| Dimension | C1 | C2 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 4.5 | -0.5 |
| actionability | 5.0 | 4.0 | -1.0 |
| consistency | 5.0 | 4.5 | -0.5 |
| coverageBreadth | 5.0 | 4.5 | -0.5 |
| technicalDepth | 5.0 | 4.5 | -0.5 |
| **TOTAL** | **25.0** | **22.0** | **-3.0** |

Preference: Run 1 = C1, Run 2 = C1

### C2 vs C3

| Dimension | C2 | C3 | Delta |
|-----------|--------|---------|-------|
| completeness | 4.0 | 5.0 | +1.0 |
| actionability | 3.5 | 5.0 | +1.5 |
| consistency | 4.0 | 5.0 | +1.0 |
| coverageBreadth | 4.5 | 5.0 | +0.5 |
| technicalDepth | 4.0 | 5.0 | +1.0 |
| **TOTAL** | **20.0** | **25.0** | **+5.0** |

Preference: Run 1 = C3, Run 2 = C3

### C3 vs C4

| Dimension | C3 | C4 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 5.0 | 4.5 | -0.5 |
| consistency | 4.5 | 5.0 | +0.5 |
| coverageBreadth | 5.0 | 5.0 | 0.0 |
| technicalDepth | 5.0 | 4.5 | -0.5 |
| **TOTAL** | **24.5** | **24.0** | **-0.5** |

Preference: Run 1 = C4, Run 2 = C3 (position bias detected)

### C4 vs C5

| Dimension | C4 | C5 | Delta |
|-----------|--------|---------|-------|
| completeness | 4.5 | 4.5 | 0.0 |
| actionability | 4.5 | 4.0 | -0.5 |
| consistency | 5.0 | 4.0 | -1.0 |
| coverageBreadth | 5.0 | 4.5 | -0.5 |
| technicalDepth | 5.0 | 4.0 | -1.0 |
| **TOTAL** | **24.0** | **21.0** | **-3.0** |

Preference: Run 1 = C5, Run 2 = C4 (position bias detected)

## Progressive Quality Chain

Traces whether each pipeline stage improves on its predecessor:

- **C0 -> C1**: C1 > C0 (delta +4.5, preference: C1)
- **C1 -> C2**: C1 > C2 (delta -3.0, preference: C1)
- **C2 -> C3**: C3 > C2 (delta +5.0, preference: C3)
- **C3 -> C4**: C3 > C4 (delta -0.5, preference: inconclusive)
- **C4 -> C5**: C4 > C5 (delta -3.0, preference: inconclusive)

