# STAR Specificity CheckEval Results

5 judges x 3 plans = 15 evaluation runs
Checklist: 35 specificity items in 8 categories

## 1. Per-Plan Scores (Majority Vote)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| star-c0 | 25 | 10 | 25/35 | 71.4% |
| star-c3-simple | 31 | 4 | 31/35 | 88.6% |
| star-c3-teams | 33 | 2 | 33/35 | 94.3% |

## 2. Raw Per-Judge Scores

| Plan | sonnet-4-6 | opus | gemini | gpt4o | o3 | Avg |
|------|------|------|------|------|------|-----|
| star-c0 | 20 | 28 | 25 | 26 | 26 | 25.0 |
| star-c3-simple | 29 | 33 | 29 | 30 | 32 | 30.6 |
| star-c3-teams | 29 | 33 | 32 | 35 | 32 | 32.2 |

## 3. Per-Category Breakdown (Majority Vote)

| Category | star-c0 | star-c3-simple | star-c3-teams |
|----------|------|------|------|
| architecture-decisions | 4/4 | 4/4 | 4/4 |
| cost-and-resources | 4/4 | 4/4 | 4/4 |
| data-management | 3/4 | 3/4 | 4/4 |
| domain-specific | 3/6 | 5/6 | 5/6 |
| error-handling | 5/5 | 5/5 | 5/5 |
| implementation-sequencing | 3/5 | 4/5 | 5/5 |
| operational-concerns | 2/3 | 3/3 | 3/3 |
| testing-and-validation | 1/4 | 3/4 | 3/4 |

## 4. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 75 | 71.4% |
| 4/5 | 18 | 17.1% |
| 3/5 | 12 | 11.4% |
| <= 2/5 (split) | 0 | 0.0% |
| **Total** | **105** | |

## 5. Comparison with Previous CheckEval Versions

| Plan | Specificity v2 | Task-Specific v1 | Generic v0 |
|------|----------------|------------------|------------|
| star-c0 | 71.4% | 87.7% | 63% |
| star-c3-simple | 88.6% | 100.0% | 83% |
| star-c3-teams | 94.3% | 100.0% | 87% |

## 6. Gap Stability (C3>C0) Across Judges

| Judge | C0 | C3-simple | C3-teams | C3s-C0 gap | C3t-C0 gap |
|-------|-----|-----------|----------|------------|------------|
| sonnet-4-6 | 20 | 29 | 29 | +9 | +9 |
| opus | 28 | 33 | 33 | +5 | +5 |
| gemini | 25 | 29 | 32 | +4 | +7 |
| gpt4o | 26 | 30 | 35 | +4 | +9 |
| o3 | 26 | 32 | 32 | +6 | +6 |

## 7. Top Discriminating Items (C0=NO, C3=YES)

| # | Category | Question | C0 | C3-simple | C3-teams |
|---|----------|----------|----|-----------|----------|
| 5 | data-management | Does the plan define the S3 bucket layout with at least 3 distinct prefix paths (e.g., raw FASTQ, al... | NO | NO | YES |
| 18 | implementation-sequencing | Does the plan provide a numbered sequence of implementation phases where each phase names the specif... | NO | YES | YES |
| 22 | implementation-sequencing | Does the plan specify which existing scripts from star_pipeline/ are reused, adapted, or replaced, n... | NO | NO | YES |
| 23 | testing-and-validation | Does the plan define a small-scale validation run specifying the exact number of test samples (e.g.,... | NO | YES | YES |
| 24 | testing-and-validation | Does the plan specify at least 2 quantitative validation checks on the final normalized expression m... | NO | YES | YES |
| 29 | operational-concerns | Does the plan specify IAM roles or security configurations, including at least: (a) an execution rol... | NO | YES | YES |
| 31 | domain-specific | Does the plan specify whether paired-end FASTQ files are handled correctly by providing both R1 and ... | NO | YES | YES |
| 33 | domain-specific | Does the plan address the strandedness detection problem — specifying how the pipeline determines wh... | NO | NO | YES |
| 34 | domain-specific | Does the plan specify the exact version numbers of the key bioinformatics tools to be used, includin... | NO | YES | YES |

