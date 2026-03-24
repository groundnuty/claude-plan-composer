# CheckEval — DeepFRI v8 (Policy B: Rationale Only)

10 evaluation runs (5 judges x 2 plans)
Checklist: 35 items in 8 categories

## 1. Per-Plan Scores (Majority Vote)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| deepfri-v8-c0 | 21 | 14 | 21/35 | 60.0% |
| deepfri-v8-c3 | 23 | 12 | 23/35 | 65.7% |

### Raw Per-Judge Scores

| Plan | sonnet | opus | gemini | gpt4o | o3 | Avg |
|------|------|------|------|------|------|-----|
| deepfri-v8-c0 | 16 | 23 | 20 | 21 | 22 | 20.4 |
| deepfri-v8-c3 | 21 | 25 | 23 | 27 | 23 | 23.8 |

## 2. Per-Category Breakdown (Majority Vote)

| Category | deepfri-v8-c0 | deepfri-v8-c3 |
|----------|------|------|
| architecture-decisions | 4/5 | 5/5 |
| cost-and-resources | 3/4 | 3/4 |
| data-management | 0/5 | 1/5 |
| domain-specific | 4/5 | 4/5 |
| error-handling | 2/4 | 2/4 |
| implementation-sequencing | 2/4 | 2/4 |
| operational-concerns | 4/4 | 4/4 |
| testing-and-validation | 2/4 | 2/4 |

## 3. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 42 | 60.0% |
| 4/5 | 19 | 27.1% |
| 3/5 | 9 | 12.9% |
| <= 2/5 (split) | 0 | 0.0% |
| **Total** | **70** | |

## 4. Discriminating Items (C0=NO, C3=YES by majority vote)

| # | Category | Question | C0 | C3 |
|---|----------|----------|----|----|
| 5 | architecture-decisions | Does the plan define two distinct execution paths for CPU-only and GPU-enabled h... | NO | YES |
| 9 | data-management | Does the plan describe the output format for GO term annotations specifying the ... | NO | YES |

