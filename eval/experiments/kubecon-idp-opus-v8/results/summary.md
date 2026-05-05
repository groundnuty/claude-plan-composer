# KubeCon IDP v8 Results Summary

**Task:** Backend-First Internal Developer Platform design for 15-person team on AWS + SOC2
**Date:** 2026-03-25
**Generation model:** Claude Opus 4 (1M context)
**Config:** v8 standard — default lenses + critical-review, Policy B, 300 turns

## Plans Generated

| Plan | Turns | Cost | Size |
|------|-------|------|------|
| C0 (baseline) | 14 | $0.52 | 57KB |
| C3-security | - | $0.85 | 39KB |
| C3-maintainability | - | $0.87 | 45KB |
| C3-performance | - | $0.92 | 30KB |
| C3-critical-review | - | $1.03 | 49KB |
| C3-simple merge | 11 | $3.27 | 82KB |
| C3-teams merge | 53 | $18.56 | 67KB |

Diversity score: 0.96 (jaccard: 0.97, entropy: 0.95)

## Likert Judge Results (10 dimensions, /100)

### C0 vs C3-simple (C3 wins consistently)

| Judge | C0 | C3-simple | Delta | Position Bias |
|-------|-----|-----------|-------|---------------|
| Sonnet | 75.0 | 93.0 | +18.0 | None |
| Opus | 68.0 | 93.0 | +25.0 | None |
| **Average** | **71.5** | **93.0** | **+21.5** | |

C3 wins on all 10 dimensions in both judges. Largest deltas: scalabilityDesign (+3.5 Opus), riskMitigation (+3.5 Opus), coverageBreadth (+3.5 Opus).

### C3-simple vs C3-teams (inconclusive)

| Judge | C3-simple | C3-teams | Delta | Position Bias |
|-------|-----------|----------|-------|---------------|
| Sonnet | 90.0 | 88.0 | -2.0 | DETECTED |
| Opus | 87.5 | 87.5 | 0.0 | DETECTED |

Both judges show position bias. Scores nearly identical. Consistent with prior finding: merge strategy does not matter for Likert judges.

## Specificity CheckEval Results (35 items, 5 judges)

### Per-Plan Scores (Majority Vote)

| Plan | Score | % |
|------|-------|---|
| C0 | 29/35 | 82.9% |
| C3-simple | 25/35 | 71.4% |
| C3-teams | 24/35 | 68.6% |

### Raw Per-Judge Scores

| Plan | Sonnet | Opus | Gemini | GPT-4o | o3 | Avg |
|------|--------|------|--------|--------|-----|-----|
| C0 | 25 | 31 | 24 | 29 | 21 | 26.0 |
| C3-simple | 16 | 27 | 21 | 33 | 25 | 24.4 |
| C3-teams | 21 | 26 | 26 | 28 | 24 | 25.0 |

### Notable: C0 outscores C3 on specificity

This reversal (C0 > C3 on CheckEval while C3 >> C0 on Likert) is consistent with a known pattern:
- **Likert measures breadth and quality** — C3 wins because lens-guided plans cover more dimensions more deeply
- **CheckEval measures specificity** — C0 can score higher because a single focused agent may provide more concrete details (numbers, configs, exact tool versions) in the areas it covers, while C3's merged plan may trade specific detail for broader coverage
- The greenfield nature of this task (no source code to ground plans) may amplify this: C0 picks one approach and specifies it deeply, while C3 synthesizes across 4 perspectives which can dilute specificity

### Inter-Judge Agreement

| Level | Count | % |
|-------|-------|---|
| 5/5 (unanimous) | 59 | 56.2% |
| 4/5 | 23 | 21.9% |
| 3/5 | 23 | 21.9% |
| <= 2/5 (split) | 0 | 0.0% |

Strong agreement: 78.1% at 4/5 or above. No split decisions.

### Per-Category Breakdown

| Category | C0 | C3-simple | C3-teams |
|----------|-----|-----------|----------|
| infrastructure-architecture | 4/4 | 4/4 | 4/4 |
| security-compliance | 5/5 | 5/5 | 5/5 |
| developer-experience | 4/5 | 4/5 | 4/5 |
| cost-operations | 3/4 | 3/4 | 3/4 |
| implementation-sequencing | 3/4 | 3/4 | 3/4 |
| migration-strategy | 2/4 | 3/4 | 3/4 |
| multi-cloud-readiness | 3/4 | 1/4 | 0/4 |
| testing-validation | 5/5 | 2/5 | 2/5 |

Key differences:
- **multi-cloud-readiness**: C0 (3/4) >> C3-simple (1/4) >> C3-teams (0/4)
- **testing-validation**: C0 (5/5) >> C3 (2/5)
- **migration-strategy**: C3 (3/4) > C0 (2/4)

## Human Eval Copies

| File | Plan |
|------|------|
| plan-A.md | C3-simple (source tags stripped) |
| plan-B.md | C0 (baseline) |
| plan-C.md | C3-teams (source tags stripped) |

## Cost Summary

| Phase | Cost |
|-------|------|
| C0 generation | $0.52 |
| C3 generation (4 lenses) | $3.68 |
| C3-simple merge | $3.27 |
| C3-teams merge | $18.56 |
| Checklist generation (3 models + merge) | ~$1.50 |
| Likert judges (4 comparisons x 2 runs) | ~$3.00 |
| CheckEval (15 evaluations) | ~$5.00 |
| **Total** | **~$35.53** |
