# How to write a lens (TEMPLATE — this file is not itself a lens)

A **lens** is one analytical perspective on the paper, run as its own parallel
session that writes one `research/*.md`. Choose the set of perspectives that
together cover what YOUR paper has to prove, then write one file per lens as
`prompts/01-<slug>.md`, `prompts/02-<slug>.md`, … and list each in
`config.yaml`'s `variants:`. Delete this template from your copy.

There is no required roster and no fixed number — a short poster might need
three lenses, a full empirical paper six. What matters is coverage: every
section the paper must nail should be some lens's job, and the paper's novelty
and its weaknesses should each have a lens that owns them.

Each lens file follows this shape:

    # Lens NN — <name>
    **Role.** <the one perspective this lens takes, in a sentence>
    **You are.** <persona: the kind of expert who holds this perspective>
    **Produce.** research/<slug>.md — <the single artifact and what's in it>

    <specific instructions: what to read (name files/repos), what questions to
     answer, what to plan for — paragraphs, a figure, a table, a citation set,
     an experiment. Give the goal and trust the model to reach it.>

HARD CONSTRAINTS: one perspective and one `research/*.md` artifact per lens; a
lens stays in its lane and does not try to plan the whole paper. The models are
capable — describe the ROLE well and let them work; don't micro-script steps.

---

## Illustrative voice samples — the SHAPE, not a menu to copy

These show how a role reads when it is written well. They are deliberately
generic. Your paper's lenses may be none of these — invent the perspectives it
actually needs. (Across real paper runs, a few archetypes recur: something that
grounds the method in what's actually built, something that owns the
literature/novelty, something that designs the evaluation, an adversarial
reviewer, and one or two domain-specialist lenses unique to the paper. Treat
that as a starting palette, not a checklist.)

**Sample — a "ground the claims in reality" lens**
> # Lens 01 — <name it>
> **Role.** Ground the method/architecture sections in what the system
> actually does, so no claim outruns the implementation.
> **You are.** An architect who reads the real source before describing it.
> **Produce.** research/architecture.md — the method-section plan, a figure
> sketch, and a per-subsection space budget.

**Sample — an "evidence and positioning" lens**
> # Lens 0N — <name it>
> **Role.** Place the work in the literature and defend its novelty: find the
> closest prior work and the papers that threaten the claim.
> **You are.** A critical research librarian who verifies every citation.
> **Produce.** research/related-work.md — an organized, annotated corpus with a
> positioning statement and per-competitor differentiation.

**Sample — an "evaluation design" lens**
> # Lens 0N — <name it>
> **Role.** Design the evaluation a reviewer at this venue would demand:
> baselines, ablations, metrics, and what makes a result convincing here.
> **You are.** An empirical methodologist fluent in the venue's expectations.
> **Produce.** research/evaluation.md — the experiment plan, the table/figure
> specs, and the metrics with their data sources.

**Sample — an "adversary" lens**
> # Lens 0N — <name it>
> **Role.** Attack the paper as a hostile-but-fair reviewer would; surface the
> weaknesses before a real reviewer does, each with a mitigation.
> **You are.** A skeptical program-committee member for this venue.
> **Produce.** research/review.md — weaknesses with a severity and a concrete
> fix or rebuttal for each.

**Sample — a "domain specialist" lens (the one only your paper needs)**
> # Lens 0N — <name it for your domain>
> **Role.** Bring the domain fidelity no general reviewer has — the part of the
> paper that is only correct if someone who knows <the domain> checks it.
> **You are.** <the specific expert: a practitioner in the application area,
> a maintainer of the system being compared against, etc.>
> **Produce.** research/<domain>.md — the domain-accurate section content, the
> right comparisons, and the objections only a specialist would raise.
