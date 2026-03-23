# DayTrader Enriched Lenses -- Full Experiment Results

## Experiment Overview

- **Task**: DayTrader 7 Java EE monolith to microservices migration
- **Model**: Claude Opus 4.6 (1M context)
- **Enrichment**: Auto-generated 100-150 word guidance per lens from DayTrader source
- **Lenses**: security, maintainability, performance, critical-review (enriched ISO 25010)
- **Merge**: simple, 1-stage, with refinement
- **Judges**: Claude Sonnet 4.6, Claude Opus 4.6 (Likert); + Gemini, GPT-4o, o3 (CheckEval)

## 1. Enrichment Summary

Each lens received codebase-specific guidance referencing exact classes, methods, and patterns:
- **security** (115 words): AccountProfileDataBean plaintext passwords, web.xml BASIC auth, LoginValidator thread safety
- **maintainability** (128 words): TradeServices god-interface, JPA entity cross-references, KEYGENEJB shared sequence
- **performance** (137 words): TradeSLSBBean.buy()/sell() CMT paths, MarketSummarySingleton full-table scan, JMS queues
- **critical-review** (145 words): TradeAction static state, TradeDirect dual-mode, daytrader.sql missing foreign keys

## 2. Likert Judges (10-dim, 1-10 scale, max 100)

### C0-enriched vs C3-enriched

| Family | C0-enriched | C3-enriched | Delta | Bias |
|--------|-------------|-------------|-------|------|
| Sonnet | 74.5 | 88.0 | +13.5 | no |
| Opus | 67.0 | 83.0 | +16.0 | no |
| **Avg** | **70.8** | **85.5** | **+14.8** | |

C3 >> C0 confirmed (both judges, no position bias).

### KEY: C3-default (v2) vs C3-enriched

| Family | C3-default | C3-enriched | Delta | Bias |
|--------|------------|-------------|-------|------|
| Sonnet | 83.5 | 80.5 | -3.0 | no |
| Opus | 84.0 | 75.5 | -8.5 | no |
| **Avg** | **83.8** | **78.0** | **-5.8** | |

C3-default slightly outperforms C3-enriched. Both judges prefer default lenses.

### Dimension Analysis (C3-default vs C3-enriched)

| Dimension | C3-default | C3-enriched | Delta |
|-----------|------------|-------------|-------|
| costAwareness | 8.0 | 3.8 | **-4.3** |
| scalabilityDesign | 8.5 | 8.0 | -0.5 |
| coverageBreadth | 8.8 | 8.3 | -0.5 |
| completeness | 8.8 | 8.3 | -0.5 |
| technicalDepth | 8.0 | 9.0 | **+1.0** |
| consistency | 8.3 | 8.5 | +0.3 |

Enriched lenses gain on **technicalDepth** (+1.0) but lose heavily on **costAwareness** (-4.3). The enriched guidance steers agents toward codebase-specific analysis at the expense of broader planning concerns like cost estimation.

## 3. Generic CheckEval (30 items, 5-judge majority)

| Plan | Score | % |
|------|-------|-----|
| C0-enriched | 16/30 | 53.3% |
| C3-enriched | 12/30 | 40.0% |

### Raw Per-Judge Scores

| Plan | sonnet | opus | gemini | gpt4o | o3 | Avg |
|------|--------|------|--------|-------|-----|-----|
| C0-enriched | 13 | 17 | 16 | 18 | 13 | 15.4 |
| C3-enriched | 7 | 19 | 12 | 16 | 10 | 12.8 |

### Comparison with v2

| Plan | v2 Score | Enriched Score | Delta |
|------|----------|----------------|-------|
| C0 | 12/30 | 16/30 | +4 |
| C3-simple | 16/30 | 12/30 | -4 |

The enriched C0 performs slightly better than v2 C0 (variance), but the enriched C3 performs worse than v2 C3.

## 4. Task-Specific CheckEval (58 items, 5-judge majority)

| Plan | Score | % |
|------|-------|-----|
| C0-enriched | 42/58 | 72.4% |
| C3-enriched | 42/58 | 72.4% |

### Raw Per-Judge Scores

| Plan | sonnet | opus | gemini | gpt4o | o3 | Avg |
|------|--------|------|--------|-------|-----|-----|
| C0-enriched | 38 | 43 | 39 | 54 | 39 | 42.6 |
| C3-enriched | 39 | 45 | 43 | 43 | 42 | 42.4 |

### Comparison with v2

| Plan | v2 Score | Enriched Score | Delta |
|------|----------|----------------|-------|
| C0 | 47/58 | 42/58 | -5 |
| C3-simple | 52/58 | 42/58 | -10 |

## 5. KEY Comparison Table

| Metric | C3-default (v2) | C3-enriched | Delta |
|--------|-----------------|-------------|-------|
| Likert Sonnet | 89.5 (C0 ref) / 88.0 (simple) | 88.0 (vs C0) / 80.5 (vs default) | -7.5 (head-to-head) |
| Likert Opus | 88.5 (C0 ref) / 85.5 (simple) | 83.0 (vs C0) / 75.5 (vs default) | -10.0 (head-to-head) |
| Generic CheckEval (5j majority) | 16/30 | 12/30 | -4 |
| Task-specific (5j majority) | 52/58 | 42/58 | -10 |
| **Head-to-head Likert (avg)** | **83.8** | **78.0** | **-5.8** |

## 6. Key Findings

### F75: C3 >> C0 holds with enriched lenses
The multi-lens advantage persists even with enriched guidance: +14.8/100 on Likert (avg of Sonnet/Opus). This confirms the structural benefit of multi-perspective analysis.

### F76: Enriched lenses do NOT improve over default lenses
C3-default outperforms C3-enriched by 5.8/100 on Likert (both judges agree). The enriched C3 scores lower on generic and task-specific CheckEval as well. Default lenses remain optimal.

### F77: Enriched lenses create a cost-awareness blind spot
The dominant loss dimension is costAwareness (-4.3/10 on Likert). The enriched guidance steers agents toward codebase-specific technical analysis (gaining +1.0 on technicalDepth) but crowds out broader planning concerns. The guidance tells agents exactly WHAT to look at, leaving less room for emergent cost/operational analysis.

### F78: Specificity can harm breadth
The enriched lens prompts (100-150 words each, naming specific classes and methods) appear to narrow the agent's focus. Default lenses (generic ISO 25010 descriptions) give agents freedom to discover what matters, which produces more balanced plans. This is consistent with F27 (default lenses beat task-specific lenses).

## 7. Artifacts

| Artifact | Path |
|----------|------|
| Enriched lens guidance | `enrichment/enriched-lenses.json` |
| C0 baseline plan | `c0/plan-baseline.md` |
| C3 enriched lens plans | `c3/plan-{security,maintainability,performance,critical-review}.md` |
| C3 enriched merged plan | `c3/merged-plan.md` |
| Likert judge results | `results/judge/` |
| Generic CheckEval results | `results/checkeval/` |
| Task-specific CheckEval results | `results/task-specific/` |
