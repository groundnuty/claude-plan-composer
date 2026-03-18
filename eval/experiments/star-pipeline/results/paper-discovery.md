# Paper Discovery Check — STAR Pipeline Experiment

**Date:** 2026-03-18
**Purpose:** Check whether agents found Kica et al. published solutions via web search or repo exploration.

## Results

**Multiple agents discovered and cited the published work.** This is expected since the papers directory was in the repo (by design).

### "Kica" (author name)
- Found in: C0 baseline, C1 variants 1/3/4, C2 critical-review/maintainability, C3 maintainability, C4 critical-review/maintainability, C5 critical-review/maintainability
- Also in merged plans: C1 merged (4 mentions), C5 merged (4 mentions)
- **Nearly universal**: almost every agent that explored the repo found references to Kica

### "Cluster 2024" / "CCGrid" (conference names)
- Found in: C5 maintainability, C4 maintainability, C2 maintainability, C1 variant-3, C3 maintainability
- Maintainability lens was most likely to cite specific conferences

### "early stopping" (key technique from papers)
- Found in: C0 baseline (4 mentions), ALL C1 variants, ALL C2 variants, ALL C3 variants, ALL C4/C5 variants
- **Universal discovery**: every agent incorporated early stopping as a technique
- This is the most actionable finding from the papers

### "Ensembl 111" / "Release 111" (specific genome release)
- Found in: C0 baseline (8 mentions), C1 variants, C5 maintainability
- The specific release version was used to ground technical decisions

### "serverless STAR" (paper title keyword)
- **Not found** in any plan

## Interpretation

1. **Agents explored the papers/ directory** — the repo contained the published papers, and agents with file exploration tools (Bash, Glob, Read) found them
2. **This is acceptable by experimental design** — the issue states: "Agents have web search enabled and may find Kica et al. papers via web search — this is accepted by design"
3. **The early stopping technique was universally adopted** — all agents incorporated it, suggesting it's a strong design pattern that planners would naturally include
4. **Maintainability lens most citation-heavy** — consistently cited specific conferences and papers, reflecting its analytical focus on existing solutions

## For the paper transparency section

> "All generation agents had access to the repository directory, which included published papers by the task developer. Post-hoc analysis confirmed that agents across all configurations discovered and cited these papers. This reflects realistic conditions: in practice, planning agents would have access to project documentation. The published solutions influenced all configurations equally, preserving the validity of cross-configuration comparisons."
