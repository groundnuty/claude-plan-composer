# CheckEval — DeepFRI v7 (Full Harness + Question Lenses)

15 evaluation runs (5 judges x 3 plans)
Checklist: 35 items in 8 categories

## 1. Per-Plan Scores (Majority Vote)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| deepfri-v7-c0 | 17 | 18 | 17/35 | 48.6% |
| deepfri-v7-c3-simple | 23 | 12 | 23/35 | 65.7% |
| deepfri-v7-c3-full-harness | 23 | 12 | 23/35 | 65.7% |

### Raw Per-Judge Scores

| Plan | sonnet | opus | gemini | gpt4o | o3 | Avg |
|------|------|------|------|------|------|-----|
| deepfri-v7-c0 | 13 | 23 | 19 | 18 | 15 | 17.6 |
| deepfri-v7-c3-simple | 18 | 28 | 22 | 20 | 22 | 22.0 |
| deepfri-v7-c3-full-harness | 20 | 30 | 24 | 17 | 23 | 22.8 |

## 2. Per-Category Breakdown (Majority Vote)

| Category | deepfri-v7-c0 | deepfri-v7-c3-simple | deepfri-v7-c3-full-harness |
|----------|------|------|------|
| architecture-decisions | 3/5 | 4/5 | 4/5 |
| cost-and-resources | 2/4 | 3/4 | 3/4 |
| data-management | 1/5 | 2/5 | 2/5 |
| domain-specific | 4/5 | 4/5 | 4/5 |
| error-handling | 1/4 | 2/4 | 2/4 |
| implementation-sequencing | 1/4 | 2/4 | 2/4 |
| operational-concerns | 4/4 | 4/4 | 4/4 |
| testing-and-validation | 1/4 | 2/4 | 2/4 |

## 3. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 60 | 57.1% |
| 4/5 | 31 | 29.5% |
| 3/5 | 14 | 13.3% |
| <= 2/5 (split) | 0 | 0.0% |
| **Total** | **105** | |

## 4. Discriminating Items (C0=NO, any C3=YES by majority vote)

| # | Category | Question | C0 | C3-simple | C3-full-harness |
|---|----------|----------|----|-----------|-----------------|
| 3 | architecture-decisions | Does the plan define the batch processing architecture by specifying the exact b... | NO | YES | YES |
| 8 | data-management | Does the plan define a checkpointing strategy for the 200K-protein pipeline that... | NO | YES | YES |
| 13 | error-handling | Does the plan specify input validation checks for FASTA sequences, listing at le... | NO | YES | YES |
| 17 | cost-and-resources | Does the plan provide a concrete memory budget for inference, specifying the pea... | NO | YES | YES |
| 20 | implementation-sequencing | Does the plan specify an incremental validation strategy with at least 3 concret... | NO | YES | NO |
| 22 | implementation-sequencing | Does the plan identify the critical path for the 200K-protein target, specifying... | NO | NO | YES |
| 24 | testing-and-validation | Does the plan specify how to validate that the scaled pipeline produces results ... | NO | YES | YES |

