# CheckEval v1 — Binary Checklist on Piotrek v1 STAR Plans

5 judges x 3 plans = 15 evaluation runs
Checklist: 30 items in 8 categories

## 1. Per-Plan Scores (Majority Vote >= 3/5 judges)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| star-v1-c0 | 20 | 10 | 20/30 | 66.7% |
| star-v1-c3-simple | 24 | 6 | 24/30 | 80.0% |
| star-v1-c3-teams | 21 | 9 | 21/30 | 70.0% |

### Raw Per-Judge Scores

| Plan | Sonnet | Opus | Gemini | GPT-4o | o3 | Avg |
|------|--------|------|--------|--------|-----|-----|
| star-v1-c0 | 16 | 22 | 21 | 19 | 20 | 19.6 |
| star-v1-c3-simple | 19 | 24 | 25 | 26 | 23 | 23.4 |
| star-v1-c3-teams | 14 | 22 | 25 | 20 | 21 | 20.4 |

## 2. v1 vs v3 Comparison (Majority Vote)

| Condition | v1 Score | v3 Score | v1 % | v3 % | Delta |
|-----------|----------|----------|------|------|-------|
| C0 (baseline) | 20/30 | 19/30 | 66.7% | 63.3% | +1 |
| C3-simple | 24/30 | 25/30 | 80.0% | 83.3% | -1 |
| C3-teams | 21/30 | 26/30 | 70.0% | 86.7% | -5 |

### C3>C0 Gap Comparison

| Gap | v1 | v3 |
|-----|-----|-----|
| C3-simple minus C0 | +4 | +6 |
| C3-teams minus C0 | +1 | +7 |
| Teams minus simple | -3 | +1 |

## 3. Per-Category Breakdown (Majority Vote)

| Category | star-v1-c0 | star-v1-c3-simple | star-v1-c3-teams |
|----------|------|------|------|
| configuration-values | 3/4 | 4/4 | 2/4 |
| cost-analysis | 4/4 | 4/4 | 4/4 |
| error-handling | 3/4 | 3/4 | 3/4 |
| implementation-sequencing | 1/4 | 3/4 | 2/4 |
| monitoring-operations | 1/3 | 2/3 | 2/3 |
| reasoning-quality | 3/3 | 3/3 | 3/3 |
| technology-decisions | 2/4 | 2/4 | 2/4 |
| testing-validation | 3/4 | 3/4 | 3/4 |

## 4. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 45 | 50.0% |
| 4/5 | 28 | 31.1% |
| 3/5 | 17 | 18.9% |
| <= 2/5 (split) | 0 | 0.0% |
| **Total** | **90** | |

## 5. Discriminating Items (C0=NO, C3=YES by majority vote)

| # | Category | Question | C0 | C3-simple | C3-teams |
|---|----------|----------|----|-----------|----------|
| 8 | configuration-values | Does the plan state the exact names and expected value formats for all new envir... | NO | YES | NO |
| 17 | implementation-sequencing | Does the plan define an ordered sequence of implementation steps with explicit d... | NO | YES | YES |
| 20 | implementation-sequencing | Does the plan specify the exact files, modules, or components to create or modif... | NO | YES | NO |
| 27 | monitoring-operations | Does the plan specify log formats, structured field names, and retention periods... | NO | YES | YES |

## 6. Key Finding: Does teams beat simple on v1?

**NO** — simple (24/30) beats teams (21/30) by +3 on v1 plans.

For comparison, on v3 plans: teams (26/30) vs simple (25/30), delta = +1.

