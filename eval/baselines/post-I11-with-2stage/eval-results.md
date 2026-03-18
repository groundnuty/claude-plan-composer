# I11 Eval Results — 1-Stage vs 2-Stage Ablation

**Date:** 2026-03-18
**Branch:** fix/I11-test-coverage
**Model:** haiku (quick mode)
**Plans:** 3 variants (architecture, risk, testing) — shared between both tests

## 1-Stage Merge (mergeStages: 1)

- Dimensions: Architecture FOUND, Risk Management FOUND, Testing Strategy FOUND
- Jaccard distance: 0.9785
- **Retention: 0.7395** (arch: 0.83, risk: 0.81, testing: 0.78)
- Lost words: 427, Retained: 1212
- Cost: $0.31

## 2-Stage Merge (mergeStages: 2)

- Dimensions: Architecture FOUND, Risk Management FOUND, Testing Strategy FOUND
- Jaccard distance: 0.9785
- **Retention: 0.4533** (arch: 0.55, risk: 0.56, testing: 0.57)
- Lost words: 896, Retained: 743
- Stage 1 (analysis) cost: $0.16
- Stage 2 (judgment) cost: $0.31
- Total cost: $0.47

## Comparison

| Metric | 1-Stage | 2-Stage | Delta |
|--------|---------|---------|-------|
| Dimension coverage | 3/3 | 3/3 | = |
| Jaccard distance | 0.979 | 0.979 | = |
| Retention | **0.74** | **0.45** | **-0.29** |
| Cost | $0.31 | $0.47 | +$0.16 |

## Analysis

Two-stage merge covers all dimensions correctly but retains significantly less content
from source plans (45% vs 74%). The judgment session, operating only on comparison
tables without original plan text, produces a more concise but less detailed merged plan.

This matches the science agent's prediction: "if judgment quality degrades, the fix is
richer comparison tables, not plan passthrough."

## Next Steps

1. Enrich ComparisonTables schema with more detailed key points (longer excerpts, not summaries)
2. Test with opus model (haiku may lack capacity for structured JSON extraction)
3. Consider passing plan excerpts (not full plans) to judgment as supplementary context

## Diversity Test (unchanged by merge strategy)

- Word distance: diverse=0.695, homo=0.663 (delta=0.032)
- Shannon entropy: diverse=11.74, homo=11.26
- Metamorphic property holds: diverse > homogeneous
