# I1 — Empirically Grounded Lens Design: Design Spec

**Date:** 2026-03-17
**Feature:** I1 from ASE 2026 RT scientific features rollout
**Risk:** Medium — changes lens content, which affects plan diversity
**Depends on:** Feature 0 (grounded metrics in eval harness), Feature 2 (I2 diversity thermostat wired in)

---

## Scientific Motivation

MIMIC (Chen et al., ASE 2025 RT) grounds its 7 personality traits in the PathOS model, which draws on 9 empirical studies spanning 1981-2017. This makes their diversity source *defensible* — reviewers cannot argue the traits are arbitrary.

Our current analytical lenses (`baseline`, `simplicity`, `depth`, `breadth`) are chosen ad-hoc. A reviewer will ask: "Why these 4 lenses and not others?" I1 answers this by grounding the lens library in established software engineering standards.

**Reference:** MIMIC paper §3.1 "Personality Model" — describes PathOS foundation and the 7 traits. Key passage: "We adopt the PathOS personality model... validated through 9 empirical studies."

## Grounding Standards

### ISO/IEC 25010:2023 (Primary)

The international standard for systems and software quality models, defining 8 product quality characteristics. Each characteristic maps to a lens that directs the LLM to analyze a plan from that quality perspective.

**Citation:** ISO/IEC 25010:2023 — Systems and Software Quality Requirements and Evaluation (SQuaRE)

### ATAM — Architecture Tradeoff Analysis Method (Supplementary)

Kazman et al. (2000) and Bass et al. ("Software Architecture in Practice", 4th ed., 2021) define stakeholder viewpoints for architectural evaluation. These provide supplementary lenses covering perspectives not directly addressed by ISO 25010's product quality focus.

**Citations:**
- Kazman, R. et al. (2000). ATAM: Method for Architecture Evaluation.
- Bass, L., Clements, P., Kazman, R. (2021). Software Architecture in Practice, 4th ed.

### PathOS/MIMIC (Precedent)

Not a source of lenses, but the scientific precedent for *why* grounding matters. Cited in the paper's Related Work to justify the grounding approach.

---

## Lens Catalog

### 8 ISO 25010 Core Lenses

| # | ID | ISO Characteristic | Analytical Focus |
|---|----|--------------------|------------------|
| 1 | `functional-suitability` | Functional Suitability | Feature completeness, correctness, appropriateness to task |
| 2 | `reliability` | Reliability | Fault tolerance, recoverability, availability under load |
| 3 | `security` | Security | Confidentiality, integrity, authentication, accountability |
| 4 | `maintainability` | Maintainability | Modularity, reusability, analyzability, testability |
| 5 | `performance` | Performance Efficiency | Time behavior, resource utilization, capacity |
| 6 | `compatibility` | Compatibility | Co-existence, interoperability with other systems |
| 7 | `usability` | Usability | Learnability, operability, error protection for developers |
| 8 | `portability` | Portability | Adaptability, installability, replaceability |

### 4 Supplementary Lenses (ATAM-derived + Adversarial)

| # | ID | `category` | Standard Mapping | Analytical Focus |
|---|----|-----------|--------------------|------------------|
| 9 | `stakeholder-impact` | `atam` | ATAM — Business/Management Viewpoint | Business value, ROI, organizational constraints, stakeholder priorities |
| 10 | `operational` | `atam` | ATAM — Deployer/Operator Viewpoint | Deployment, monitoring, incident response, infrastructure, day-2 operations |
| 11 | `end-user-experience` | `atam` | ATAM — End-User Viewpoint | User workflows, accessibility, error recovery, satisfaction |
| 12 | `critical-review` | `supplementary` | Devil's Advocate / Fault Injection Review (Shostack, 2014; STRIDE threat modeling) | Challenge assumptions, find weaknesses, surface missing alternatives, devil's advocate |

**ATAM viewpoint mapping:**
- Developer viewpoint → covered by `maintainability` (ISO lens #4)
- Deployer/operator viewpoint → `operational` (supplementary #10)
- End-user viewpoint → `end-user-experience` (supplementary #11)
- Business/management viewpoint → `stakeholder-impact` (supplementary #9)
- Security officer viewpoint → covered by `security` (ISO lens #3)

Some overlap between ISO and ATAM is intentional — the standards are the standards, and the catalog documents both groundings explicitly.

---

## Data Model

Following the project convention (Zod schema first, TypeScript type inferred via `z.infer<>`):

```typescript
import { z } from "zod";

const LensCategorySchema = z.enum(["iso25010", "atam", "supplementary"]);

/** Zod schema — primary artifact. Type is inferred from this. */
export const LensDefinitionSchema = z.object({
  id: z.string().min(1),                    // kebab-case, e.g. "security"
  name: z.string().min(1),                  // human-readable, e.g. "Security Lens"
  category: LensCategorySchema,
  standardMapping: z.string().min(1),       // e.g. "ISO 25010 — Security" or "ATAM — Deployer/Operator Viewpoint"
  guidance: z.string().min(1),              // 2-3 sentence prompt suffix
  defaultWeight: z.number().min(0).default(1.0),  // reserved for I6 merge weighting
});

/** Inferred type — NOT a standalone interface */
export type LensDefinition = z.infer<typeof LensDefinitionSchema>;
```

**Key decisions:**
- `standardMapping` (not `isoMapping`) — works for all categories: ISO lenses use `"ISO 25010 — <characteristic>"`, ATAM lenses use `"ATAM — <viewpoint>"`, supplementary uses its own grounding reference
- `defaultWeight` has `z.number().min(0).default(1.0)` — all lenses start at 1.0, validated as non-negative. I6 will use this for quality-weighted merge.
- `category` explicitly distinguishes `"iso25010"`, `"atam"`, and `"supplementary"` (see supplementary lenses table for per-lens assignment)

Exported as:
- `LENS_CATALOG: ReadonlyArray<LensDefinition>` — all 12 lenses
- `getLens(id: string): LensDefinition | undefined` — lookup by id
- `DEFAULT_LENS_IDS: readonly string[]` — the 4 default lens IDs
- `LensDefinitionSchema` — Zod schema for validation
- `LensCategorySchema` — Zod enum for category

---

## Variant Resolution Logic

When `buildPrompts()` processes variants from config:

1. For each variant, check if `variant.name` matches a catalog `id`
2. If match AND no `guidance` provided → inject catalog's `guidance`
3. If match AND `guidance` provided → user's guidance wins (override)
4. If no match → works exactly as today (custom lens)

Implemented as a pure function `resolveVariantGuidance(variant: Variant): Variant` called inside `buildPrompts()`. It operates on the `Variant` type from `src/types/plan.ts` (which has `name` and `guidance` fields only — `promptFile` is already consumed before this point). The function only needs to check `variant.name` against the catalog and fill in `guidance` if empty.

### Config Examples

```yaml
# Pick specific lenses from the catalog by name
variants:
  - name: security
  - name: maintainability
  - name: performance
  - name: critical-review

# Use custom lenses (unchanged from today)
variants:
  - name: my-custom-lens
    guidance: "Focus on cost optimization..."

# Mix catalog lenses with custom ones
variants:
  - name: security          # from catalog
  - name: reliability       # from catalog
  - name: my-domain-lens    # custom
    guidance: "..."

# Override a catalog lens's guidance
variants:
  - name: security
    guidance: "Focus specifically on OWASP Top 10..."
```

---

## Default Variants Change

The 4 hardcoded defaults change from ad-hoc to catalog-backed:

**Before:** `baseline` (no guidance), `simplicity`, `depth`, `breadth`
**After:** `security`, `maintainability`, `performance`, `critical-review`

These 4 were chosen because:
- They force genuinely different trade-offs (security vs performance, maintainability vs performance are classic tensions)
- `critical-review` provides the adversarial perspective the spec requires
- They span 3 distinct ISO characteristics + 1 supplementary = good coverage
- Users with existing `variants:` in their config are unaffected

---

## File Changes

| File | Action | Responsibility |
|------|--------|----------------|
| `src/generate/lens-catalog.ts` | Create | 12 lens definitions, Zod schema, `getLens()`, `DEFAULT_LENS_IDS` |
| `src/generate/prompt-builder.ts` | Modify | Add `resolveVariantGuidance()`, call in `buildPrompts()` |
| `src/types/config.ts` | Modify | Change default 4 variants to catalog-backed |
| `src/index.ts` | Modify | Export catalog + types from barrel |
| `test/generate/lens-catalog.test.ts` | Create | Catalog validation tests |
| `test/generate/prompt-builder.test.ts` | Modify | Resolution logic tests |

**Not modified:** `auto-lenses.ts`, merge strategies, session runner, eval harness.

### Test Impact

Changing the default 4 variants affects any test that constructs `defaultConfig` via `GenerateConfigSchema.parse({})` and then asserts on variant names. Known impact:

- `test/generate/prompt-builder.test.ts` — uses manually specified variants (`baseline`, `depth`, `breadth`), NOT schema defaults. **Safe — no changes needed.**
- `test/regression/config-snapshots.test.ts` — snapshots of default config. **Must update snapshots** after changing defaults.
- `test/regression/structural-invariants.test.ts` — uses arbitrary variants, not schema defaults. **Safe — no changes needed.**
- `test/regression/prompt-snapshots.test.ts` — calls `GenerateConfigSchema.parse({})` but `_config` is unused in `buildPrompts()` output, so prompt snapshots are unaffected. **Safe — no changes needed.**

Any test that only cares about having *some* valid config (not specific variant names) is unaffected.

---

## Expected Metric Impact

- **Diversity should improve** — ISO-grounded lenses force genuinely different quality perspectives vs ad-hoc lenses that overlap conceptually (simplicity/depth/breadth are variations on "how detailed", not different quality dimensions)
- **Coverage should remain stable** — merge config dimensions unchanged
- **Retention may shift slightly** — different plan structures from grounded lenses

---

## Acceptance Criteria

- [ ] Lens catalog with 12 definitions (8 ISO + 4 supplementary)
- [ ] Each lens has ISO/ATAM mapping documented in JSDoc
- [ ] Zod schema validates lens definitions
- [ ] `resolveVariantGuidance()` resolves catalog names, allows overrides, passes through custom lenses
- [ ] Default variants changed to 4 ISO-grounded lenses
- [ ] `make -f dev.mk check` passes
- [ ] `make -f dev.mk eval-compare NAME=pre-I1` — diversity should not regress, ideally improve
- [ ] No changes to auto-lenses, merge strategies, or eval harness

---

## BibTeX Entries Needed

```bibtex
@book{iso25010,
  title     = {{ISO/IEC} 25010:2023 --- Systems and Software Quality Requirements and Evaluation ({SQuaRE})},
  author    = {{International Organization for Standardization}},
  year      = {2023},
  publisher = {ISO},
}

@book{bass2021architecture,
  author    = {Bass, Len and Clements, Paul and Kazman, Rick},
  title     = {Software Architecture in Practice},
  edition   = {4th},
  year      = {2021},
  publisher = {Addison-Wesley},
}
```

---

## Sources

| What | Path |
|------|------|
| MIMIC paper (PathOS, §3.1) | `research/papers/rt/MIMIC_Diverse_Personality_Traits_Game_Testing.pdf` |
| Competitive analysis | `research/tier1-competitive-analysis.md` |
| Feature idea (I1) | `research/tool-improvements-from-competitors.md` §I1 |
| Scientific spec | `research/feature-implementation-scientific-plan.md` §I1 |
| Current paper §2.1 | `main.tex` lines 164-220 |
| Existing lens prompts | `projects/nier-paper/prompts/` |
| Bibliography | `references.bib` |
