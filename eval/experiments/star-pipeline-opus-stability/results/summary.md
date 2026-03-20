# STAR Pipeline Opus Stability Test: 3 Repeated C3 Runs

Lenses: security, maintainability, performance, critical-review.
Config: C3-simple with refinement, 200 max turns, weighted dimensions, no papers in work_dir.

Generation model: claude-opus-4-20250514
Judge model: claude-sonnet-4-20250514
10 dimensions scored on 1-5 scale (max total: 50).

## Structural Metrics

| Run | Word Count | Section Count |
|-----|-----------|---------------|
| run-1 | 8486 | 125 |
| run-2 | 9276 | 147 |
| run-3 | 8341 | 128 |

Word count: mean=8701, std=411, CV=4.7%

## Inter-Run Pairwise Comparisons (Stability)

| # | Comparison | Left Avg | Right Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |
|---|-----------|----------|-----------|-------|-----------|-----------|-------|
| 1 | run-1 vs run-2 | 45.5/50 | 49.5/50 | +4.0 | run-2 | run-2 | no |
| 2 | run-1 vs run-3 | 48.5/50 | 47.5/50 | -1.0 | run-1 | run-1 | no |
| 3 | run-2 vs run-3 | 48.0/50 | 44.0/50 | -4.0 | run-2 | run-3 | YES |

Inter-run variance: mean |delta|=3.0, max |delta|=4.0/50

## All Runs vs C0 Baseline

| # | Comparison | Left Avg | Right Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |
|---|-----------|----------|-----------|-------|-----------|-----------|-------|
| 1 | run-1 vs C0 | 50.0/50 | 37.0/50 | -13.0 | run-1 | run-1 | no |
| 2 | run-2 vs C0 | 49.5/50 | 37.5/50 | -12.0 | run-2 | run-2 | no |
| 3 | run-3 vs C0 | 50.0/50 | 38.5/50 | -11.5 | run-3 | run-3 | no |

C3 vs C0 delta: mean=12.2, std=0.6

## G-Score Per-Dimension Scoring

| Plan | Coherence | Consistency | Relevance | Specificity | Total |
|------|-----------|-------------|-----------|-------------|-------|
| C0 | 5/5 | 5/5 | 5/5 | 5/5 | 20/20 |
| run-1 | 5/5 | 5/5 | 4/5 | 5/5 | 19/20 |
| run-2 | 5/5 | 5/5 | 5/5 | 5/5 | 20/20 |
| run-3 | 5/5 | 5/5 | 5/5 | 5/5 | 20/20 |

G-Score variance: mean=19.7, std=0.5

## Interpretation

- **Moderate stability**: Inter-run max delta is 4.0/50 (8.0%). Some variance across runs but within acceptable bounds.
- **Consistent C3 > C0**: All 3 runs beat C0 baseline (mean delta: +12.2).

