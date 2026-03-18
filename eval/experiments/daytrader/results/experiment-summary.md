# DayTrader Pilot Experiment Results

**Date:** 2026-03-18
**Task:** DayTrader 7 monolith-to-microservices migration planning
**Model:** Claude Sonnet 4.6

---

## C0 — Single-Shot Baseline

- **Plan size:** 915 lines
- **Cost:** $0.62
- **Duration:** 309s (13 turns, 9 tool calls)
- **Output:** 1 plan (no diversity, no merge)

## C5 — Full Pipeline

### Generation
- **4 variants:** security ($0.22), maintainability ($0.18), performance ($0.57), critical-review ($0.50)
- **Total generation cost:** $1.46
- **Self-reflection:** enabled (each plan includes Self-Assessment appendix)

### Evaluation
- **Convergence:** 78% (plans agree on high-level architecture)
- **Gaps identified:** 7 (team org, operational runbooks, cost analysis, regulatory, COBOL due-diligence, decommission criteria, baseline metrics)
- **Cost:** $0.08

### Merge (Two-Stage with Typed Resolution)
- **Analysis session:** $0.56 (comparison tables)
- **Judgment session:** $0.43 (merged plan + rationale)
- **Merged plan size:** 547 lines
- **Total merge cost:** $0.99

### Disagreement Distribution
```
complementary: 10 (50%)
trade-off:      9 (45%)
uncontested:    1  (5%)
arbitrary:      0  (0%)
```

**Selection ceiling: 55%** — 11/20 disagreements resolvable by union/selection
**Synthesis requirement: 45%** — 9/20 require genuine argumentative synthesis

This is notably different from the haiku eval (77% ceiling). Sonnet on a complex real task finds more genuine trade-offs — the DayTrader migration involves real architectural tensions (security vs performance, zero-downtime vs simplicity, GDPR compliance vs global deployment).

**Strategy compliance: 20/20 (100%)**

### Verification
- **CONSISTENCY:** PASS (one minor wording inconsistency in phase timing)
- **COMPLETENESS:** FAIL (8 items from source plans missing in merged plan)
- **ACTIONABILITY:** PASS (concrete tools, metrics, thresholds throughout)
- **FACTUAL_ACCURACY:** FAIL (2 factual errors: HPA scaling time, SEC Rule 17a-4 retention period)
- **Gate 5 (Content Retention):** ran, report saved

### Cost Summary

| Phase | Cost |
|-------|------|
| C0 total | $0.62 |
| C5 generation (4 variants) | $1.46 |
| C5 evaluation | $0.08 |
| C5 merge (2-stage) | $0.99 |
| C5 verification (Gates 1-5) | $1.01 |
| **C5 total** | **$3.54** |

C5 is 5.7x more expensive than C0. The question is whether the quality improvement justifies the cost.

---

## Key Findings

1. **The critical-review lens works** — it challenged the entire migration premise and identified physics impossibility (APAC latency) and GDPR distributed tracing conflict that other lenses missed
2. **Selection ceiling is task-dependent** — 55% for DayTrader vs 77% for a simple task on haiku. Complex SE tasks produce more genuine trade-offs.
3. **Verification catches real issues** — HPA scaling time error and SEC regulation imprecision would have gone unnoticed without Gate 4 (factual accuracy)
4. **Completeness is the weakness** — 8 items lost in the merge despite typed resolution. The 547-line merged plan vs 2138 lines of source plans = 74% compression

## Next Steps

- [ ] Run LLM-as-judge comparison: C0 plan vs C5 merged plan
- [ ] Compute selection ceiling via `cpc selection-ceiling`
- [ ] Report results to science agent
