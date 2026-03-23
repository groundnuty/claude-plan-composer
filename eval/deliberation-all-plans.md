# Deliberation Density Across All Plans

Counts comparison, trade-off, and alternative-consideration language per 1000 words.

## Per-Plan Results

| Experiment | Condition | Words | Delib markers | Delib/1k | Prov/1k |
|-----------|-----------|-------|-------------|----------|---------|
| STAR v3 | C0 | 4490 | 15 | 3.3 | 2.7 |
| STAR v3 | C3-simple | 8266 | 25 | 3.0 | 2.5 |
| STAR v3 | C3-teams | 9030 | 41 | 4.5 | 3.4 |
| DeepFRI v5 | C0 | 3787 | 14 | 3.7 | 0.8 |
| DeepFRI v5 | C3-simple | 7845 | 22 | 2.8 | 2.8 |
| DeepFRI v5 | C3-teams | 9340 | 29 | 3.1 | 3.5 |
| DayTrader v2 | C0 | 4158 | 1 | 0.2 | 0.7 |
| DayTrader v2 | C3-simple | 9116 | 24 | 2.6 | 1.9 |
| DayTrader v2 | C3-teams | 9572 | 18 | 1.9 | 1.5 |
| DeepFRI v6 | C0 | 4570 | 20 | 4.4 | 2.0 |
| DeepFRI v6 | C3-simple | 11713 | 52 | 4.4 | 2.0 |
| DeepFRI v6 | C3-teams | 9427 | 40 | 4.2 | 2.8 |
| DayTrader v3 | C0 | 3547 | 3 | 0.8 | 1.7 |
| DayTrader v3 | C3-simple | 9417 | 23 | 2.4 | 2.0 |

## Cross-Condition Averages

| Condition | Plans | Avg delib/1k | vs C0 |
|-----------|-------|-------------|-------|
| C0 | 5 | 2.5 | baseline |
| C3-simple | 5 | 3.1 | +0.6 |
| C3-teams | 4 | 3.4 | +0.9 |

## Teams vs Simple Ratio

| Task | Simple | Teams | Ratio |
|------|--------|-------|-------|
| STAR v3 | 3.0 | 4.5 | 1.50× |
| DeepFRI v5 | 2.8 | 3.1 | 1.11× |
| DayTrader v2 | 2.6 | 1.9 | 0.71× |
| DeepFRI v6 | 4.4 | 4.2 | 0.96× |

## Comparison with Provenance Density

| Metric | C0 avg | Simple avg | Teams avg | Teams/Simple |
|--------|--------|-----------|----------|-------------|
| Provenance | 1.6 | 2.2 | 2.8 | 1.25× |
| Deliberation | 2.5 | 3.1 | 3.4 | 1.12× |

## Top Deliberation Patterns

| Pattern | C0 avg | Simple avg | Teams avg |
|---------|--------|-----------|----------|
| option | 4.6 | 6.6 | 7.3 |
| versus | 2.2 | 7.8 | 7.0 |
| alternative | 0.6 | 3.4 | 6.0 |
| rejected | 0.0 | 4.2 | 3.0 |
| rather_than | 0.8 | 2.6 | 3.0 |
| instead_of | 1.0 | 0.8 | 2.5 |
| trade_off | 0.2 | 1.8 | 2.0 |
| however | 0.6 | 0.6 | 0.3 |
| recommend | 0.2 | 0.6 | 0.0 |
| compared_to | 0.2 | 0.2 | 0.3 |
| prefer | 0.2 | 0.2 | 0.3 |
| unlike | 0.0 | 0.2 | 0.3 |
