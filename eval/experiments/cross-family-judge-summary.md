# Cross-Family Judge Summary: Claude vs Gemini 2.5 Pro

All comparisons use position-randomized pairwise judging (2 runs per comparison, positions swapped).
Claude judge: claude-sonnet-4-20250514. Gemini judge: gemini-2.5-pro.

## Priority 1: Merge Strategy (all tied/biased on Claude)

### C3-simple vs C3-debate (STAR opus)

| Judge  | C3-simple | C3-debate | Delta | Bias? |
|--------|---------|---------|-------|-------|
| Claude | 49.5/50 | 45.0/50 | -4.5 | YES |
| Gemini | 47.5/50 | 48.5/50 | +1.0 | no |

### C3-simple vs C3-teams (STAR opus)

| Judge  | C3-simple | C3-teams | Delta | Bias? |
|--------|---------|---------|-------|-------|
| Claude | 48.0/50 | 48.5/50 | +0.5 | YES |
| Gemini | 50.0/50 | 49.0/50 | -1.0 | no |

### C3-simple vs C3-debate (DayTrader)

| Judge  | C3-simple | C3-debate | Delta | Bias? |
|--------|---------|---------|-------|-------|
| Claude | 23.0/25 | 22.5/25 | -0.5 | YES |
| Gemini | 25.0/25 | 25.0/25 | 0.0 | no |

### C3-simple vs C3-teams (DayTrader)

| Judge  | C3-simple | C3-teams | Delta | Bias? |
|--------|---------|---------|-------|-------|
| Claude | 23.5/25 | 24.0/25 | +0.5 | YES |
| Gemini | 24.0/25 | 24.5/25 | +0.5 | YES |

## Priority 2: Pipeline Sophistication

### C3 vs C4 (STAR opus)

| Judge  | C3 | C4 | Delta | Bias? |
|--------|---------|---------|-------|-------|
| Claude | 49.0/50 | 41.0/50 | -8.0 | no |
| Gemini | 50.0/50 | 45.0/50 | -5.0 | no |

### C4 vs C5 (STAR opus)

| Judge  | C4 | C5 | Delta | Bias? |
|--------|---------|---------|-------|-------|
| Claude | 47.0/50 | 47.0/50 | 0.0 | no |
| Gemini | 45.0/50 | 47.5/50 | +2.5 | YES |

## Priority 3: Validation

### C0 vs C3 (STAR opus)

| Judge  | C0 | C3 | Delta | Bias? |
|--------|---------|---------|-------|-------|
| Claude | 37.5/50 | 49.5/50 | +12.0 | no |
| Gemini | 39.0/50 | 50.0/50 | +11.0 | no |

### C3 vs C3-holistic (STAR opus)

| Judge  | C3 | C3-holistic | Delta | Bias? |
|--------|---------|---------|-------|-------|
| Claude | 50.0/50 | 45.5/50 | -4.5 | no |
| Gemini | 50.0/50 | 45.5/50 | -4.5 | no |

## Agreement Summary

| # | Task | Comparison | Claude Winner | Gemini Winner | Agree? |
|---|------|------------|---------------|---------------|--------|
| 1 | STAR opus | C3-simple vs C3-debate | C3-simple | C3-debate | NO |
| 2 | STAR opus | C3-simple vs C3-teams | C3-teams | C3-simple | NO |
| 3 | DayTrader | C3-simple vs C3-debate | C3-simple | tie | NO |
| 4 | DayTrader | C3-simple vs C3-teams | C3-teams | C3-teams | YES |
| 5 | STAR opus | C3 vs C4 | C3 | C3 | YES |
| 6 | STAR opus | C4 vs C5 | tie | C5 | NO |
| 7 | STAR opus | C0 vs C3 | C3 | C3 | YES |
| 8 | STAR opus | C3 vs C3-holistic | C3 | C3 | YES |
