# DAYTRADER Specificity CheckEval Results

5 judges x 3 plans = 15 evaluation runs
Checklist: 35 specificity items in 8 categories

## 1. Per-Plan Scores (Majority Vote)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| daytrader-c0 | 12 | 23 | 12/35 | 34.3% |
| daytrader-c3-simple | 19 | 16 | 19/35 | 54.3% |
| daytrader-c3-teams | 17 | 18 | 17/35 | 48.6% |

## 2. Raw Per-Judge Scores

| Plan | sonnet-4-6 | opus | gemini | gpt4o | o3 | Avg |
|------|------|------|------|------|------|-----|
| daytrader-c0 | 8 | 13 | 15 | 33 | 10 | 15.8 |
| daytrader-c3-simple | 11 | 19 | 17 | 15 | 22 | 16.8 |
| daytrader-c3-teams | 8 | 16 | 17 | 29 | 22 | 18.4 |

## 3. Per-Category Breakdown (Majority Vote)

| Category | daytrader-c0 | daytrader-c3-simple | daytrader-c3-teams |
|----------|------|------|------|
| architecture-decisions | 1/5 | 1/5 | 2/5 |
| cost-and-resources | 2/4 | 2/4 | 2/4 |
| data-management | 3/5 | 4/5 | 3/5 |
| domain-specific | 2/5 | 3/5 | 2/5 |
| error-handling | 0/4 | 0/4 | 0/4 |
| implementation-sequencing | 3/5 | 3/5 | 2/5 |
| operational-concerns | 1/3 | 2/3 | 2/3 |
| testing-and-validation | 0/4 | 4/4 | 4/4 |

## 4. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 27 | 25.7% |
| 4/5 | 47 | 44.8% |
| 3/5 | 31 | 29.5% |
| <= 2/5 (split) | 0 | 0.0% |
| **Total** | **105** | |

## 5. Comparison with Previous CheckEval Versions

| Plan | Specificity v2 | Task-Specific v1 | Generic v0 |
|------|----------------|------------------|------------|
| daytrader-c0 | 34.3% | 81.0% | 40% |
| daytrader-c3-simple | 54.3% | 89.7% | 53% |
| daytrader-c3-teams | 48.6% | 93.1% | 60% |

## 6. Gap Stability (C3>C0) Across Judges

| Judge | C0 | C3-simple | C3-teams | C3s-C0 gap | C3t-C0 gap |
|-------|-----|-----------|----------|------------|------------|
| sonnet-4-6 | 8 | 11 | 8 | +3 | +0 |
| opus | 13 | 19 | 16 | +6 | +3 |
| gemini | 15 | 17 | 17 | +2 | +2 |
| gpt4o | 33 | 15 | 29 | -18 | -4 |
| o3 | 10 | 22 | 22 | +12 | +12 |

## 7. Top Discriminating Items (C0=NO, C3=YES)

| # | Category | Question | C0 | C3-simple | C3-teams |
|---|----------|----------|----|-----------|----------|
| 4 | architecture-decisions | Does the plan specify the real-time market data streaming technology (e.g., Kafka, NATS, Pulsar) and... | NO | YES | YES |
| 8 | data-management | Does the plan specify how GDPR data residency is enforced, including: (a) which specific data fields... | NO | YES | YES |
| 9 | data-management | Does the plan specify a distributed transaction pattern (e.g., Saga, TCC) for the 'buy order' proces... | NO | YES | NO |
| 15 | cost-and-resources | For at least 3 proposed microservices, does the plan specify the exact CPU (e.g., '500m') and Memory... | NO | YES | YES |
| 22 | implementation-sequencing | Does the plan define a parallel-run validation phase where both monolith and microservice process re... | NO | YES | NO |
| 24 | testing-and-validation | Does the plan specify at least 3 types of tests (e.g., contract tests, integration tests, chaos test... | NO | YES | YES |
| 25 | testing-and-validation | Does the plan define a performance benchmark that specifies: (a) the target throughput in requests p... | NO | YES | YES |
| 26 | testing-and-validation | Does the plan include contract testing between microservices — naming the tool (e.g., Pact, Spring C... | NO | YES | YES |
| 27 | testing-and-validation | Does the plan specify chaos engineering or resilience testing that names at least 2 specific fault i... | NO | YES | YES |
| 30 | operational-concerns | Does the plan address secret management and service-to-service authentication — naming the specific ... | NO | YES | YES |
| 33 | domain-specific | Does the plan specify how account balance consistency is maintained when orders execute across the d... | NO | YES | YES |
| 34 | domain-specific | Does the plan address the COBOL settlement system's end-of-day batch window — specifying the exact a... | NO | YES | NO |

