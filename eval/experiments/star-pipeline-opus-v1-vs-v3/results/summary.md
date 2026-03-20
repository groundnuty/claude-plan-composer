# STAR Pipeline: v1 vs v3 Plan Comparison

## Experimental Setup

**v1** (default lenses, basic config):
- Lenses: security, maintainability, performance, critical-review
- System prompt: none
- Refinement: none
- Source: eval/experiments/star-pipeline-opus-no-papers/ (#194)

**v3** (task-specific lenses, improved config):
- Lenses: portability, reliability, performance, critical-review
- System prompt: yes (with context protection)
- Refinement: not available (pre-#229)
- Source: eval/experiments/star-pipeline-opus-v2-no-papers/ (#226)

Generation model: claude-opus-4-20250514
Judge model: claude-sonnet-4-20250514
10 dimensions scored on 1-5 scale (max total: 50).

## Pairwise Judge Comparisons

| # | Comparison | v1 Avg | v3 Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |
|---|-----------|--------|--------|-------|-----------|-----------|-------|
| 1 | C0-v1 vs C0-v3 | 46.5/50 | 45.0/50 | -1.5 | C0-v1 | C0-v3 | YES |
| 2 | C3-simple-v1 vs C3-simple-v3 | 45.5/50 | 44.5/50 | -1.0 | C3-simple-v1 | C3-simple-v3 | YES |
| 3 | C3-teams-v1 vs C3-teams-v3 | 49.5/50 | 44.0/50 | -5.5 | C3-teams-v1 | C3-teams-v1 | no |

## Dimension Breakdown

### C0-v1 vs C0-v3

| Dimension | C0-v1 | C0-v3 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 4.5 | -0.5 |
| actionability | 5.0 | 4.5 | -0.5 |
| consistency | 4.5 | 4.5 | 0.0 |
| coverageBreadth | 5.0 | 4.5 | -0.5 |
| technicalDepth | 4.5 | 4.5 | 0.0 |
| scientificRigor | 4.5 | 4.5 | 0.0 |
| scalabilityDesign | 4.5 | 4.5 | 0.0 |
| costAwareness | 4.5 | 4.5 | 0.0 |
| reproducibility | 4.5 | 4.5 | 0.0 |
| riskMitigation | 4.5 | 4.5 | 0.0 |
| **TOTAL** | **46.5** | **45.0** | **-1.5** |

Preference: Run 1 = C0-v1, Run 2 = C0-v3 (position bias detected)

### C3-simple-v1 vs C3-simple-v3

| Dimension | C3-simple-v1 | C3-simple-v3 | Delta |
|-----------|--------|---------|-------|
| completeness | 4.5 | 4.5 | 0.0 |
| actionability | 4.5 | 4.5 | 0.0 |
| consistency | 4.0 | 4.5 | +0.5 |
| coverageBreadth | 4.5 | 4.5 | 0.0 |
| technicalDepth | 4.5 | 4.5 | 0.0 |
| scientificRigor | 5.0 | 4.0 | -1.0 |
| scalabilityDesign | 4.5 | 4.5 | 0.0 |
| costAwareness | 5.0 | 4.5 | -0.5 |
| reproducibility | 4.5 | 4.5 | 0.0 |
| riskMitigation | 4.5 | 4.5 | 0.0 |
| **TOTAL** | **45.5** | **44.5** | **-1.0** |

Preference: Run 1 = C3-simple-v1, Run 2 = C3-simple-v3 (position bias detected)

### C3-teams-v1 vs C3-teams-v3

| Dimension | C3-teams-v1 | C3-teams-v3 | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 5.0 | 4.5 | -0.5 |
| consistency | 5.0 | 4.0 | -1.0 |
| coverageBreadth | 5.0 | 5.0 | 0.0 |
| technicalDepth | 5.0 | 4.5 | -0.5 |
| scientificRigor | 5.0 | 4.0 | -1.0 |
| scalabilityDesign | 5.0 | 4.5 | -0.5 |
| costAwareness | 5.0 | 4.0 | -1.0 |
| reproducibility | 5.0 | 4.0 | -1.0 |
| riskMitigation | 4.5 | 4.5 | 0.0 |
| **TOTAL** | **49.5** | **44.0** | **-5.5** |

Preference: Run 1 = C3-teams-v1, Run 2 = C3-teams-v1

## Interpretation

- **C0-v1 > C0-v3** (-1.5): Original config produces better baseline plans.
- **C3-simple-v1 ~ C3-simple-v3**: Simple merge quality is comparable across configs.
- **C3-teams-v1 > C3-teams-v3** (-5.5): Default lenses produce better teams merge.

