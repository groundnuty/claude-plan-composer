# Selection Ceiling: C4 vs C5

Output from `cpc selection-ceiling eval/experiments/deepfri/results/c4 eval/experiments/deepfri/results/c5`:

| Task | Comp | Trade-off | Arb | Uncon | Total | Ceiling | Synth |
|------|-----:|----------:|----:|------:|------:|--------:|------:|
| c4 | 11 | 5 | 1 | 3 | 20 | 75.0% | 25.0% |
| c5 | 7 | 9 | 1 | 3 | 20 | 55.0% | 45.0% |
|------|-----:|----------:|----:|------:|------:|--------:|------:|
| AGGREGATE | 18 | 14 | 2 | 6 | 40 | 65.0% | 35.0% |

## Interpretation

- **C4 (debate-merged)**: 75% of disagreements are resolvable by selection (complementary + arbitrary + uncontested), only 25% require true synthesis (trade-off resolution).
- **C5 (full pipeline)**: 55% selection ceiling, 45% synthesis requirement — the full pipeline surfaces more genuine trade-offs that require synthesis rather than simple selection.
- **Aggregate**: 65% selection ceiling across both runs, meaning roughly 1/3 of all disagreements require actual trade-off reasoning.

The higher synthesis requirement in C5 suggests the full pipeline (with pre-mortem/verification) introduces more nuanced trade-off considerations that cannot be resolved by simply picking the better variant.
