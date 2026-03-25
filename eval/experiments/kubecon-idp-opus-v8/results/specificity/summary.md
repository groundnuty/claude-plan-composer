# CheckEval — KubeCon IDP v8 (Backend-First IDP Design)

15 evaluation runs (5 judges x 3 plans)
Checklist: 35 items in 8 categories

## 1. Per-Plan Scores (Majority Vote)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| kubecon-idp-v8-c0 | 29 | 6 | 29/35 | 82.9% |
| kubecon-idp-v8-c3-simple | 25 | 10 | 25/35 | 71.4% |
| kubecon-idp-v8-c3-teams | 24 | 11 | 24/35 | 68.6% |

### Raw Per-Judge Scores

| Plan | sonnet | opus | gemini | gpt4o | o3 | Avg |
|------|------|------|------|------|------|-----|
| kubecon-idp-v8-c0 | 25 | 31 | 24 | 29 | 21 | 26.0 |
| kubecon-idp-v8-c3-simple | 16 | 27 | 21 | 33 | 25 | 24.4 |
| kubecon-idp-v8-c3-teams | 21 | 26 | 26 | 28 | 24 | 25.0 |

## 2. Per-Category Breakdown (Majority Vote)

| Category | kubecon-idp-v8-c0 | kubecon-idp-v8-c3-simple | kubecon-idp-v8-c3-teams |
|----------|------|------|------|
| cost-operations | 3/4 | 3/4 | 3/4 |
| developer-experience | 4/5 | 4/5 | 4/5 |
| implementation-sequencing | 3/4 | 3/4 | 3/4 |
| infrastructure-architecture | 4/4 | 4/4 | 4/4 |
| migration-strategy | 2/4 | 3/4 | 3/4 |
| multi-cloud-readiness | 3/4 | 1/4 | 0/4 |
| security-compliance | 5/5 | 5/5 | 5/5 |
| testing-validation | 5/5 | 2/5 | 2/5 |

## 3. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 59 | 56.2% |
| 4/5 | 23 | 21.9% |
| 3/5 | 23 | 21.9% |
| <= 2/5 (split) | 0 | 0.0% |
| **Total** | **105** | |

## 4. Discriminating Items (C0=NO, C3-simple=YES by majority vote)

| # | Category | Question | C0 | C3-simple |
|---|----------|----------|----|-----------|
| 12 | migration-strategy | For a resource being migrated, does the plan provide a step-by-step rollback pro... | NO | YES |

