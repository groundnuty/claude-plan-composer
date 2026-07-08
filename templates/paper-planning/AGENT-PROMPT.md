# Kickoff prompt — author a cpc paper-planning config

> Hand this file to your paper's expert agent by path ("read this and do it").
> It is self-standing: it gives the mission and then points at the scaffold in
> this same directory. The agent should not need to read the planner's source.

---

## Your job

You are the domain expert for a scientific paper — you know its content, its
claims, and the venue it targets. Author a complete **cpc** project config that,
when run, produces a paper-construction plan for it. You are configuring the
planner, not writing the paper and not running the tool.

## What cpc is (context, so you know what you're configuring)

cpc ("claude-plan-composer") is a planning tool built on the Claude Agent SDK.
Instead of asking one session for a plan, it runs several Claude sessions in
parallel — each viewing the paper through a different analytical **lens** — then
**merges** them into one plan, scoring the variants across weighted
**dimensions** under a set of non-negotiable rules (a **constitution**), and
finally a **verify** pass checks the result. The value is diversity: several
partial views, each strong somewhere, synthesized into something better than a
single pass. Configured for a paper, a run yields a **paper-construction plan**
— a section-by-section blueprint (outline with word budgets, draft abstract,
contribution statements, citation map, figure/table specs, evaluation design,
task list, preemptive reviewer rebuttals) precise enough to write the first
draft from. It plans the paper; it does not write it.

## Read exactly two things (and nothing else in the planner repo)

In this same directory:

1. `ONBOARDING.md` — how a paper config is structured, and which parts are
   pre-filled tool mechanics vs which parts are yours to author.
2. `_template/` — the scaffold to copy and fill: `config.yaml`,
   `merge-config.yaml`, `prompts/00-common-context.md`, and
   `prompts/LENS-TEMPLATE.md` (how to write a lens).

Do not go spelunking in the planner's source — everything you need to produce a
valid config is in those two. If a mechanic isn't covered there, prefer the
scaffold's default over inventing a field (the config schema is strict — an
unknown key is a hard error).

## What I need from you before you start

If I haven't already told you, ask me for:
- **The paper repo** — its absolute path (becomes `work_dir`; lenses read prior
  material there and write their `research/*.md` deliverables into it).
- **Where to put the config** — the absolute path of the directory you should
  create and fill (often inside the paper repo, e.g. `<paper-repo>/cpc-config/`).
- **Any other repos** a lens must read (source code, data, a sibling paper) —
  their absolute paths (become `additional_dirs`).
- The **venue and format** if you don't already have them (name, track, page
  limit, column style, blind status, deadline).

## Produce this

Create the config directory at the location I gave you, by copying `_template/`
and filling every slot marked EXPERT from your knowledge of the paper:

- `config.yaml` — the absolute paths (`work_dir`, `context`, each
  `promptFile`, `additional_dirs`) and the `variants` lens roster.
- `merge-config.yaml` — the reviewer `role`, `output_title`,
  `project_description`, the `dimensions` (+ weights) that a reviewer at this
  venue actually weighs, and the paper-specific `constitution` rules.
- `prompts/00-common-context.md` — keep the research-discipline half; fill the
  paper-context half (venue, the work, candidate contributions stated as claims
  to verify, paths, scope/constraints).
- `prompts/NN-<slug>.md` — one file per lens. Design the roster the paper
  actually needs (there is no fixed menu; see `LENS-TEMPLATE.md`). Every section
  the paper must nail should be some lens's job, and the paper's novelty and its
  weaknesses should each have a lens that owns them.

Then delete `_template/LENS-TEMPLATE.md` from your copy (it's guidance, not a
lens).

## Hard constraints (from the scaffold — restated so you don't miss them)

- **Absolute paths** for `work_dir`, `context`, every `promptFile`, and
  `additional_dirs`. The planner reads them from wherever `cpc` runs, not from
  the config's folder — relative paths break.
- **Don't touch the pre-filled mechanics** (model tiers, effort, eval settings,
  the `output_goal` blueprint, the generic constitution rules) unless you have a
  specific reason; they are deliberate.
- **Tailor the constitution** to the venue: at least the page/word budget for
  the column format, the blind status (double- vs single-blind — do not carry a
  sibling paper's rule over), the scope guard, and the honesty line on what's
  implemented vs planned.
- Never select the "Mythos" / safeguards-lifted model.

## Finish

- Do **not** run cpc. Produce the filled config only.
- End with a short note for the human reviewer: the lens roster you chose and
  why, the dimensions and their weights, and any assumption you had to make.
- Hand it back for human review.
