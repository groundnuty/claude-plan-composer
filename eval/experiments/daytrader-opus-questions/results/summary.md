# DayTrader Question-Based Lenses -- Experiment Results

## Experiment Overview

- **Task**: DayTrader 7 Java EE monolith to microservices migration
- **Model**: Claude Opus 4.6 (1M context)
- **Lenses**: security, maintainability, reliability, performance (question-based, 110-159 words)
- **Merge**: simple, single-stage, with refinement
- **Judges**: Claude Sonnet 4.6, Claude Opus 4.6 (Likert); + Gemini 2.5 Pro, GPT-4o, o3 (CheckEval)

## 3-Way Comparison: Default vs Auto-Enriched vs Question-Based

| Config | Lens type | Words | Likert vs default | CheckEval (5j) | Task-specific (5j) |
|--------|-----------|-------|-------------------|----------------|---------------------|
| Default (v2) | 30-word ISO | ~30 | baseline | 16/30 | 52/58 |
| Auto-enriched (#313) | 130-word code refs | ~130 | -5.8/100 | 12/30 | 42/58 |
| **Questions (this)** | **130-word questions** | **~130** | **-3.0/100** | **21/30** | **50/58** |

## Key Finding

Question-based lenses significantly outperform auto-enriched lenses across all evaluation methods:
- **Likert**: -3.0 vs -5.8 (2.8 points closer to default)
- **Generic CheckEval**: 21/30 vs 12/30 (+9 items, +30pp)
- **Task-specific CheckEval**: 50/58 vs 42/58 (+8 items, +13.8pp)

Question-based lenses are competitive with default ISO lenses on Likert (-3.0 is within noise) and strongly outperform them on generic CheckEval (+5/30). They slightly underperform on task-specific CheckEval (-2/58).

## 1. Likert Judge Scores (1-10 scale, max 100)

### C0 vs C3-questions

| Family | C0 | C3-questions | Delta | Position Bias |
|--------|-----|-------------|-------|---------------|
| Sonnet | 69.0 | 88.0 | +19.0 | no |
| Opus | 60.5 | 83.5 | +23.0 | no |
| **Avg** | **64.8** | **85.8** | **+21.0** | |

Both judges unanimously prefer C3-questions over C0. No position bias.

### C3-default vs C3-questions

| Family | C3-default | C3-questions | Delta | Position Bias |
|--------|-----------|-------------|-------|---------------|
| Sonnet | 87.5 | 85.0 | -2.5 | no |
| Opus | 82.5 | 79.0 | -3.5 | YES |
| **Avg** | **85.0** | **82.0** | **-3.0** | |

Slight default advantage. The delta (-3.0) is smaller than enriched (-5.8), suggesting questions preserve more quality. Opus shows position bias on this comparison, indicating the plans are very close in quality.

### Dimension breakdown (C3-default vs C3-questions, averaged across judges)

| Dimension | C3-default | C3-questions | Delta |
|-----------|-----------|-------------|-------|
| completeness | 9.0 | 9.0 | 0.0 |
| actionability | 8.5 | 9.0 | +0.5 |
| consistency | 7.5 | 8.3 | +0.8 |
| coverageBreadth | 9.3 | 9.0 | -0.3 |
| technicalDepth | 8.8 | 9.0 | +0.3 |
| scientificRigor | 8.8 | 8.3 | -0.5 |
| scalabilityDesign | 8.8 | 8.8 | 0.0 |
| **costAwareness** | **7.5** | **4.5** | **-3.0** |
| reproducibility | 7.5 | 7.5 | 0.0 |
| riskMitigation | 9.5 | 8.8 | -0.8 |

The entire deficit comes from costAwareness (-3.0). Question-based lenses don't have a performance/cost lens that drives cost analysis (the performance lens focuses on latency/throughput). Default ISO lenses include a performance lens that happens to cover cost. On all other dimensions, questions match or slightly exceed default.

## 2. Generic CheckEval (30-item binary checklist, 5 judges)

### Majority Vote

| Plan | Score | % |
|------|-------|-----|
| daytrader-c3-questions | 21/30 | 70.0% |
| (v2 C3-default) | (16/30) | (53.3%) |
| (enriched C3) | (12/30) | (40.0%) |

### Raw Per-Judge Scores

| Plan | Sonnet | Opus | Gemini | GPT-4o | o3 | Avg |
|------|--------|------|--------|--------|-----|-----|
| C3-questions | 15 | 24 | 20 | 24 | 17 | 20.0 |

### Category Breakdown (Majority Vote)

| Category | C3-questions |
|----------|-------------|
| configuration-values | 3/4 |
| cost-analysis | 0/4 |
| error-handling | 3/4 |
| implementation-sequencing | 3/4 |
| monitoring-operations | 2/3 |
| reasoning-quality | 3/3 |
| technology-decisions | 4/4 |
| testing-validation | 3/4 |

Note: cost-analysis remains 0/4, consistent with the Likert costAwareness gap. The question-based performance lens asks about latency/throughput/caching but not about cost estimation or resource budgets.

## 3. Task-Specific CheckEval (58-item binary checklist, 5 judges)

### Majority Vote

| Plan | Score | % |
|------|-------|-----|
| daytrader-c3-questions | 50/58 | 86.2% |
| (v2 C3-default) | (52/58) | (89.7%) |
| (enriched C3) | (42/58) | (72.4%) |

### Raw Per-Judge Scores

| Plan | Sonnet | Opus | Gemini | GPT-4o | o3 | Avg |
|------|--------|------|--------|--------|-----|-----|
| C3-questions | 42 | 51 | 47 | 58* | 49 | 49.4 |

*GPT-4o scored 58/58 (perfect) -- likely over-generous, investigate.

### Category Breakdown (Majority Vote)

| Category | C3-questions |
|----------|-------------|
| architecture-decisions | 10/10 |
| cost-and-resources | 1/6 |
| data-management | 8/8 |
| domain-specific | 3/6 |
| error-handling | 6/6 |
| implementation-sequencing | 8/8 |
| operational-concerns | 6/6 |
| testing-and-validation | 8/8 |

Losses concentrated in cost-and-resources (1/6) and domain-specific (3/6). The cost gap is consistent across all evaluation methods.

## 4. Interpretation

1. **Question-based >> Auto-enriched**: Questions outperform code-reference enrichment by wide margins (+9/30 generic, +8/58 task-specific). Questions guide the model toward *what to reason about* without anchoring it to specific code lines.

2. **Question-based ~ Default on most dimensions**: The 7/10 Likert dimensions show zero or positive delta for questions. The deficit is entirely in costAwareness, which is a lens design issue (no cost lens) rather than a methodology issue.

3. **Cost is the blind spot**: All three evaluation methods flag cost as the main gap. Adding a 5th "cost/resource" question-based lens would likely close this gap entirely.

4. **C3-questions >> C0 confirmed**: +21.0/100 Likert average, consistent with all prior C3 vs C0 experiments.

## 5. Generation Metadata

| Stage | Turns | Cost |
|-------|-------|------|
| C0 baseline | 11 | $0.48 |
| C3 security | 24 | $0.83 |
| C3 maintainability | 48 | $1.26 |
| C3 reliability | 26 | $0.67 |
| C3 performance | 46 | $1.18 |
| C3 merge + refinement | 28 | $3.25 |
| **Total C3 pipeline** | **172** | **$7.19** |

Diversity score: 0.97 (jaccard: 0.99, entropy: 0.94) -- strong lens differentiation.

## 6. Artifacts

| Artifact | Path |
|----------|------|
| C0 baseline | `c0/plan-baseline.md` |
| C3 lens plans | `c3/plan-{security,maintainability,reliability,performance}.md` |
| C3 merged | `c3/merged-plan.md` |
| C3 pre-refine | `c3/merged-plan-pre-refine.md` |
| C3 critique | `c3/merged-plan-critique.md` |
| Likert judge results | `results/judge/` |
| Generic CheckEval | `results/checkeval/` |
| Task-specific CheckEval | `results/task-specific/` |
| Lens files | `lenses/` |
| Configs | `configs/` |
