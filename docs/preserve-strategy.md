# The `preserve` merge strategy

`preserve` is the **inverse of merge**. The other three strategies
(`simple`, `subagent-debate`, `agent-teams`) collapse N variant plans into one
consensus plan, picking a winner per dimension. `preserve` does the opposite:
it catalogs the **distinct ideas** raised across all variants, keeps genuinely
divergent — even contradictory — directions side by side, and recommends
nothing. It is the "brainstorm-then-preserve" counterpart to cpc's usual
"brainstorm-then-converge" flow.

Use it when the deliverable is a **set of candidate directions** an autonomous
agent (or a human) can choose among and follow — not a single plan.

## When to use which

| You want… | Strategy |
|---|---|
| One coherent plan that takes the best of each variant | `simple` / `subagent-debate` / `agent-teams` |
| Several distinct ideas kept separate, with their trade-offs, for someone to pick from | **`preserve`** |

`preserve` deliberately **does not** resolve contradictions between ideas —
contradiction is expected and valuable here, not a defect.

## Usage

```bash
# CLI
cpc merge generated-plans/<run>/<timestamp> --strategy preserve
```

```yaml
# merge-config.yaml
strategy: preserve
output_title: "Candidate Directions"   # optional; defaults to "Idea Catalog"
```

```typescript
// Library
import { merge } from "claude-plan-composer";
import { MergeConfigSchema } from "claude-plan-composer";

const result = await merge(planSet, MergeConfigSchema.parse({ strategy: "preserve" }));
result.ideaCatalog?.ideas.forEach((i) => console.log(i.title, i.sourceLenses));
```

## Output

Instead of `merged-plan.md`, preserve writes two artifacts to the run directory:

- **`idea-catalog.md`** — human-readable: one section per idea, a
  "Convergent themes" section, and a "Map of the options" laying out how ideas
  relate (complements / mutually-exclusive alternatives) — without recommending one.
- **`idea-catalog.json`** — structured, validated against `IdeaCatalogSchema`.

The returned `MergeResult` has `strategy: "preserve"`, `content` = the markdown
catalog, and a typed `ideaCatalog` field (when the JSON validates). The pipeline
also folds `ideaCatalog` into `merge-result.json`.

### Idea schema

Each idea in the catalog carries:

| Field | Meaning |
|---|---|
| `id` | Unique positive integer |
| `title` | Short, distinctive name |
| `idea` | The direction, concrete enough to begin acting on |
| `sourceLenses` | Every variant lens that raised it (≥1). Multiple = independent convergence |
| `bet` | The key assumption it bets on — what must be true for it to work |
| `validation` | A concrete, testable check (command/dataset/metric/observation) that would confirm or kill it |
| `risks` | Notable failure modes |
| `relatedIdeaIds` | Ids of other ideas that complement it or are mutually exclusive with it |

Plus catalog-level `convergentThemes` (higher-level directions ≥2 lenses
reached independently) and a `summary` describing the *spread* of ideas.

## Behavioral notes

- **Needs ≥2 valid plans** (like every merge strategy); each source plan must be
  ≥1000 bytes.
- **`verify` is skipped for preserve** in `runPipeline` — the quality gates
  (consistency / completeness / actionability) assume a single converged plan and
  are meaningless against an intentionally divergent catalog.
- **Eval input is background only.** If an `EvalResult` is supplied, its scores
  are shown to the model but explicitly marked non-authoritative — a low-scoring
  lens can still carry a unique idea worth cataloging. preserve never drops an
  idea because its lens scored poorly.
- **Robust to LLM quirks.** The catalog schema tolerates `null` for empty arrays
  (a common LLM representation); a malformed `idea-catalog.json` degrades to
  `ideaCatalog: undefined` with a warning rather than failing the run — the
  markdown catalog remains the primary deliverable.

## Known limitation

cpc's diversity scoring is lexical (Jaccard + entropy), so it cannot *measure*
whether the cataloged ideas are conceptually divergent — two ideas attacking the
same dead-end from different wording may read as "diverse." A human should vet
conceptual divergence before relying on the catalog.
