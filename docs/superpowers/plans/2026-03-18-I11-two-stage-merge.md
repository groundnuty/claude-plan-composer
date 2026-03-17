# I11 — Two-Stage Merge Implementation Plan

> **For agentic workers:** REQUIRED: Use superpowers:subagent-driven-development (if subagents available) or superpowers:executing-plans to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Split the simple merge strategy into two sessions — analysis (extraction only) then judgment (synthesis only) — when `mergeStages: 2` is configured.

**Architecture:** New prompt builders `buildAnalysisPrompt()` and `buildJudgmentPrompt()` in `prompt-builder.ts`. `SimpleStrategy` checks `config.mergeStages` and runs two sequential `query()` calls when set to `2`. Intermediate comparison tables saved as auditable artifact. Judgment session does NOT see original plans.

**Tech Stack:** TypeScript, Zod v4, Claude Agent SDK, Vitest

**Spec:** `docs/superpowers/specs/2026-03-18-I11-two-stage-merge-design.md`

---

## File Structure

| File | Action | Responsibility |
|------|--------|----------------|
| `src/types/comparison-tables.ts` | Create | Zod schemas for ComparisonTables + MergeRationale |
| `src/types/config.ts` | Modify | Add `mergeStages: 1 \| 2` field |
| `src/types/merge-result.ts` | Modify | Add optional `comparisonTables`, `rationale`, `stageMetadata` |
| `src/merge/prompt-builder.ts` | Modify | Add `buildAnalysisPrompt()`, `buildJudgmentPrompt()` |
| `src/merge/strategies/simple.ts` | Modify | Two-stage flow when `mergeStages === 2` |
| `src/pipeline/io.ts` | Modify | Add `writeComparisonTables()`, `writeRationale()` |
| `src/index.ts` | Modify | Export new types |
| `test/types/comparison-tables.test.ts` | Create | Schema validation tests |
| `test/merge/merge-prompt-builder.test.ts` | Modify | Analysis + judgment prompt tests |

---

## Chunk 1: Types and Config

### Task 1: ComparisonTables and MergeRationale Schemas — Tests and Implementation

**Files:**
- Create: `test/types/comparison-tables.test.ts`
- Create: `src/types/comparison-tables.ts`

- [ ] **Step 1: Write failing tests**

Create `test/types/comparison-tables.test.ts` with tests for:
- `DimensionTableSchema` — accepts valid, rejects empty dimension, accepts empty arrays
- `ComparisonTablesSchema` — accepts valid with multiple dimensions, accepts empty
- `MergeRationaleSchema` — accepts valid with resolutions/tradeoffs/insights, accepts empty arrays
- All 4 classification values accepted (complementary, trade-off, arbitrary, uncontested)

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/types/comparison-tables.test.ts`
Expected: FAIL — module not found

- [ ] **Step 3: Implement schemas**

Create `src/types/comparison-tables.ts` with:
- `VariantPointsSchema`, `DisagreementEntrySchema`, `UniqueInsightSchema`
- `DimensionTableSchema`, `ComparisonTablesSchema`
- `ResolutionEntrySchema`, `TradeoffEntrySchema`, `MergeRationaleSchema`
- All types inferred via `z.infer<>`, all exported
- JSDoc referencing iCodeReviewer §3.2 and I9 Definition 5

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run test/types/comparison-tables.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/types/comparison-tables.ts test/types/comparison-tables.test.ts
git commit -m "feat(I11): add ComparisonTables and MergeRationale Zod schemas

LLM output schemas for two-stage merge: per-dimension analysis tables
and per-disagreement resolution rationale. Inspired by iCodeReviewer
§3.2 analysis/determination separation."
```

### Task 2: Config and MergeResult Changes

**Files:**
- Modify: `src/types/config.ts`
- Modify: `src/types/merge-result.ts`

- [ ] **Step 1: Add `mergeStages` to MergeConfigSchema**

In `src/types/config.ts`, add to `MergeConfigSchema`:
```typescript
mergeStages: z.union([z.literal(1), z.literal(2)]).default(1),
```

- [ ] **Step 2: Add optional fields to MergeResult**

In `src/types/merge-result.ts`, import types from `comparison-tables.ts` and add:
```typescript
readonly comparisonTables?: ComparisonTables;
readonly rationale?: MergeRationale;
readonly stageMetadata?: readonly [MergeMetadata, MergeMetadata];
```

- [ ] **Step 3: Update config snapshots**

Run: `npx vitest run test/regression/config-snapshots.test.ts --update`

- [ ] **Step 4: Verify all tests pass**

Run: `npx tsc --noEmit && npx vitest run`
Expected: Types clean, all tests pass

- [ ] **Step 5: Commit**

```bash
git add src/types/config.ts src/types/merge-result.ts test/regression/
git commit -m "feat(I11): add mergeStages config field and MergeResult two-stage fields

mergeStages: 1 (default) or 2. MergeResult gains optional
comparisonTables, rationale, and stageMetadata for two-stage flow."
```

---

## Chunk 2: Analysis and Judgment Prompts

### Task 3: Analysis Prompt — Tests and Implementation

**Files:**
- Modify: `test/merge/merge-prompt-builder.test.ts`
- Modify: `src/merge/prompt-builder.ts`

- [ ] **Step 1: Write failing tests for `buildAnalysisPrompt`**

Add tests verifying:
- Includes all embedded plans (same XML tags as holistic prompt)
- Includes all configured dimensions
- Includes eval summary when provided
- Contains "Do NOT synthesize" instruction
- Contains the absolute comparison tables path
- Instructs JSON output format
- Does NOT contain synthesis/constitutional review phases

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/merge/merge-prompt-builder.test.ts`
Expected: FAIL — `buildAnalysisPrompt` not exported

- [ ] **Step 3: Implement `buildAnalysisPrompt`**

Add to `src/merge/prompt-builder.ts`:
- `buildAnalysisOutputInstruction(comparisonTablesPath: string): string` — Write tool instruction for JSON output
- `buildAnalysisPrompt(plans, config, comparisonTablesPath, evalResult?): string` — full analysis prompt

The analysis prompt embeds plans, lists dimensions, includes eval summary, and instructs:
- Extract per dimension: key points per variant, agreements, disagreements (with classification from complementary/trade-off/arbitrary/uncontested), unique insights, strongest variant
- Output as JSON matching `ComparisonTablesSchema`
- Write to absolute `comparisonTablesPath`
- "Your job is extraction and classification ONLY. Do NOT synthesize or recommend."

- [ ] **Step 4: Run tests to verify they pass**

- [ ] **Step 5: Commit**

```bash
git add src/merge/prompt-builder.ts test/merge/merge-prompt-builder.test.ts
git commit -m "feat(I11): add buildAnalysisPrompt for Stage 1

Analysis-only prompt: extracts per-dimension comparison tables with
disagreement classification. No synthesis, no recommendations.
Writes structured JSON to comparison-tables.json."
```

### Task 4: Judgment Prompt — Tests and Implementation

**Files:**
- Modify: `test/merge/merge-prompt-builder.test.ts`
- Modify: `src/merge/prompt-builder.ts`

- [ ] **Step 1: Write failing tests for `buildJudgmentPrompt`**

Add tests verifying:
- Includes comparison tables content (not original plans)
- Does NOT contain `<generated_plan>` tags (no raw plans)
- References disagreement taxonomy (all 4 types)
- Includes constitutional review phase
- Contains the merge plan output path
- Contains the rationale output path
- Instructs cross-dimension trade-off awareness

- [ ] **Step 2: Run tests to verify they fail**

- [ ] **Step 3: Implement `buildJudgmentPrompt`**

Add to `src/merge/prompt-builder.ts`:
- `buildJudgmentPrompt(comparisonTables, config, mergePlanPath, rationaleOutputPath): string`

The judgment prompt:
- Presents all D comparison tables from Stage 1 as structured data
- References disagreement taxonomy (complementary/trade-off/arbitrary/uncontested)
- Instructs typed resolution per disagreement (Definition 5 from I9)
- Cross-dimension trade-offs: "explicitly state when accepting a trade-off across dimensions"
- Preserve unique insights with `[Source: variant-name]`
- Constitutional review as final phase
- Write merged plan to `mergePlanPath`
- Write rationale JSON to `rationaleOutputPath`

Science agent caveat documented: "If judgment quality degrades, enrich comparison tables schema, not plan passthrough."

- [ ] **Step 4: Run tests to verify they pass**

- [ ] **Step 5: Commit**

```bash
git add src/merge/prompt-builder.ts test/merge/merge-prompt-builder.test.ts
git commit -m "feat(I11): add buildJudgmentPrompt for Stage 2

Judgment prompt consumes comparison tables (NOT original plans).
Applies typed resolution per disagreement, makes cross-dimension
trade-offs explicit, produces merged plan + rationale artifact."
```

---

## Chunk 3: Simple Strategy Integration

### Task 5: Two-Stage Flow in SimpleStrategy

**Files:**
- Modify: `src/merge/strategies/simple.ts`
- Modify: `src/pipeline/io.ts`

- [ ] **Step 1: Add I/O helpers**

In `src/pipeline/io.ts`, add:
- `writeComparisonTables(tables: ComparisonTables, outputPath: string): Promise<void>`
- `writeRationale(rationale: MergeRationale, outputPath: string): Promise<void>`

- [ ] **Step 2: Implement two-stage flow in SimpleStrategy**

In `src/merge/strategies/simple.ts`, add a conditional in `merge()`:

```
if (config.mergeStages === 2) {
  return this.mergeTwoStage(plans, config, mergePlanPath, evalResult, onStatusMessage);
}
// ... existing single-pass flow
```

`mergeTwoStage()` method:
1. Derive paths: `comparisonTablesPath`, `rationaleOutputPath` from `mergePlanPath`
2. Build analysis prompt → `query()` → read `comparison-tables.json` → parse & validate with Zod
3. If JSON invalid: throw `MergeError` with raw text for debugging
4. Build judgment prompt → `query()` → read `merged-plan.md`
5. Read `merge-rationale.json` if written (best-effort — don't fail if missing)
6. Build aggregate metadata (sum tokens/cost/duration, Session 2's model/sessionId)
7. Return `MergeResult` with `comparisonTables`, `rationale`, `stageMetadata`

Each session gets its own `NdjsonLogger`:
- Session 1: `comparisonTablesPath.replace(/\.json$/, ".log")`
- Session 2: `mergePlanPath.replace(/\.md$/, ".log")`

- [ ] **Step 3: Verify types compile and existing tests pass**

Run: `npx tsc --noEmit && npx vitest run`

- [ ] **Step 4: Commit**

```bash
git add src/merge/strategies/simple.ts src/pipeline/io.ts
git commit -m "feat(I11): implement two-stage merge flow in SimpleStrategy

When mergeStages=2: Session 1 (analysis) writes comparison-tables.json,
Session 2 (judgment) consumes tables and writes merged-plan.md +
merge-rationale.json. Each session has its own NDJSON log.
Backward compatible: mergeStages=1 uses existing single-pass."
```

---

## Chunk 4: Barrel Exports and CI

### Task 6: Exports and Final Verification

**Files:**
- Modify: `src/index.ts`

- [ ] **Step 1: Export new types from barrel**

Add to `src/index.ts`:
```typescript
// Two-stage merge types (iCodeReviewer-inspired)
export {
  ComparisonTablesSchema,
  DimensionTableSchema,
  MergeRationaleSchema,
} from "./types/comparison-tables.js";
export type {
  ComparisonTables,
  DimensionTable,
  MergeRationale,
} from "./types/comparison-tables.js";
```

- [ ] **Step 2: Run full CI check**

Run: `make -f dev.mk check`
Expected: PASS — build, lint, all tests pass

- [ ] **Step 3: Commit**

```bash
git add src/index.ts
git commit -m "feat(I11): export two-stage merge types through public API"
```

---

## Success Criteria

- [ ] `mergeStages: 2` config field with default `1`
- [ ] `buildAnalysisPrompt()` produces analysis-only prompt
- [ ] `buildJudgmentPrompt()` consumes tables, NOT original plans
- [ ] `comparison-tables.json` saved as auditable artifact
- [ ] `merge-rationale.json` saved with per-disagreement resolutions
- [ ] `mergeStages: 1` identical to current behavior
- [ ] Zod schemas validate ComparisonTables and MergeRationale
- [ ] `make -f dev.mk check` passes
- [ ] `make -f dev.mk eval-compare NAME=pre-I11` — coverage must not regress
