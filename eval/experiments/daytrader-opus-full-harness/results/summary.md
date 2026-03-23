# DayTrader Full Harness Merge -- Experiment Results

## Experiment Overview

- **Task**: DayTrader 7 Java EE monolith to microservices migration
- **Model**: Claude Opus 4.6 (1M context)
- **Lenses**: security, maintainability, reliability, performance (question-based)
- **Merge**: agent-teams, pairwise comparison, 3 eval passes, 200 max turns
- **Config**: 9 deliverables, 7 constitution rules, 5 weighted dimensions
- **Cost**: $8.84

## 3-Way Comparison

| Config | Strategy | Likert (avg) | CheckEval (5j) | Specificity | Provenance/1k | Deliberation/1k |
|--------|----------|-------------|----------------|-------------|--------------|----------------|
| #323 simple | simple | 82.8 | 21/30 | -- | 1.83 | 1.62 |
| #325 teams | agent-teams (generic) | 78.3 | -- | -- | 1.09 | 0.49 |
| **Full harness** | **agent-teams (full)** | **81.4** | **21/30** | **28/35** | **1.62** | **2.48** |

## 1. Likert Judge Scores

### Full-harness vs C3-simple-questions

| Judge | Full-harness | C3-simple-questions | Delta | Preference |
|-------|-------------|---------------------|-------|------------|
| sonnet r1 | 85 | 83 | +2 | C3-full-harness |
| sonnet r2 | 82 | 85 | -3 | C3-simple-questions |
| opus r1 | 79 | 81 | -2 | C3-simple-questions |
| opus r2 | 76 | 78 | -2 | C3-simple-questions |

### Full-harness vs C3-generic-teams

| Judge | Full-harness | C3-generic-teams | Delta | Preference |
|-------|-------------|------------------|-------|------------|
| sonnet r1 | 85 | 78 | +7 | C3-full-harness |
| sonnet r2 | 83 | 83 | 0 | C3-generic-teams |
| opus r1 | 80 | 77 | +3 | C3-full-harness |
| opus r2 | 81 | 79 | +2 | C3-full-harness |

## 2. Generic CheckEval

Majority: 21/30

## 3. Specificity CheckEval

Majority: 28/35

## 4. Provenance Density

- Markers: 17
- Words: 10472
- Density: 1.62/1k words

## 5. Deliberation Density

- Markers: 26
- Words: 10472
- Density: 2.48/1k words

## Artifacts

| Artifact | Path |
|----------|------|
| Full-harness merged plan | `c3-teams/merged-plan.md` |
| Pre-refine backup | `c3-teams/merged-plan-pre-refine.md` |
| Critique | `c3-teams/merged-plan-critique.md` |
| Merge config | `configs/merge-config.yaml` |
| Likert judges | `results/judge/` |
| Generic CheckEval | `results/checkeval/` |
| Specificity CheckEval | `results/specificity/` |
| Provenance | `results/provenance.json` |
| Deliberation | `results/deliberation.json` |
