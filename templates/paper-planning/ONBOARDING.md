# Onboarding: authoring a cpc config for a scientific paper

You are the expert for a paper — you know its domain, its content, and the
venue it targets. This guide takes you from that knowledge to a cpc project
config. You author the parts that need your expertise; the tool mechanics are
already filled in the scaffold under `_template/`. When you're done, hand the
config back — a human reviews and runs it.

> Two files sit in this directory. **`AGENT-PROMPT.md`** is the one-shot kickoff
> — hand it to an agent by path and it drives the whole task, pointing back here
> for detail. **This file (`ONBOARDING.md`)** is the reference it points to: the
> structure, the generic-vs-expert division, and the workflow. Read on if you
> want the full picture; if you were given `AGENT-PROMPT.md`, you're already on
> the right track.

## What cpc is (the concept — written to survive tool updates)

cpc ("claude-plan-composer") is a planning tool built on the Claude Agent SDK:
it turns one hard task into a rigorous plan by running many Claude sessions in
parallel and synthesizing them, rather than asking a single session for one
answer. It is general-purpose; this scaffold specializes it for planning
scientific papers.

The mechanism: cpc plans a hard piece of work by deliberately generating
**several different plans of it in parallel**, each from a distinct analytical
**lens**, then **merging** them into one. The merge scores the variants across
weighted **dimensions** under a set of non-negotiable rules (a **constitution**),
and a **verify** pass checks the result. The point is diversity: several partial
views, each strong somewhere, synthesized into something better than any single
pass produces.

Exact commands, flags, and model names change between versions — consult the
tool's own **README** for the current invocation (`cpc generate` → `cpc merge`,
or `cpc run` for both, then `cpc verify`). What is stable is the **file
contract** and the **generic-vs-expert division** below.

## What it produces for a scientific paper

Running this config yields one merged **paper-construction plan**: a blueprint
precise enough that a researcher (or another agent) can write the first draft
from it — a section-by-section outline with word budgets, a draft abstract,
numbered contribution statements, a citation map, figure and table specs, the
evaluation / case-study design, a writing task list, and preemptive answers to
reviewer objections. It **plans** the paper; it does not write it.

(cpc itself is general-purpose. This scaffold is specialized for planning
scientific papers — that is the outcome it is shaped to produce.)

## The files (the stable contract)

A project config is a directory:

```
config.yaml                    how generation runs (models, budgets, the lens roster)
merge-config.yaml              how the variants are merged and verified
prompts/00-common-context.md   shared context — research discipline + paper facts,
                               injected into EVERY lens
prompts/NN-<slug>.md           one file per lens — one analytical perspective each
```

### Where this directory lives, and why paths are absolute

This config directory normally sits **in the paper repo, separate from the
planner**. The planner reads the file paths inside `config.yaml` relative to
**the directory you run `cpc` from** — not relative to this config's own folder.
So a relative path like `prompts/00-common-context.md` is unreliable: it only
resolves if `cpc` happens to be launched from here.

**HARD CONSTRAINT: give `context` and every `promptFile` as ABSOLUTE paths.**
`work_dir` and `additional_dirs` are absolute for the same reason. This is the
one mechanical thing to get right so the config works wherever it's run from.

(The shared context is wired through `context:`, not `prompt:`. In the
planner, a lens that has its own `promptFile` does not also receive the
`prompt:` field — only `context:` is added to every lens. That is why the
research discipline lives inside `prompts/00-common-context.md` rather than a
separate system-prompt file: the common-context file is the one channel that
reliably reaches every lens.)

## The engine defaults (already set — here's what they mean)

You don't set these; they're pre-filled in the scaffold. Knowing them helps you
judge whether to change one:

- **Generation model: Fable 5** (`claude-fable-5`) — the strongest widely
  released tier, because planning a paper is deep-research work. Heavier and
  pricier than Opus; drop to `claude-opus-4-8[1m]` in `config.yaml` if depth
  isn't worth the cost on your paper.
- **Eval / verify model: Sonnet 5** (`claude-sonnet-5`) — a strong, cheaper
  judge than the generation model, set by the tool's own default (there is no
  model field to fill for it).
- **Effort: generation `high`** (bump to `xhigh` for the deepest planning on
  Fable), **eval `low`** (bump to `medium` for a higher-stakes paper),
  **merge and verify `high`** — the quality-critical phases get the deep
  reasoning.
- **Evaluation: multi-pass with consensus** (`eval_passes: 3`,
  `eval_consensus: majority`) — a single judging pass is noisy and a weak
  signal doesn't discriminate, so the judge votes across three passes.
- **Never the "Mythos" / safeguards-lifted model.** The scaffold only ever
  names standard, safety-cleared models; keep it that way.

## Who fills what

**Generic — already filled in the scaffold (leave it unless you have a reason):**
- `config.yaml` mechanics — model tier, effort, fallback, turn/time budgets, the
  base tool list, the file wiring
- `merge-config.yaml` — the eval block, effort per phase, `comparison_method`,
  the merge strategy, the `output_goal` (the blueprint spec), the advocate
  instruction, and the generic craft + lesson-learned constitution rules
- `prompts/00-common-context.md` — the **Research discipline** half (the top
  section)

**Expert — yours (this is why someone who knows the paper is needed):**
- `config.yaml` — the two absolute paths `work_dir` (the paper repo) and
  `context`, `additional_dirs` (repos your lenses read), the `variants` lens
  roster (each with an absolute `promptFile`), any project MCP tool
- `merge-config.yaml` — `work_dir`, the reviewer `role`, the `output_title`,
  `project_description`, the `dimensions` + weights, and the paper-specific
  constitution rules
- `prompts/00-common-context.md` — the **Paper context** half (venue, the work,
  candidate contributions, paths, scope)
- the lenses — which perspectives your paper needs, and each lens's prompt

## How to do it

1. **Copy** the contents of `_template/` (not this ONBOARDING file) into your
   paper project's config directory.
2. **Fill every slot marked EXPERT.** Each template part states its **role** —
   write to that role. The models running this are capable, so describe intent
   well rather than over-scripting steps. Where something is a **hard
   constraint**, the template says so — respect those.
3. **Design your lenses** (read `prompts/LENS-TEMPLATE.md`), write one file per
   lens, and list them in `config.yaml`'s `variants:`. There is no fixed roster
   — pick the perspectives your paper actually needs.
4. **Set the paths — all ABSOLUTE.** `work_dir` (the paper repo) and
   `additional_dirs` (every other repo a lens must open; a lens can only read a
   repo that is listed) — these appear in both `config.yaml` and
   `merge-config.yaml`. And in `config.yaml`: `context` and every `promptFile`.
   Relative paths break because the planner reads them from wherever `cpc` runs,
   not from this config's folder (see "Where this directory lives" above).
5. **Tune the constitution.** Keep the generic rules; add the paper-specific
   ones. The recurring categories that matter most: the page/word budget for
   your column format, the blind status (double- vs single-blind — this flips
   per venue, don't carry a sibling paper's rule over), the scope guard, and
   the honesty line on what's implemented vs planned.
6. **Hand the config back for human review** before it is run.

## A note on the generic-vs-expert line

The split isn't arbitrary: the generic half is what stays the same whether
you're writing for ASE, PPAM, Euro-Par or PP-RAI — model tiers, the blueprint
spec, research discipline. The expert half is everything a reviewer at *your*
venue weighs and everything only *you* know about the work. If you find yourself
editing a generic field, that's a signal — either you've found a real
improvement worth pushing back into the scaffold, or the value you want belongs
in an expert slot instead.
