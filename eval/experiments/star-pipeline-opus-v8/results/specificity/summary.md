# CheckEval — STAR v8 (Policy B: Domain Papers)

15 evaluation runs (5 judges x 3 plans)
Checklist: 35 items in 8 categories

## 1. Per-Plan Scores (Majority Vote)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| star-v8-c0 | 26 | 9 | 26/35 | 74.3% |
| star-v8-c3 | 31 | 4 | 31/35 | 88.6% |
| star-v8-c3-teams | 29 | 6 | 29/35 | 82.9% |

### Raw Per-Judge Scores

| Plan | sonnet | opus | gemini | gpt4o | o3 | Avg |
|------|------|------|------|------|------|-----|
| star-v8-c0 | 19 | 27 | 23 | 26 | 24 | 23.8 |
| star-v8-c3 | 26 | 33 | 28 | 27 | 32 | 29.2 |
| star-v8-c3-teams | 26 | 33 | 29 | 25 | 30 | 28.6 |

## 2. Per-Category Breakdown (Majority Vote)

| Category | star-v8-c0 | star-v8-c3 | star-v8-c3-teams |
|----------|------|------|------|
| architecture-decisions | 4/4 | 4/4 | 4/4 |
| cost-and-resources | 4/4 | 4/4 | 4/4 |
| data-management | 2/4 | 3/4 | 2/4 |
| domain-specific | 2/6 | 6/6 | 5/6 |
| error-handling | 5/5 | 5/5 | 5/5 |
| implementation-sequencing | 4/5 | 4/5 | 3/5 |
| operational-concerns | 2/3 | 3/3 | 3/3 |
| testing-and-validation | 3/4 | 2/4 | 3/4 |

## 3. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 65 | 61.9% |
| 4/5 | 22 | 21.0% |
| 3/5 | 18 | 17.1% |
| <= 2/5 (split) | 0 | 0.0% |
| **Total** | **105** | |

## 4. Discriminating Items (C0=NO, C3=YES by majority vote)

| # | Category | Question | C0 | C3 | C3-teams |
|---|----------|----------|----|----|----------|
| 5 | data-management | Does the plan define the S3 bucket layout with at least 3 distinct prefix paths ... | NO | YES | YES |
| 8 | data-management | Does the plan specify the exact S3 lifecycle rules or scripted cleanup steps tha... | NO | YES | NO |
| 22 | implementation-sequencing | Does the plan specify which existing scripts from star_pipeline/ are reused, ada... | NO | YES | NO |
| 29 | operational-concerns | Does the plan specify IAM roles or security configurations, including at least: ... | NO | YES | YES |
| 32 | domain-specific | Does the plan describe the DESeq2 normalization workflow, specifying: (a) how pe... | NO | YES | YES |
| 33 | domain-specific | Does the plan address the strandedness detection problem — specifying how the pi... | NO | YES | NO |
| 34 | domain-specific | Does the plan specify the exact version numbers of the key bioinformatics tools ... | NO | YES | YES |
| 35 | domain-specific | Does the plan specify the fasterq-dump parameters including --split-files (for p... | NO | YES | YES |

