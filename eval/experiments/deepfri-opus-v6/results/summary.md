# DeepFRI v6 — Rich Knowledge Base Experiment Results

**Date:** 2026-03-21
**Issue:** #292
**Hypothesis:** F49 — Curated domain knowledge amplifies plan quality

## Experiment Design

| Aspect | v5 (#269) | v6 (this) |
|--------|-----------|-----------|
| Lenses | Default 4 | Default 4 (same) |
| work_dir | DeepFRI source only | DeepFRI source + curated domain knowledge |
| Domain knowledge | None | Papers, architecture docs, key source files |
| Blocklist | Hard constraint | None (knowledge is the input) |
| Refinement | Yes | Yes |

**Domain knowledge contents:**
- `INDEX.md` — reading order guide
- `architecture-and-decisions.md` — 455-line structured analysis of the existing solution
- `key-source-files/` — 6 key Python files (pipeline, alignment, contact_map, cli, mmseqs, database)
- `gligorijevic2021-deepfri-nature-comms.pdf` — original DeepFRI paper
- `maranga2023-metagenome-annotation.pdf` — metagenomics workflow paper

## Generation Costs

| Condition | Turns | Cost |
|-----------|-------|------|
| C0 (baseline) | 36 | $1.08 |
| C3 security | 24 | $0.89 |
| C3 maintainability | 45 | $1.23 |
| C3 performance | 41 | $1.10 |
| C3 critical-review | 56 | $1.94 |
| C3-simple merge | 64 | $6.86 |
| C3-teams merge | 120 | $8.28 |
| **Total generation + merge** | | **~$21.4** |

## 1. Pairwise Judge Results (Sonnet, 10-dim, /100)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v6 vs C3-v6-simple | 67.5 | 91.5 | **+24.0** | **C3-v6-simple** |
| 2 | C3-simple-v6 vs C3-teams-v6 | 87.0 | 89.5 | +2.5 | Inconclusive (bias) |
| 3 | C3-v5 (no knowledge) vs C3-v6 (rich knowledge) | 80.5 | 88.0 | **+7.5** | **C3-v6-richknowledge** |

### Key finding: Knowledge amplifier (F49)
C3-v6 (with domain knowledge) scores 88.0 vs C3-v5 (without) at 80.5 — a **+7.5 point improvement** from adding curated domain knowledge. No position bias detected.

### C3 >> C0 still holds
C3-v6-simple (91.5) >> C0-v6 (67.5) — **+24.0 delta**, consistent across both runs. This is the largest C3>C0 gap observed across all experiments.

### Merge strategy: inconclusive
C3-simple (87.0) vs C3-teams (89.5) — position bias detected, consistent with prior finding that merge strategy doesn't reliably differentiate.

## 2. CheckEval Results (2 judges: Sonnet + Opus)

| Plan | Majority Vote | % | Sonnet | Opus | Avg |
|------|-------------|---|--------|------|-----|
| C0-v6 | 17/30 | 56.7% | 12 | 17 | 14.5 |
| C3-simple-v6 | 20/30 | 66.7% | 17 | 20 | 18.5 |
| C3-teams-v6 | 20/30 | 66.7% | 18 | 19 | 18.5 |

Note: Only 2 of 5 judges ran (Gemini, GPT-4o, o3 skipped — API keys not configured).

### Category breakdown (majority vote)

| Category | C0 | C3-simple | C3-teams |
|----------|----|-----------|----------|
| configuration-values | 3/4 | 3/4 | 3/4 |
| cost-analysis | 0/4 | 0/4 | 0/4 |
| error-handling | 2/4 | 3/4 | 3/4 |
| implementation-sequencing | 4/4 | 4/4 | 4/4 |
| monitoring-operations | 0/3 | 0/3 | 0/3 |
| reasoning-quality | 3/3 | 3/3 | 3/3 |
| technology-decisions | 2/4 | 4/4 | 4/4 |
| testing-validation | 3/4 | 3/4 | 3/4 |

### Discriminating items (C0=NO, C3=YES)
- #2: Technology alternative comparison with pros/cons
- #3: Invalidation assumptions for technology choices
- #11: In-flight data handling during failures

## 3. v5 vs v6 Comparison

| Metric | v5 (no knowledge) | v6 (rich knowledge) | Delta |
|--------|-------------------|---------------------|-------|
| C3-simple judge score (/100) | 80.5 | 88.0 | +7.5 |
| C0 CheckEval (majority) | N/A | 17/30 (56.7%) | - |
| C3-simple CheckEval (majority) | N/A | 20/30 (66.7%) | - |
| C3-teams CheckEval (majority) | N/A | 20/30 (66.7%) | - |

## 4. Interpretation

### F49 (Knowledge Amplifier): SUPPORTED
- v6 plans consistently score higher than v5 on pairwise judges (+7.5/100)
- Plans reference specific domain knowledge (mDeepFRI architecture, MMseqs2, FoldComp, PyOpal)
- Domain knowledge enables concrete parameters and implementation details

### C3 >> C0: STRONGEST SIGNAL YET
- +24.0/100 on pairwise judges (largest observed across all experiments)
- +3/30 on CheckEval majority vote (C3-simple: 20/30 vs C0: 17/30)
- Multi-lens decomposition extracts more value from rich domain knowledge

### Merge strategy: NO DIFFERENCE
- Simple (87.0) vs teams (89.5) — position bias detected
- CheckEval identical: both 20/30
- Consistent with prior findings across STAR and DeepFRI v4/v5

### Cost-analysis and monitoring gaps persist
- All plans score 0/4 on cost-analysis and 0/3 on monitoring-operations
- These categories remain the hardest for all conditions — systematic weakness

## 5. Human Eval Copies

| File | Source | Lines |
|------|--------|-------|
| human-eval/plan-A.md | C3-simple merged | 1516 |
| human-eval/plan-B.md | C0 baseline | 892 |
| human-eval/plan-C.md | C3-teams merged | 1341 |

All anonymized (header normalized, appendix stripped, no source tags).

## 6. Diversity

C3 generation diversity: composite=0.81 (jaccard=0.67, entropy=0.95) — good lens diversity.
