# I12 — Content Retention Verification Gate: Design Spec

**Date:** 2026-03-18
**Feature:** I12 from ASE 2026 RT scientific features rollout
**Risk:** Low — adds a new verification gate, doesn't change existing gates or merge behavior
**Depends on:** I11 (comparison tables as input)

---

## Scientific Motivation

iCodeReviewer (Peng et al., ASE 2025) runs LLM double-confirmation after concatenating expert results, improving production acceptance rates from 49% to 84% (C/C++) and 39% to 71% (Java).

Our current verify phase has 4 quality gates (consistency, completeness, actionability, factual accuracy). However, none precisely tracks whether specific insights from source plans survived the merge. Gate 2 (COMPLETENESS) does a rough check, but it doesn't use the structured intermediate from the two-stage merge.

**Key framing:** Content retention verification is enabled by the structured intermediate representation (comparison tables) produced by the two-stage merge. Without this intermediate, precise insight-level tracking is not possible — only coarse heuristics. This is an additional benefit of the I11 two-stage architecture.

**References:**
- iCodeReviewer §3.3 "Aggregation and Re-confirmation"
- Huang et al. (ICLR 2024) — self-correction without external feedback doesn't work (verification must run in a separate session)

---

## Architecture Decision (from science agent, issue #122)

**Gate 5 only runs when `comparisonTables` is present on `MergeResult`** (i.e., `mergeStages: 2`).

When comparison tables are not available (`mergeStages: 1`), Gate 5 is not run — `retentionReport` and `retentionGate` are `undefined` on the `VerifyResult`. This is not a limitation — it's a feature of the two-stage architecture.

Gate 5 runs **after** Gates 1-4 in a **separate LLM session** (per Huang et al. — self-correction needs external feedback, not the merge agent's own context).

---

## Gate 5: Content Retention Check

### Input

- Comparison tables from I11 Stage 1 (unique insights + disagreements with classifications)
- Merged plan content
- Source plans (for spot-checking quotes)
- MergeRationale (if available — for resolution compliance checking)

### Output: `RetentionReport`

```typescript
import { z } from "zod";

const InsightStatusSchema = z.enum(["retained", "lost", "transformed"]);

const InsightCheckSchema = z.object({
  insight: z.string(),
  source: z.string(),           // variant name
  status: InsightStatusSchema,
  location: z.string().optional(),  // where in merged plan (if retained/transformed)
  explanation: z.string().optional(), // how transformed, or why lost
  severity: z.enum(["critical", "minor"]).optional(), // only for lost insights
});

const ResolutionCheckSchema = z.object({
  dimension: z.string(),
  topic: z.string(),
  classification: z.enum(["complementary", "trade-off", "arbitrary", "uncontested"]),
  compliant: z.boolean(),       // does the merged plan match the claimed type?
  finding: z.string(),          // what was checked and result
});

const RetentionReportSchema = z.object({
  insights: z.array(InsightCheckSchema),
  resolutionChecks: z.array(ResolutionCheckSchema),
  retentionRate: z.number().min(0).max(1),          // (retained + transformed) / total
  minorityPreservationRate: z.number().min(0).max(1), // unique insights from non-strongest retained / total such
  resolutionComplianceRate: z.number().min(0).max(1), // compliant resolutions / total
  summary: z.string(),
});

type RetentionReport = z.infer<typeof RetentionReportSchema>;
```

Saved as `retention-report.json` in the run directory.

### Metrics

1. **Retention rate**: `(retained + transformed) / total unique insights` — measures how much content survived the merge
2. **Minority preservation rate**: `(unique insights from non-strongest variants that were retained) / total such insights` — measures whether the merge fairly represents minority viewpoints
3. **Resolution compliance rate**: `(compliant resolutions) / total disagreements` — measures whether the merge followed the typed resolution strategy it claimed

---

## Verification Prompt

`buildRetentionVerifyPrompt()` in `src/verify/prompt-builder.ts`.

Signature:
```typescript
export function buildRetentionVerifyPrompt(
  comparisonTables: ComparisonTables,
  mergedPlan: string,
  sourcePlans: readonly SourcePlanRef[],
  rationale?: MergeRationale,
): string
```

**Serialization:** Comparison tables are serialized as formatted text (same approach as `formatComparisonTables()` in `src/merge/prompt-builder.ts` — per-dimension sections with key points, disagreements, unique insights, excerpts). Merged plan embedded with XML safety tags (same as existing `buildVerifyPrompt`). MergeRationale, if available, serialized as JSON for resolution compliance checking.

The prompt instructs:
1. For each unique insight in the comparison tables, check if it appears in the merged plan:
   - **retained**: present, substantially intact
   - **transformed**: present but reworded/restructured (note how)
   - **lost**: absent (flag severity: critical if it's a key recommendation, minor if tangential)
2. For each disagreement, check resolution compliance:
   - **complementary**: both contributions present?
   - **trade-off**: both options discussed with trade-off analysis?
   - **arbitrary**: one version selected, alternative noted?
   - **uncontested**: content adopted?
3. Compute the three rates
4. Output as JSON matching `RetentionReportSchema`

The prompt embeds comparison tables as structured data and the merged plan with XML safety tags. Source plans are included for spot-checking quotes (not the full content — just the `excerpts` from comparison tables if available).

---

## Integration with Existing Verify

### VerifyResult Changes

Modify `src/types/evaluation.ts`:

1. **Extend `VerifyGateResult.gate` union** to include `"content_retention"`:
```typescript
readonly gate: "consistency" | "completeness" | "actionability" | "factual_accuracy" | "content_retention";
```

2. **Add optional fields to `VerifyResult`**:
```typescript
readonly retentionReport?: RetentionReport;  // import type from retention-report.ts
readonly retentionGate?: VerifyGateResult;   // { gate: "content_retention", pass, findings }
```

When `comparisonTables` is not available on MergeResult, `retentionReport` and `retentionGate` are `undefined` (Gate 5 skipped). There is no `SKIPPED` status — absence of the fields indicates the gate was not run.

### verify() Function Changes

The `verify()` function in `src/verify/index.ts` gains an optional `comparisonTables` parameter:

```typescript
export async function verify(
  mergeResult: MergeResult,
  planSet: PlanSet,
  options: VerifyOptions = {},
): Promise<VerifyResult>
```

No signature change — `verify()` reads `mergeResult.comparisonTables` directly (already present from I11). If defined, runs Gate 5 in a separate `query()` call after Gates 1-4. If undefined, skips.

### Pipeline Integration

`runPipeline()` in `src/pipeline/run.ts` already calls `verify()` with the merge result. No change needed — the comparison tables flow through `mergeResult.comparisonTables`.

---

## File Changes

| File | Action | What |
|------|--------|------|
| `src/types/retention-report.ts` | Create | Zod schemas for RetentionReport |
| `src/types/evaluation.ts` | Modify | Add optional `retentionReport` and `retentionGate` to VerifyResult |
| `src/verify/prompt-builder.ts` | Modify | Add `buildRetentionVerifyPrompt()` |
| `src/verify/gates.ts` | Modify | Add `parseRetentionResponse()` — reuses `extractJsonText()` for JSON fence extraction, validates with `RetentionReportSchema.parse()` |
| `src/verify/index.ts` | Modify | Run Gate 5 when comparison tables available |
| `src/pipeline/io.ts` | Modify | Add `writeRetentionReport(report: RetentionReport, runDir: string): Promise<void>` — writes to `<runDir>/retention-report.json`. Called by `verify/index.ts` after Gate 5 completes. |
| `src/index.ts` | Modify | Export new types |
| `test/types/retention-report.test.ts` | Create | Schema validation tests |
| `test/verify/prompt-builder.test.ts` | Modify | Tests for retention verify prompt |
| `test/verify/gates.test.ts` | Modify | Tests for retention response parsing |
| `test/verify/verify.test.ts` | Modify | Tests: verify with comparison tables triggers Gate 5; verify without skips Gate 5 |

**Not modified:** merge strategies, generate, eval harness, comparison-tables schema.

---

## Expected Metric Impact

- **Coverage unchanged** — Gate 5 is post-merge verification, doesn't affect merge output
- **Retention unchanged** — Gate 5 measures retention, doesn't improve it (that's the merge's job)
- **New metrics available**: retention rate, minority preservation rate, resolution compliance rate
- **Cost increases** — one additional LLM call for Gate 5 (only when `mergeStages: 2`)

---

## Acceptance Criteria

- [ ] Gate 5 runs after Gates 1-4 when `comparisonTables` present on MergeResult
- [ ] Gate 5 skipped (not failed) when no comparison tables
- [ ] RetentionReport saved as `retention-report.json`
- [ ] 3 metrics computed: retention rate, minority preservation rate, resolution compliance rate
- [ ] Lost insights flagged with severity (critical/minor)
- [ ] Verification runs in separate session from merge
- [ ] `make -f dev.mk check` passes
- [ ] `make -f dev.mk eval-compare NAME=pre-I7` — no regression (I12 is additive)
- [ ] No changes to merge strategies or existing gates

---

## Ablation Design

Gate 5 is always-on when `mergeStages: 2`. No separate toggle — it's a natural consequence of the two-stage architecture. The ablation comparison is:

| Config | Gates | What it shows |
|--------|-------|---------------|
| C3 (single-stage) | 1-4 | Baseline verification |
| C4+ (two-stage) | 1-5 | Verification with content retention (I12 contribution) |

---

## Sources

| What | Path |
|------|------|
| iCodeReviewer §3.3 | `research/papers/other/iCodeReviewer_Secure_Code_Review_Mixture_of_Prompts.pdf` |
| Feature spec (I12) | `research/feature-implementation-scientific-plan.md` §I12 |
| Science agent decision | Issue #122 |
| Huang et al. self-correction | cited as `huang2024selfcorrect` in `references.bib` |
| Current verify (§2.4) | `main.tex` lines 280-310 |
| Case study verification | `research/case-study-log.md` Step 6 |
| Retention metrics spec | `research/evaluation-design-informed-by-competitors.md` §2c |
| I11 comparison tables | `src/types/comparison-tables.ts` |
