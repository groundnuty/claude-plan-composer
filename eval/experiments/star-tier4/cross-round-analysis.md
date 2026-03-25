# Cross-Round Analysis: Tier 4 Expert-Form (STAR v1 vs v8)

Generated: 2026-03-25T04:14:50.784Z

## Per-Round Cohen's Kappa

| Judge | v1 kappa | v8 kappa | Delta |
|-------|----------|----------|-------|
| sonnet | 0.365 | 0.000 | -0.365 |
| opus | 0.530 | 0.314 | -0.216 |
| gemini | 0.382 | 0.657 | +0.275 |
| gpt4o | N/A | N/A | N/A |
| o3 | 0.576 | N/A | N/A |

## Per-Round Overall Agreement

| Judge | v1 agree % | v8 agree % | Delta |
|-------|------------|------------|-------|
| sonnet | 66.7% | 94.4% | +27.8pp |
| opus | 75.0% | 94.4% | +19.4pp |
| gemini | 75.0% | 97.2% | +22.2pp |
| gpt4o | N/A | N/A | N/A |
| o3 | 77.8% | N/A | N/A |

## Which Judge Agrees Most With Human Expert?

- **V1**: o3 (kappa = 0.576)
- **V8**: gemini (kappa = 0.657)

## Agreement Stability Across Rounds

Mean kappa across judges: v1 = 0.463, v8 = 0.324
Trend: Agreement **decreased** from v1 to v8.

## Preference Agreement (Judge vs Human)

| Judge | v1 (agree/total) | v8 (agree/total) |
|-------|------------------|------------------|
| sonnet | 0/4 | 1/5 |
| opus | 1/4 | 2/5 |
| gemini | 1/4 | 0/5 |
| gpt4o | N/A | N/A |
| o3 | 0/4 | N/A |

## Score Comparison: Human vs Judges (% per plan)

### V1

| Source | Plan A % | Plan B % | Plan C % |
|--------|----------|----------|----------|
| Human | 87.5% | 33.3% | 70.8% |
| sonnet | 87.5% | 41.7% | 87.5% |
| opus | 87.5% | 54.2% | 83.3% |
| gemini | 100.0% | 83.3% | 83.3% |
| o3 | 79.2% | 41.7% | 75.0% |

### V8

| Source | Plan A % | Plan B % | Plan C % |
|--------|----------|----------|----------|
| Human | 95.8% | 87.5% | 91.7% |
| sonnet | 100.0% | 100.0% | 100.0% |
| opus | 100.0% | 95.8% | 100.0% |
| gemini | 100.0% | 91.7% | 100.0% |
