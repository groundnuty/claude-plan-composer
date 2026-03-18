# DayTrader Full C0-C5 Ablation Results

**Date:** 2026-03-18
**Task:** DayTrader 7 monolith-to-microservices migration
**Model:** Claude Sonnet 4.6

---

## Judge Comparisons (position-randomized, sonnet judge)

| # | Comparison | Left Score | Right Score | Delta | Position Bias? | Winner |
|---|-----------|-----------|------------|-------|---------------|--------|
| 1 | C0 vs C1 | 20.5/25 | 25.0/25 | +4.5 | No | **C1** |
| 2 | C1 vs C2-best | 25.0/25 | 22.0/25 | -3.0 | No | **C1** |
| 3 | C2-best vs C3 | 20.0/25 | 25.0/25 | +5.0 | No | **C3** |
| 4 | C3 vs C4 | 24.5/25 | 24.0/25 | -0.5 | Yes | Tie |
| 5 | C4 vs C5 | 24.0/25 | 21.0/25 | -3.0 | Yes | Tie |

### Key Findings

1. **Merging helps dramatically**: C0→C1 (+4.5) and C2→C3 (+5.0) show large gains from merging diverse/repetition variants
2. **Merged repetition beats single ISO lens**: C1 (merged 4 same-prompt) > C2-best (best single ISO lens) — merging adds value even without lens diversity
3. **Two-stage vs single-stage inconclusive**: C3→C4 shows position bias — plans are close enough that presentation order affects preference
4. **Typed resolution inconclusive**: C4→C5 also shows bias — the additional features don't produce detectable quality difference at this task scale

### Interpretation

The ablation shows a **two-tier pattern**:
- **Tier 1 (clear value)**: Multi-variant generation + merge produces dramatically better plans than single-shot (C0→C1: +22.5%, C2→C3: +25%)
- **Tier 2 (marginal/inconclusive)**: Two-stage separation and typed resolution don't produce detectable quality differences in judge scores, though they produce richer artifacts (comparison tables, rationale, more gaps detected)

---

## Diversity Metrics (C1 vs C2)

| Metric | C1 (repetition) | C2 (ISO lenses) | Delta |
|--------|-----------------|-----------------|-------|
| Mean Jaccard similarity | 0.396 | 0.314 | -0.082 |
| Mean Jaccard distance | 0.604 | 0.686 | +0.082 |

**ISO lenses produce 8% more diverse plans** than repeating the same prompt. This confirms the I1 contribution: grounded lenses increase structural diversity.

---

## Selection Ceiling (C4 + C5)

| Task | Comp | Trade-off | Arb | Uncon | Total | Ceiling | Synth |
|------|-----:|----------:|----:|------:|------:|--------:|------:|
| C4 | 4 | 10 | 0 | 8 | 22 | 54.5% | 45.5% |
| C5 | 10 | 9 | 0 | 1 | 20 | 55.0% | 45.0% |
| **AGG** | **14** | **19** | **0** | **9** | **42** | **54.8%** | **45.2%** |

**55% selection ceiling** — consistent across C4 and C5. 45% of disagreements require genuine synthesis (trade-offs). This is our analogue to EditFusion's 94.18% — but for SE plans, a much larger fraction requires genuine synthesis.

---

## Gap Detection (eval phase)

| Config | Gaps Found | Convergence |
|--------|-----------|------------|
| C1 (repetition) | 7 | 70% |
| C3 (single-stage) | 8 | 72% |
| C4 (two-stage) | 10 | 72% |
| C5 (two-stage+typed) | 7 | 78% |

**Two-stage analysis (C4) finds the most gaps** — 10 vs 8 for single-stage. This supports the I11 contribution: structured analysis is more thorough.

---

## Cost Summary

| Config | Generation | Eval | Merge | Verify | Total |
|--------|-----------|------|-------|--------|-------|
| C0 | $0.62 | — | — | — | **$0.62** |
| C1 | $2.29 | $0.12 | $0.81 | — | **$3.22** |
| C2 | $2.46 | — | — | — | **$2.46** |
| C3 | $1.93 | $0.10 | $0.82 | — | **$2.85** |
| C4 | $2.07 | $0.11 | $1.38 | — | **$3.56** |
| C5 | $1.46 | $0.08 | $0.99 | $1.01 | **$3.54** |
| Judge | — | — | — | — | **~$1.50** |
| **TOTAL** | | | | | **~$17.75** |
