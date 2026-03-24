# CheckEval — DayTrader v8 (Standardized Config)

6 evaluation runs (5 judges x 3 plans)
Checklist: 35 items in 8 categories

## 1. Per-Plan Scores (Majority Vote)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| daytrader-v8-c0 | 26 | 9 | 26/35 | 74.3% |
| daytrader-v8-c3-simple | 25 | 10 | 25/35 | 71.4% |
| daytrader-v8-c3-teams | 26 | 9 | 26/35 | 74.3% |

### Raw Per-Judge Scores

| Plan | sonnet | opus | Avg |
|------|------|------|-----|
| daytrader-v8-c0 | 13 | 26 | 19.5 |
| daytrader-v8-c3-simple | 21 | 23 | 22.0 |
| daytrader-v8-c3-teams | 18 | 25 | 21.5 |

## 2. Per-Category Breakdown (Majority Vote)

| Category | daytrader-v8-c0 | daytrader-v8-c3-simple | daytrader-v8-c3-teams |
|----------|------|------|------|
| architecture-decisions | 5/5 | 3/5 | 4/5 |
| cost-and-resources | 1/4 | 2/4 | 2/4 |
| data-management | 4/5 | 5/5 | 5/5 |
| domain-specific | 4/5 | 3/5 | 4/5 |
| error-handling | 2/4 | 3/4 | 2/4 |
| implementation-sequencing | 5/5 | 4/5 | 4/5 |
| operational-concerns | 3/3 | 1/3 | 2/3 |
| testing-and-validation | 2/4 | 4/4 | 3/4 |

## 3. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 0 | 0.0% |
| 4/5 | 0 | 0.0% |
| 3/5 | 0 | 0.0% |
| <= 2/5 (split) | 105 | 100.0% |
| **Total** | **105** | |

## 4. Discriminating Items (C0=NO, C3-simple=YES by majority vote)

| # | Category | Question | C0 | C3-simple |
|---|----------|----------|----|-----------|
| 10 | data-management | Does the plan describe the COBOL settlement system adapter with: (a) the exact f... | NO | YES |
| 11 | error-handling | Does the plan define at least 3 specific failure scenarios (e.g., quote service ... | NO | YES |
| 13 | error-handling | Does the plan define Kubernetes liveness and readiness probe configurations for ... | NO | YES |
| 15 | cost-and-resources | For at least 3 proposed microservices, does the plan specify the exact CPU (e.g.... | NO | YES |
| 17 | cost-and-resources | Does the plan define Horizontal Pod Autoscaler (HPA) or equivalent autoscaling r... | NO | YES |
| 26 | testing-and-validation | Does the plan include contract testing between microservices — naming the tool (... | NO | YES |
| 27 | testing-and-validation | Does the plan specify chaos engineering or resilience testing that names at leas... | NO | YES |

