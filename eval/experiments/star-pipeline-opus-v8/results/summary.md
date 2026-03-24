# STAR v8 — Experiment Summary

**Date:** 2026-03-24
**Task:** STAR RNA-seq pipeline HPC-to-AWS cloud migration
**Generation model:** Claude Opus 4.6 (1M context)
**Knowledge base:** Policy B (domain papers — 3 published papers by Kica et al.)
**Merge model:** Claude Opus 4.6 (1M context), 300 turns
**Lenses:** 4 question-based, ISO 25010 grounded, enriched from domain knowledge

## Config

| Parameter | Value |
|---|---|
| Generation model | claude-opus-4-6 |
| Generation max_turns | 200 |
| Merge model | claude-opus-4-6[1m] |
| Merge max_turns | 300 |
| Merge strategy (primary) | simple + refinement |
| Merge strategy (secondary) | agent-teams + refinement |
| Merge dimensions | 5 (weighted: Infra+Portability:3, Fault+Reliability:3, Cost+Perf:2, Data:1, Migration:1) |
| Lenses | security, maintainability, performance, critical-review |
| Domain knowledge | 3 papers (Policy B), no solution code, no blocklist |

## Plans Generated

| Plan | Lines | Size |
|---|---|---|
| C0 (baseline) | 581 | 28 KB |
| C3-simple (merged) | 1208 | 60 KB |
| C3-teams (merged) | 1252 | 59 KB |

## Likert Judge Results (10 dimensions, /100)

### C0-v8 vs C3-simple-v8

| Judge | C0-v8 | C3-simple-v8 | Delta | Winner | Position Bias |
|---|---|---|---|---|---|
| Sonnet 4.6 | 77.5 | 97.0 | +19.5 | C3-simple | None |
| Opus | 70.5 | 94.5 | +24.0 | C3-simple | None |
| **Average** | **74.0** | **95.8** | **+21.8** | **C3-simple** | |

### C3-simple-v8 vs C3-teams-v8

| Judge | C3-simple | C3-teams | Delta | Winner | Position Bias |
|---|---|---|---|---|---|
| Sonnet 4.6 | 87.0 | 90.0 | +3.0 | Inconclusive (bias) | DETECTED |
| Opus | 85.5 | 89.0 | +3.5 | C3-teams | None |
| **Average** | **86.3** | **89.5** | **+3.3** | **C3-teams (marginal)** | |

## Specificity CheckEval Results (35 items, 5 judges)

### Per-Plan Scores (Majority Vote, 3/5+)

| Plan | Score | % |
|---|---|---|
| C0-v8 | 26/35 | 74.3% |
| C3-simple-v8 | 31/35 | 88.6% |
| C3-teams-v8 | 29/35 | 82.9% |

### Raw Per-Judge Scores

| Plan | Sonnet | Opus | Gemini | GPT-4o | o3 | Avg |
|---|---|---|---|---|---|---|
| C0-v8 | 19 | 27 | 23 | 26 | 24 | 23.8 |
| C3-simple-v8 | 26 | 33 | 28 | 27 | 32 | 29.2 |
| C3-teams-v8 | 26 | 33 | 29 | 25 | 30 | 28.6 |

### Inter-Judge Agreement

| Level | Count | % |
|---|---|---|
| 5/5 (unanimous) | 65 | 61.9% |
| 4/5 | 22 | 21.0% |
| 3/5 | 18 | 17.1% |
| <= 2/5 (split) | 0 | 0.0% |

### Discriminating Items (C0=NO, C3=YES by majority)

8 items discriminate between C0 and C3:
- S3 bucket layout with distinct prefix paths
- S3 lifecycle rules for intermediate cleanup
- Contaminated sample detection post-alignment
- Script reuse/adaptation from star_pipeline/
- IAM roles and security configurations
- DESeq2 normalization workflow details
- Strandedness detection problem
- Tool version numbers (SRA Toolkit, STAR, R/DESeq2)
- fasterq-dump parameters

## Key Findings

1. **C3 >> C0 on both metrics**: +21.8/100 Likert (avg), +14.3pp specificity. Strongest C3>C0 delta across all tasks.
2. **C3-teams slightly edges C3-simple**: +3.3/100 Likert (marginal), but C3-simple wins on specificity (88.6% vs 82.9%).
3. **Domain papers drove rich lenses**: Enriched lenses reference specific benchmarks (r7a.2xlarge, 29.5 GiB index, 138 Spot interruptions) from Kica et al. papers.
4. **High inter-judge agreement**: 61.9% unanimous (5/5), no split votes. Consistent signal across all 5 judge families.
5. **Domain-specific items are the biggest discriminator**: C3 answers 6/6 domain-specific items vs C0's 2/6.

## Costs

| Component | Cost |
|---|---|
| C0 generation | $0.65 |
| C3 generation (4 lenses) | $3.25 |
| C3 simple merge | $5.84 |
| C3 teams merge | $28.18 |
| Likert judges (8 runs) | ~$3 |
| CheckEval (15 runs) | ~$5 |
| Lens generation | ~$1 |
| **Total** | **~$47** |

## Human Eval Copies

| File | Plan | Lines |
|---|---|---|
| plan-A.md | C3-simple (anonymized) | 1170 |
| plan-B.md | C0 baseline | 581 |
| plan-C.md | C3-teams (anonymized) | 1239 |

All source tags, lens names, and merge strategy identifiers stripped.
