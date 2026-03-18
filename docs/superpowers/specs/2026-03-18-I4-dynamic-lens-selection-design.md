# I4 — Dynamic Lens Selection: Design Spec

**Date:** 2026-03-18
**Feature:** I4 from ASE 2026 RT scientific features rollout
**Risk:** Medium — changes which lenses are used per task (affects plan diversity)
**Depends on:** I1 (12-lens ISO/ATAM catalog)

---

## Scientific Motivation

SE-Jury (Zhou et al., ASE 2025 RT) uses dynamic team selection: enumerate strategy combinations, evaluate on calibration set, select the best. Key finding: not all strategies help on all tasks.

Our gap: we always run the same fixed set of 4 lenses regardless of task type. A security hardening task doesn't need a portability lens; an architecture migration doesn't need a usability lens.

**Reference:** SE-Jury §3.3 "Dynamic Team Selection"

Our approach differs from SE-Jury: we use the task description itself as the signal (zero-shot), not a calibration set. This is possible because our lens catalog has explicit descriptions of what each lens analyzes.

---

## Architecture Decision (from science agent, issue #126)

**Option C: Enhance `autoLenses` to select from catalog** instead of generating novel lenses.

`autoLenses: true` now means: "automatically select the best K lenses from the 12-lens ISO/ATAM catalog for this task." This is a natural evolution — the flag name already describes this behavior.

Two clean modes:
- **Fixed** (default): user picks specific lenses via `variants:` in config
- **Auto** (`autoLenses: true`): system selects K lenses from catalog based on task description

---

## Config

No new config fields. `autoLenses: true` changes behavior (was: generate novel, now: select from catalog). Existing fields used:
- `autoLenses: boolean` (default false) — enable dynamic selection
- `lensCount: number` (default 4) — how many lenses to select (K)
- `lensModel: string` (default "haiku") — model for the selection call
- `lensTimeoutMs: number` (default 120000) — timeout for selection call

---

## Selection Flow

When `autoLenses: true`:

1. **Build selection prompt** with task description + all 12 catalog lens summaries (ID, name, focus)
2. **Run haiku call** asking: "Rank these lenses by relevance to this task. Return the top K."
3. **Parse response** — extract K lens IDs
4. **Apply constraints:**
   - Must include at least 1 lens with `category: "supplementary"` (adversarial/critical)
   - Must include lenses from at least 3 distinct ISO categories (prevent blind spots)
   - If constraints not met, swap lowest-ranked to satisfy
5. **Resolve variants** — create `Variant` objects from selected lens IDs using `resolveVariantGuidance()`
6. **Log selection** — save `auto-lenses.yaml` with selected lenses + rationale (existing pattern)

### Selection Prompt

```
Given this SE planning task, select the {K} most relevant analytical lenses
from the catalog below. Consider which quality dimensions are most critical
for this specific task.

## Task
{task description}

## Available Lenses
{for each lens: id, name, category, analytical focus}

## Selection Rules
- Select exactly {K} lenses
- At least 1 must be from the "supplementary" or "atam" category
- Selected lenses should cover at least 3 distinct quality areas

Output ONLY valid YAML:
selected:
  - id: ...
    reason: ...
```

---

## Changes to `auto-lenses.ts`

The existing `generateLenses()` function changes from "generate novel lenses" to "select from catalog":

1. `buildLensPrompt()` → `buildLensSelectionPrompt()` — new prompt with catalog summaries
2. `parseLensResponse()` → `parseLensSelectionResponse()` — parse selected IDs instead of novel definitions
3. After parsing, look up each selected ID in the catalog via `getLens()` and create `Variant` objects
4. Apply constraints (adversarial inclusion, category diversity)
5. Fallback: if selection fails, use default 4 lenses (same as current fallback)

The function signature stays the same: `generateLenses(prompt, config, runDir): Promise<Variant[]>`. The caller (`generate/index.ts`) doesn't change.

---

## File Changes

| File | Action | What |
|------|--------|------|
| `src/generate/auto-lenses.ts` | Modify | Replace novel generation with catalog selection |
| `test/generate/auto-lenses.test.ts` | Modify | Update tests for selection behavior |

**Not modified:** config schema, prompt-builder, session-runner, merge, verify, lens-catalog.

### Test Impact

- Existing `auto-lenses.test.ts` tests for `parseLensResponse` will change to `parseLensSelectionResponse`
- `buildLensPrompt` tests change to `buildLensSelectionPrompt`
- New tests: constraint validation (adversarial inclusion, category diversity), catalog lookup

---

## Expected Metric Impact

- **Diversity should improve** — task-specific lenses produce more relevant plans than generic defaults
- **Coverage should improve** — selected lenses target the task's actual quality dimensions
- **Cost unchanged** — same haiku call, just different prompt content

---

## Acceptance Criteria

- [ ] `autoLenses: true` selects from 12-lens catalog (not generates novel)
- [ ] Selection uses haiku model
- [ ] At least 1 adversarial/supplementary lens always included
- [ ] At least 3 distinct quality categories covered
- [ ] Selection rationale logged to `auto-lenses.yaml`
- [ ] Fallback to default 4 lenses on selection failure
- [ ] `make -f dev.mk check` passes
- [ ] `make -f dev.mk eval-compare NAME=pre-I4` — diversity should not regress

---

## Ablation Design

| Config | Mode | What it tests |
|--------|------|---------------|
| C_fixed | Fixed 4 defaults | Baseline lens set |
| C_auto | autoLenses: true | Task-adaptive selection |

---

## Sources

| What | Path |
|------|------|
| SE-Jury §3.3 | `research/papers/rt/SE-Jury_LLM-as-Ensemble-Judge_Metric.pdf` |
| Feature spec (I4) | `research/feature-implementation-scientific-plan.md` §I4 |
| Science agent decision | Issue #126 |
| I1 lens catalog | `src/generate/lens-catalog.ts` |
| Current autoLenses | `src/generate/auto-lenses.ts` |
