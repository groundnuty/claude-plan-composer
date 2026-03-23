# Structural Metrics Across All Plans

Zero-LLM metric: word count, headings, list items, code blocks, tables.

## Per-Plan Results

| Experiment | Condition | Words | Headings | Lists | Code | Tables | Words/Section |
|-----------|-----------|-------|----------|-------|------|--------|--------------:|
| STAR v3 | C0 | 4490 | 39 | 125 | 13 | 67 | 115 |
| STAR v3 | C3-simple | 8266 | 115 | 159 | 16 | 163 | 72 |
| STAR v3 | C3-teams | 9030 | 117 | 167 | 20 | 220 | 77 |
| DeepFRI v5 | C0 | 3787 | 66 | 136 | 15 | 40 | 57 |
| DeepFRI v5 | C3-simple | 7845 | 95 | 177 | 20 | 160 | 83 |
| DeepFRI v5 | C3-teams | 9340 | 106 | 253 | 19 | 169 | 88 |
| DayTrader v2 | C0 | 4158 | 51 | 183 | 10 | 118 | 82 |
| DayTrader v2 | C3-simple | 9116 | 85 | 276 | 8 | 246 | 107 |
| DayTrader v2 | C3-teams | 9572 | 100 | 331 | 7 | 265 | 96 |
| DeepFRI v6 | C0 | 4570 | 62 | 203 | 20 | 82 | 74 |
| DeepFRI v6 | C3-simple | 11713 | 104 | 309 | 27 | 215 | 113 |
| DeepFRI v6 | C3-teams | 9427 | 98 | 270 | 26 | 189 | 96 |
| DayTrader v3 | C0 | 3547 | 15 | 163 | 7 | 76 | 236 |
| DayTrader v3 | C3-simple | 9417 | 83 | 182 | 8 | 252 | 113 |

## Cross-Condition Averages

| Condition | Plans | Avg words | Avg headings | Avg lists | Avg code | Avg tables | Avg words/section |
|-----------|-------|----------|-------------|----------|---------|----------|-----------------:|
| C0 | 5 | 4110 | 47 | 162 | 13 | 77 | 113 |
| C3-simple | 5 | 9271 | 96 | 221 | 16 | 207 | 98 |
| C3-teams | 4 | 9342 | 105 | 255 | 18 | 211 | 89 |

## C3/C0 Ratios (averaged across tasks)

| Metric | C3-simple/C0 | C3-teams/C0 |
|--------|-------------|-------------|
| Word count | 2.26× | 2.27× |
| Headings | 2.07× | 2.26× |
| List items | 1.36× | 1.58× |
| Code blocks | 1.22× | 1.38× |
| Table rows | 2.70× | 2.75× |

## Does Knowledge Affect Structure?

| Task | Condition | No-knowledge words | With-knowledge words | Change |
|------|-----------|-------------------|---------------------|--------|
| DeepFRI | C0 | 3787 | 4570 | +21% |
| DeepFRI | C3-simple | 7845 | 11713 | +49% |
| DayTrader | C0 | 4158 | 3547 | -15% |
| DayTrader | C3-simple | 9116 | 9417 | +3% |
