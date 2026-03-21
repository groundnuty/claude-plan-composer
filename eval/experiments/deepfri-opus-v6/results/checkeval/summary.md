# CheckEval — DeepFRI v6 (Rich Knowledge Base)

6 evaluation runs (5 judges x 3 plans)
Checklist: 30 items in 8 categories

## 1. Per-Plan Scores (Majority Vote)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| deepfri-v6-c0 | 17 | 13 | 17/30 | 56.7% |
| deepfri-v6-c3-simple | 20 | 10 | 20/30 | 66.7% |
| deepfri-v6-c3-teams | 20 | 10 | 20/30 | 66.7% |

### Raw Per-Judge Scores

| Plan | sonnet | opus | gemini | gpt4o | o3 | Avg |
|------|------|------|------|------|------|-----|
| deepfri-v6-c0 | 12 | 17 | - | - | - | 14.5 |
| deepfri-v6-c3-simple | 17 | 20 | - | - | - | 18.5 |
| deepfri-v6-c3-teams | 18 | 19 | - | - | - | 18.5 |

## 2. Per-Category Breakdown (Majority Vote)

| Category | deepfri-v6-c0 | deepfri-v6-c3-simple | deepfri-v6-c3-teams |
|----------|------|------|------|
| configuration-values | 3/4 | 3/4 | 3/4 |
| cost-analysis | 0/4 | 0/4 | 0/4 |
| error-handling | 2/4 | 3/4 | 3/4 |
| implementation-sequencing | 4/4 | 4/4 | 4/4 |
| monitoring-operations | 0/3 | 0/3 | 0/3 |
| reasoning-quality | 3/3 | 3/3 | 3/3 |
| technology-decisions | 2/4 | 4/4 | 4/4 |
| testing-validation | 3/4 | 3/4 | 3/4 |

## 3. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 0 | 0.0% |
| 4/5 | 0 | 0.0% |
| 3/5 | 0 | 0.0% |
| <= 2/5 (split) | 90 | 100.0% |
| **Total** | **90** | |

## 4. Discriminating Items (C0=NO, C3=YES by majority vote)

| # | Category | Question | C0 | C3-simple | C3-teams |
|---|----------|----------|----|-----------|----------|
| 2 | technology-decisions | For each primary technology chosen (e.g., database, message queue), does the pla... | NO | YES | YES |
| 3 | technology-decisions | Does the plan identify assumptions that would invalidate the chosen technology (... | NO | YES | YES |
| 11 | error-handling | Does the plan define what happens to in-flight data or partially completed opera... | NO | YES | YES |

