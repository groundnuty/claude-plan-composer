# Common Context: Euro-Par 2026 Paper Critical Review

## Task

Critically review a 12-page paper (14-page limit including references, LNCS format) submitted to Euro-Par 2026 Track 2: "Scheduling, Resource Management, Cloud, Edge Computing, and Workflows." The paper is about an agentic AI architecture that translates natural-language research questions into executable scientific workflows.

**Goal:** Identify weaknesses and suggest improvements to maximize acceptance probability. Bias toward ADDING content — the paper has ~1 page of headroom and it is better to have more quality text than less.

## How to Read the Paper

The paper lives in the `work_dir`. Read these files in order:

1. `main.tex` — abstract (lines 62-66), author list, structure
2. `sections/introduction.tex` — problem framing, contributions
3. `sections/related-work.tex` — three subsections
4. `sections/architecture.tex` — components + pipeline (includes what would normally be "implementation")
5. `sections/skills.tex` — knowledge layer details
6. `sections/evaluation.tex` — ablation, deferred generation, E2E results
7. `sections/conclusion.tex` — summary and limitations
8. `references.bib` — bibliography

**IMPORTANT:** Many .tex files contain commented-out content (lines starting with `%`). This is intentionally preserved — some of it is good content that was cut for space. Part of your job is to identify which commented-out blocks should be uncommented.

**IMPORTANT:** `sections/implementation.tex` is intentionally empty — its content was folded into `sections/architecture.tex`.

## The Conference

- **Euro-Par 2026**, 32nd edition, Pisa, Italy
- **Track 2**: Scheduling, Resource Management, Cloud, Edge Computing, and Workflows
- **Page limit**: 14 pages including references (LNCS format)
- **Current paper**: ~12 pages (1 page headroom available)
- **Review**: Single-blind
- **Track topics include**: scheduling algorithms, resource management, cloud computing, edge computing, workflows, fault tolerance, energy efficiency

## Key Facts About the System

- **Three-layer architecture**: semantic (LLM interprets intent), deterministic (generators produce DAGs), knowledge (Skills encode domain expertise)
- **Four agents**: Conductor (orchestrator), Workflow Composer (intent → DAG), Deployment Service (infrastructure), Execution Sentinel (monitoring)
- **Skills**: markdown documents authored by domain experts — vocabulary mappings, constraints, optimization strategies
- **Deferred generation**: advisory plan first, then regenerate DAG after measuring actual data sizes
- **Demonstrated on**: 1000 Genomes variant-calling pipeline, HyperFlow WMS, Kubernetes
- **Key results**: Skills raise accuracy 44%→83%, deferred gen saves 92% data transfer, E2E overhead <15s LLM time, <$0.001/query

## What the Authors Need

A prioritized list of improvements they can execute before submission today. For each:
- What exactly to change (section, paragraph, or commented-out block reference)
- Why it matters (what reviewer concern it addresses)
- Concrete suggestion (specific wording or content)
- Space impact (how many lines it adds/removes)

Do NOT suggest:
- Rewriting sections from scratch
- Changes to the abstract (already submitted)
- Adding new experimental results (no time)
- Removing content unless it's actively harmful
