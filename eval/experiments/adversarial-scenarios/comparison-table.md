# Adversarial Scenario Testing

Each plan scored independently against 5 domain-specific production failure scenarios.
Verdicts: addressed (1.0), partial (0.5), not_addressed (0.0).
Judge: Gemini 2.5 Pro. Total: 30 API calls.

## STAR Pipeline

| Scenario | C0 | C3-simple | C3-teams |
|----------|-----|----------|----------|
| 10x scaling | addressed | addressed | addressed |
| OOM recovery | addressed | addressed | addressed |
| Spot interruption | addressed | addressed | addressed |
| Index version mgmt | partial | addressed | addressed |
| Download resilience | addressed | addressed | addressed |
| **Score** (/5) | **4.5** | **5.0** | **5.0** |

## DayTrader

| Scenario | C0 | C3-simple | C3-teams |
|----------|-----|----------|----------|
| 10x trade volume | addressed | addressed | addressed |
| DB failover | partial | addressed | addressed |
| Audit logging | addressed | addressed | addressed |
| COBOL batch miss | addressed | addressed | addressed |
| New service extension | addressed | addressed | addressed |
| **Score** (/5) | **4.5** | **5.0** | **5.0** |

## Analysis

**STAR Pipeline**: C0=4.5, C3-simple=5.0 (+0.5 vs C0), C3-teams=5.0 (+0.5 vs C0).
**DayTrader**: C0=4.5, C3-simple=5.0 (+0.5 vs C0), C3-teams=5.0 (+0.5 vs C0).

### Differentiating scenarios

- **STAR / Index version mgmt**: C0=partial, C3-simple=addressed, C3-teams=addressed
- **DayTrader / DB failover**: C0=partial, C3-simple=addressed, C3-teams=addressed

### Overall

Aggregate scores (out of 10): C0=9.0, C3-simple=10.0, C3-teams=10.0.
Multi-lens plans (C3) address more adversarial production scenarios than single-lens baseline (C0).
Simple merge and teams-based merge show equivalent adversarial coverage.
