# STAR Task-Specific CheckEval Results

5 judges x 3 plans = 15 evaluation runs
Checklist: 57 task-specific items in 8 categories

## 1. Per-Plan Scores (Majority Vote)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| star-c0 | 50 | 7 | 50/57 | 87.7% |
| star-c3-simple | 57 | 0 | 57/57 | 100.0% |
| star-c3-teams | 57 | 0 | 57/57 | 100.0% |

## 2. Raw Per-Judge Scores

| Plan | sonnet | opus | gemini | gpt4o | o3 | Avg |
|------|------|------|------|------|------|-----|
| star-c0 | 42 | 50 | 50 | 50 | 48 | 48.0 |
| star-c3-simple | 56 | 56 | 56 | 52 | 56 | 55.2 |
| star-c3-teams | 57 | 57 | 55 | 49 | 56 | 54.8 |

## 3. Per-Category Breakdown (Majority Vote)

| Category | star-c0 | star-c3-simple | star-c3-teams |
|----------|------|------|------|
| architecture-decisions | 7/7 | 7/7 | 7/7 |
| cost-and-resources | 9/9 | 9/9 | 9/9 |
| data-management | 6/7 | 7/7 | 7/7 |
| domain-specific | 6/7 | 7/7 | 7/7 |
| error-handling | 9/9 | 9/9 | 9/9 |
| implementation-sequencing | 5/5 | 5/5 | 5/5 |
| operational-concerns | 5/7 | 7/7 | 7/7 |
| testing-and-validation | 3/6 | 6/6 | 6/6 |

## 4. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 141 | 82.5% |
| 4/5 | 22 | 12.9% |
| 3/5 | 8 | 4.7% |
| <= 2/5 (split) | 0 | 0.0% |
| **Total** | **171** | |

## 5. Comparison with Generic CheckEval

| Plan | Task-Specific | Generic | Delta |
|------|---------------|---------|-------|
| star-c0 | 87.7% | 63% | +24.7pp |
| star-c3-simple | 100.0% | 83% | +17.0pp |
| star-c3-teams | 100.0% | 87% | +13.0pp |

## 6. Top Discriminating Items (C0=NO, C3=YES)

| # | Category | Question | C0 | C3-simple | C3-teams |
|---|----------|----------|----|-----------|----------|
| 14 | data-management | Does the plan include a schema design for the intermediate and final datasets to... | NO | YES | YES |
| 38 | testing-and-validation | Does the plan specify how to verify that the AWS pipeline produces results consi... | NO | YES | YES |
| 40 | testing-and-validation | Does the plan include validation of the final normalized expression matrices for... | NO | YES | YES |
| 43 | testing-and-validation | Does the testing strategy include processing samples that represent edge cases, ... | NO | YES | YES |
| 46 | operational-concerns | Does the plan describe how an operator can safely stop and resume the entire bat... | NO | YES | YES |
| 49 | operational-concerns | Does the plan address AWS service quotas or limits that could constrain the numb... | NO | YES | YES |
| 55 | domain-specific | Does the plan address potential batch effects from processing samples under diff... | NO | YES | YES |

