# STAR Pipeline Opus v2 No-Papers: Assessment

Lenses: portability, reliability, performance, critical-review.
Config: system prompt with context protection, 200 max turns, weighted dimensions, no papers in work_dir.

Generation model: claude-opus-4-20250514
Judge model: claude-sonnet-4-20250514
10 dimensions scored on 1-5 scale (max total: 50).

## Pairwise Judge Comparisons

| # | Comparison | Left Avg | Right Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |
|---|-----------|----------|-----------|-------|-----------|-----------|-------|
| 1 | C0-v2-np vs C3-v2-np | 42.5/50 | 50.0/50 | +7.5 | C3-v2-np | C3-v2-np | no |
| 2 | C3-simple-v2-np vs C3-teams-v2-np | 48.5/50 | 49.5/50 | +1.0 | C3-simple-v2-np | C3-teams-v2-np | YES |
| 3 | C3-v2 vs C3-v2-np | 48.5/50 | 48.0/50 | -0.5 | C3-v2 | C3-v2 | no |
| 4 | C3-v1-np vs C3-v2-np | 49.5/50 | 41.0/50 | -8.5 | C3-v1-np | C3-v1-np | no |

## Dimension Breakdown

### C0-v2-np vs C3-v2-np

| Dimension | C0-v2-np | C3-v2-np | Delta |
|-----------|--------|---------|-------|
| completeness | 4.5 | 5.0 | +0.5 |
| actionability | 4.5 | 5.0 | +0.5 |
| consistency | 4.5 | 5.0 | +0.5 |
| coverageBreadth | 4.5 | 5.0 | +0.5 |
| technicalDepth | 4.0 | 5.0 | +1.0 |
| scientificRigor | 4.0 | 5.0 | +1.0 |
| scalabilityDesign | 4.0 | 5.0 | +1.0 |
| costAwareness | 4.5 | 5.0 | +0.5 |
| reproducibility | 4.5 | 5.0 | +0.5 |
| riskMitigation | 3.5 | 5.0 | +1.5 |
| **TOTAL** | **42.5** | **50.0** | **+7.5** |

Preference: Run 1 = C3-v2-np, Run 2 = C3-v2-np

### C3-simple-v2-np vs C3-teams-v2-np

| Dimension | C3-simple-v2-np | C3-teams-v2-np | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 5.0 | 5.0 | 0.0 |
| consistency | 4.5 | 5.0 | +0.5 |
| coverageBreadth | 5.0 | 5.0 | 0.0 |
| technicalDepth | 5.0 | 5.0 | 0.0 |
| scientificRigor | 5.0 | 5.0 | 0.0 |
| scalabilityDesign | 5.0 | 5.0 | 0.0 |
| costAwareness | 4.5 | 4.5 | 0.0 |
| reproducibility | 5.0 | 5.0 | 0.0 |
| riskMitigation | 4.5 | 5.0 | +0.5 |
| **TOTAL** | **48.5** | **49.5** | **+1.0** |

Preference: Run 1 = C3-simple-v2-np, Run 2 = C3-teams-v2-np (position bias detected)

### C3-v2 vs C3-v2-np

| Dimension | C3-v2 | C3-v2-np | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 5.0 | 5.0 | 0.0 |
| consistency | 4.5 | 4.5 | 0.0 |
| coverageBreadth | 5.0 | 5.0 | 0.0 |
| technicalDepth | 5.0 | 5.0 | 0.0 |
| scientificRigor | 5.0 | 4.5 | -0.5 |
| scalabilityDesign | 4.0 | 4.5 | +0.5 |
| costAwareness | 5.0 | 5.0 | 0.0 |
| reproducibility | 5.0 | 5.0 | 0.0 |
| riskMitigation | 5.0 | 4.5 | -0.5 |
| **TOTAL** | **48.5** | **48.0** | **-0.5** |

Preference: Run 1 = C3-v2, Run 2 = C3-v2

### C3-v1-np vs C3-v2-np

| Dimension | C3-v1-np | C3-v2-np | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 4.5 | -0.5 |
| actionability | 5.0 | 4.0 | -1.0 |
| consistency | 5.0 | 4.0 | -1.0 |
| coverageBreadth | 4.5 | 4.5 | 0.0 |
| technicalDepth | 5.0 | 4.0 | -1.0 |
| scientificRigor | 5.0 | 4.0 | -1.0 |
| scalabilityDesign | 5.0 | 4.0 | -1.0 |
| costAwareness | 5.0 | 4.0 | -1.0 |
| reproducibility | 5.0 | 4.0 | -1.0 |
| riskMitigation | 5.0 | 4.0 | -1.0 |
| **TOTAL** | **49.5** | **41.0** | **-8.5** |

Preference: Run 1 = C3-v1-np, Run 2 = C3-v1-np

## G-Score Per-Dimension Scoring

| Plan | Coherence | Consistency | Relevance | Specificity | Total |
|------|-----------|-------------|-----------|-------------|-------|
| C0-v2-np | 5/5 | 5/5 | 5/5 | 5/5 | 20/20 |
| C3-v2-np | 5/5 | 5/5 | 5/5 | 5/5 | 20/20 |

## Interpretation

- **C3-v2-np > C0-v2-np** (+7.5): Multi-lens generation improves over baseline without papers.
- **C3-simple-v2-np ~ C3-teams-v2-np**: Both merge strategies produce comparable quality.
- **C3-v2 ~ C3-v2-np**: Papers do not significantly affect plan quality.
- **C3-v1-np > C3-v2-np** (-8.5): Original ISO lenses outperform task-specific lenses without papers.

