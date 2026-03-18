# I5 — Self-Reflection Step: Design Spec

**Date:** 2026-03-18
**Feature:** I5 from ASE 2026 RT scientific features rollout
**Risk:** Medium — changes plan content by adding self-assessment appendix
**Depends on:** Nothing (independent)

---

## Scientific Motivation

SE-Jury (Zhou et al., ASE 2025 RT) includes Strategy S2 "Direct Assess + Rethink" which adds a self-reflection step after initial assessment, improving evaluation quality.

Self-Refine (Madaan et al., NeurIPS 2023) shows iterative self-feedback improves quality with diminishing returns after 2 iterations.

Huang et al. (ICLR 2024) caution that self-correction without external feedback has limited value. Our reflection IS informed by external structure — the lens provides a defined perspective, and the reflection asks "what did your lens cause you to miss?" This is metacognitive, not circular self-correction. The reflection doesn't fix the plan; it flags limitations for the merge phase.

**Paper framing:** "Each variant includes a structured self-assessment that provides the merge phase with explicit gap awareness, enabling targeted compensation during synthesis."

---

## Architecture Decision (from science agent, issue #124)

**Inject into generation prompt** (Option 3) — zero additional API calls. The self-assessment is part of the plan output, appended after the main plan content.

**Model-chosen contrast** (Option 4) — no hand-coded tension matrix. The prompt asks broadly what the analytical focus caused the model to de-emphasize.

---

## Config Change

New field on `GenerateConfigSchema`:

```typescript
selfReflection: z.boolean().default(false),
```

- `selfReflection: true` — generation prompt includes self-assessment instruction
- `selfReflection: false` (default) — generation prompt unchanged (backward compatible)

Default `false` for backward compatibility. Users opt in explicitly.

YAML:
```yaml
self_reflection: true
```

---

## Generation Prompt Change

When `selfReflection: true`, append the self-assessment instruction as a **separate section after `buildOutputInstruction()`** in `buildPrompts()`.

The change is in `buildPrompts()` (which already receives `_config: GenerateConfig`). After the existing `parts.push(buildOutputInstruction(...))`, add a conditional:

```typescript
if (config.selfReflection) {
  parts.push(`\n## Self-Assessment (REQUIRED)
After writing the main plan, add a "## Self-Assessment" appendix with:
1. **Blind spots**: 3 aspects of the task your analytical focus caused you to de-emphasize
2. **Low confidence**: areas where your recommendations are uncertain or depend on assumptions
3. **Suggestions**: what aspects should other analytical perspectives examine closely

This self-assessment will be used by the merge phase to ensure no critical perspective is overlooked.`);
}
```

**Placement:** After the output instruction block, as a separate section. Not inside `buildOutputInstruction()` (which doesn't receive config). The `_config` parameter in `buildPrompts()` is currently unused — rename to `config` and use it.

**Note:** `buildOutputInstruction()` signature is unchanged — the self-assessment is appended by `buildPrompts()` directly.

---

## Merge Phase Awareness

The self-assessment appendix is part of the plan content (markdown). When the I11 analysis stage reads the plans via `embedPlan()`, the "## Self-Assessment" section is included in the XML-wrapped plan content — it's passive context, not a separate dimension.

No changes needed to the merge prompts. The analysis session naturally sees the self-assessment as part of each plan. It may extract blind spots as unique insights or note them in key points. This is implicit — we don't add explicit instructions to the analysis prompt to process self-assessments. If the analysis session finds them useful, it uses them; if not, no harm done.

---

## File Changes

| File | Action | What |
|------|--------|------|
| `src/types/config.ts` | Modify | Add `selfReflection: boolean` to `GenerateConfigSchema` |
| `src/generate/prompt-builder.ts` | Modify | Append self-assessment instruction when `config.selfReflection` is true |
| `test/generate/prompt-builder.test.ts` | Modify | Tests: prompt includes self-assessment when true, omits when false |
| `test/regression/config-snapshots.test.ts` | Modify | Update snapshots for new config field |

**Not modified:** session runner, merge, verify, eval harness, lens catalog.

### Test Impact

- Config snapshots need update (new `selfReflection: false` default)
- Existing prompt builder tests unaffected (they use explicit configs without `selfReflection`)

---

## Expected Metric Impact

- **Diversity may decrease slightly** — self-assessment adds common structure across all variants (same 3-section appendix). But the content differs per lens.
- **Retention may improve** — merge phase has explicit gap information, enabling better content preservation
- **Plan size increases** — ~200-500 bytes per variant for the appendix
- **Cost unchanged** — zero additional API calls

---

## Acceptance Criteria

- [ ] `selfReflection` config field with default `false`
- [ ] Generation prompt includes self-assessment instruction when `true`
- [ ] Generation prompt unchanged when `false` (backward compat)
- [ ] Self-assessment appendix has 3 sections: blind spots, low confidence, suggestions
- [ ] `make -f dev.mk check` passes
- [ ] `make -f dev.mk eval-compare NAME=pre-I5` — diversity must not regress significantly
- [ ] No changes to session runner, merge, or verify

---

## Ablation Design

| Config | `selfReflection` | What it tests |
|--------|-------------------|---------------|
| C_base | false | Plans without self-assessment |
| C_reflect | true | Plans with self-assessment |

Comparing merged plan quality with and without self-assessment — does the merge phase produce better output when variants include gap awareness?

---

## Sources

| What | Path |
|------|------|
| SE-Jury §3.2 (S2 rethink) | `research/papers/rt/SE-Jury_LLM-as-Ensemble-Judge_Metric.pdf` |
| Feature spec (I5) | `research/feature-implementation-scientific-plan.md` §I5 |
| Science agent decision | Issue #124 |
| Self-Refine | cited as `madaan2023selfrefine` in `references.bib` |
| Huang et al. self-correction | cited as `huang2024selfcorrect` in `references.bib` |
