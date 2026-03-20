# DeepFRI Opus v2: Pairwise Judge Comparisons

Pairwise comparison with 2 position-randomized judge runs.
Generation model: claude-opus-4-20250514
Judge model: claude-sonnet-4-20250514
5 dimensions scored on 1-5 scale (max total: 25).

## Overview

| # | Comparison | Left Avg | Right Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |
|---|-----------|----------|-----------|-------|-----------|-----------|-------|
| 1 | C0-v2 vs C3-v2 | 23.0/25 | 24.0/25 | +1.0 | C3-v2 | C3-v2 | no |
| 2 | C3-simple-v2 vs C3-teams-v2 | 23.5/25 | 23.5/25 | 0.0 | C3-simple-v2 | C3-teams-v2 | YES |
| 3 | C3-v1 vs C3-v2 | 23.0/25 | 24.0/25 | +1.0 | C3-v2 | C3-v2 | no |

## Dimension Breakdown

### C0-v2 vs C3-v2

| Dimension | C0-v2 | C3-v2 | Delta |
|-----------|--------|---------|-------|
| completeness | 4.5 | 5.0 | +0.5 |
| actionability | 5.0 | 4.5 | -0.5 |
| consistency | 5.0 | 4.5 | -0.5 |
| coverageBreadth | 4.0 | 5.0 | +1.0 |
| technicalDepth | 4.5 | 5.0 | +0.5 |
| **TOTAL** | **23.0** | **24.0** | **+1.0** |

Preference: Run 1 = C3-v2, Run 2 = C3-v2

### C3-simple-v2 vs C3-teams-v2

| Dimension | C3-simple-v2 | C3-teams-v2 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 4.5 | 5.0 | +0.5 |
| consistency | 4.5 | 5.0 | +0.5 |
| coverageBreadth | 4.5 | 4.0 | -0.5 |
| technicalDepth | 5.0 | 4.5 | -0.5 |
| **TOTAL** | **23.5** | **23.5** | **0.0** |

Preference: Run 1 = C3-simple-v2, Run 2 = C3-teams-v2 (position bias detected)

### C3-v1 vs C3-v2

| Dimension | C3-v1 | C3-v2 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 4.5 | 5.0 | +0.5 |
| consistency | 4.5 | 4.5 | 0.0 |
| coverageBreadth | 4.5 | 4.5 | 0.0 |
| technicalDepth | 4.5 | 5.0 | +0.5 |
| **TOTAL** | **23.0** | **24.0** | **+1.0** |

Preference: Run 1 = C3-v2, Run 2 = C3-v2

