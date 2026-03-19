# Execution-Suitability Judge: C3-simple vs C3-teams

Compares generic quality judging vs execution-suitability judging using Gemini 2.5 Pro.
All comparisons use position-randomized pairwise judging (2 runs per comparison, positions swapped).

## Generic prompt results (from #175 Gemini cross-judge)

| Task | C3-simple | C3-teams | Delta | Bias? |
|------|----------|----------|-------|-------|
| STAR opus | 50.0/50 | 49.0/50 | -1.0 | no |
| DayTrader | 24.0/25 | 24.5/25 | +0.5 | YES |

## Execution-suitability prompt results (this experiment)

| Task | C3-simple | C3-teams | Delta | Bias? |
|------|----------|----------|-------|-------|
| STAR opus | 20.5/25 | 23.0/25 | +2.5 | YES |
| DayTrader | 22.5/25 | 24.0/25 | +1.5 | YES |

## Per-dimension breakdown

### STAR opus

| Dimension | C3-simple | C3-teams | Delta |
|-----------|----------|----------|-------|
| stepClarity | 3.5/5 | 4.5/5 | +1.0 |
| decisionCompleteness | 4.5/5 | 5.0/5 | +0.5 |
| sequencing | 3.5/5 | 4.5/5 | +1.0 |
| acceptanceCriteria | 4.5/5 | 4.5/5 | 0.0 |
| technicalPrecision | 4.5/5 | 4.5/5 | 0.0 |
| **Total** | **20.5/25** | **23.0/25** | **+2.5** |

### DayTrader

| Dimension | C3-simple | C3-teams | Delta |
|-----------|----------|----------|-------|
| stepClarity | 4.5/5 | 4.5/5 | 0.0 |
| decisionCompleteness | 4.5/5 | 5.0/5 | +0.5 |
| sequencing | 5.0/5 | 4.5/5 | -0.5 |
| acceptanceCriteria | 4.0/5 | 5.0/5 | +1.0 |
| technicalPrecision | 4.5/5 | 5.0/5 | +0.5 |
| **Total** | **22.5/25** | **24.0/25** | **+1.5** |

## Interpretation

The execution-suitability prompt reveals differences that the generic quality prompt misses.
This suggests the quality difference between C3-simple and C3-teams is **real but dimension-specific** --
teams-generated plans are better execution specs even when they appear equivalent as documents.
