# DEEPFRI Task-Specific CheckEval Results

5 judges x 3 plans = 15 evaluation runs
Checklist: 50 task-specific items in 8 categories

## 1. Per-Plan Scores (Majority Vote)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| deepfri-c0 | 41 | 9 | 41/50 | 82.0% |
| deepfri-c3-simple | 44 | 6 | 44/50 | 88.0% |
| deepfri-c3-teams | 47 | 3 | 47/50 | 94.0% |

## 2. Raw Per-Judge Scores

| Plan | sonnet | opus | gemini | gpt4o | o3 | Avg |
|------|------|------|------|------|------|-----|
| deepfri-c0 | 35 | 46 | 35 | 35 | 42 | 38.6 |
| deepfri-c3-simple | 36 | 45 | 45 | 49 | 44 | 43.8 |
| deepfri-c3-teams | 45 | 48 | 44 | 49 | 46 | 46.4 |

## 3. Per-Category Breakdown (Majority Vote)

| Category | deepfri-c0 | deepfri-c3-simple | deepfri-c3-teams |
|----------|------|------|------|
| architecture-decisions | 6/7 | 6/7 | 7/7 |
| cost-and-resources | 5/5 | 5/5 | 5/5 |
| data-management | 6/6 | 5/6 | 5/6 |
| domain-specific | 6/8 | 7/8 | 7/8 |
| error-handling | 2/6 | 5/6 | 5/6 |
| implementation-sequencing | 5/6 | 5/6 | 6/6 |
| operational-concerns | 5/5 | 5/5 | 5/5 |
| testing-and-validation | 6/7 | 6/7 | 7/7 |

## 4. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 105 | 70.0% |
| 4/5 | 30 | 20.0% |
| 3/5 | 15 | 10.0% |
| <= 2/5 (split) | 0 | 0.0% |
| **Total** | **150** | |

## 5. Comparison with Generic CheckEval

| Plan | Task-Specific | Generic | Delta |
|------|---------------|---------|-------|
| deepfri-c0 | 82.0% | 47% | +35.0pp |
| deepfri-c3-simple | 88.0% | 67% | +21.0pp |
| deepfri-c3-teams | 94.0% | 63% | +31.0pp |

## 6. Top Discriminating Items (C0=NO, C3=YES)

| # | Category | Question | C0 | C3-simple | C3-teams |
|---|----------|----------|----|-----------|----------|
| 7 | architecture-decisions | Does the plan address how the GCN architecture is adapted or supplemented to han... | NO | NO | YES |
| 14 | error-handling | Does the plan ensure that the failure of a single protein within a large batch (... | NO | YES | YES |
| 15 | error-handling | Does the plan describe how the pipeline handles proteins that fail structure loo... | NO | YES | YES |
| 17 | error-handling | Does the plan describe how to handle malformed or ambiguous input sequences (non... | NO | YES | YES |
| 27 | implementation-sequencing | Does the plan describe how the new scalable system will be developed and integra... | NO | NO | YES |
| 33 | testing-and-validation | Does the plan define quantitative accuracy targets (e.g., F-max, AUPR) for the d... | NO | NO | YES |
| 48 | domain-specific | Does the plan address the biological implications of using predicted versus expe... | NO | YES | YES |

