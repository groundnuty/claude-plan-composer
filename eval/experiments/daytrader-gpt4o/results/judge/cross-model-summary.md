# DayTrader GPT-4o Cross-Model: Judge Comparisons

Cross-model experiment: GPT-4o generates plans, Claude merges and judges.
Judge model: claude-sonnet-4-20250514

## Overview

| # | Comparison | Left Avg | Right Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |
|---|-----------|----------|-----------|-------|-----------|-----------|-------|
| 1 | C0-gpt vs C3-gpt | 16.5/25 | 25.0/25 | +8.5 | C3-gpt | C3-gpt | no |
| 2 | C3-gpt vs C3-claude | 19.0/25 | 25.0/25 | +6.0 | C3-claude | C3-claude | no |

## Dimension Breakdown

### C0-gpt vs C3-gpt

| Dimension | C0-gpt | C3-gpt | Delta |
|-----------|--------|---------|-------|
| completeness | 3.5 | 5.0 | +1.5 |
| actionability | 2.5 | 5.0 | +2.5 |
| consistency | 4.0 | 5.0 | +1.0 |
| coverageBreadth | 4.0 | 5.0 | +1.0 |
| technicalDepth | 2.5 | 5.0 | +2.5 |
| **TOTAL** | **16.5** | **25.0** | **+8.5** |

Preference: Run 1 = C3-gpt, Run 2 = C3-gpt

### C3-gpt vs C3-claude

| Dimension | C3-gpt | C3-claude | Delta |
|-----------|--------|---------|-------|
| completeness | 4.0 | 5.0 | +1.0 |
| actionability | 3.5 | 5.0 | +1.5 |
| consistency | 4.0 | 5.0 | +1.0 |
| coverageBreadth | 4.0 | 5.0 | +1.0 |
| technicalDepth | 3.5 | 5.0 | +1.5 |
| **TOTAL** | **19.0** | **25.0** | **+6.0** |

Preference: Run 1 = C3-claude, Run 2 = C3-claude


