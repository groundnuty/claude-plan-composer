# STAR Pipeline Opus Lens Ablation Results

**Research question:** Which lens matters most for plan quality?

**Method:** Drop one lens at a time from the default set
(security, maintainability, performance, critical-review),
then compare each 3-lens ablation against the C3-full baseline.

**Baseline:** C3-full (security, maintainability, performance, critical-review)
Generated fresh with same lens set as ablations.

Generation model: claude-opus-4-20250514
Judge model: claude-sonnet-4-20250514
10 dimensions scored on 1-5 scale (max total: 50).

## Ablation Overview

| # | Dropped Lens | C3-full | Ablation | Delta | Run 1 Pref | Run 2 Pref | Bias? |
|---|-------------|---------|----------|-------|-----------|-----------|-------|
| 1 | security | 50.0/50 | 39.0/50 | -11.0 | C3-full | C3-full | no |
| 2 | maintainability | 50.0/50 | 35.0/50 | -15.0 | C3-full | C3-full | no |
| 3 | performance | 48.0/50 | 41.5/50 | -6.5 | C3-full | C3-full | no |
| 4 | critical | 49.5/50 | 46.0/50 | -3.5 | C3-full | C3-full | no |

## Dimension Breakdown

### C3-full vs no-security

| Dimension | C3-full | no-security | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 3.0 | -2.0 |
| actionability | 5.0 | 3.5 | -1.5 |
| consistency | 5.0 | 4.0 | -1.0 |
| coverageBreadth | 5.0 | 4.0 | -1.0 |
| technicalDepth | 5.0 | 4.5 | -0.5 |
| scientificRigor | 5.0 | 4.0 | -1.0 |
| scalabilityDesign | 5.0 | 4.0 | -1.0 |
| costAwareness | 5.0 | 4.0 | -1.0 |
| reproducibility | 5.0 | 4.0 | -1.0 |
| riskMitigation | 5.0 | 4.0 | -1.0 |
| **TOTAL** | **50.0** | **39.0** | **-11.0** |

Preference: Run 1 = C3-full, Run 2 = C3-full

### C3-full vs no-maintainability

| Dimension | C3-full | no-maintainability | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 3.0 | -2.0 |
| actionability | 5.0 | 3.0 | -2.0 |
| consistency | 5.0 | 3.5 | -1.5 |
| coverageBreadth | 5.0 | 3.5 | -1.5 |
| technicalDepth | 5.0 | 4.0 | -1.0 |
| scientificRigor | 5.0 | 4.0 | -1.0 |
| scalabilityDesign | 5.0 | 3.5 | -1.5 |
| costAwareness | 5.0 | 4.0 | -1.0 |
| reproducibility | 5.0 | 3.5 | -1.5 |
| riskMitigation | 5.0 | 3.0 | -2.0 |
| **TOTAL** | **50.0** | **35.0** | **-15.0** |

Preference: Run 1 = C3-full, Run 2 = C3-full

### C3-full vs no-performance

| Dimension | C3-full | no-performance | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 4.5 | -0.5 |
| actionability | 5.0 | 4.5 | -0.5 |
| consistency | 4.5 | 4.5 | 0.0 |
| coverageBreadth | 5.0 | 4.0 | -1.0 |
| technicalDepth | 5.0 | 4.0 | -1.0 |
| scientificRigor | 4.5 | 4.0 | -0.5 |
| scalabilityDesign | 4.5 | 4.0 | -0.5 |
| costAwareness | 5.0 | 4.0 | -1.0 |
| reproducibility | 4.5 | 4.0 | -0.5 |
| riskMitigation | 5.0 | 4.0 | -1.0 |
| **TOTAL** | **48.0** | **41.5** | **-6.5** |

Preference: Run 1 = C3-full, Run 2 = C3-full

### C3-full vs no-critical

| Dimension | C3-full | no-critical | Delta |
|-----------|--------|---------|-------|
| completeness | 5.0 | 5.0 | 0.0 |
| actionability | 5.0 | 4.5 | -0.5 |
| consistency | 4.5 | 4.5 | 0.0 |
| coverageBreadth | 5.0 | 5.0 | 0.0 |
| technicalDepth | 5.0 | 4.5 | -0.5 |
| scientificRigor | 5.0 | 4.5 | -0.5 |
| scalabilityDesign | 5.0 | 4.5 | -0.5 |
| costAwareness | 5.0 | 4.5 | -0.5 |
| reproducibility | 5.0 | 4.5 | -0.5 |
| riskMitigation | 5.0 | 4.5 | -0.5 |
| **TOTAL** | **49.5** | **46.0** | **-3.5** |

Preference: Run 1 = C3-full, Run 2 = C3-full

## Interpretation

**Lens importance ranking** (by quality drop when removed):

1. **maintainability** (-15.0): Removing this lens causes the largest quality drop.
1. **security** (-11.0): Removing this lens causes the largest quality drop.
1. **performance** (-6.5): Removing this lens causes the largest quality drop.
1. **critical** (-3.5): Removing this lens causes the largest quality drop.

