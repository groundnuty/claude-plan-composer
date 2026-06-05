# Research ideation runbook

How to use cpc when a research team is **stuck** and hands you documents, context,
and a codebase, and you need to produce **multiple candidate ways forward** that
another autonomous agent can later follow and validate.

This is a different job from cpc's usual paper/plan workflow. The deliverable is a
**catalog of divergent ideas**, not one merged plan — so we run the front half of
cpc (multi-lens generation) and finish with the `preserve` strategy instead of a
converging merge.

## What cpc will and won't do

- **Will:** examine the problem through several independent analytical lenses,
  ground each in the actual codebase + documents, and produce distinct candidate
  directions — each with its key assumption, a concrete validation test, and risks.
- **Won't:** solve the problem, or pick the "right" answer. It preserves options;
  a human or a downstream agent chooses and pursues one.

Set this expectation with the client explicitly.

## The shape of the run

```
ingest (codebase + docs + brief)
   └─ generate: 4–6 hand-authored FRAMING lenses, in parallel  → plan-*.md
        └─ preserve: catalog distinct ideas, kept divergent     → idea-catalog.md / .json
             └─ hand off idea-catalog.json to the downstream agent
```

Two load-bearing decisions:
1. **Lenses are different *framings of the problem*, not quality lenses.** Don't
   reuse the software security/maintainability/performance lenses; author framings
   specific to this research problem.
2. **Finish with `--strategy preserve`, never a converging merge.** The whole point
   is to keep the directions distinct.

---

## Step 1 — Ingest the material

Put everything where the lens sessions can reach it. cpc uses the 1M-context Opus
model by default and lets each lens read files on demand through its own angle.

In `config.yaml` (generation config; YAML is snake_case):

```yaml
model: claude-opus-4-8[1m]      # 1M context — the default; keep it
work_dir: /abs/path/to/their/codebase      # each lens can Read/Glob/Grep it
additional_dirs:
  - /abs/path/to/their/documents           # the handed-over doc pile
context: research-brief.md                 # injected into EVERY lens (see below)
max_turns: 200                             # give lenses room to research
timeout_ms: 7200000                        # 2h hard cap
self_reflection: true                      # each idea gets a blind-spots appendix
```

> **Recall hazard (important).** With docs left on disk and no index, a lens on a
> large budget might never open a critical document and ground its ideas on an
> unrepresentative slice. Mitigate with a **manifest**: make `research-brief.md`
> a 1-page problem statement **plus a file manifest** — a tree of the codebase and
> a one-line summary of each document. That guarantees every lens at least knows
> what exists before it decides what to read.

## Step 2 — Author the framing lenses

One hand-authored prompt file per lens. These encode genuinely different *ways to
look at why the project is stuck* — that divergence is where the value comes from.
Aim for 4–6.

```yaml
# ...continued in config.yaml
variants:
  - name: data-quality-framing
    prompt_file: lenses/01-data-quality.md
  - name: measurement-framing
    prompt_file: lenses/02-measurement.md
  - name: reformulation-framing
    prompt_file: lenses/03-reformulation.md
  - name: adversarial-framing
    prompt_file: lenses/04-adversarial.md
```

Example framings to adapt (pick ones that fit the actual problem):

- **Data / inputs lens** — "Assume the blocker is the inputs, not the method. What
  in the data, instrumentation, or preprocessing could be the real cause?"
- **Measurement lens** — "Assume we're measuring the wrong thing. What would better
  metrics / evaluation reveal? What signal are we missing?"
- **Reformulation lens** — "Assume the question is unanswerable as posed. How could
  we narrow, split, or restate it into something tractable with what exists?"
- **Adversarial lens** — "Argue the project is a genuine dead-end as currently
  framed. What would have to be true for that to be wrong? Where's the strongest
  evidence either way?"
- **Prior-art lens** — "Assume someone has solved an adjacent version of this.
  What related approaches, tools, or literature is the team not drawing on?"

Lens prompt template (`lenses/01-data-quality.md`):

```markdown
You are examining a stuck research project through the DATA-QUALITY framing.

Read the codebase (your working directory) and the documents in the additional
directories. Confirm each claim you make against the actual files — do not assume.

Frame the problem as: the blocker is in the inputs, not the method.

Produce a set of concrete candidate directions. For each:
- the idea, specific enough that an agent could begin acting on it
- the key assumption it bets on
- the single cheapest experiment, signal, or check that would confirm or kill it
- the main risks

Stay in your framing even where it feels like a stretch — divergence across
lenses is the goal, not consensus. Write your analysis as the plan output.
```

## Step 3 — Force premise-checking (fact verification at generation time)

Generation is the **only** phase that can read the codebase, so do the
fact-grounding there. Point `system_prompt` at a file that forces it:

```yaml
# ...in config.yaml
system_prompt: research-system-prompt.md
```

`research-system-prompt.md`:

```markdown
Before proposing any direction, open the codebase and documents and confirm the
premises it rests on against the actual files. Cite the file or document for each
load-bearing claim. If a premise cannot be confirmed from the material, say so and
mark the idea as resting on an unverified assumption. Prefer being correct and
grounded over being comprehensive.
```

## Step 4 — Generate the lens analyses

```bash
cpc generate --config config.yaml
```

This fans out the lenses in parallel and writes one `plan-<lens>.md` per lens into
`generated-plans/<name>/<timestamp>/`. **Stop here** if you only want the raw
per-lens analyses; continue to Step 5 to get the consolidated catalog.

Tip: do a cheap dry run first to sanity-check the resolved config:

```bash
cpc generate --config config.yaml --dry-run
```

## Step 5 — Preserve into an idea catalog

```bash
cpc merge generated-plans/<name>/<timestamp> \
  --config merge-config.yaml \
  --strategy preserve
```

`merge-config.yaml`:

```yaml
strategy: preserve
model: claude-opus-4-8[1m]
project_description: "a stuck research project on <one line>"
role: "a research strategist consolidating candidate directions"
output_title: "Candidate Directions"
```

This produces, in the run directory:
- **`idea-catalog.md`** — the readable catalog (one section per idea, convergent
  themes, and a map of how the options relate).
- **`idea-catalog.json`** — the structured catalog for the downstream agent.

See [preserve-strategy.md](preserve-strategy.md) for the full output contract.

## Step 6 — Hand off to the downstream agent

Give the downstream autonomous agent `idea-catalog.json`. Each idea is:

```json
{
  "id": 1,
  "title": "...",
  "idea": "...",
  "sourceLenses": ["data-quality-framing", "measurement-framing"],
  "bet": "the assumption this rests on",
  "validation": "the concrete check that confirms or kills it",
  "risks": ["..."],
  "relatedIdeaIds": [2]
}
```

The agent's loop is natural: **pick an idea → run its `validation` → keep or kill →
move to the next (or a `relatedIdeaIds` neighbour).** `sourceLenses` with more than
one entry flags ideas multiple independent lenses reached — a robustness signal.

## Quality checks before delivery

- **Vet conceptual divergence by hand.** cpc's diversity score is lexical only; it
  can't tell whether two ideas attack the same dead-end in different words. Skim the
  catalog and merge or drop true conceptual duplicates yourself.
- **Spot-check grounding.** Confirm the `bet`/`validation` of the top ideas actually
  trace to the codebase/docs — the system prompt asks for this, but verify a sample.
- **Confirm coverage.** Make sure no critical document went unread (the manifest in
  the brief is the safeguard; check the lens logs if unsure).

## One-glance command summary

```bash
# 1. sanity-check config
cpc generate --config config.yaml --dry-run

# 2. generate the lens analyses (parallel, grounded in codebase + docs)
cpc generate --config config.yaml

# 3. consolidate into a divergent idea catalog (NOT a merge)
cpc merge generated-plans/<name>/<timestamp> --config merge-config.yaml --strategy preserve

# 4. hand idea-catalog.json to the downstream agent
```
