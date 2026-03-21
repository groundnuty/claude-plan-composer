# DeepFRI v5 Judge Results — 1-10 Scale (Multi-Family)

Families: claude, gemini, gpt
Scale: 1-10 per dimension (max 100/100)

## C0 vs C3-simple

| Family | C0 | C3-simple | Delta | Bias | Pref1 | Pref2 |
|--------|------|-------|-------|------|-------|-------|
| claude | 79.5 | 96.0 | +16.5 | no | C3-simple | C3-simple |
| gemini | 87.5 | 100.0 | +12.5 | no | C3-simple | C3-simple |
| gpt | 79.0 | 92.5 | +13.5 | no | C3-simple | C3-simple |

### claude dimension breakdown
- completeness: 8.5 vs 10.0 (+1.5)
- actionability: 8.0 vs 10.0 (+2.0)
- consistency: 8.0 vs 9.0 (+1.0)
- coverageBreadth: 8.0 vs 10.0 (+2.0)
- technicalDepth: 8.0 vs 10.0 (+2.0)
- scientificRigor: 8.0 vs 9.0 (+1.0)
- scalabilityDesign: 8.5 vs 9.5 (+1.0)
- costAwareness: 8.0 vs 9.5 (+1.5)
- reproducibility: 7.0 vs 9.5 (+2.5)
- riskMitigation: 7.5 vs 9.5 (+2.0)

### gemini dimension breakdown
- completeness: 9.0 vs 10.0 (+1.0)
- actionability: 8.5 vs 10.0 (+1.5)
- consistency: 10.0 vs 10.0 (0.0)
- coverageBreadth: 8.5 vs 10.0 (+1.5)
- technicalDepth: 8.0 vs 10.0 (+2.0)
- scientificRigor: 8.5 vs 10.0 (+1.5)
- scalabilityDesign: 9.0 vs 10.0 (+1.0)
- costAwareness: 9.0 vs 10.0 (+1.0)
- reproducibility: 9.0 vs 10.0 (+1.0)
- riskMitigation: 8.0 vs 10.0 (+2.0)

### gpt dimension breakdown
- completeness: 8.0 vs 9.5 (+1.5)
- actionability: 7.5 vs 9.5 (+2.0)
- consistency: 7.5 vs 9.0 (+1.5)
- coverageBreadth: 8.0 vs 10.0 (+2.0)
- technicalDepth: 8.0 vs 9.0 (+1.0)
- scientificRigor: 8.0 vs 8.5 (+0.5)
- scalabilityDesign: 8.5 vs 9.5 (+1.0)
- costAwareness: 8.0 vs 9.0 (+1.0)
- reproducibility: 8.0 vs 9.5 (+1.5)
- riskMitigation: 7.5 vs 9.0 (+1.5)

## C3-simple vs C3-teams

| Family | C3-simple | C3-teams | Delta | Bias | Pref1 | Pref2 |
|--------|------|-------|-------|------|-------|-------|
| claude | 86.5 | 83.0 | -3.5 | YES | C3-simple | C3-teams |
| gemini | 99.0 | 98.5 | -0.5 | YES | C3-simple | C3-teams |

### claude dimension breakdown
- completeness: 9.0 vs 9.0 (0.0)
- actionability: 8.5 vs 8.5 (0.0)
- consistency: 8.5 vs 7.5 (-1.0)
- coverageBreadth: 9.0 vs 8.5 (-0.5)
- technicalDepth: 9.0 vs 8.5 (-0.5)
- scientificRigor: 8.0 vs 8.0 (0.0)
- scalabilityDesign: 9.0 vs 8.5 (-0.5)
- costAwareness: 8.5 vs 8.0 (-0.5)
- reproducibility: 8.0 vs 8.0 (0.0)
- riskMitigation: 9.0 vs 8.5 (-0.5)

### gemini dimension breakdown
- completeness: 10.0 vs 9.5 (-0.5)
- actionability: 10.0 vs 9.5 (-0.5)
- consistency: 10.0 vs 10.0 (0.0)
- coverageBreadth: 10.0 vs 10.0 (0.0)
- technicalDepth: 9.5 vs 9.5 (0.0)
- scientificRigor: 10.0 vs 10.0 (0.0)
- scalabilityDesign: 10.0 vs 10.0 (0.0)
- costAwareness: 10.0 vs 10.0 (0.0)
- reproducibility: 10.0 vs 10.0 (0.0)
- riskMitigation: 9.5 vs 10.0 (+0.5)

## C3-v5-default vs C3-v4-taskspec

| Family | C3-v5-default | C3-v4-taskspec | Delta | Bias | Pref1 | Pref2 |
|--------|------|-------|-------|------|-------|-------|
| claude | 84.5 | 85.0 | +0.5 | YES | C3-v5-default | C3-v4-taskspec |
| gemini | 98.0 | 96.5 | -1.5 | YES | C3-v4-taskspec | C3-v5-default |

### claude dimension breakdown
- completeness: 8.5 vs 8.5 (0.0)
- actionability: 8.0 vs 8.5 (+0.5)
- consistency: 8.5 vs 8.5 (0.0)
- coverageBreadth: 8.0 vs 8.5 (+0.5)
- technicalDepth: 9.0 vs 8.5 (-0.5)
- scientificRigor: 8.5 vs 8.5 (0.0)
- scalabilityDesign: 9.0 vs 8.5 (-0.5)
- costAwareness: 8.0 vs 8.5 (+0.5)
- reproducibility: 8.5 vs 8.5 (0.0)
- riskMitigation: 8.5 vs 8.5 (0.0)

### gemini dimension breakdown
- completeness: 10.0 vs 10.0 (0.0)
- actionability: 9.5 vs 10.0 (+0.5)
- consistency: 10.0 vs 9.5 (-0.5)
- coverageBreadth: 10.0 vs 9.5 (-0.5)
- technicalDepth: 10.0 vs 9.5 (-0.5)
- scientificRigor: 9.5 vs 9.5 (0.0)
- scalabilityDesign: 10.0 vs 9.5 (-0.5)
- costAwareness: 9.0 vs 10.0 (+1.0)
- reproducibility: 10.0 vs 9.0 (-1.0)
- riskMitigation: 10.0 vs 10.0 (0.0)

