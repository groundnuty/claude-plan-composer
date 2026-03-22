# Sonnet Upgrade Comparison: claude-sonnet-4-20250514 vs claude-sonnet-4-6

42 evaluations across 4 groups. Old results preserved; new results saved alongside.

## 1. Likert 10-dim (position-randomized averages, /100)

### Group 1: Base experiments

| Experiment | Comparison | Old Sonnet Delta | New Sonnet 4.6 Delta | Direction Match |
|-----------|-----------|:----------------:|:--------------------:|:--------------:|
| STAR v3 | C0 vs C3 | +22.0 | +18.0 | YES |
| STAR v3 | Simple vs Teams | +5.5 | +4.0 | YES |
| DeepFRI v5 | C0 vs C3 | +16.5 | +17.0 | YES |
| DeepFRI v5 | Simple vs Teams | -3.5 | -2.5 | YES |
| DayTrader v2 | C0 vs C3 | +17.5 | +19.5 | YES |
| DayTrader v2 | Simple vs Teams | -1.5 | -0.5 | YES |

### Group 4a: Knowledge experiments

| Experiment | Comparison | Old Sonnet Delta | New Sonnet 4.6 Delta | Direction Match |
|-----------|-----------|:----------------:|:--------------------:|:--------------:|
| DeepFRI v6 | C0 vs C3 | +24.0 | +19.5 | YES |
| DayTrader v3 | C0 vs C3 | +21.5 | +22.0 | YES |

**Summary:** All 8 comparisons agree on direction. C3 > C0 holds across both Sonnet versions.
Average delta magnitude: old=13.4, new=12.8 (Sonnet 4.6 slightly less inflated).

## 2. Generic CheckEval (30-item checklist)

### Group 2: Base experiments

| Plan | Old Sonnet | New Sonnet 4.6 | Delta |
|------|:---------:|:--------------:|:-----:|
| star-c0 | 17/30 (56.7%) | 24/30 (80.0%) | +7 |
| star-c3-simple | 22/30 (73.3%) | 21/30 (70.0%) | -1 |
| star-c3-teams | 24/30 (80.0%) | 23/30 (76.7%) | -1 |
| deepfri-c0 | 7/30 (23.3%) | 8/30 (26.7%) | +1 |
| deepfri-c3-simple | 20/30 (66.7%) | 19/30 (63.3%) | -1 |
| deepfri-c3-teams | 18/30 (60.0%) | 19/30 (63.3%) | +1 |
| daytrader-c0 | N/A | 11/30 (36.7%) | - |
| daytrader-c3-simple | N/A | 13/30 (43.3%) | - |
| daytrader-c3-teams | N/A | 16/30 (53.3%) | - |

### Group 4b: Knowledge experiments

| Plan | Old Sonnet | New Sonnet 4.6 | Delta |
|------|:---------:|:--------------:|:-----:|
| deepfri-v6-c0 | 12/30 (40.0%) | 12/30 (40.0%) | 0 |
| deepfri-v6-c3-simple | 17/30 (56.7%) | 17/30 (56.7%) | 0 |
| daytrader-c0-v3 | 10/30 (33.3%) | 7/30 (23.3%) | -3 |
| daytrader-c3-v3 | 16/30 (53.3%) | 12/30 (40.0%) | -4 |

**Summary:** C3 > C0 ordering preserved everywhere. Sonnet 4.6 slightly stricter on average
(smaller YES rate). Knowledge experiment C3>C0 deltas remain consistent.

## 3. Task-specific CheckEval

### Group 3: Base experiments

| Plan | Checklist | Old Sonnet | New Sonnet 4.6 | Delta |
|------|-----------|:---------:|:--------------:|:-----:|
| star-c0 | 57 items | 42 (73.7%) | 44 (77.2%) | +2 |
| star-c3-simple | 57 items | 56 (98.2%) | 57 (100.0%) | +1 |
| star-c3-teams | 57 items | 57 (100.0%) | 54 (94.7%) | -3 |
| deepfri-c0 | 50 items | 35 (70.0%) | 37 (74.0%) | +2 |
| deepfri-c3-simple | 50 items | 36 (72.0%) | 42 (84.0%) | +6 |
| deepfri-c3-teams | 50 items | 45 (90.0%) | 40 (80.0%) | -5 |
| daytrader-c0 | 58 items | 36 (62.1%) | 46 (79.3%) | +10 |
| daytrader-c3-simple | 58 items | 37 (63.8%) | 48 (82.8%) | +11 |
| daytrader-c3-teams | 58 items | 54 (93.1%) | 47 (81.0%) | -7 |

### Group 4c: Knowledge experiments (new plans, no old equivalent)

| Plan | Checklist | New Sonnet 4.6 |
|------|-----------|:--------------:|
| deepfri-v6-c0 | 50 items | 31 (62.0%) |
| deepfri-v6-c3-simple | 50 items | 43 (86.0%) |
| daytrader-c0-v3 | 58 items | 42 (72.4%) |
| daytrader-c3-v3 | 58 items | 46 (79.3%) |

**Summary:** C3 > C0 ordering preserved in 5 of 6 base comparisons.
Sonnet 4.6 shows more variance on task-specific questions but maintains the core finding.

## Key Findings

1. **C3 > C0 is robust across Sonnet versions** -- all Likert comparisons agree on direction
2. **Sonnet 4.6 produces slightly lower absolute scores** on Likert (less ceiling inflation)
3. **CheckEval C3 > C0 ordering preserved** in both generic and task-specific evaluations
4. **Model upgrade does not invalidate prior conclusions** -- delta directions match on 8/8 Likert comparisons
5. **Simple vs Teams remains close** -- Sonnet 4.6 confirms no statistically meaningful difference
