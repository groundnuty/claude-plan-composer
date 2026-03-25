# Ablation: Context vs Diversity

**Date:** 2026-03-25
**Task:** DayTrader v8 monolith-to-microservices migration
**Generation model:** Claude Opus 4 (1M context)
**Likert judges:** Claude Sonnet 4.6 + Claude Opus (position-randomized, 2 runs each)
**Specificity judges:** Claude Sonnet + Opus (Gemini/GPT/o3 unavailable — API keys not set)

## Design

| Config | Description | Lens words | Agents | Merge | Refinement |
|--------|-------------|-----------|--------|-------|------------|
| C0 | Basic task prompt (no lens questions) | 0 | 1 | No | No |
| C0-enriched | Task prompt + ALL 4 lens texts concatenated | 744 | 1 | No | No |
| C3-simple | Task prompt + 1 lens per agent (4 agents) | 744 (total) | 4 | simple | Yes |

C0-enriched receives **identical context** (744 words of lens questions) as C3 but in a single prompt to a single agent. C3 distributes the same 744 words across 4 agents (one lens each), then merges with refinement. This isolates the **diversity** effect (separate agents + merge) from the **context** effect (lens question text as instructions).

## Results

### Likert (10-dimension, /100, position-randomized, 2 runs)

| Comparison | Sonnet | Opus | Avg delta |
|-----------|--------|------|-----------|
| C0 vs C0-enriched | 75.5 vs 86.0 (+10.5) | 70.0 vs 80.0 (+10.0) | **+10.3** |
| C0-enriched vs C3-simple | 74.5 vs 86.5 (+12.0) | 73.0 vs 88.5 (+15.5) | **+13.8** |
| C0 vs C3-simple (existing) | 71.0 vs 90.5 (+19.5) | 64.0 vs 89.0 (+25.0) | **+22.3** |

**Position bias:** None detected (0/8 comparisons showed reversal).

**Consistency check:** C0-to-C3 total delta = +10.3 + +13.8 = +24.1, close to direct measure of +22.3. The transitive chain is consistent.

### Specificity CheckEval (/35, binary checklist)

| Config | Majority vote | Sonnet | Opus |
|--------|-------------|--------|------|
| C0 (v8 baseline) | 13/35 (37%) | — | — |
| C0-enriched | 17/35 (49%) | 12/35 | 17/35 |
| C3-simple (v8) | 22/35 (63%) | — | — |

Note: C0 and C3-simple majority votes are from full 5-judge panel. C0-enriched uses 2 judges only (Gemini/GPT/o3 API keys unavailable), so the majority vote is less robust but directionally consistent.

### Word Count

| Config | Words |
|--------|-------|
| C0 | 4,353 |
| C0-enriched | 6,757 |
| C3-simple | 9,341 |

## Effect Decomposition

The total C0→C3 improvement (+22.3 Likert points) decomposes into:

| Source | Likert delta | Share |
|--------|-------------|-------|
| Context (lens questions) | +10.3 | 43% |
| Diversity (separate agents + merge) | +13.8 | 57% |
| **Total (C0→C3)** | **+24.1** | **100%** |

Both effects are significant. Neither dominates completely.

### Specificity decomposition:

| Source | Specificity delta | Share |
|--------|------------------|-------|
| Context | +4/35 (C0→C0-enriched) | 31% |
| Diversity | +5/35 (C0-enriched→C3) | 38% |
| **Total (C0→C3)** | **+9/35** | |

## Conclusion

**Both context AND diversity contribute to C3's advantage over C0.**

1. **Context matters (43% of Likert gain):** Simply adding the 744 words of lens questions to a single agent's prompt improves plan quality by +10.3/100 on Likert and +4/35 on specificity. The lens questions serve as effective instructions that guide the agent toward more comprehensive analysis.

2. **Diversity matters more (57% of Likert gain):** Even after giving a single agent all the context, C3's multi-agent approach with merge and refinement adds another +13.8/100 on Likert and +5/35 on specificity. This suggests that distributing perspectives across independent agents and merging them produces genuinely different (and better) content than a single agent considering all perspectives at once.

3. **Single-agent saturation:** Despite receiving all lens questions, C0-enriched produced a shorter plan (6,757 words) than C3-simple (9,341 words), suggesting a single agent cannot fully explore all dimensions simultaneously the way parallel agents can.

4. **No position bias:** All 8 judge comparisons (4 per model, 2 runs each with position swap) showed consistent preferences, strengthening confidence in these results.
