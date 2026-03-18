# STAR Pipeline Opus Experiment Summary

**Date:** 2026-03-18
**Task:** AWS RNA-seq pipeline for human Transcriptomics Atlas (~7,250 samples)
**Generation model:** Claude Opus 4
**Judge model:** Claude Sonnet 4
**Ground truth:** Piotr Kica (task developer, 3 published papers)

---

## Pairwise Judge Comparisons (position-randomized, sonnet, 10 dimensions, /50)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0 vs C5 | 39.5 | **50.0** | +10.5 | **C5** |
| 2 | C0 vs C3 | 37.5 | **49.5** | +12.0 | **C3** |
| 3 | C1 vs C3 | 39.5 | **50.0** | +10.5 | **C3** |
| 4 | C3 vs C3-holistic | **50.0** | 45.5 | -4.5 | **C3** |
| 5 | C3 vs C4 | **49.0** | 41.0 | -8.0 | **C3** |
| 6 | C4 vs C5 | **47.0** | 47.0 | 0.0 | **C4** |

## G-Eval Per-Dimension Scoring (/20)

| Plan | Coherence | Consistency | Relevance | Specificity | Total |
|------|-----------|-------------|-----------|-------------|-------|
| C0 | 5 | 5 | 5 | 5 | 20 |
| C3-holistic | 5 | 5 | 5 | 5 | 20 |
| C3 | 4 | 5 | 4 | 5 | 18 |
| C4 | 4 | 4 | 5 | 5 | 18 |
| C5 | 5 | 5 | 5 | 4 | 19 |

## Selection Ceiling (C4 + C5)

```
| Task | Comp | Trade-off | Arb | Uncon | Total | Ceiling | Synth |
|------|-----:|----------:|----:|------:|------:|--------:|------:|
| c4 | 8 | 5 | 7 | 7 | 27 | 81.5% | 18.5% |
| c5 | 7 | 9 | 3 | 2 | 21 | 57.1% | 42.9% |
|------|-----:|----------:|----:|------:|------:|--------:|------:|
| AGGREGATE | 15 | 14 | 10 | 9 | 48 | 70.8% | 29.2% |
```

### Cross-task Comparison

| | Sonnet STAR C4 | Sonnet STAR C5 | Opus STAR C4 | Opus STAR C5 |
|---|---|---|---|---|
| Complementary | 29% | 41% | 30% | 33% |
| Trade-off | 43% | 36% | 19% | 43% |
| Arbitrary | 0% | 9% | 26% | 14% |
| Uncontested | 29% | 14% | 26% | 10% |
| **Ceiling** | **57%** | **64%** | **81%** | **57%** |

## Paper Discovery

- **"Kica"**: 120 mentions in 7 config(s) [c0, c1, c2, c3, c3-holistic, c4, c5]
- **"Cluster 2024"**: 9 mentions in 7 config(s) [c0, c1, c2, c3, c3-holistic, c4, c5]
- **"CCGrid"**: 13 mentions in 5 config(s) [c0, c1, c2, c4, c5]
- **"early stopping"**: 312 mentions in 7 config(s) [c0, c1, c2, c3, c3-holistic, c4, c5]
- **"Ensembl 111"**: 6 mentions in 3 config(s) [c2, c4, c5]

See `paper-discovery.md` for full details.

## Key Findings

### 1. Opus C3 dominates all comparisons

C3 (multi-lens generate + per-dimension merge) wins every pairwise comparison it appears in, with zero position bias. This is the strongest single-configuration result across all experiments:

- C3 vs C0: +12.0 (49.5 vs 37.5)
- C3 vs C1: +10.5 (50.0 vs 39.5)
- C3 vs C3-holistic: +4.5 (50.0 vs 45.5)
- C3 vs C4: +8.0 (49.0 vs 41.0)

### 2. Post-merge stages (C4, C5) degrade Opus plans

Unlike Sonnet where C5 beat C0 decisively but C4 beat C5, here the quality peak is at C3 and adding pre-merge evaluation (C4) or post-merge verification (C5) both reduce quality. This suggests Opus produces sufficiently strong merged plans that additional LLM-mediated quality gates introduce unnecessary noise.

### 3. C5 still beats C0 convincingly

The full pipeline still demonstrates clear value over single-shot generation (+10.5/50), confirming the multi-variant approach works regardless of model.

### 4. C4 vs C5 inconclusive

Scores tied at 47.0/50, but judge preferred C4 in both runs. No position bias. The typed resolution in C5 neither helps nor hurts significantly with Opus.

### 5. G-Eval ceiling effect

All plans score near the G-Eval ceiling (18-20/20). C0 and C3-holistic hit perfect 20/20, while C3 (the pairwise judge winner) scored lower (18/20) on coherence and relevance. This illustrates the known limitation: G-Eval fails to discriminate at the high end where pairwise comparisons still detect differences.

### 6. High selection ceiling for C4

C4 shows 81.5% selection ceiling (vs 57% for Sonnet C4), indicating more complementary and trade-off disagreements but also more arbitrary ones (26%). The merge is synthesizing more but also losing more material.

### 7. Paper discovery universal

All configurations discovered and cited Kica et al. papers ("early stopping" found 312 times across all 7 configs). Opus agents were thorough in exploring the repository.

## Cost Breakdown

Estimated costs based on Opus input/output token pricing:

| Config | Description | Est. Cost |
|--------|-------------|-----------|
| C0 | 1 baseline plan | ~$2.50 |
| C1 | 4 variants + merge | ~$12.00 |
| C2 | 4 lens variants (no merge) | ~$10.00 |
| C3 | 4 lens variants + merge | ~$14.00 |
| C3-holistic | C2 variants + holistic merge | ~$4.00 |
| C4 | C3 + two-stage merge | ~$18.00 |
| C5 | C4 + verification | ~$22.00 |
| **Eval** | 12 pairwise + 5 G-Eval (sonnet) | ~$2.00 |

Total experiment cost: ~$85 (generation) + ~$2 (evaluation) = ~$87
