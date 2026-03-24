# DeepFRI v8: Policy B (Rationale Only, No Solution Code)

**Date:** 2026-03-24
**Task:** DeepFRI protein function prediction scalability redesign
**Generation model:** Claude Opus 4 (1M context)
**Policy:** B — rationale documents only, no solution source code
**Merge:** simple + refinement

## Overview

v8 tests whether removing solution code from domain knowledge affects plan quality.
- v7 (Policy A): original DeepFRI + full solution repo + papers + design rationale
- v8 (Policy B): original DeepFRI + design rationale + papers only (NO solution code)

## Generation Summary

| Config | Plan Lines | File Size |
|--------|-----------|-----------|
| C0 (baseline) | 669 | 36k |
| C3 merged (4 lenses) | 1,774 | 80k |

Diversity score: 0.95 (jaccard: 0.96, entropy: 0.95)

## Likert Judge Results (10 dims, /100)

### C0-v8 vs C3-v8

| Judge | C0-v8 | C3-v8 | Delta | Winner | Bias |
|-------|-------|-------|-------|--------|------|
| Sonnet | 74.0 | 97.5 | +23.5 | C3-v8 | None |
| Opus | 73.5 | 91.5 | +18.0 | C3-v8 | None |

C3 > C0 by +18 to +23.5 points. Consistent with prior experiments.

### C3-v7 (Policy A) vs C3-v8 (Policy B)

| Judge | C3-v7 | C3-v8 | Delta | Winner | Bias |
|-------|-------|-------|-------|--------|------|
| Sonnet | 72.0 | 93.5 | +21.5 | C3-v8 | None |
| Opus | 85.0 | 89.0 | +4.0 | C3-v8 | None |

**Key finding: Removing solution code does NOT hurt plan quality.**
C3-v8 (rationale only) outperforms C3-v7 (full solution code) by +4.0 (Opus) to +21.5 (Sonnet).

This is a surprising result. Possible explanations:
1. Rationale documents provide cleaner signal than raw solution code
2. Solution code may have overwhelmed the model with implementation details
3. The "why" (rationale) is more useful for planning than the "what" (code)

## Specificity CheckEval (35 items, 5 judges)

### Per-Plan Scores (Majority Vote)

| Plan | Score | % |
|------|-------|-----|
| C0-v8 | 21/35 | 60.0% |
| C3-v8 | 23/35 | 65.7% |

### Raw Per-Judge Scores

| Plan | Sonnet | Opus | Gemini | GPT-4o | o3 | Avg |
|------|--------|------|--------|--------|-----|-----|
| C0-v8 | 16 | 23 | 20 | 21 | 22 | 20.4 |
| C3-v8 | 21 | 25 | 23 | 27 | 23 | 23.8 |

C3 > C0 across all 5 judges. Delta: +3.4 avg (/35).

### Discriminating Items (C0=NO, C3=YES)

| # | Category | Question |
|---|----------|----------|
| 5 | architecture-decisions | Two distinct execution paths for CPU-only and GPU-enabled hardware |
| 9 | data-management | Output format for GO term annotations with fields and thresholds |

### Inter-Judge Agreement

| Level | Count | % |
|-------|-------|-----|
| 5/5 unanimous | 42 | 60.0% |
| 4/5 | 19 | 27.1% |
| 3/5 | 9 | 12.9% |
| <= 2/5 split | 0 | 0.0% |

87.1% agreement at 4/5 or better. Zero splits.

## Human Evaluation Copies

| File | Source |
|------|--------|
| plan-A.md | C3-simple merged (stripped [Source:] tags) |
| plan-B.md | C0 baseline |

## Cost

| Step | Cost |
|------|------|
| Lens generation | ~$0.10 |
| C0 generation | $0.69 |
| C3 generation (4 lenses) | $3.16 |
| Merge + refinement | $3.97 |
| Likert judges (8 runs) | ~$2.00 |
| CheckEval (10 runs) | ~$3.00 |
| **Total** | **~$12.92** |

## Conclusion

1. **C3 > C0 confirmed** — multi-lens plans outperform single-shot by +18-23.5 on Likert, +3.4 on CheckEval
2. **Policy B >= Policy A** — removing solution code does not degrade plan quality; may even improve it
3. **All 5 judges agree** — zero split votes, 87% at 4/5+ agreement
4. **No position bias** — consistent across all position-randomized Likert runs
