# DayTrader Full Architecture Teams -- Experiment Results (#340)

## Experiment Overview

- **Task**: DayTrader 7 Java EE monolith to microservices migration
- **Model**: Claude Opus 4.6 (1M context)
- **Lenses**: security, maintainability, reliability, performance (question-based from #323)
- **Merge**: agent-teams, pairwise comparison, 3 eval passes, majority consensus, peer debate, refinement
- **Config**: 9 deliverables, 7 constitution rules, 5 weighted dimensions
- **Cost**: $14.99
- **Duration**: 33 min (184 turns, 135 tool calls)
- **Fix tested**: #341 (TeamDelete shutdown_request -- no loop)

## 5-Way Comparison

| Config | Strategy | Rounds | Likert (avg) | Specificity /35 | Provenance/1k | Deliberation/1k | Cost | Messages |
|--------|----------|--------|-------------|----------------|--------------|----------------|------|----------|
| #323 simple | simple | 1 | 82.8 | 19/35 (54.3%) | 1.83 | 1.62 | ~$2 | N/A |
| #325 generic teams | teams, generic | 1 | 78.3 | 17/35 (48.6%) | 1.09 | 0.49 | ~$5 | ~15 |
| #328 full harness | teams, pairwise+eval | 1 | 81.4 | 28/35 (80.0%) | 1.62 | 2.48 | $8.84 | ~15 |
| #334 multiround | teams, 7-round debate | 7 | 82.1 | 23/35 (65.7%) | 0.50 | 1.09 | ~$10 | 25 |
| **#340 full-arch** | **teams, pairwise+eval+peer debate** | **7+** | **77.6** | **26/35 (74.3%)** | **0.89** | **1.56** | **$14.99** | **60** |

## Key Finding: Full Architecture Underperforms

The full architecture configuration (pairwise + 3 eval passes + peer debate + refinement) **scores lower on Likert** than all other configurations, while costing the most ($14.99).

### Likert Scores (position-debiased averages)

| Comparison | Sonnet | Opus | Both judges prefer |
|-----------|--------|------|-------------------|
| Full-arch vs Simple | -3.0 | -4.5 | Simple |
| Full-arch vs Multiround | -5.5 | -4.5 | Multiround |

No position bias detected in any comparison (both runs agree).

### Specificity CheckEval (Majority Vote)

| Plan | Sonnet | Opus | Majority |
|------|--------|------|----------|
| Full-arch-teams | 18/35 | 26/35 | 26/35 (74.3%) |
| C3-simple-questions (#323) | -- | -- | 19/35 (54.3%) |
| Full-harness (#328) | -- | -- | 28/35 (80.0%) |
| Multiround (#334) | 19/35 | 27/35 | 23/35 (65.7%) |

Note: Full-arch specificity (74.3%) is second-best after full-harness (80.0%), and ahead of multiround (65.7%) and simple (54.3%). However, Likert judges still prefer simpler plans.

### Provenance and Deliberation

| Metric | Simple | Generic teams | Full harness | Multiround | Full-arch |
|--------|--------|---------------|-------------|-----------|-----------|
| Provenance/1k | 1.83 | 1.09 | 1.62 | 0.50 | 0.89 |
| Deliberation/1k | 1.62 | 0.49 | 2.48 | 1.09 | 1.56 |

Full-arch deliberation (1.56) is moderate -- better than generic teams (0.49) and multiround (1.09), but below full-harness (2.48) and simple (1.62).

## Debate Analysis

### Tool Call Distribution

| Tool | Count |
|------|-------|
| SendMessage | 60 |
| Read | 36 |
| Agent | 20 |
| Grep | 10 |
| Write | 5 |
| Glob | 2 |
| TeamCreate | 1 |
| TeamDelete | 1 |

### Pairwise Structure

The merge formed 3 advocate pairs:
1. **Maintainability vs Performance**: 26 messages (13 each)
2. **Performance vs Reliability**: 18 messages (multiple rounds)
3. **Reliability vs Security**: 16 messages (multiple rounds)

Total advocate-to-advocate messages: 60
TeamDelete executed cleanly (no loop) -- confirming #341 fix works.

## Refinement

- Critique identified 12 issues
- 8 fixes applied (contradictions, content loss, shallow treatment)
- 4 acknowledged but not fixed (minor issues)
- Plan grew from 66KB to 70KB after refinement

Key fixes:
1. Removed duplicate GDPR event name contradiction
2. Added Kafka topic design (5 topics with exact partition/retention configs)
3. Expanded saga latency breakdown (per-step numbers)
4. Added GDPR data ownership matrix per-field
5. Added attack surface analysis (monolith vs microservices comparison)
6. Added GDPR erasure reliability safeguard
7. Added reusable feature flag pattern
8. Added Order Service no-retry policy for non-idempotent operations

## Interpretation

The consistent negative Likert delta (-3 to -5.5) despite high specificity (74.3%) suggests that the pairwise+eval+peer-debate pipeline introduces coordination overhead that degrades overall plan coherence without proportional quality gains. The most expensive configuration ($14.99) produces the lowest Likert scores.

Possible explanations:
- **Pairwise bottleneck**: Only 2 plans are compared at a time, losing holistic view
- **Message overhead**: 60 SendMessage calls consume context for debate rather than plan content
- **Multi-step synthesis loss**: pairwise winners must be re-integrated, potentially losing nuance
- **Specificity vs coherence trade-off**: more debate adds details but fragments the narrative

## Artifacts

| Artifact | Path |
|----------|------|
| Full-arch merged plan | `c3-teams/merged-plan.md` |
| Pre-refine backup | `c3-teams/merged-plan-pre-refine.md` |
| Critique | `c3-teams/merged-plan-critique.md` |
| Refinement changelog | `c3-teams/merged-plan-refinement.md` |
| NDJSON log | `c3-teams/merged-plan.log` |
| Merge config | `configs/merge-config.yaml` |
| Likert judges | `results/judge/` |
| Specificity CheckEval | `results/specificity/` |
| Provenance | `results/provenance.json` |
| Deliberation | `results/deliberation.json` |
| Debate analysis | `results/debate-analysis.json` |
