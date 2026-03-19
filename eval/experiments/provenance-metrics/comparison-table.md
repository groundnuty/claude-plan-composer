# Provenance Marker Analysis

Mechanical regex-based counting of provenance, reasoning, and decision markers.
Zero LLM involvement.

## Results

| Plan | Provenance | Reasoning | Decision | Total | Words | Per 1000 words |
|------|-----------|-----------|----------|-------|-------|---------------|
| STAR C0 | 0 | 0 | 1 | 1 | 4449 | 0.22 |
| STAR C3-simple | 46 | 2 | 5 | 53 | 8223 | 6.45 |
| STAR C3-teams | 113 | 0 | 1 | 114 | 7528 | 15.14 |
| DayTrader C0 | 0 | 0 | 0 | 0 | 5653 | 0 |
| DayTrader C3-simple | 70 | 0 | 2 | 72 | 12083 | 5.96 |
| DayTrader C3-teams | 112 | 0 | 8 | 120 | 12831 | 9.35 |

## Analysis

### STAR (Opus)

- **C0 baseline**: 1 total markers (0.22/1000w)
- **C3-simple**: 53 total markers (6.45/1000w)
- **C3-teams**: 114 total markers (15.14/1000w)

- C3-simple vs C0: +52 markers
- C3-teams vs C0: +113 markers
- C3-teams vs C3-simple: +61 markers

Density (per 1000 words, normalizes for length):
- C3-simple vs C0: +6.23/1000w
- C3-teams vs C0: +14.92/1000w
- C3-teams vs C3-simple: +8.69/1000w

### DayTrader (Sonnet)

- **C0 baseline**: 0 total markers (0/1000w)
- **C3-simple**: 72 total markers (5.96/1000w)
- **C3-teams**: 120 total markers (9.35/1000w)

- C3-simple vs C0: +72 markers
- C3-teams vs C0: +120 markers
- C3-teams vs C3-simple: +48 markers

Density (per 1000 words, normalizes for length):
- C3-simple vs C0: +5.96/1000w
- C3-teams vs C0: +9.35/1000w
- C3-teams vs C3-simple: +3.39/1000w

### Provenance markers specifically

- STAR: C0=0, C3-simple=46, C3-teams=113
- DayTrader: C0=0, C3-simple=70, C3-teams=112
