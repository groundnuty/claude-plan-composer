# DayTrader v2 -- Full Pipeline Results

## Experiment Overview

- **Task**: DayTrader 7 Java EE monolith to microservices migration
- **Model**: Claude Opus 4.6 (1M context)
- **Lenses**: security, maintainability, performance, critical-review (default ISO 25010)
- **Merge strategies**: simple (single-stage), agent-teams
- **Judges**: Claude Sonnet 4, Claude Opus 4.6

## 1. 10-Dimension Judge Scores (1-10 scale, max 100)

### C0 vs C3-simple

| Family | C0 | C3-simple | Delta | Position Bias |
|--------|-----|-----------|-------|---------------|
| Sonnet | 72.0 | 89.5 | +17.5 | no |
| Opus | 60.5 | 88.5 | +28.0 | no |
| **Avg** | **66.3** | **89.0** | **+22.8** | |

Both judges unanimously prefer C3-simple. No position bias detected.

### C3-simple vs C3-teams

| Family | C3-simple | C3-teams | Delta | Position Bias |
|--------|-----------|----------|-------|---------------|
| Sonnet | 88.0 | 86.5 | -1.5 | YES |
| Opus | 85.5 | 82.5 | -3.0 | no |
| **Avg** | **86.8** | **84.5** | **-2.3** | |

C3-simple slightly preferred over C3-teams. Consistent with STAR and DeepFRI findings: merge strategy does not significantly affect quality.

### Largest Dimension Gaps (C0 vs C3-simple, averaged across judges)

| Dimension | C0 | C3-simple | Delta |
|-----------|-----|-----------|-------|
| costAwareness | 3.5 | 7.8 | +4.3 |
| coverageBreadth | 6.5 | 9.5 | +3.0 |
| riskMitigation | 6.5 | 9.5 | +3.0 |
| technicalDepth | 6.5 | 9.3 | +2.8 |
| scientificRigor | 6.5 | 8.8 | +2.3 |

## 2. CheckEval (30-item binary checklist)

### Majority Vote (2 judges)

| Plan | Score | % |
|------|-------|-----|
| C0 | 15/30 | 50.0% |
| C3-simple | 22/30 | 73.3% |
| C3-teams | 24/30 | 80.0% |

### Raw Per-Judge Scores

| Plan | Sonnet | Opus | Avg |
|------|--------|------|-----|
| C0 | 9 | 15 | 12.0 |
| C3-simple | 15 | 22 | 18.5 |
| C3-teams | 8 | 24 | 16.0 |

Note: Sonnet-Opus disagreement on C3-teams is significant (8 vs 24). Opus appears more favorable to detailed plans; Sonnet may penalize structural complexity. Majority vote resolves via Opus.

### Category Breakdown (Majority Vote)

| Category | C0 | C3-simple | C3-teams |
|----------|-----|-----------|----------|
| configuration-values | 2/4 | 3/4 | 3/4 |
| cost-analysis | 0/4 | 2/4 | 3/4 |
| error-handling | 3/4 | 3/4 | 2/4 |
| implementation-sequencing | 4/4 | 4/4 | 4/4 |
| monitoring-operations | 1/3 | 1/3 | 2/3 |
| reasoning-quality | 2/3 | 3/3 | 3/3 |
| technology-decisions | 2/4 | 3/4 | 4/4 |
| testing-validation | 1/4 | 3/4 | 3/4 |

Key: cost-analysis is the biggest C3 advantage (0/4 -> 2-3/4). C0 has zero cost analysis; multi-lens plans include it via the performance lens.

## 3. Cross-Task Comparison

### 10-Dimension Judge Scores (Sonnet, C0 vs C3-simple)

| Task | C0 | C3-simple | Delta |
|------|-----|-----------|-------|
| DayTrader v2 | 72.0 | 89.5 | +17.5 |
| STAR v3 | 75 | 97 | +22.0 |
| DeepFRI v5 | 79.5 | 96 | +16.5 |
| **Avg** | **75.5** | **94.2** | **+18.7** |

### CheckEval Majority Vote (C0 vs C3-simple)

| Task | C0 | C3-simple | Delta |
|------|-----|-----------|-------|
| DayTrader v2 | 50.0% | 73.3% | +23.3pp |
| STAR v3 | 63% | 83% | +20pp |
| DeepFRI v5 | 47% | 67% | +20pp |
| **Avg** | **53.3%** | **74.4%** | **+21.1pp** |

### Merge Strategy (C3-simple vs C3-teams, 10-dim Sonnet)

| Task | C3-simple | C3-teams | Delta |
|------|-----------|----------|-------|
| DayTrader v2 | 88.0 | 86.5 | -1.5 |

Consistent finding across all 3 tasks: merge strategy has negligible impact on plan quality.

## 4. Key Findings

1. **C3 >> C0 confirmed on DayTrader v2**: +22.8/100 average across judges (10-dim), +23.3pp on CheckEval. Largest effect seen on costAwareness (+4.3), coverageBreadth (+3.0), and riskMitigation (+3.0).

2. **Cross-task robustness**: The C3 advantage is consistent across all 3 tasks (DayTrader, STAR, DeepFRI) with different domains (Java EE migration, RNA-seq pipeline, protein function prediction). Average delta: +18.7/100 on 10-dim judges, +21.1pp on CheckEval.

3. **Merge strategy immaterial**: C3-simple marginally outperforms C3-teams (-2.3 on DayTrader v2), consistent with prior findings. Simple merge is recommended for cost efficiency.

4. **Cost analysis is the biggest blind spot of C0**: The performance lens forces consideration of cost, which single-shot planning entirely omits.

## 5. Artifacts

| Artifact | Path |
|----------|------|
| C0 baseline | `c0/plan-baseline.md` |
| C3 lens plans | `c3/plan-{security,maintainability,performance,critical-review}.md` |
| C3 simple merged | `c3/merged-plan.md` |
| C3 teams merged | `c3-teams/merged-plan.md` |
| Judge results | `results/judge-10scale/` |
| CheckEval results | `results/checkeval/` |
| Human-eval copies | `human-eval/plan-{A,B,C}.md` |
