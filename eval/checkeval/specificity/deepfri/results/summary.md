# DEEPFRI Specificity CheckEval Results

5 judges x 3 plans = 15 evaluation runs
Checklist: 35 specificity items in 8 categories

## 1. Per-Plan Scores (Majority Vote)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| deepfri-c0 | 17 | 18 | 17/35 | 48.6% |
| deepfri-c3-simple | 26 | 9 | 26/35 | 74.3% |
| deepfri-c3-teams | 26 | 9 | 26/35 | 74.3% |

## 2. Raw Per-Judge Scores

| Plan | sonnet-4-6 | opus | gemini | gpt4o | o3 | Avg |
|------|------|------|------|------|------|-----|
| deepfri-c0 | 16 | 20 | 20 | 21 | 17 | 18.8 |
| deepfri-c3-simple | 22 | 28 | 24 | 30 | 27 | 26.2 |
| deepfri-c3-teams | 24 | 28 | 24 | 23 | 25 | 24.8 |

## 3. Per-Category Breakdown (Majority Vote)

| Category | deepfri-c0 | deepfri-c3-simple | deepfri-c3-teams |
|----------|------|------|------|
| architecture-decisions | 4/5 | 4/5 | 5/5 |
| cost-and-resources | 2/4 | 3/4 | 3/4 |
| data-management | 1/5 | 3/5 | 3/5 |
| domain-specific | 4/5 | 5/5 | 4/5 |
| error-handling | 0/4 | 1/4 | 2/4 |
| implementation-sequencing | 2/4 | 4/4 | 3/4 |
| operational-concerns | 4/4 | 4/4 | 4/4 |
| testing-and-validation | 0/4 | 2/4 | 2/4 |

## 4. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 57 | 54.3% |
| 4/5 | 24 | 22.9% |
| 3/5 | 24 | 22.9% |
| <= 2/5 (split) | 0 | 0.0% |
| **Total** | **105** | |

## 5. Comparison with Previous CheckEval Versions

| Plan | Specificity v2 | Task-Specific v1 | Generic v0 |
|------|----------------|------------------|------------|
| deepfri-c0 | 48.6% | 82.0% | 47% |
| deepfri-c3-simple | 74.3% | 88.0% | 67% |
| deepfri-c3-teams | 74.3% | 94.0% | 63% |

## 6. Gap Stability (C3>C0) Across Judges

| Judge | C0 | C3-simple | C3-teams | C3s-C0 gap | C3t-C0 gap |
|-------|-----|-----------|----------|------------|------------|
| sonnet-4-6 | 16 | 22 | 24 | +6 | +8 |
| opus | 20 | 28 | 28 | +8 | +8 |
| gemini | 20 | 24 | 24 | +4 | +4 |
| gpt4o | 21 | 30 | 23 | +9 | +2 |
| o3 | 17 | 27 | 25 | +10 | +8 |

## 7. Top Discriminating Items (C0=NO, C3=YES)

| # | Category | Question | C0 | C3-simple | C3-teams |
|---|----------|----------|----|-----------|----------|
| 3 | architecture-decisions | Does the plan define the batch processing architecture by specifying the exact batch size (number of... | NO | YES | YES |
| 7 | data-management | Does the plan specify the exact file format(s) for storing contact maps and intermediate results (e.... | NO | YES | YES |
| 8 | data-management | Does the plan define a checkpointing strategy for the 200K-protein pipeline that specifies: (a) the ... | NO | NO | YES |
| 10 | data-management | Does the plan specify a URL-based download mechanism for model weights and define the exact local ca... | NO | YES | YES |
| 11 | error-handling | Does the plan define at least 3 specific failure scenarios from this set — (a) structure lookup miss... | NO | YES | YES |
| 13 | error-handling | Does the plan specify input validation checks for FASTA sequences, listing at least 3 concrete check... | NO | NO | YES |
| 17 | cost-and-resources | Does the plan provide a concrete memory budget for inference, specifying the peak RAM usage per prot... | NO | YES | YES |
| 21 | implementation-sequencing | Does the plan specify which existing DeepFRI source files or modules (by filename or class name, e.g... | NO | YES | NO |
| 22 | implementation-sequencing | Does the plan identify the critical path for the 200K-protein target, specifying which component mus... | NO | YES | YES |
| 23 | testing-and-validation | Does the plan define a biological validation strategy that names at least one specific benchmark dat... | NO | YES | YES |
| 24 | testing-and-validation | Does the plan specify how to validate that the scaled pipeline produces results identical (or within... | NO | YES | YES |
| 33 | domain-specific | Does the plan address contact map representation by specifying the exact distance threshold in Ångst... | NO | YES | NO |

