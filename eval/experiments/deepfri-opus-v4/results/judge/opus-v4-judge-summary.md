# DeepFRI Opus v4: Pairwise Judge Comparisons

Position-randomized pairwise comparison (2 runs per pair).
Generation model: Claude Opus 4 (1M context)
Judge model: Claude Sonnet 4
5 dimensions scored 1-5 (max total: 25).

## Overview

| # | Comparison | Left Avg | Right Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |
|---|-----------|----------|-----------|-------|-----------|-----------|-------|
| 1 | C0-v4 vs C3-v4 | 20.5/25 | 25.0/25 | +4.5 | C3-v4 | C3-v4 | no |
| 2 | C3-simple-v4 vs C3-teams-v4 | 25.0/25 | 24.5/25 | -0.5 | C3-simple-v4 | tie | YES |
| 3 | C3-v3 vs C3-v4 | 24.0/25 | 22.0/25 | -2.0 | C3-v3 | C3-v3 | no |

## Dimension Breakdown

### C0-v4 vs C3-v4

| Dimension | C0-v4 | C3-v4 | Delta |
|-----------|--------|---------|-------|
| completeness | 4.5 | 5.0 | +0.5 |
| actionability | 4.0 | 5.0 | +1.0 |
| consistency | 4.0 | 5.0 | +1.0 |
| coverageBreadth | 4.0 | 5.0 | +1.0 |
| technicalDepth | 4.0 | 5.0 | +1.0 |
| **TOTAL** | **20.5** | **25.0** | **+4.5** |

Preference: Run 1 = C3-v4, Run 2 = C3-v4

### C3-simple-v4 vs C3-teams-v4

| Dimension | C3-simple-v4 | C3-teams-v4 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 5.0 | 5.0 | 0.0 |
| consistency | 5.0 | 5.0 | 0.0 |
| coverageBreadth | 5.0 | 5.0 | 0.0 |
| technicalDepth | 5.0 | 4.5 | -0.5 |
| **TOTAL** | **25.0** | **24.5** | **-0.5** |

Preference: Run 1 = C3-simple-v4, Run 2 = tie (position bias detected)

### C3-v3 vs C3-v4

| Dimension | C3-v3 | C3-v4 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 5.0 | 4.0 | -1.0 |
| consistency | 5.0 | 4.0 | -1.0 |
| coverageBreadth | 4.0 | 4.5 | +0.5 |
| technicalDepth | 5.0 | 4.5 | -0.5 |
| **TOTAL** | **24.0** | **22.0** | **-2.0** |

Preference: Run 1 = C3-v3, Run 2 = C3-v3

