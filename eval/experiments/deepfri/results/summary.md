# DeepFRI Experiment: Evaluation Summary

Task: "Design a scalability plan for DeepFRI protein function prediction tool to work at metagenomics scale (200K+ proteins)."

## Pipeline Conditions

| Condition | Description | Strategy |
|-----------|-------------|----------|
| C0 | Baseline single plan | Single generation, no variants |
| C1 | Multi-variant merged | 4 variants, simple merge |
| C2 | Lens-focused variants | 4 lenses (security, performance, maintainability, critical-review) |
| C3 | Lens-merged | 4 lens variants, simple merge |
| C4 | Debate-merged | 4 lens variants, subagent-debate merge |
| C5 | Full pipeline | Debate merge + pre-mortem + verification |

---

## 1. Judge Comparisons

7 pairwise comparisons (14 judge calls total), each with 2 position-randomized runs.
Model: claude-sonnet-4-20250514. Scores on 5 dimensions (1-5 each, max 25).

### Overview

| Comparison | Left Avg | Right Avg | Delta | Pref Run1 | Pref Run2 | Bias? |
|-----------|----------|-----------|-------|-----------|-----------|-------|
| C0 vs C5 | 22.5/25 | 23.5/25 | +1.0 | C0 | C5 | YES |
| C1 vs C3 | 23.5/25 | 24.5/25 | +1.0 | C3 | C3 | no |
| C2 vs C3 | 22.5/25 | 24.5/25 | +2.0 | C3 | C3 | no |
| C3 vs C4 | 24.0/25 | 22.5/25 | -1.5 | C3 | C3 | no |
| C4 vs C5 (rep 1) | 23.5/25 | 21.0/25 | -2.5 | C4 | C4 | no |
| C4 vs C5 (rep 2) | 23.5/25 | 25.0/25 | +1.5 | C5 | C4 | YES |
| C4 vs C5 (rep 3) | 23.0/25 | 25.0/25 | +2.0 | C5 | C5 | no |

### Key Findings

1. **C3 is the strongest condition.** Lens-based multi-variant generation with simple merge consistently wins:
   - Beats C1 (multi-variant no lenses) by +1.0 with consistent preference
   - Beats C2 (best single lens variant) by +2.0 with consistent preference
   - Beats C4 (debate merge) by +1.5 with consistent preference

2. **C0 vs C5 is inconclusive.** Position bias detected (C0 preferred when in position A, C5 when in position A). Score delta is only +1.0 in favor of C5. The full pipeline does not definitively dominate the baseline on this task.

3. **C4 vs C5 is highly variable.** Across 3 repetitions (6 judge calls):
   - C4 average: 23.3/25, C5 average: 23.7/25 (delta +0.3)
   - Preference tally: C4=3, C5=3, tie=0
   - Position bias detected in 1/3 repetitions
   - The full pipeline (C5) does not clearly improve over debate-merge (C4)

4. **Debate merge (C4) underperforms simple merge (C3).** The subagent-debate strategy produced a plan that the judge consistently rated lower than the simpler merge output. This is notable -- the more complex merge strategy was counterproductive on this domain.

5. **Coverage breadth is the main differentiator.** C3 consistently scores 5.0 on coverageBreadth while C4 and C5 show more variance (4.0-5.0). The lens-based generation ensures broad coverage that the debate merge sometimes narrows.

### C4 vs C5: 3-Repetition Aggregate

| Metric | C4 | C5 |
|--------|-----|-----|
| Average total | 23.3/25 | 23.7/25 |
| Preference wins (of 6 runs) | 3 | 3 |
| Position bias occurrences | 1/3 repetitions |
| Verdict | **Statistically tied** |

---

## 2. Solution Discovery

The DeepFRI task has a known real-world solution: **Metagenomic-DeepFRI (mDeepFRI)** by the bioinf-mcb group, published in mSystems 2023. This serves as a ground-truth benchmark for whether the LLM-generated plans discover relevant prior work.

### Discovery Matrix

| Term | C0 | C1 | C2 | C3 | C4 | C5 |
|------|----|----|----|----|----|----|
| `Metagenomic-DeepFRI` | - | 10 | 19 | 27 | 5 | 5 |
| `mDeepFRI` | - | 13 | - | 27 | 39 | 20 |
| `MMseqs2` | 18 | 53 | 46 | 65 | 50 | 59 |
| `FoldComp` | - | 70 | 46 | 96 | 45 | 20 |
| `PyOpal` | - | 10 | 2 | 15 | 1 | 5 |
| `bioinf-mcb` | - | 5 | 6 | 9 | 3 | 6 |
| `metagenomic` | 4 | 9 | 18 | 23 | 14 | 22 |

### Discovery Findings

1. **C0 (baseline) only discovers MMseqs2.** It misses the entire mDeepFRI ecosystem (FoldComp, PyOpal, bioinf-mcb, Metagenomic-DeepFRI). MMseqs2 is a general bioinformatics tool likely in the LLM's training data; the mDeepFRI-specific toolchain is not.

2. **C1 (multi-variant) discovers the full ecosystem.** Generating multiple variants allows at least one variant to discover mDeepFRI and its components. FoldComp has 70 mentions across C1 variants.

3. **C3 (lens-merged) has the highest discovery density.** With 27 mentions of Metagenomic-DeepFRI, 27 of mDeepFRI, 96 of FoldComp, and 15 of PyOpal, the lens-based approach maximizes discovery of relevant prior work.

4. **C4 and C5 (debate/full pipeline) have lower discovery density than C3.** The debate merge and verification stages may condense or abstract away specific tool references, trading breadth of discovery for synthesis.

5. **The critical-review lens drives discovery.** In C2, the critical-review variant has the most mDeepFRI references (11 for Metagenomic-DeepFRI). The critical-review lens explicitly challenges assumptions and searches for existing solutions.

---

## 3. Selection Ceiling

Measures what fraction of disagreements can be resolved by simple selection vs. requiring genuine synthesis.

| Task | Comp | Trade-off | Arb | Uncon | Total | Ceiling | Synth |
|------|-----:|----------:|----:|------:|------:|--------:|------:|
| C4 | 11 | 5 | 1 | 3 | 20 | 75.0% | 25.0% |
| C5 | 7 | 9 | 1 | 3 | 20 | 55.0% | 45.0% |
| AGGREGATE | 18 | 14 | 2 | 6 | 40 | 65.0% | 35.0% |

### Interpretation

- **C4**: 75% of disagreements are resolvable by selection (complementary + arbitrary + uncontested), only 25% require trade-off synthesis. The debate merge operates mostly as a selection mechanism.
- **C5**: 55% selection ceiling, 45% synthesis requirement. The full pipeline (with pre-mortem/verification) surfaces more genuine trade-offs.
- **Aggregate**: 65% selection ceiling. Roughly 1/3 of all disagreements require actual trade-off reasoning, confirming that debate merge adds value beyond pure selection.

The shift from 75% to 55% selection ceiling between C4 and C5 indicates that the verification/pre-mortem stages in C5 identify additional trade-offs that the debate stage alone did not surface.

---

## 4. Cross-Cutting Observations

### The "best condition" depends on what you optimize for

| Goal | Best Condition | Rationale |
|------|---------------|-----------|
| Judge score | C3 (24.0-24.5/25) | Consistently highest rated, beats both simpler and more complex alternatives |
| Solution discovery | C3 (highest density) | Lens-based generation + simple merge preserves the most domain-specific references |
| Synthesis depth | C5 (45% synth) | Full pipeline surfaces the most genuine trade-offs |
| Cost efficiency | C0 (1 API call) | Baseline achieves 22.5/25 -- only 2 points below the best condition |

### DeepFRI vs DayTrader comparison

The DeepFRI domain differs from DayTrader in important ways:
- **Narrower solution space**: DeepFRI has a specific known solution (mDeepFRI), making discovery a testable outcome
- **More technical depth available**: The bioinformatics toolchain (MMseqs2, FoldComp, PyOpal) provides concrete technical anchors
- **Debate merge underperforms**: On DayTrader, debate merge added value; on DeepFRI, it reduced quality vs simple merge. This suggests domain sensitivity in the optimal merge strategy.

### Score compression at high end

All conditions score between 21.0 and 25.0 out of 25, indicating ceiling effects. The 1-5 Likert scale may lack granularity to distinguish between good and excellent plans in a domain where the LLM has strong background knowledge.
