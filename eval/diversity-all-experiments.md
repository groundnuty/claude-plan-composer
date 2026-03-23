# Diversity Scores Across All Experiments

Zero-LLM metric: Jaccard distance (heading structure) + n-gram entropy (vocabulary).

## Summary

| Experiment | Composite | Jaccard | Entropy |
|-----------|-----------|---------|---------|
| STAR v3 | 0.93 | 0.92 | 0.94 |
| DeepFRI v5 | 0.95 | 0.94 | 0.95 |
| DayTrader v2 | 0.95 | 0.94 | 0.95 |
| DeepFRI v6 | 0.81 | 0.67 | 0.95 |
| DayTrader v3 | 0.97 | 0.98 | 0.95 |

## Per-Pair Jaccard Distances

| Pair | STAR v3 | DeepFRI v5 | DayTrader v2 | DeepFRI v6 | DayTrader v3 |
|------|------|------|------|------|------|
| security vs maintainability | 0.92 | 0.92 | 0.96 | 0.29 | 0.96 |
| security vs performance | 0.97 | 0.96 | 0.97 | 0.95 | 0.96 |
| security vs critical-review | 0.97 | 1.00 | 0.96 | 0.44 | 1.00 |
| maintainability vs performance | 0.92 | 0.96 | 0.96 | 0.95 | 0.96 |
| maintainability vs critical-review | 0.83 | 1.00 | 0.86 | 0.44 | 1.00 |
| performance vs critical-review | 0.93 | 0.82 | 0.96 | 0.96 | 1.00 |

## Does Knowledge Affect Diversity?

| Task | Without knowledge | With knowledge | Change |
|------|------------------|---------------|--------|
| DeepFRI | 0.95 (v5) | 0.81 (v6) | -0.14 |
| DayTrader | 0.95 (v2) | 0.97 (v3) | +0.02 |
