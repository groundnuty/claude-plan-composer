# DayTrader Multi-Round Debate -- Experiment Results (#334)

## Experiment Overview

- **Task**: DayTrader 7 Java EE monolith to microservices migration
- **Model**: Claude Opus 4.6 (1M context)
- **Lenses**: security, maintainability, reliability, performance (question-based from #323)
- **Merge**: agent-teams, multi-round debate (7 rounds: 5 dimensions + 2)
- **Config**: 9 deliverables, 7 constitution rules, 5 weighted dimensions
- **Fix tested**: #332 (multi-round debate + constitution to teammates)

## 4-Way Comparison

| Config | Merge type | Rounds | Likert (avg) | Specificity /35 | Deliberation/1k | Messages |
|--------|-----------|--------|--------------|----------------|----------------|----------|
| #323 simple | simple | 1 | 82.8 | -- | 1.62 | N/A |
| #325 generic teams | teams, 1 round | 1 | 78.3 | 22/35 | 0.49 | ~15 |
| #328 full harness | teams, 1 round, rich config | 1 | 81.4 | 28/35 | 2.48 | ~15 |
| **#334 multiround** | **teams, 7 rounds, rich config** | **7** | **82.1** | **23/35** | **1.09** | **25** |

## 1. Likert Judge Scores

### Multiround vs C3-simple-questions (#323)

| Judge | Multiround | C3-simple-questions | Delta | Preference |
|-------|-----------|---------------------|-------|------------|
| sonnet r1 | 85 | 83 | +2 | C3-multiround |
| sonnet r2 | 84 | 83 | +1 | tie |
| opus r1 | 80 | 81 | -1 | C3-simple-questions |
| opus r2 | 79 | 79 | 0 | C3-multiround |

### Multiround vs C3-full-harness (#328)

| Judge | Multiround | C3-full-harness | Delta | Preference |
|-------|-----------|-----------------|-------|------------|
| sonnet r1 | 85 | 83 | +2 | C3-multiround |
| sonnet r2 | 84 | 83 | +1 | C3-multiround |
| opus r1 | 79 | 79 | 0 | tie |
| opus r2 | 81 | 80 | +1 | C3-multiround |

## 2. Specificity CheckEval (35 items, 5 judges)

Majority: 23/35

## 3. Provenance Density

- Markers: 5
- Words: 10049
- Density: 0.50/1k words

## 4. Deliberation Density

- Markers: 11
- Words: 10049
- Density: 1.09/1k words

## 5. Debate Analysis

- SendMessage calls: 25
- TeamCreate calls: 4

### Per-Session

| Log | SendMessage | TeamCreate |
|-----|-------------|------------|
| merged-plan.log | 1 | 2 |
| merged-plan-retry.log | 24 | 2 |

## Artifacts

| Artifact | Path |
|----------|------|
| Multiround merged plan | `c3-teams/merged-plan.md` |
| Pre-refine backup | `c3-teams/merged-plan-pre-refine.md` |
| Critique | `c3-teams/merged-plan-critique.md` |
| Refinement changelog | `c3-teams/merged-plan-refinement.md` |
| NDJSON log (first attempt) | `c3-teams/merged-plan.log` |
| NDJSON log (retry/debate) | `c3-teams/merged-plan-retry.log` |
| Merge config | `configs/merge-config.yaml` |
| Likert judges | `results/judge/` |
| Specificity CheckEval | `results/specificity/` |
| Provenance | `results/provenance.json` |
| Deliberation | `results/deliberation.json` |
| Debate analysis | `results/debate-analysis.md` |
