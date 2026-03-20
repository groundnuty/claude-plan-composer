# STAR Pipeline Opus Lens Ablation Results

**Research question:** Which lens matters most for plan quality?

**Method:** Drop one lens at a time from the default set
(security, maintainability, performance, critical-review),
then compare each 3-lens ablation against the C3-full baseline.

**Baseline:** C3-full (portability, reliability, performance, critical-review)
from `star-pipeline-opus-v2-no-papers/results/c3/merged-plan.md`

Generation model: claude-opus-4-20250514
Judge model: claude-sonnet-4-20250514
10 dimensions scored on 1-5 scale (max total: 50).

## Ablation Overview

| # | Dropped Lens | C3-full | Ablation | Delta | Run 1 Pref | Run 2 Pref | Bias? |
|---|-------------|---------|----------|-------|-----------|-----------|-------|
| 1 | security | 49.5/50 | 40.0/50 | -9.5 | C3-full | C3-full | no |
| 2 | maintainability | 50.0/50 | 45.5/50 | -4.5 | C3-full | no-maintainability | YES |
| 3 | performance | 44.5/50 | 44.5/50 | 0.0 | C3-full | no-performance | YES |
| 4 | critical | 48.0/50 | 49.0/50 | +1.0 | no-critical | no-critical | no |

## Dimension Breakdown

### C3-full vs no-security

| Dimension | C3-full | no-security | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 4.0 | -1.0 |
| actionability | 5.0 | 4.0 | -1.0 |
| consistency | 5.0 | 4.0 | -1.0 |
| coverageBreadth | 5.0 | 4.0 | -1.0 |
| technicalDepth | 5.0 | 4.0 | -1.0 |
| scientificRigor | 4.5 | 4.0 | -0.5 |
| scalabilityDesign | 5.0 | 4.0 | -1.0 |
| costAwareness | 5.0 | 4.0 | -1.0 |
| reproducibility | 5.0 | 4.0 | -1.0 |
| riskMitigation | 5.0 | 4.0 | -1.0 |
| **TOTAL** | **49.5** | **40.0** | **-9.5** |

Preference: Run 1 = C3-full, Run 2 = C3-full

### C3-full vs no-maintainability

| Dimension | C3-full | no-maintainability | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 4.5 | -0.5 |
| actionability | 5.0 | 4.5 | -0.5 |
| consistency | 5.0 | 4.5 | -0.5 |
| coverageBreadth | 5.0 | 4.5 | -0.5 |
| technicalDepth | 5.0 | 4.5 | -0.5 |
| scientificRigor | 5.0 | 4.5 | -0.5 |
| scalabilityDesign | 5.0 | 4.5 | -0.5 |
| costAwareness | 5.0 | 5.0 | 0.0 |
| reproducibility | 5.0 | 4.5 | -0.5 |
| riskMitigation | 5.0 | 4.5 | -0.5 |
| **TOTAL** | **50.0** | **45.5** | **-4.5** |

Preference: Run 1 = C3-full, Run 2 = no-maintainability (position bias detected)

### C3-full vs no-performance

| Dimension | C3-full | no-performance | Delta |
|-----------|--------|---------|-------|
| completeness | 4.5 | 4.5 | 0.0 |
| actionability | 4.5 | 4.5 | 0.0 |
| consistency | 4.5 | 4.5 | 0.0 |
| coverageBreadth | 4.5 | 4.5 | 0.0 |
| technicalDepth | 4.5 | 4.5 | 0.0 |
| scientificRigor | 4.0 | 4.0 | 0.0 |
| scalabilityDesign | 4.5 | 4.5 | 0.0 |
| costAwareness | 4.5 | 4.5 | 0.0 |
| reproducibility | 4.5 | 4.5 | 0.0 |
| riskMitigation | 4.5 | 4.5 | 0.0 |
| **TOTAL** | **44.5** | **44.5** | **0.0** |

Preference: Run 1 = C3-full, Run 2 = no-performance (position bias detected)

### C3-full vs no-critical

| Dimension | C3-full | no-critical | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 5.0 | 5.0 | 0.0 |
| consistency | 4.5 | 4.5 | 0.0 |
| coverageBreadth | 5.0 | 5.0 | 0.0 |
| technicalDepth | 5.0 | 5.0 | 0.0 |
| scientificRigor | 5.0 | 5.0 | 0.0 |
| scalabilityDesign | 4.5 | 5.0 | +0.5 |
| costAwareness | 5.0 | 4.5 | -0.5 |
| reproducibility | 4.5 | 5.0 | +0.5 |
| riskMitigation | 4.5 | 5.0 | +0.5 |
| **TOTAL** | **48.0** | **49.0** | **+1.0** |

Preference: Run 1 = no-critical, Run 2 = no-critical

## Interpretation

**Lens importance ranking** (by quality drop when removed):

1. **security** (-9.5): Removing this lens causes the largest quality drop.
1. **maintainability** (-4.5): Removing this lens causes the largest quality drop.
- **performance** (0.0): Removing this lens has minimal impact.
- **critical** (1.0): Removing this lens has minimal impact.

