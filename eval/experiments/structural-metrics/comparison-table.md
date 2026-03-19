# Structural Metrics: Bias-Free Plan Comparison

Zero-LLM evaluation -- pure regex/text analysis on 6 plans.

## STAR Pipeline Opus

| Metric | C0 | C3-simple | C3-teams |
|--------|--------|--------|--------|
| Words | 4449 | 8223 | 7528 |
| Sections | 51 | 114 | 94 |
| Numbered steps | 65 | 96 | 66 |
| Technology names (unique) | 9 | 13 | 12 |
| Numerical specifications | 109 | 199 | 226 |
| Acceptance criteria markers | 3 | 15 | 9 |
| Phase/sequence markers | 28 | 31 | 27 |

### Technologies found

- **C0**: S3, EC2, Terraform, Helm, STAR, SRA, FASTQ, BAM, SAM
- **C3-simple**: S3, EC2, Fargate, Docker, Terraform, STAR, Nextflow, AWS Batch, SRA, FASTQ, BAM, SAM, GDPR
- **C3-teams**: S3, EC2, Fargate, Terraform, STAR, Nextflow, AWS Batch, SRA, FASTQ, BAM, SAM, GDPR

### STAR Pipeline Opus -- Delta from C0

| Metric | C3-simple vs C0 | C3-teams vs C0 | C3-teams vs C3-simple |
|--------|----------------|----------------|----------------------|
| Words | +3774 | +3079 | -695 |
| Sections | +63 | +43 | -20 |
| Numbered steps | +31 | +1 | -30 |
| Technology names (unique) | +4 | +3 | -1 |
| Numerical specifications | +90 | +117 | +27 |
| Acceptance criteria markers | +12 | +6 | -6 |
| Phase/sequence markers | +3 | -1 | -4 |

## DayTrader Sonnet

| Metric | C0 | C3-simple | C3-teams |
|--------|--------|--------|--------|
| Words | 5653 | 12083 | 12831 |
| Sections | 80 | 113 | 98 |
| Numbered steps | 93 | 157 | 99 |
| Technology names (unique) | 19 | 19 | 18 |
| Numerical specifications | 97 | 211 | 224 |
| Acceptance criteria markers | 3 | 14 | 17 |
| Phase/sequence markers | 26 | 76 | 118 |

### Technologies found

- **C0**: Redis, Kafka, Kubernetes, PostgreSQL, Istio, OpenTelemetry, Prometheus, Grafana, GitHub Actions, ArgoCD, STAR, SAM, Liberty, EJB, Servlet, COBOL, Strangler Fig, Circuit Breaker, GDPR
- **C3-simple**: Redis, Kafka, S3, Kubernetes, PostgreSQL, Istio, OpenTelemetry, Prometheus, Grafana, ArgoCD, STAR, SAM, Liberty, EJB, Servlet, COBOL, Strangler Fig, Circuit Breaker, GDPR
- **C3-teams**: Redis, Kafka, S3, Kubernetes, PostgreSQL, Istio, OpenTelemetry, Prometheus, Grafana, STAR, SAM, Liberty, EJB, Servlet, COBOL, Strangler Fig, Circuit Breaker, GDPR

### DayTrader Sonnet -- Delta from C0

| Metric | C3-simple vs C0 | C3-teams vs C0 | C3-teams vs C3-simple |
|--------|----------------|----------------|----------------------|
| Words | +6430 | +7178 | +748 |
| Sections | +33 | +18 | -15 |
| Numbered steps | +64 | +6 | -58 |
| Technology names (unique) | 0 | -1 | -1 |
| Numerical specifications | +114 | +127 | +13 |
| Acceptance criteria markers | +11 | +14 | +3 |
| Phase/sequence markers | +50 | +92 | +42 |

## Analysis

### STAR

**C3-teams leads on 1 metrics:** Numerical specifications (226 vs 199)
**C3-simple leads on 6 metrics:** Words (8223 vs 7528); Sections (114 vs 94); Numbered steps (96 vs 66); Technology names (unique) (13 vs 12); Acceptance criteria markers (15 vs 9); Phase/sequence markers (31 vs 27)

C3-simple exceeds C0 on 7/7 metrics. C3-teams exceeds C0 on 6/7 metrics.

### DayTrader

**C3-teams leads on 4 metrics:** Words (12831 vs 12083); Numerical specifications (224 vs 211); Acceptance criteria markers (17 vs 14); Phase/sequence markers (118 vs 76)
**C3-simple leads on 3 metrics:** Sections (113 vs 98); Numbered steps (157 vs 99); Technology names (unique) (19 vs 18)

C3-simple exceeds C0 on 6/7 metrics. C3-teams exceeds C0 on 6/7 metrics.
