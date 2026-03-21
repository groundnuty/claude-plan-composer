# CheckEval Phase 3 — Binary Checklist Results

5 judges x 6 plans = 30 evaluation runs
Checklist: 30 items in 8 categories

## 1. Per-Plan Scores (Majority Vote >= 3/5 judges)

| Plan | YES | NO | Score | % |
|------|-----|-----|-------|-----|
| star-c0 | 19 | 11 | 19/30 | 63.3% |
| star-c3-simple | 25 | 5 | 25/30 | 83.3% |
| star-c3-teams | 26 | 4 | 26/30 | 86.7% |
| deepfri-c0 | 14 | 16 | 14/30 | 46.7% |
| deepfri-c3-simple | 20 | 10 | 20/30 | 66.7% |
| deepfri-c3-teams | 19 | 11 | 19/30 | 63.3% |

### Raw Per-Judge Scores

| Plan | Sonnet | Opus | Gemini | GPT-4o | o3 | Avg |
|------|--------|------|--------|--------|-----|-----|
| star-c0 | 17 | 18 | 23 | 17 | 19 | 18.8 |
| star-c3-simple | 22 | 24 | 27 | 21 | 21 | 23.0 |
| star-c3-teams | 24 | 26 | 26 | 25 | 25 | 25.2 |
| deepfri-c0 | 7 | 14 | 16 | 10 | 14 | 12.2 |
| deepfri-c3-simple | 20 | 19 | 20 | 13 | 19 | 18.2 |
| deepfri-c3-teams | 18 | 19 | 23 | 19 | 20 | 19.8 |

## 2. Per-Category Breakdown (Majority Vote)

| Category | star-c0 | star-c3-simple | star-c3-teams | deepfri-c0 | deepfri-c3-simple | deepfri-c3-teams |
|----------|------|------|------|------|------|------|
| configuration-values | 2/4 | 3/4 | 4/4 | 3/4 | 3/4 | 3/4 |
| cost-analysis | 2/4 | 4/4 | 4/4 | 0/4 | 0/4 | 0/4 |
| error-handling | 3/4 | 3/4 | 3/4 | 2/4 | 3/4 | 3/4 |
| implementation-sequencing | 3/4 | 4/4 | 4/4 | 2/4 | 4/4 | 4/4 |
| monitoring-operations | 1/3 | 2/3 | 2/3 | 0/3 | 0/3 | 0/3 |
| reasoning-quality | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| technology-decisions | 3/4 | 3/4 | 3/4 | 2/4 | 4/4 | 3/4 |
| testing-validation | 2/4 | 3/4 | 3/4 | 2/4 | 3/4 | 3/4 |

## 3. Inter-Judge Agreement

| Agreement Level | Count | % |
|-----------------|-------|-----|
| 5/5 (unanimous) | 112 | 62.2% |
| 4/5 | 43 | 23.9% |
| 3/5 | 25 | 13.9% |
| <= 2/5 (split) | 0 | 0.0% |
| **Total** | **180** | |

## 4. Discriminating Items (C0=NO, C3=YES by majority vote)

| # | Category | Question | STAR-C0 | STAR-C3s | STAR-C3t | DFR-C0 | DFR-C3s | DFR-C3t |
|---|----------|----------|---------|----------|----------|--------|---------|---------|
| 2 | technology-decisions | For each primary technology chosen (e.g., database, message queue), does the pla... | YES | YES | YES | NO | YES | YES |
| 4 | technology-decisions | Does the plan specify the exact APIs to be created or consumed, including method... | NO | NO | NO | NO | YES | NO |
| 7 | configuration-values | Does the plan specify capacity or throughput targets with actual numbers (e.g., ... | NO | YES | YES | YES | YES | YES |
| 8 | configuration-values | Does the plan state the exact names and expected value formats for all new envir... | NO | NO | YES | NO | NO | NO |
| 12 | error-handling | Does the plan specify concrete poison-message or corrupt-input handling (e.g., q... | YES | YES | YES | NO | YES | YES |
| 13 | cost-analysis | Does the plan include a worked cost estimate with actual unit prices and project... | YES | YES | YES | NO | NO | NO |
| 14 | cost-analysis | Does the plan estimate costs for at least two usage scenarios (e.g., steady-stat... | NO | YES | YES | NO | NO | NO |
| 15 | cost-analysis | Does the plan identify the top cost drivers and quantify what percentage of tota... | YES | YES | YES | NO | NO | NO |
| 16 | cost-analysis | Does the plan describe specific configuration settings or policies (e.g., autosc... | NO | YES | YES | NO | NO | NO |
| 18 | implementation-sequencing | Does the plan identify which steps can be parallelized and which are on the crit... | YES | YES | YES | NO | YES | YES |
| 20 | implementation-sequencing | Does the plan specify the exact files, modules, or components to create or modif... | NO | YES | YES | NO | YES | YES |
| 21 | testing-validation | Does the plan define specific test cases with concrete inputs, expected outputs,... | NO | YES | YES | NO | YES | YES |
| 25 | monitoring-operations | Does the plan name specific metrics to collect (e.g., queue depth, error count b... | NO | YES | YES | NO | NO | NO |
| 27 | monitoring-operations | Does the plan specify log formats, structured field names, and retention periods... | YES | YES | YES | NO | NO | NO |

## 5. Three-Tier Comparison: Likert vs Binary Checklist vs Human Expert

| Metric | Likert (1-10) | Binary Checklist | Human Expert |
|--------|---------------|------------------|--------------|
| Scale | 1-10 per dimension | YES/NO per item | Pairwise preference |
| Ceiling effect | Severe (90-100 range) | Moderate | None |
| STAR C3>C0 delta | +22.0/100 (Likert avg) | +6/30 (majority) | C3 preferred |
| DeepFRI C3>C0 delta | +20.0/100 (Likert avg) | +6/30 (majority) | C3 preferred |
| Agreement rate | N/A | 86.1% (4+/5) | N/A |
| Discriminating items | N/A | 14 items | N/A |
| Agreeableness bias | HIGH (inflated scores) | LOW (binary forces commitment) | LOW |

