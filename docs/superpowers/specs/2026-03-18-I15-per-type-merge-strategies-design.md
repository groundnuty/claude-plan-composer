# I15 — Per-Type Merge Strategies: Design Spec

**Date:** 2026-03-18
**Feature:** I15 from ASE 2026 RT scientific features rollout
**Risk:** HIGH — changes merge behavior based on disagreement classification
**Depends on:** I9 (Definition 5 — typed resolution), I11 (comparison tables with classification)

---

## Scientific Motivation

EditFusion (Wang et al., ASE 2025 RT) makes binary accept/reject decisions per atomic edit. Their key insight: different conflict types need different handling — adjacent-line conflicts (44.45%) are trivially resolvable, while New Code conflicts (5.82%) require novel generation.

Our current I11 judgment prompt references the 4 disagreement types and gives resolution guidance, but treats all types within a single undifferentiated instruction block. Making the taxonomy **actionable** — with distinct resolution templates per type — strengthens both the tool and the paper's contribution.

**Reference:** EditFusion paper §4.1 "Edit Script Categories" — categorizes edits by type and shows resolution difficulty varies dramatically. §5.1 Table 3 — per-category performance.

### Architecture Decision (from science agent, issue #119)

**Option 2: Enhanced single-session with typed instruction blocks.** Not per-disagreement API calls (Option 1).

**Rationale:**
- The taxonomy is "actionable" because the classification drives distinct instructions within the prompt
- EditFusion itself uses one model for all edit types — they measure performance *per type*, as we will
- Per-disagreement calls would produce fragmented resolutions needing stitching — complexity without clear gain
- The MergeRationale artifact proves compliance (each resolution tagged with applied strategy)
- Option 1 remains a future escalation path if reviewers push back — architecturally supported by the two-stage design

---

## Config Change

New field on `MergeConfigSchema`:

```typescript
typedResolution: z.boolean().default(true),
```

- `typedResolution: true` (default) — judgment prompt uses per-type resolution templates
- `typedResolution: false` — judgment prompt uses uniform "resolve each disagreement" instruction

YAML:
```yaml
typed_resolution: true   # default; set false for ablation
merge_stages: 2          # typed resolution only applies when two-stage is active
```

When `mergeStages: 1`, this field is ignored (single-pass prompt has its own disagreement handling).

**Note:** The holistic/pairwise single-stage prompts use a legacy taxonomy (uppercase labels: `GENUINE TRADE-OFF`, `COMPLEMENTARY`, `ARBITRARY DIVERGENCE` — 3 types, no `uncontested`). Harmonizing them is out of scope for I15.

---

## 4 Resolution Templates

Embedded in the judgment prompt when `typedResolution: true`:

**Note:** Expected percentages below are estimates, not derived from EditFusion's Table 3 (which covers code edit types, a different domain). Actual distribution will be measured empirically via the distribution logging.

### COMPLEMENTARY (expected ~60%)
```
Union — include content from all variants. These address different sub-aspects
of the dimension. Combine all contributions into a coherent section. Do NOT
discard any substantive content. Light editing for flow is acceptable.
```

### TRADE-OFF (expected ~15-25%)
```
Argumentative synthesis — present both options with explicit trade-off analysis.
For each option: state its strengths and weaknesses. Provide a reasoned
recommendation but PRESERVE BOTH alternatives for the reader. The merged plan
must acknowledge the trade-off, not hide it.
```

### ARBITRARY (expected ~10-20%)
```
Selection — pick the more specific, better-evidenced, or more actionable version.
Briefly note the alternative was considered and why it was not selected.
Do not spend space analyzing both — just pick and move on.
```

### UNCONTESTED (expected ~5%)
```
Adopt — take the content directly with minimal editing for consistency.
No analysis needed. Attribute to source variant.
```

When `typedResolution: false`, all types get a uniform instruction:
```
Resolve each disagreement appropriately based on its nature. For each resolution,
explain your reasoning.
```

---

## Judgment Prompt Changes

`buildJudgmentPrompt()` signature is **unchanged** — it already receives `config: MergeConfig`. It reads `config.typedResolution` directly to decide which resolution block to embed.

When `config.typedResolution === true`: the "Resolution Rules by Disagreement Type" section uses the 4 detailed templates above.

When `config.typedResolution === false`: replaces that section with the uniform instruction.

The rest of the judgment prompt (comparison tables, constitutional review, output instructions) is unchanged.

**Important:** The embedded `MergeRationale` JSON schema example in the prompt must also be updated to include the `strategyApplied` field, otherwise the LLM will never populate it.

### MergeRationale Enhancement

The MergeRationale already has a `classification` field per resolution. I15 adds a `strategyApplied` field to track whether the model followed the typed instruction:

```typescript
// In ResolutionEntrySchema (comparison-tables.ts)
strategyApplied: z.enum([
  "union",           // complementary
  "synthesis",       // trade-off
  "selection",       // arbitrary
  "adopt",           // uncontested
]).optional(),       // optional for backward compat
```

The judgment prompt instructs: "For each resolution, tag the `strategyApplied` field with the strategy you used: union, synthesis, selection, or adopt."

### Distribution Logging

After the judgment session, log the distribution of disagreement types and applied strategies:

```
[merge:judgment] Disagreement distribution: complementary=4, trade-off=2, arbitrary=1, uncontested=1
[merge:judgment] Strategy compliance: 8/8 resolutions matched expected strategy
```

This feeds into the paper's per-type analysis (like EditFusion's Table 3).

If `rationale` is undefined (best-effort read failed), log the disagreement distribution only. Omit the compliance line. If there are no disagreements in the comparison tables, skip both log lines.

### Strategy Compliance Mapping

| `classification` | Expected `strategyApplied` |
|---|---|
| `complementary` | `union` |
| `trade-off` | `synthesis` |
| `arbitrary` | `selection` |
| `uncontested` | `adopt` |

---

## File Changes

| File | Action | What |
|------|--------|------|
| `src/types/config.ts` | Modify | Add `typedResolution: boolean` to `MergeConfigSchema` |
| `src/types/comparison-tables.ts` | Modify | Add optional `strategyApplied` to `ResolutionEntrySchema` |
| `src/merge/prompt-builder.ts` | Modify | Enhance `buildJudgmentPrompt()` with typed vs uniform resolution blocks |
| `src/merge/strategies/simple.ts` | Modify | Pass `typedResolution` to judgment prompt; log distribution after merge |
| `src/index.ts` | No change | Types already exported |
| `test/merge/merge-prompt-builder.test.ts` | Modify | Tests for typed vs uniform resolution prompt variants |
| `test/types/comparison-tables.test.ts` | Modify | Tests for `strategyApplied` field |
| `test/regression/config-snapshots.test.ts` | Modify | Update snapshots for new config field |

**Not modified:** analysis prompt, generate, eval harness, verify.

### Test Impact

- `test/fixtures/eval/merge-config.yaml` does not set `typed_resolution` (so default `true` is tested). No change needed.
- Config snapshots: update by running `npx vitest run test/regression/config-snapshots.test.ts --update`
- Existing `buildJudgmentPrompt` tests check current prompt content — tests for the typed/uniform variants are new additions.

---

## Expected Metric Impact

- **Coverage stable** — per-type instructions don't change which dimensions are addressed
- **Retention should improve** — complementary "do NOT discard content" instruction is stronger than uniform; uncontested "adopt directly" avoids unnecessary paraphrasing
- **MergeRationale quality improves** — each resolution tagged with strategy, verifiable
- **Cost unchanged** — same number of API calls

---

## Acceptance Criteria

- [ ] 4 distinct resolution templates embedded in judgment prompt (when `typedResolution: true`)
- [ ] Uniform fallback instruction (when `typedResolution: false`)
- [ ] `typedResolution` config field with default `true`
- [ ] `strategyApplied` optional field on `ResolutionEntrySchema`
- [ ] Distribution logging after judgment session
- [ ] `mergeStages: 1` behavior unchanged (field ignored)
- [ ] `make -f dev.mk check` passes
- [ ] `make -f dev.mk eval-compare NAME=pre-I15` — coverage must not regress

---

## Ablation Design

The ablation tests typed vs uniform resolution:

| Config | `mergeStages` | `typedResolution` | What it tests |
|--------|---------------|-------------------|---------------|
| C3 (baseline) | 1 | N/A | Single-pass merge |
| C4 (two-stage) | 2 | false | Separation without typed resolution |
| C5 (two-stage + typed) | 2 | true | Full I15 contribution |

Comparing C4 vs C5 isolates the effect of per-type instructions.

---

## Sources

| What | Path |
|------|------|
| EditFusion paper (§4.1, §5.1 Table 3) | `research/papers/rt/EditFusion_Resolving_Code_Merge_Conflicts_via_Edit_Selection.pdf` |
| Feature spec (I15) | `research/feature-implementation-scientific-plan.md` §I15 |
| Science agent architecture decision | Issue #119 |
| I9 formal types (Definition 5) | `src/types/merge-formal.ts` |
| I11 judgment prompt | `src/merge/prompt-builder.ts` — `buildJudgmentPrompt()` |
| Current disagreement taxonomy | `main.tex` Table 1 |
