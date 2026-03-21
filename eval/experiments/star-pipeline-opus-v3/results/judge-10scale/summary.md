# STAR v3 Judge Results — 1-10 Scale (Multi-Family)

Families: claude, gemini, gpt
Scale: 1-10 per dimension (max 100/100)

## C0 vs C3-simple

| Family | C0 | C3-simple | Delta | Bias | Pref1 | Pref2 |
|--------|------|-------|-------|------|-------|-------|
| claude | 75.0 | 97.0 | +22.0 | no | C3-simple | C3-simple |
| gemini | 76.5 | 99.5 | +23.0 | no | C3-simple | C3-simple |

### claude dimension breakdown
- completeness: 7.5 vs 10.0 (+2.5)
- actionability: 8.0 vs 10.0 (+2.0)
- consistency: 7.5 vs 9.0 (+1.5)
- coverageBreadth: 7.5 vs 10.0 (+2.5)
- technicalDepth: 7.5 vs 10.0 (+2.5)
- scientificRigor: 7.0 vs 9.0 (+2.0)
- scalabilityDesign: 7.5 vs 9.0 (+1.5)
- costAwareness: 8.5 vs 10.0 (+1.5)
- reproducibility: 7.0 vs 10.0 (+3.0)
- riskMitigation: 7.0 vs 10.0 (+3.0)

### gemini dimension breakdown
- completeness: 8.0 vs 10.0 (+2.0)
- actionability: 7.5 vs 10.0 (+2.5)
- consistency: 8.0 vs 10.0 (+2.0)
- coverageBreadth: 7.5 vs 10.0 (+2.5)
- technicalDepth: 7.5 vs 10.0 (+2.5)
- scientificRigor: 7.0 vs 9.5 (+2.5)
- scalabilityDesign: 8.0 vs 10.0 (+2.0)
- costAwareness: 9.0 vs 10.0 (+1.0)
- reproducibility: 7.5 vs 10.0 (+2.5)
- riskMitigation: 6.5 vs 10.0 (+3.5)

## C3-simple vs C3-teams

| Family | C3-simple | C3-teams | Delta | Bias | Pref1 | Pref2 |
|--------|------|-------|-------|------|-------|-------|
| claude | 80.5 | 86.0 | +5.5 | YES | C3-simple | C3-teams |
| gemini | 93.5 | 100.0 | +6.5 | no | C3-teams | C3-teams |

### claude dimension breakdown
- completeness: 8.5 vs 8.5 (0.0)
- actionability: 8.0 vs 8.5 (+0.5)
- consistency: 8.5 vs 8.5 (0.0)
- coverageBreadth: 8.5 vs 8.5 (0.0)
- technicalDepth: 8.0 vs 9.0 (+1.0)
- scientificRigor: 7.5 vs 8.5 (+1.0)
- scalabilityDesign: 8.0 vs 8.5 (+0.5)
- costAwareness: 8.0 vs 8.5 (+0.5)
- reproducibility: 7.5 vs 8.5 (+1.0)
- riskMitigation: 8.0 vs 9.0 (+1.0)

### gemini dimension breakdown
- completeness: 10.0 vs 10.0 (0.0)
- actionability: 9.5 vs 10.0 (+0.5)
- consistency: 9.5 vs 10.0 (+0.5)
- coverageBreadth: 10.0 vs 10.0 (0.0)
- technicalDepth: 9.0 vs 10.0 (+1.0)
- scientificRigor: 8.0 vs 10.0 (+2.0)
- scalabilityDesign: 9.0 vs 10.0 (+1.0)
- costAwareness: 9.5 vs 10.0 (+0.5)
- reproducibility: 10.0 vs 10.0 (0.0)
- riskMitigation: 9.0 vs 10.0 (+1.0)

