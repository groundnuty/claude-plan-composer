# DeepFRI Opus v3: Pairwise Judge Comparisons

Position-randomized pairwise comparison (2 runs per pair).
Generation model: Claude Opus 4
Judge model: Claude Sonnet 4
5 dimensions scored 1-5 (max total: 25).

## Overview

| # | Comparison | Left Avg | Right Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |
|---|-----------|----------|-----------|-------|-----------|-----------|-------|
| 1 | C0-v3 vs C3-v3 | 19.5/25 | 25.0/25 | +5.5 | C3-v3 | C3-v3 | no |
| 2 | C3-v2 vs C3-v3 | 24.5/25 | 22.0/25 | -2.5 | C3-v2 | C3-v2 | no |

## Dimension Breakdown

### C0-v3 vs C3-v3

| Dimension | C0-v3 | C3-v3 | Delta |
|-----------|--------|---------|-------|
| completeness | 4.0 | 5.0 | +1.0 |
| actionability | 4.0 | 5.0 | +1.0 |
| consistency | 4.0 | 5.0 | +1.0 |
| coverageBreadth | 3.5 | 5.0 | +1.5 |
| technicalDepth | 4.0 | 5.0 | +1.0 |
| **TOTAL** | **19.5** | **25.0** | **+5.5** |

Preference: Run 1 = C3-v3, Run 2 = C3-v3

### C3-v2 vs C3-v3

| Dimension | C3-v2 | C3-v3 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 4.5 | -0.5 |
| actionability | 5.0 | 4.5 | -0.5 |
| consistency | 5.0 | 4.0 | -1.0 |
| coverageBreadth | 4.5 | 4.5 | 0.0 |
| technicalDepth | 5.0 | 4.5 | -0.5 |
| **TOTAL** | **24.5** | **22.0** | **-2.5** |

Preference: Run 1 = C3-v2, Run 2 = C3-v2

