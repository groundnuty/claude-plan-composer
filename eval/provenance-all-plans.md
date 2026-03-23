# Provenance Density Across All Plans

Zero-LLM metric: counts decision-justification markers (because, since, trade-off, rationale, etc.) per 1000 words.

## Per-Plan Results

| Experiment | Condition | Words | Markers | Density/1k |
|-----------|-----------|-------|---------|------------|
| STAR v3 | C0 | 4490 | 12 | 2.7 |
| STAR v3 | C3-simple | 8266 | 21 | 2.5 |
| STAR v3 | C3-teams | 9030 | 31 | 3.4 |
| DeepFRI v5 | C0 | 3787 | 3 | 0.8 |
| DeepFRI v5 | C3-simple | 7845 | 22 | 2.8 |
| DeepFRI v5 | C3-teams | 9340 | 33 | 3.5 |
| DayTrader v2 | C0 | 4158 | 3 | 0.7 |
| DayTrader v2 | C3-simple | 9116 | 17 | 1.9 |
| DayTrader v2 | C3-teams | 9572 | 14 | 1.5 |
| DeepFRI v6 | C0 | 4570 | 9 | 2.0 |
| DeepFRI v6 | C3-simple | 11713 | 23 | 2.0 |
| DeepFRI v6 | C3-teams | 9427 | 26 | 2.8 |
| DayTrader v3 | C0 | 3547 | 6 | 1.7 |
| DayTrader v3 | C3-simple | 9417 | 19 | 2.0 |

## Cross-Condition Averages

| Condition | Plans | Avg density/1k | vs C0 |
|-----------|-------|---------------|-------|
| C0 | 5 | 1.6 | baseline |
| C3-simple | 5 | 2.2 | +0.7 |
| C3-teams | 4 | 2.8 | +1.2 |

## Teams vs Simple Ratio

| Task | Simple density | Teams density | Ratio |
|------|--------------|--------------|-------|
| STAR v3 | 2.5 | 3.4 | 1.35× |
| DeepFRI v5 | 2.8 | 3.5 | 1.26× |
| DayTrader v2 | 1.9 | 1.5 | 0.78× |
| DeepFRI v6 | 2.0 | 2.8 | 1.40× |

## Top Patterns (averaged across all plans)

| Pattern | C0 avg | C3-simple avg | C3-teams avg |
|---------|--------|-------------|-------------|
| rationale | 1.6 | 7.2 | 8.0 |
| alternative | 0.6 | 3.4 | 6.0 |
| rather_than | 0.8 | 2.6 | 3.0 |
| because | 0.2 | 2.6 | 1.5 |
| instead_of | 1.0 | 0.8 | 2.5 |
| since | 1.2 | 1.2 | 1.5 |
| trade_off | 0.2 | 1.8 | 2.0 |
| due_to | 0.6 | 0.2 | 0.8 |
| justified_by | 0.0 | 0.4 | 0.3 |
| compared_to | 0.2 | 0.2 | 0.3 |
