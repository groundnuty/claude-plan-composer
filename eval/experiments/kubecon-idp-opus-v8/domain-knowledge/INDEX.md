# KubeCon IDP Domain Knowledge (Rationale Only — Policy B)

Read in this order:

1. **design-rationale.md** — WHY certain design decisions work for IDP infrastructure automation: portal fatigue problem, GitOps orchestration rationale, T-shirt sizing abstraction, auto-fix vs auto-block security philosophy, multi-cloud abstraction trade-offs, connection secret management, drift healing, 31 security findings with honest severity assessment, open questions and design tensions
2. **COMPARISON.md** — Trade-off analysis comparing 9+ approaches: portal-first vs backend-first, Terraform vs Crossplane, AWS Proton vs open-source, Backstage vs backend-first, 5-year TCO analysis, decision framework

NOTE: No solution source code or implementation details are included. Plans must be based on reasoning from these rationale documents. The following are EXCLUDED:
- All YAML configurations (crossplane/, argocd/, kyverno/, environments/)
- All scripts and CLI tools (scripts/, bin/)
- All examples and tests (examples/, tests/)
- All documents describing WHAT was built (PROJECT_SUMMARY.md, DELIVERABLES.md, CHANGELOG.md, README phase summaries)
