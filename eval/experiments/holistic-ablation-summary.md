# C3-Holistic Ablation Summary

Ablation comparing the C3 per-dimension merge (`holistic: false`, default) against
C3-holistic merge (`holistic: true`, no dimension decomposition) across all 3 tasks.

**Merge model:** claude-sonnet-4-20250514
**Judge model:** claude-sonnet-4-20250514
**Each comparison:** 2 position-randomized runs to detect position bias

## Overview

| Task | Comparison | Left Avg | Right Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |
|------|-----------|----------|-----------|-------|-----------|-----------|-------|
| DayTrader | C3 vs C3-holistic | 23.5/25 | 22.5/25 | -1.0 | C3 | C3-holistic | YES |
| DayTrader | C0 vs C3-holistic | 21.5/25 | 25.0/25 | +3.5 | C3-holistic | C3-holistic | no |
| STAR | C3 vs C3-holistic | 48.0/50 | 50.0/50 | +2.0 | C3 | C3-holistic | YES |
| STAR | C0 vs C3-holistic | 40.5/50 | 49.5/50 | +9.0 | C3-holistic | C3-holistic | no |
| DeepFRI | C3 vs C3-holistic | 24.0/25 | 24.5/25 | +0.5 | C3-holistic | C3-holistic | no |
| DeepFRI | C0 vs C3-holistic | 19.5/25 | 24.5/25 | +5.0 | C3-holistic | C3-holistic | no |

## Key Findings

### 1. C3 vs C3-holistic (per-dimension vs holistic merge)

The holistic merge (no dimension decomposition) produces plans of **comparable quality** to the per-dimension C3 merge:

- **DayTrader:** Position bias detected (inconclusive). Scores nearly tied (23.5 vs 22.5). Each run preferred whichever plan was in Position A.
- **STAR:** Position bias detected (inconclusive). Scores favor C3-holistic (48.0 vs 50.0) but each run preferred Position A.
- **DeepFRI:** C3-holistic preferred in both runs (no bias). Scores nearly tied (24.0 vs 24.5). Judge valued C3-holistic's "critical premises audit" and systematic organization.

**Verdict:** The holistic merge matches or slightly exceeds the per-dimension merge. The dimension decomposition in the merge prompt does not provide measurable benefit over a simpler holistic "combine these plans" instruction. Position bias dominates the signal in 2/3 tasks, suggesting the quality difference is negligible.

### 2. C0 vs C3-holistic (single-shot vs holistic merge)

The holistic merge **consistently outperforms** the single-shot baseline across all 3 tasks, with no position bias:

- **DayTrader:** C3-holistic wins both runs. Score delta +3.5/25. Judge highlights richer risk analysis, security architecture, trade-off analysis.
- **STAR:** C3-holistic wins both runs. Score delta +9.0/50. Judge highlights identification of critical compatibility issues (STARsolo vs bulk RNA-seq), comprehensive security and operational strategies.
- **DeepFRI:** C3-holistic wins both runs. Score delta +5.0/25. Judge highlights critical premises audit, security for clinical data, multi-method interpretability.

**Verdict:** Even without dimension decomposition, merging multi-variant plans substantially improves over single-shot generation. The value comes from having diverse plan variants to draw from, not from the merge prompt's structure.

## Dimension Breakdown

### DayTrader: C3 vs C3-holistic

| Dimension | C3 | C3-holistic | Delta |
|-----------|-----|-------------|-------|
| completeness | 5.0 | 4.5 | -0.5 |
| actionability | 4.5 | 4.5 | 0.0 |
| consistency | 4.5 | 4.5 | 0.0 |
| coverageBreadth | 5.0 | 4.5 | -0.5 |
| technicalDepth | 4.5 | 4.5 | 0.0 |
| **TOTAL** | **23.5** | **22.5** | **-1.0** |

### DayTrader: C0 vs C3-holistic

| Dimension | C0 | C3-holistic | Delta |
|-----------|-----|-------------|-------|
| completeness | 4.5 | 5.0 | +0.5 |
| actionability | 4.5 | 5.0 | +0.5 |
| consistency | 4.5 | 5.0 | +0.5 |
| coverageBreadth | 4.0 | 5.0 | +1.0 |
| technicalDepth | 4.0 | 5.0 | +1.0 |
| **TOTAL** | **21.5** | **25.0** | **+3.5** |

### STAR: C3 vs C3-holistic

| Dimension | C3 | C3-holistic | Delta |
|-----------|-----|-------------|-------|
| completeness | 4.5 | 5.0 | +0.5 |
| actionability | 4.5 | 5.0 | +0.5 |
| consistency | 5.0 | 5.0 | 0.0 |
| coverageBreadth | 5.0 | 5.0 | 0.0 |
| technicalDepth | 4.5 | 5.0 | +0.5 |
| scientificRigor | 5.0 | 5.0 | 0.0 |
| scalabilityDesign | 5.0 | 5.0 | 0.0 |
| costAwareness | 5.0 | 5.0 | 0.0 |
| reproducibility | 5.0 | 5.0 | 0.0 |
| riskMitigation | 4.5 | 5.0 | +0.5 |
| **TOTAL** | **48.0** | **50.0** | **+2.0** |

### STAR: C0 vs C3-holistic

| Dimension | C0 | C3-holistic | Delta |
|-----------|-----|-------------|-------|
| completeness | 4.0 | 5.0 | +1.0 |
| actionability | 4.0 | 5.0 | +1.0 |
| consistency | 4.0 | 5.0 | +1.0 |
| coverageBreadth | 4.0 | 5.0 | +1.0 |
| technicalDepth | 4.0 | 5.0 | +1.0 |
| scientificRigor | 4.0 | 5.0 | +1.0 |
| scalabilityDesign | 4.0 | 5.0 | +1.0 |
| costAwareness | 4.5 | 4.5 | 0.0 |
| reproducibility | 4.0 | 5.0 | +1.0 |
| riskMitigation | 4.0 | 5.0 | +1.0 |
| **TOTAL** | **40.5** | **49.5** | **+9.0** |

### DeepFRI: C3 vs C3-holistic

| Dimension | C3 | C3-holistic | Delta |
|-----------|-----|-------------|-------|
| completeness | 5.0 | 4.5 | -0.5 |
| actionability | 5.0 | 5.0 | 0.0 |
| consistency | 4.5 | 5.0 | +0.5 |
| coverageBreadth | 4.5 | 5.0 | +0.5 |
| technicalDepth | 5.0 | 5.0 | 0.0 |
| **TOTAL** | **24.0** | **24.5** | **+0.5** |

### DeepFRI: C0 vs C3-holistic

| Dimension | C0 | C3-holistic | Delta |
|-----------|-----|-------------|-------|
| completeness | 4.0 | 5.0 | +1.0 |
| actionability | 4.5 | 4.5 | 0.0 |
| consistency | 4.0 | 5.0 | +1.0 |
| coverageBreadth | 3.0 | 5.0 | +2.0 |
| technicalDepth | 4.0 | 5.0 | +1.0 |
| **TOTAL** | **19.5** | **24.5** | **+5.0** |

## Implications for the Pipeline

1. **Dimension decomposition in merge prompts is not a significant driver of quality.** The holistic merge (simple "combine these plans" instruction) achieves comparable or slightly better results than the structured 3-phase per-dimension merge.

2. **The value of multi-variant generation is confirmed.** Even with the simplest possible merge prompt, C3-holistic consistently outperforms C0 (single-shot). The diversity of plan variants is what matters, not how the merge prompt structures the combination.

3. **Position bias remains a concern** in 2/3 C3 vs C3-holistic comparisons. When plans are very close in quality, the judge defaults to preferring whichever plan is presented first (Position A). This is consistent with known LLM position bias in pairwise evaluations.

4. **Practical recommendation:** The holistic merge mode (`holistic: true`) is a viable default. It uses fewer tokens in the merge prompt and produces equivalent results. The per-dimension merge may still be useful when the user wants the merge rationale to explicitly discuss each dimension, but it does not improve final plan quality.
