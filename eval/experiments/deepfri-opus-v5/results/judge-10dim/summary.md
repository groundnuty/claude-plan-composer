# DeepFRI v5 Judge Results — 10-Dimension Prompt

Judge model: claude-sonnet-4-20250514
Prompt: `judge-prompt-10dim.md` (aligned with STAR v3 for cross-task comparability)

## Results

### 1. C0-v5 vs C3-v5 (pipeline value)

| Metric | C0-v5 | C3-v5 | Delta |
|--------|-------|-------|-------|
| Total | 40.5/50 | 50.0/50 | **+9.5** |
| Run 1 pref | C3-v5 | | |
| Run 2 pref | C3-v5 | | |
| Position bias | None | | |

Dimension breakdown:
- completeness: 4.0 vs 5.0 (+1.0)
- actionability: 4.0 vs 5.0 (+1.0)
- consistency: 4.0 vs 5.0 (+1.0)
- coverageBreadth: 4.0 vs 5.0 (+1.0)
- technicalDepth: 4.0 vs 5.0 (+1.0)
- scientificRigor: 4.5 vs 5.0 (+0.5)
- scalabilityDesign: 4.0 vs 5.0 (+1.0)
- costAwareness: 4.0 vs 5.0 (+1.0)
- reproducibility: 4.0 vs 5.0 (+1.0)
- riskMitigation: 4.0 vs 5.0 (+1.0)

### 2. C3-v5-default vs C3-v4-taskspec (default lenses vs task-specific)

| Metric | C3-v5-default | C3-v4-taskspec | Delta |
|--------|--------------|----------------|-------|
| Total | 47.0/50 | 45.0/50 | **+2.0** |
| Run 1 pref | C3-v5-default | | |
| Run 2 pref | C3-v4-taskspec | | |
| Position bias | DETECTED | | |

Dimension breakdown:
- completeness: 5.0 vs 5.0 (0.0)
- actionability: 5.0 vs 4.5 (-0.5)
- consistency: 5.0 vs 4.5 (-0.5)
- coverageBreadth: 4.5 vs 4.5 (0.0)
- technicalDepth: 5.0 vs 4.0 (-1.0)
- scientificRigor: 4.5 vs 4.5 (0.0)
- scalabilityDesign: 4.5 vs 4.5 (0.0)
- costAwareness: 4.5 vs 4.5 (0.0)
- reproducibility: 4.5 vs 4.5 (0.0)
- riskMitigation: 4.5 vs 4.5 (0.0)

### 3. C3-simple vs C3-teams (merge strategy)

| Metric | C3-simple | C3-teams | Delta |
|--------|-----------|----------|-------|
| Total | 45.5/50 | 45.0/50 | **+0.5** |
| Run 1 pref | C3-simple | | |
| Run 2 pref | C3-teams | | |
| Position bias | DETECTED | | |

Dimension breakdown:
- completeness: 5.0 vs 5.0 (0.0)
- actionability: 4.5 vs 4.5 (0.0)
- consistency: 5.0 vs 4.0 (-1.0)
- coverageBreadth: 5.0 vs 4.5 (-0.5)
- technicalDepth: 4.5 vs 4.5 (0.0)
- scientificRigor: 2.5 vs 4.5 (+2.0)
- scalabilityDesign: 4.5 vs 4.5 (0.0)
- costAwareness: 5.0 vs 4.5 (-0.5)
- reproducibility: 5.0 vs 4.5 (-0.5)
- riskMitigation: 4.5 vs 4.5 (0.0)

## Cross-Task Comparison (now on same /50 scale)

| Comparison | STAR v3 | DeepFRI v5 |
|-----------|---------|------------|
| C3 vs C0 delta | +9.5/50 | +9.5/50 |
| Simple vs Teams delta | +4.5/50 | +0.5/50 |
| Default vs Task-specific | N/A | +2.0/50 |
