# Dependency Graph Analysis

Extracted task dependency DAGs from 6 plans using Gemini 2.5 Pro.
All metrics are recomputed from the extracted task list (not self-reported by the LLM).

| Plan | Tasks | With Deps | Orphaned | Dep Coverage | Orphan Rate | Max Depth | Valid DAG |
|------|-------|----------|----------|-------------|------------|-----------|-----------|
| STAR C0 | 25 | 20 | 0 | 80.0% | 0.0% | 10 | yes |
| STAR C3-simple | 29 | 23 | 0 | 79.3% | 0.0% | 16 | yes |
| STAR C3-teams | 32 | 27 | 0 | 84.4% | 0.0% | 17 | yes |
| DayTrader C0 | 62 | 59 | 1 | 95.2% | 1.6% | 26 | yes |
| DayTrader C3-simple | 72 | 65 | 0 | 90.3% | 0.0% | 30 | yes |
| DayTrader C3-teams | 85 | 74 | 3 | 87.1% | 3.5% | 19 | yes |

## Analysis

### STAR

- **C0 vs C3-simple**: Dep coverage 80.0% -> 79.3% (-0.7%), orphan rate 0.0% -> 0.0% (0.0%)
- **C3-simple vs C3-teams**: Dep coverage 79.3% -> 84.4% (+5.1%), orphan rate 0.0% -> 0.0% (0.0%)
- **Task count**: C0=25, C3-simple=29, C3-teams=32
- **Max depth**: C0=10, C3-simple=16, C3-teams=17

### DayTrader

- **C0 vs C3-simple**: Dep coverage 95.2% -> 90.3% (-4.9%), orphan rate 1.6% -> 0.0% (-1.6%)
- **C3-simple vs C3-teams**: Dep coverage 90.3% -> 87.1% (-3.2%), orphan rate 0.0% -> 3.5% (+3.5%)
- **Task count**: C0=62, C3-simple=72, C3-teams=85
- **Max depth**: C0=26, C3-simple=30, C3-teams=19

## Interpretation

Higher dependency coverage + lower orphan rate = better integration quality.
Deeper DAGs indicate more sequential dependency chains (more structured plans).
More tasks indicates finer-grained decomposition of the implementation.
