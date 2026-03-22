# DAYTRADER Task-Specific CheckEval Results

5 judges x 3 plans = 15 evaluation runs
Checklist: 58 task-specific items in 8 categories

## 1. Per-Plan Scores (Majority Vote)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| daytrader-c0 | 47 | 11 | 47/58 | 81.0% |
| daytrader-c3-simple | 52 | 6 | 52/58 | 89.7% |
| daytrader-c3-teams | 54 | 4 | 54/58 | 93.1% |

## 2. Raw Per-Judge Scores

| Plan | sonnet | opus | gemini | gpt4o | o3 | Avg |
|------|------|------|------|------|------|-----|
| daytrader-c0 | 36 | 46 | 46 | 51 | 47 | 45.2 |
| daytrader-c3-simple | 37 | 52 | 52 | 54 | 52 | 49.4 |
| daytrader-c3-teams | 54 | 51 | 50 | 55 | 54 | 52.8 |

## 3. Per-Category Breakdown (Majority Vote)

| Category | daytrader-c0 | daytrader-c3-simple | daytrader-c3-teams |
|----------|------|------|------|
| architecture-decisions | 10/10 | 10/10 | 10/10 |
| cost-and-resources | 1/6 | 4/6 | 5/6 |
| data-management | 7/8 | 7/8 | 8/8 |
| domain-specific | 4/6 | 5/6 | 5/6 |
| error-handling | 5/6 | 5/6 | 5/6 |
| implementation-sequencing | 8/8 | 8/8 | 8/8 |
| operational-concerns | 5/6 | 5/6 | 5/6 |
| testing-and-validation | 7/8 | 8/8 | 8/8 |

## 4. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 115 | 66.1% |
| 4/5 | 42 | 24.1% |
| 3/5 | 17 | 9.8% |
| <= 2/5 (split) | 0 | 0.0% |
| **Total** | **174** | |

## 5. Comparison with Generic CheckEval

| Plan | Task-Specific | Generic | Delta |
|------|---------------|---------|-------|
| daytrader-c0 | 81.0% | 40% | +41.0pp |
| daytrader-c3-simple | 89.7% | 53% | +36.7pp |
| daytrader-c3-teams | 93.1% | 60% | +33.1pp |

## 6. Top Discriminating Items (C0=NO, C3=YES)

| # | Category | Question | C0 | C3-simple | C3-teams |
|---|----------|----------|----|-----------|----------|
| 17 | data-management | Does the plan address schema versioning or migration tooling for independent ser... | NO | NO | YES |
| 25 | cost-and-resources | Does the plan address the infrastructure cost implications of running both the m... | NO | YES | YES |
| 28 | cost-and-resources | Does the plan consider the operational overhead of managing multiple databases i... | NO | NO | YES |
| 29 | cost-and-resources | Does the plan address the resource requirements for the observability stack (dis... | NO | YES | YES |
| 30 | cost-and-resources | Does the plan's resource estimation account for the overhead of maintaining geog... | NO | YES | YES |
| 45 | testing-and-validation | Does the plan describe how the integration with the legacy batch settlement syst... | NO | YES | YES |
| 57 | domain-specific | Does the plan address the data locality tension between placing compute near use... | NO | YES | YES |

