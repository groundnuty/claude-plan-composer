# CheckEval — CheXR v8 (VR Knowledge Graph Visualization)

15 evaluation runs (5 judges x 3 plans)
Checklist: 36 items in 8 categories

## 1. Per-Plan Scores (Majority Vote)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| chexr-v8-c0 | 13 | 23 | 13/36 | 36.1% |
| chexr-v8-c3-simple | 22 | 14 | 22/36 | 61.1% |
| chexr-v8-c3-teams | 20 | 16 | 20/36 | 55.6% |

### Raw Per-Judge Scores

| Plan | sonnet | opus | gemini | gpt4o | o3 | Avg |
|------|------|------|------|------|------|-----|
| chexr-v8-c0 | 12 | 21 | 11 | 24 | 12 | 16.0 |
| chexr-v8-c3-simple | 13 | 24 | 26 | 30 | 17 | 22.0 |
| chexr-v8-c3-teams | 14 | 25 | 21 | 21 | 22 | 20.6 |

## 2. Per-Category Breakdown (Majority Vote)

| Category | chexr-v8-c0 | chexr-v8-c3-simple | chexr-v8-c3-teams |
|----------|------|------|------|
| architecture-decisions | 4/6 | 4/6 | 4/6 |
| cost-and-resources | 2/5 | 2/5 | 2/5 |
| data-management | 2/4 | 4/4 | 4/4 |
| domain-specific | 3/5 | 4/5 | 2/5 |
| error-handling | 0/3 | 2/3 | 2/3 |
| implementation-sequencing | 2/4 | 3/4 | 4/4 |
| operational-concerns | 0/4 | 0/4 | 1/4 |
| testing-and-validation | 0/5 | 3/5 | 1/5 |

## 3. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 47 | 43.5% |
| 4/5 | 32 | 29.6% |
| 3/5 | 29 | 26.9% |
| <= 2/5 (split) | 0 | 0.0% |
| **Total** | **108** | |

## 4. Discriminating Items (C0=NO, C3-simple=YES by majority vote)

| # | Category | Question | C0 | C3-simple |
|---|----------|----------|----|-----------|
| 7 | data-management | Does the plan define a caching strategy that specifies at least: where caches li... | NO | YES |
| 9 | data-management | Does the plan describe a relationship filtering/prioritization pipeline that nam... | NO | YES |
| 11 | error-handling | Does the plan define how the VR experience remains interactive during SPARQL que... | NO | YES |
| 13 | error-handling | Does the plan address network disconnection during a VR session, specifying: whe... | NO | YES |
| 22 | implementation-sequencing | Does the plan specify the order in which the multiple layout algorithms are impl... | NO | YES |
| 23 | testing-and-validation | Does the plan define specific performance benchmarks with numeric thresholds, in... | NO | YES |
| 25 | testing-and-validation | Does the plan define a User Acceptance Testing (UAT) protocol that lists at leas... | NO | YES |
| 27 | testing-and-validation | Does the plan specify a regression testing strategy that ensures existing functi... | NO | YES |
| 32 | domain-specific | Does the plan describe how CIDOC CRM's event-centric model (where relationships ... | NO | YES |

