# CheckEval Majority Votes — Sonnet 4.6 Upgrade Impact

Judges: sonnet-4-6, opus, gemini, gpt4o, o3

## 1. Generic CheckEval (30 items)

### Per-Plan Comparison

| Plan | Old Majority (Sonnet 4) | New Majority (Sonnet 4.6) | Change |
|------|------------------------|--------------------------|--------|
| star-c0 | 19/30 (63.3%) | 23/30 (76.7%) | +4 |
| star-c3-simple | 25/30 (83.3%) | 24/30 (80%) | -1 |
| star-c3-teams | 26/30 (86.7%) | 26/30 (86.7%) | 0 |
| deepfri-c0 | 14/30 (46.7%) | 14/30 (46.7%) | 0 |
| deepfri-c3-simple | 20/30 (66.7%) | 20/30 (66.7%) | 0 |
| deepfri-c3-teams | 19/30 (63.3%) | 20/30 (66.7%) | +1 |
| daytrader-c0 | 12/30 (40.0%) | 13/30 (43.3%) | +1 |
| daytrader-c3-simple | 16/30 (53.3%) | 15/30 (50%) | -1 |
| daytrader-c3-teams | 18/30 (60.0%) | 18/30 (60%) | 0 |

### Raw Per-Judge Scores

| Plan | Sonnet 4.6 | Opus | Gemini | GPT-4o | o3 |
|------|-----------|------|--------|--------|-----|
| star-c0 | 24 | 18 | 23 | 17 | 19 |
| star-c3-simple | 21 | 24 | 27 | 21 | 21 |
| star-c3-teams | 23 | 26 | 26 | 25 | 25 |
| deepfri-c0 | 8 | 14 | 16 | 10 | 14 |
| deepfri-c3-simple | 19 | 19 | 20 | 13 | 19 |
| deepfri-c3-teams | 19 | 19 | 23 | 19 | 20 |
| daytrader-c0 | 11 | 15 | 16 | 18 | 10 |
| daytrader-c3-simple | 13 | 22 | 19 | 12 | 16 |
| daytrader-c3-teams | 16 | 24 | 20 | 17 | 20 |

### Cross-Task Headline

| Task | Old C3>C0 gap | New C3>C0 gap | Change |
|------|-------------|-------------|--------|
| STAR | +20.0pp | +3.3pp | -16.7pp |
| DeepFRI | +20.0pp | +20.0pp | +0.0pp |
| DayTrader | +13.3pp | +6.7pp | -6.6pp |
| **Average** | **+17.8pp** | **+10.0pp** | **-7.8pp** |

## 2. Task-Specific CheckEval

### STAR (57 items)

| Plan | Old Majority | New Majority | Change |
|------|-------------|-------------|--------|
| star-c0 | 50/57 (87.7%) | 50/57 (87.7%) | 0 |
| star-c3-simple | 57/57 (100.0%) | 57/57 (100%) | 0 |
| star-c3-teams | 57/57 (100.0%) | 55/57 (96.5%) | -2 |

### DeepFRI (50 items)

| Plan | Old Majority | New Majority | Change |
|------|-------------|-------------|--------|
| deepfri-c0 | 41/50 (82.0%) | 41/50 (82%) | 0 |
| deepfri-c3-simple | 44/50 (88.0%) | 45/50 (90%) | +1 |
| deepfri-c3-teams | 47/50 (94.0%) | 47/50 (94%) | 0 |

### DayTrader (58 items)

| Plan | Old Majority | New Majority | Change |
|------|-------------|-------------|--------|
| daytrader-c0 | 47/58 (81.0%) | 47/58 (81%) | 0 |
| daytrader-c3-simple | 52/58 (89.7%) | 53/58 (91.4%) | +1 |
| daytrader-c3-teams | 54/58 (93.1%) | 53/58 (91.4%) | -1 |

## 3. Inter-Judge Agreement (Generic, with Sonnet 4.6)

| Agreement | Count | % |
|-----------|-------|---|
| 5/5 (unanimous) | 163 | 60.4% |
| 4/5 | 64 | 23.7% |
| 3/5 | 43 | 15.9% |
| **Total** | **270** | |

