# CheckEval v2 -- Specificity Cross-Task Summary

Items demand EXACT values, parameters, and artifacts -- not topic mentions.
35 items per task, 5 judges, 3 plans per task = 45 evaluations.

## 1. Per-Plan Scores (Majority Vote) -- All Tasks

| Task | Plan | Specificity v2 % | Task-Specific v1 % | Generic v0 % |
|------|------|-------------------|--------------------|--------------| 
| star | star-c0 | 71.4% | 87.7% | 63% |
| star | star-c3-simple | 88.6% | 100.0% | 83% |
| star | star-c3-teams | 94.3% | 100.0% | 87% |
| deepfri | deepfri-c0 | 48.6% | 82.0% | 47% |
| deepfri | deepfri-c3-simple | 74.3% | 88.0% | 67% |
| deepfri | deepfri-c3-teams | 74.3% | 94.0% | 63% |
| daytrader | daytrader-c0 | 34.3% | 81.0% | 40% |
| daytrader | daytrader-c3-simple | 54.3% | 89.7% | 53% |
| daytrader | daytrader-c3-teams | 48.6% | 93.1% | 60% |

## 2. C3 > C0 Delta Comparison (3 CheckEval Versions)

| Task | Version | C0 % | C3-simple % | C3-teams % | C3s-C0 | C3t-C0 |
|------|---------|------|-------------|------------|--------|--------|
| star | specificity-v2 | 71.4% | 88.6% | 94.3% | +17.2pp | +22.9pp |
| star | task-specific-v1 | 87.7% | 100.0% | 100.0% | +12.3pp | +12.3pp |
| star | generic-v0 | 63% | 83% | 87% | +20pp | +24pp |
| deepfri | specificity-v2 | 48.6% | 74.3% | 74.3% | +25.7pp | +25.7pp |
| deepfri | task-specific-v1 | 82.0% | 88.0% | 94.0% | +6.0pp | +12.0pp |
| deepfri | generic-v0 | 47% | 67% | 63% | +20pp | +16pp |
| daytrader | specificity-v2 | 34.3% | 54.3% | 48.6% | +20.0pp | +14.3pp |
| daytrader | task-specific-v1 | 81.0% | 89.7% | 93.1% | +8.7pp | +12.1pp |
| daytrader | generic-v0 | 40% | 53% | 60% | +13pp | +20pp |

## 3. Inter-Judge Agreement Per Task

| Task | 5/5 | 4/5 | 3/5 | <=2/5 | Total | High Agreement (4+/5) |
|------|-----|-----|-----|-------|-------|----------------------|
| star | 75 (71.4%) | 18 (17.1%) | 12 (11.4%) | 0 (0.0%) | 105 | 88.6% |
| deepfri | 57 (54.3%) | 24 (22.9%) | 24 (22.9%) | 0 (0.0%) | 105 | 77.1% |
| daytrader | 27 (25.7%) | 47 (44.8%) | 31 (29.5%) | 0 (0.0%) | 105 | 70.5% |

## 4. Checklist Characteristics

| Task | Items | Categories | Avg Items/Category |
|------|-------|------------|-------------------|
| star | 35 | 8 | 4.4 |
| deepfri | 35 | 8 | 4.4 |
| daytrader | 35 | 8 | 4.4 |

## 5. Gap Stability -- C3-simple vs C0 Per Judge

| Judge | STAR gap | DeepFRI gap | DayTrader gap | Avg gap | All positive? |
|-------|----------|-------------|---------------|---------|---------------|
| sonnet-4-6 | +9 | +6 | +3 | 6.0 | YES |
| opus | +5 | +8 | +6 | 6.3 | YES |
| gemini | +4 | +4 | +2 | 3.3 | YES |
| gpt4o | +4 | +9 | -18 | -1.7 | NO |
| o3 | +6 | +10 | +12 | 9.3 | YES |

## 6. Key Findings

1. **Ceiling fixed**: Specificity items substantially lower absolute scores vs generic/task-specific.
2. **C3>C0 preserved**: The gap between C3 and C0 plans persists with specificity items.
3. **Cross-judge consistency**: Most judges agree on C3>C0 direction.

