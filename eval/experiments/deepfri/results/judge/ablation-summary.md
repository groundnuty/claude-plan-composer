# DeepFRI Ablation: Pairwise Judge Comparisons

Pairwise comparisons across pipeline stages, each with 2 position-randomized judge runs.
C4 vs C5 is repeated 3 times (6 judge calls) for statistical robustness.
Model: claude-sonnet-4-20250514

## Overview

| # | Comparison | Left Avg | Right Avg | Delta | Pref Run1 | Pref Run2 | Bias? |
|---|-----------|----------|-----------|-------|-----------|-----------|-------|
| 1 | c0-vs-c5 | 22.5/25 | 23.5/25 | +1.0 | C0 | C5 | YES |
| 2 | c1-vs-c3 | 23.5/25 | 24.5/25 | +1.0 | C3 | C3 | no |
| 3 | c2-vs-c3 | 22.5/25 | 24.5/25 | +2.0 | C3 | C3 | no |
| 4 | c3-vs-c4 | 24.0/25 | 22.5/25 | -1.5 | C3 | C3 | no |
| 5 | c4-vs-c5-rep1 | 23.5/25 | 21.0/25 | -2.5 | C4 | C4 | no |
| 6 | c4-vs-c5-rep2 | 23.5/25 | 25.0/25 | +1.5 | C5 | C4 | YES |
| 7 | c4-vs-c5-rep3 | 23.0/25 | 25.0/25 | +2.0 | C5 | C5 | no |

## Dimension Breakdown

### c0-vs-c5

| Dimension | C0 | C5 | Delta |
|-----------|--------|---------|-------|
| completeness | 4.5 | 5.0 | +0.5 |
| actionability | 5.0 | 4.0 | -1.0 |
| consistency | 4.5 | 4.5 | 0.0 |
| coverageBreadth | 4.0 | 5.0 | +1.0 |
| technicalDepth | 4.5 | 5.0 | +0.5 |
| **TOTAL** | **22.5** | **23.5** | **+1.0** |

Preference: Run 1 = C0, Run 2 = C5 (position bias detected)

### c1-vs-c3

| Dimension | C1 | C3 | Delta |
|-----------|--------|---------|-------|
| completeness | 4.5 | 5.0 | +0.5 |
| actionability | 5.0 | 5.0 | 0.0 |
| consistency | 5.0 | 4.5 | -0.5 |
| coverageBreadth | 4.0 | 5.0 | +1.0 |
| technicalDepth | 5.0 | 5.0 | 0.0 |
| **TOTAL** | **23.5** | **24.5** | **+1.0** |

Preference: Run 1 = C3, Run 2 = C3

### c2-vs-c3

| Dimension | C2 | C3 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 4.0 | 5.0 | +1.0 |
| consistency | 4.0 | 4.5 | +0.5 |
| coverageBreadth | 5.0 | 5.0 | 0.0 |
| technicalDepth | 4.5 | 5.0 | +0.5 |
| **TOTAL** | **22.5** | **24.5** | **+2.0** |

Preference: Run 1 = C3, Run 2 = C3

### c3-vs-c4

| Dimension | C3 | C4 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 4.5 | 5.0 | +0.5 |
| consistency | 4.5 | 4.0 | -0.5 |
| coverageBreadth | 5.0 | 4.0 | -1.0 |
| technicalDepth | 5.0 | 4.5 | -0.5 |
| **TOTAL** | **24.0** | **22.5** | **-1.5** |

Preference: Run 1 = C3, Run 2 = C3

### c4-vs-c5-rep1

| Dimension | C4 | C5 | Delta |
|-----------|--------|---------|-------|
| completeness | 4.5 | 4.5 | 0.0 |
| actionability | 5.0 | 4.0 | -1.0 |
| consistency | 5.0 | 3.5 | -1.5 |
| coverageBreadth | 4.5 | 4.5 | 0.0 |
| technicalDepth | 4.5 | 4.5 | 0.0 |
| **TOTAL** | **23.5** | **21.0** | **-2.5** |

Preference: Run 1 = C4, Run 2 = C4

### c4-vs-c5-rep2

| Dimension | C4 | C5 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 5.0 | 5.0 | 0.0 |
| consistency | 4.0 | 5.0 | +1.0 |
| coverageBreadth | 4.5 | 5.0 | +0.5 |
| technicalDepth | 5.0 | 5.0 | 0.0 |
| **TOTAL** | **23.5** | **25.0** | **+1.5** |

Preference: Run 1 = C5, Run 2 = C4 (position bias detected)

### c4-vs-c5-rep3

| Dimension | C4 | C5 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 5.0 | 5.0 | 0.0 |
| consistency | 4.5 | 5.0 | +0.5 |
| coverageBreadth | 4.0 | 5.0 | +1.0 |
| technicalDepth | 4.5 | 5.0 | +0.5 |
| **TOTAL** | **23.0** | **25.0** | **+2.0** |

Preference: Run 1 = C5, Run 2 = C5

## C4 vs C5: Aggregate across 3 repetitions

- C4 average total: 23.3/25
- C5 average total: 23.7/25
- Delta: +0.3
- Preference tally (6 runs): C4=3, C5=3, tie=0
- Position bias detected in 1/3 repetitions

## Progressive Quality Chain

Traces whether each pipeline stage improves on its predecessor:

- **C0 -> C5**: C5 > C0 (delta +1.0, preference: inconclusive)
- **C1 -> C3**: C3 > C1 (delta +1.0, preference: C3)
- **C2 -> C3**: C3 > C2 (delta +2.0, preference: C3)
- **C3 -> C4**: C3 > C4 (delta -1.5, preference: C3)
- **C4 -> C5**: C4 > C5 (delta -2.5, preference: C4)

