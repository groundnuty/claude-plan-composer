# I11 — Analysis-Then-Judgment Merge (Two-Stage): Design Spec

**Date:** 2026-03-18
**Feature:** I11 from ASE 2026 RT scientific features rollout
**Risk:** HIGH — restructures the core merge pipeline
**Depends on:** Feature 1 (I9 — formal types for Definitions 4-5)

---

## Scientific Motivation

iCodeReviewer (Peng et al., ASE 2025) separates 6 analysis prompt types from determination prompts. The analysis step produces structured intermediate representations that the judgment step consumes. This separation improves accuracy because the model doesn't need to simultaneously extract information and make decisions.

**Reference:** iCodeReviewer paper §3.2 "Prompt Expert Design" — describes the 6 shared analysis prompts and how determination prompts consume their outputs. Key passage: "We design six kinds of analysis prompts... the results are then used by the determination prompt."

Also supported by: chain-of-thought reasoning (Wei et al., 2022) and the cognitive science principle of separating "thinking" from "deciding."

### Why Two Stages Are Better

- **Reduced cognitive load**: The analysis stage only extracts; the judgment stage only decides. Neither stage needs to do both simultaneously.
- **Verifiable intermediate**: The comparison tables are auditable — a human or LLM judge can verify the analysis captured the right information before judgment proceeds.
- **Ablation-testable**: Compare 1-stage (current) vs 2-stage merge in the evaluation. Single clean variable for the ablation study.
- **Cross-dimension awareness**: Judgment session sees all D comparison tables at once, enabling explicit cross-dimension trade-offs (e.g., "accept lower performance for better security").

### Session Architecture Decision

**Two sessions total** (not per-dimension), per science agent recommendation:

- Session 1 (Analysis): Produces one structured comparison table per dimension. All D tables in a single artifact. No recommendations, no synthesis — pure analysis.
- Session 2 (Judgment): Consumes all D comparison tables. Synthesizes the merged plan with cross-dimension trade-off awareness.

**Rationale:** The I11 hypothesis is "separating analysis from judgment improves merge quality." Two total sessions test exactly that — one clean variable. Per-dimension sessions would conflate two variables (separation AND per-dimension isolation), complicating ablation attribution. If per-dimension isolation matters, the architecture supports splitting Session 1 later.

---

## Config Change

New field on `MergeConfigSchema`:

```typescript
mergeStages: z.union([z.literal(1), z.literal(2)]).default(1),
```

- `mergeStages: 1` — current single-pass behavior (default, backward compatible)
- `mergeStages: 2` — two-stage analysis-then-judgment

YAML:
```yaml
merge_stages: 2
strategy: simple   # works with any strategy; simple first, others adopt later
```

This is a cross-cutting config field, not a new strategy. All three strategies (`simple`, `subagent-debate`, `agent-teams`) can use it. Implementation starts with `simple`; the prompt builders are reusable by other strategies.

---

## Analysis Prompt (Session 1)

`buildAnalysisPrompt()` in `prompt-builder.ts`. Takes: plans, config, evalResult, comparisonTablesPath (absolute path).

**Path derivation:** `comparisonTablesPath` is derived internally by the strategy from `mergePlanPath`: same directory, filename `comparison-tables.json`. E.g., `/abs/path/runs/run-001/merged-plan.md` → `/abs/path/runs/run-001/comparison-tables.json`. The `MergeStrategy` interface does NOT change — the two-stage flow is internal to each strategy implementation.

### Output: `comparison-tables.json`

Saved in the run directory as an absolute path (derived from `mergePlanPath`: same directory, filename `comparison-tables.json`).

**Relationship to I9 types:** `DimensionTableSchema` (below) is the **LLM output schema** — the shape we instruct the model to produce. It is intentionally simpler than I9's `DimensionAnalysisSchema` (which includes full `Recommendation` and `TypedResolution` objects). The pipeline does NOT map between them in I11. I9's types are consumed by I15 (per-type strategies) and I7 (atomic decomposition), where recommendations are extracted at a finer granularity. I11's comparison tables capture the dimension-level analysis that the judgment stage needs — not the recommendation-level detail that I15/I7 need.

Structure:

```typescript
import { z } from "zod";

const VariantPointsSchema = z.object({
  variant: z.string(),
  points: z.array(z.string()),
});

const DisagreementEntrySchema = z.object({
  topic: z.string(),
  positions: z.array(z.object({
    variant: z.string(),
    position: z.string(),
  })),
  classification: z.enum(["complementary", "trade-off", "arbitrary", "uncontested"]),
});

const UniqueInsightSchema = z.object({
  variant: z.string(),
  insight: z.string(),
});

const DimensionTableSchema = z.object({
  dimension: z.string(),
  keyPoints: z.array(VariantPointsSchema),
  agreements: z.array(z.string()),
  disagreements: z.array(DisagreementEntrySchema),
  uniqueInsights: z.array(UniqueInsightSchema),
  strongest: z.object({
    variant: z.string(),
    justification: z.string(),
  }),
});

const ComparisonTablesSchema = z.object({
  dimensions: z.array(DimensionTableSchema),
});

type ComparisonTables = z.infer<typeof ComparisonTablesSchema>;
```

### Prompt Design

The analysis prompt:
1. Embeds all N plan variants (same XML safety tags as current)
2. Lists all configured dimensions
3. Includes eval summary if available
4. Instructs: for each dimension, extract key points, agreements, disagreements (with classification), unique insights, and strongest variant
5. **Critical instruction:** "Output ONLY the structured analysis as JSON. Do NOT synthesize, recommend, or produce a merged plan. Your job is extraction and classification only."
6. Writes output via Write tool to the full absolute `comparisonTablesPath` (same pattern as `buildMergeOutputInstruction` — embeds the absolute path in the prompt)

---

## Judgment Prompt (Session 2)

`buildJudgmentPrompt()` in `prompt-builder.ts`. Takes: comparisonTables (parsed JSON), config, mergePlanPath, rationaleOutputPath (absolute path).

**Path derivation:** `rationaleOutputPath` is derived internally by the strategy from `mergePlanPath`: same directory, filename `merge-rationale.json`. E.g., `/abs/path/runs/run-001/merged-plan.md` → `/abs/path/runs/run-001/merge-rationale.json`.

### Key Design Decision: Judgment Does NOT See Original Plans

The judgment session operates on the analysis artifact only, not the raw plan text. This:
- Prevents anchoring on verbose plan prose
- Forces decisions based on extracted structure
- Makes the separation scientifically clean (judgment = f(analysis), not f(analysis, plans))

### Prompt Design

The judgment prompt:
1. Presents all D comparison tables from Session 1
2. References the disagreement taxonomy (complementary / trade-off / arbitrary / uncontested)
3. For each dimension: apply typed resolution (Definition 5 from I9)
4. Make cross-dimension trade-offs explicit ("accepting X on dimension A to gain Y on dimension B")
5. Preserve unique insights with source attribution `[Source: variant-name]`
6. Constitutional review as final phase (same constitution rules from config)
7. Write merged plan via Write tool to `mergePlanPath`

### Merge Rationale Artifact

The judgment session also produces `merge-rationale.json`:

```typescript
const MergeRationaleSchema = z.object({
  resolutions: z.array(z.object({
    dimension: z.string(),
    topic: z.string(),
    classification: z.enum(["complementary", "trade-off", "arbitrary", "uncontested"]),
    resolution: z.string(),
    rationale: z.string(),
  })),
  tradeoffs: z.array(z.object({
    description: z.string(),
    dimensionsAffected: z.array(z.string()),
  })),
  retainedInsights: z.array(z.object({
    insight: z.string(),
    source: z.string(),
  })),
  excludedInsights: z.array(z.object({
    insight: z.string(),
    source: z.string(),
    reason: z.string(),
  })),
});
```

This feeds into I12 (content retention verification) and I15 (per-type strategy routing).

---

## Simple Strategy Integration

`SimpleStrategy.merge()` gains a conditional:

```
if config.mergeStages === 2:
  1. buildAnalysisPrompt() → query() → parse & validate → save comparison-tables.json
  2. buildJudgmentPrompt() → query() → save merged-plan.md + merge-rationale.json
  3. Return MergeResult with comparisonTables and rationale attached
else:
  Current single-pass flow (unchanged)
```

Both sessions share SDK options from `MergeConfig` (model, budget, tools, cwd, etc.). Each gets its own NDJSON log, derived from its output path:
- Session 1: `<runDir>/comparison-tables.log` (from `comparisonTablesPath.replace(/\.json$/, ".log")`)
- Session 2: `<runDir>/merged-plan.log` (from `mergePlanPath.replace(/\.md$/, ".log")` — same as current)

**Error handling:** If Session 1 produces invalid JSON, throw `MergeError` with the raw text for debugging — don't feed garbage to Session 2. If Session 2 fails to write the merged plan, same error handling as current.

---

## MergeResult Changes

Add optional fields to `MergeResult` (in `merge-result.ts`):

```typescript
readonly comparisonTables?: ComparisonTables;  // Stage 1 output (when mergeStages=2)
readonly rationale?: MergeRationale;           // Stage 2 rationale (when mergeStages=2)
readonly stageMetadata?: readonly [MergeMetadata, MergeMetadata];  // [analysis, judgment] (when mergeStages=2)
```

These are `undefined` for `mergeStages: 1` — no breaking change.

**Metadata convention for two-stage:** The top-level `metadata` field represents the **aggregate** (summed tokens, summed cost, summed duration, Session 2's model and sessionId). `stageMetadata` provides the per-stage breakdown for observability. `writeMergeResult()` in `io.ts` must serialize the new optional fields into `merge-result.json` when present.

---

## File Changes

| File | Action | What |
|------|--------|------|
| `src/types/config.ts` | Modify | Add `mergeStages: 1 \| 2` to `MergeConfigSchema` |
| `src/types/comparison-tables.ts` | Create | Zod schemas for `ComparisonTables` + `MergeRationale` |
| `src/types/merge-result.ts` | Modify | Add optional `comparisonTables` and `rationale` fields |
| `src/merge/prompt-builder.ts` | Modify | Add `buildAnalysisPrompt()`, `buildJudgmentPrompt()` |
| `src/merge/strategies/simple.ts` | Modify | Two-stage flow when `mergeStages === 2` |
| `src/pipeline/io.ts` | Modify | Add `writeComparisonTables()`, `writeRationale()` helpers; update `writeMergeResult()` to serialize new optional fields |
| `src/index.ts` | Modify | Export new types |
| `test/merge/merge-prompt-builder.test.ts` | Modify | Tests for analysis and judgment prompts |
| `test/types/comparison-tables.test.ts` | Create | Schema validation tests |
| `test/regression/config-snapshots.test.ts` | Modify | Update snapshots |

**Not modified:** `subagent-debate.ts`, `agent-teams.ts` (adopt two-stage later), eval harness, generate, verify.

### Known Pre-existing Inconsistency: `ConflictClass`

The existing `ConflictClass` type in `merge-result.ts` uses different string values than the I9 taxonomy this spec standardizes on:
- `"genuine-tradeoff"` vs I9's `"trade-off"`
- `"arbitrary-divergence"` vs I9's `"arbitrary"`
- Missing `"uncontested"`

The existing `comparison: readonly ComparisonEntry[]` field on `MergeResult` uses `ConflictClass`. The new `comparisonTables` and `rationale` fields use the I9 taxonomy. This creates two parallel taxonomies on the same type. **This is a pre-existing inconsistency that should be harmonized in a separate cleanup PR** — not in I11's scope, to keep the diff focused on the two-stage behavior change.

### Test Impact

- `test/regression/config-snapshots.test.ts` — snapshots need update for new `mergeStages` field
- Existing merge prompt builder tests — unchanged (they test `buildMergePrompt`, not the new functions)
- Existing simple strategy tests (if any) — may need snapshot update

---

## Expected Metric Impact

- **Coverage should improve or hold** — structured analysis forces thorough dimension coverage before synthesis
- **Retention should improve** — explicit disagreement tracking and unique insight enumeration reduce accidental content loss
- **Diversity unchanged** — merge doesn't affect generation diversity
- **Cost increases** — two API calls instead of one (mitigated: analysis call is shorter, no synthesis work)

---

## Acceptance Criteria

- [ ] `mergeStages: 2` config field with default `1`
- [ ] `buildAnalysisPrompt()` produces analysis-only prompt (no synthesis instruction)
- [ ] `buildJudgmentPrompt()` consumes comparison tables, produces merged plan
- [ ] Intermediate `comparison-tables.json` saved as auditable artifact
- [ ] `merge-rationale.json` saved with per-disagreement resolution decisions
- [ ] Judgment session does NOT see original plan text (only comparison tables)
- [ ] `mergeStages: 1` produces identical behavior to current (backward compatible)
- [ ] ComparisonTables and MergeRationale have Zod schemas with validation
- [ ] `make -f dev.mk check` passes
- [ ] `make -f dev.mk eval-compare NAME=pre-I11` — coverage must not regress
- [ ] No changes to `subagent-debate.ts` or `agent-teams.ts`

---

## BibTeX Entries Needed

```bibtex
@inproceedings{peng2025icodereviewer,
  title     = {iCodeReviewer: Secure Code Review via Mixture of Prompts},
  author    = {Peng, Haolan and others},  % TODO: complete from PDF when updating paper
  booktitle = {Proceedings of the 40th IEEE/ACM International Conference on Automated Software Engineering (ASE)},
  year      = {2025},
}
```

---

## Sources

| What | Path |
|------|------|
| iCodeReviewer paper (§3.2) | `research/papers/other/iCodeReviewer_Secure_Code_Review_Mixture_of_Prompts.pdf` |
| Competitive analysis | `research/tier1-competitive-analysis.md` (iCodeReviewer section) |
| Feature spec (I11) | `research/feature-implementation-scientific-plan.md` §I11 |
| Current merge description | `main.tex` lines 230-280 (§2.3) |
| Disagreement taxonomy (Table 1) | `main.tex` ~line 250 |
| Ablation design | `research/evaluation-design-informed-by-competitors.md` Part 1 |
| I9 formal types (Definition 5) | `src/types/merge-formal.ts` |
