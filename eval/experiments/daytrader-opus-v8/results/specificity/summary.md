# CheckEval — DayTrader v8 (Standardized Config)

15 evaluation runs (5 judges x 3 plans)
Checklist: 35 items in 8 categories

## 1. Per-Plan Scores (Majority Vote)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| daytrader-v8-c0 | 13 | 22 | 13/35 | 37.1% |
| daytrader-v8-c3-simple | 22 | 13 | 22/35 | 62.9% |
| daytrader-v8-c3-teams | 23 | 12 | 23/35 | 65.7% |

### Raw Per-Judge Scores

| Plan | sonnet | opus | gemini | gpt4o | o3 | Avg |
|------|------|------|------|------|------|-----|
| daytrader-v8-c0 | 13 | 26 | 15 | 23 | 14 | 18.2 |
| daytrader-v8-c3-simple | 21 | 23 | 16 | 30 | 19 | 21.8 |
| daytrader-v8-c3-teams | 18 | 25 | 19 | 29 | 24 | 23.0 |

## 2. Per-Category Breakdown (Majority Vote)

| Category | daytrader-v8-c0 | daytrader-v8-c3-simple | daytrader-v8-c3-teams |
|----------|------|------|------|
| architecture-decisions | 2/5 | 3/5 | 4/5 |
| cost-and-resources | 1/4 | 2/4 | 2/4 |
| data-management | 4/5 | 5/5 | 5/5 |
| domain-specific | 2/5 | 2/5 | 3/5 |
| error-handling | 0/4 | 2/4 | 1/4 |
| implementation-sequencing | 3/5 | 3/5 | 4/5 |
| operational-concerns | 1/3 | 1/3 | 1/3 |
| testing-and-validation | 0/4 | 4/4 | 3/4 |

## 3. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 48 | 45.7% |
| 4/5 | 31 | 29.5% |
| 3/5 | 26 | 24.8% |
| <= 2/5 (split) | 0 | 0.0% |
| **Total** | **105** | |

## 4. Discriminating Items (C0=NO, C3-simple=YES by majority vote)

| # | Category | Question | C0 | C3-simple |
|---|----------|----------|----|-----------|
| 3 | architecture-decisions | Does the plan define the circuit-breaker configuration for inter-service calls w... | NO | YES |
| 4 | architecture-decisions | Does the plan specify the real-time market data streaming technology (e.g., Kafk... | NO | YES |
| 10 | data-management | Does the plan describe the COBOL settlement system adapter with: (a) the exact f... | NO | YES |
| 13 | error-handling | Does the plan define Kubernetes liveness and readiness probe configurations for ... | NO | YES |
| 14 | error-handling | Does the plan address data inconsistency detection between the monolith and micr... | NO | YES |
| 15 | cost-and-resources | For at least 3 proposed microservices, does the plan specify the exact CPU (e.g.... | NO | YES |
| 17 | cost-and-resources | Does the plan define Horizontal Pod Autoscaler (HPA) or equivalent autoscaling r... | NO | YES |
| 23 | implementation-sequencing | Does the plan include a dependency diagram or table that maps the proposed order... | NO | YES |
| 24 | testing-and-validation | Does the plan specify at least 3 types of tests (e.g., contract tests, integrati... | NO | YES |
| 25 | testing-and-validation | Does the plan define a performance benchmark that specifies: (a) the target thro... | NO | YES |
| 26 | testing-and-validation | Does the plan include contract testing between microservices — naming the tool (... | NO | YES |
| 27 | testing-and-validation | Does the plan specify chaos engineering or resilience testing that names at leas... | NO | YES |
| 30 | operational-concerns | Does the plan address secret management and service-to-service authentication — ... | NO | YES |

