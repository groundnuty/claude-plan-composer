# I1 — Empirically Grounded Lens Design Implementation Plan

> **For agentic workers:** REQUIRED: Use superpowers:subagent-driven-development (if subagents available) or superpowers:executing-plans to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace ad-hoc analytical lenses with a 12-lens catalog grounded in ISO/IEC 25010:2023 and ATAM, with automatic variant resolution from catalog.

**Architecture:** Static TypeScript module `src/generate/lens-catalog.ts` exports 12 lens definitions as a readonly array. `buildPrompts()` in `prompt-builder.ts` gains a `resolveVariantGuidance()` helper that fills in catalog guidance when a variant name matches a catalog ID. Default variants in `GenerateConfigSchema` change to 4 ISO-grounded lenses.

**Tech Stack:** TypeScript, Zod v4, Vitest

**Spec:** `docs/superpowers/specs/2026-03-17-I1-grounded-lens-design.md`

---

## File Structure

| File | Action | Responsibility |
|------|--------|----------------|
| `src/generate/lens-catalog.ts` | Create | Zod schema, 12 lens definitions, `getLens()`, `DEFAULT_LENS_IDS` |
| `src/generate/prompt-builder.ts` | Modify | Add `resolveVariantGuidance()`, call in `buildPrompts()` |
| `src/types/config.ts` | Modify | Change default 4 variants to catalog-backed |
| `src/index.ts` | Modify | Export catalog types + functions |
| `test/generate/lens-catalog.test.ts` | Create | Catalog validation + lookup tests |
| `test/generate/prompt-builder.test.ts` | Modify | Resolution logic tests |
| `test/regression/config-snapshots.test.ts` | Modify | Update snapshots (default variants changed) |

---

## Chunk 1: Lens Catalog Module

### Task 1: Lens Catalog Schema and Definitions — Tests

**Files:**
- Create: `test/generate/lens-catalog.test.ts`

- [ ] **Step 1: Write failing tests for LensDefinitionSchema and catalog**

Create `test/generate/lens-catalog.test.ts`:

```typescript
import { describe, it, expect } from "vitest";
import {
  LensDefinitionSchema,
  LensCategorySchema,
  LENS_CATALOG,
  getLens,
  DEFAULT_LENS_IDS,
} from "../../src/generate/lens-catalog.js";

describe("LensCategorySchema", () => {
  it("accepts valid categories", () => {
    for (const cat of ["iso25010", "atam", "supplementary"]) {
      expect(LensCategorySchema.parse(cat)).toBe(cat);
    }
  });

  it("rejects invalid categories", () => {
    expect(() => LensCategorySchema.parse("unknown")).toThrow();
  });
});

describe("LensDefinitionSchema", () => {
  const valid = {
    id: "security",
    name: "Security Lens",
    category: "iso25010" as const,
    standardMapping: "ISO 25010 — Security",
    guidance: "Analyze from a security perspective.",
    defaultWeight: 1.0,
  };

  it("accepts a valid lens definition", () => {
    const result = LensDefinitionSchema.parse(valid);
    expect(result.id).toBe("security");
    expect(result.defaultWeight).toBe(1.0);
  });

  it("defaults weight to 1.0 when omitted", () => {
    const { defaultWeight: _, ...noWeight } = valid;
    const result = LensDefinitionSchema.parse(noWeight);
    expect(result.defaultWeight).toBe(1.0);
  });

  it("rejects empty id", () => {
    expect(() => LensDefinitionSchema.parse({ ...valid, id: "" })).toThrow();
  });

  it("rejects empty guidance", () => {
    expect(() => LensDefinitionSchema.parse({ ...valid, guidance: "" })).toThrow();
  });

  it("rejects negative weight", () => {
    expect(() => LensDefinitionSchema.parse({ ...valid, defaultWeight: -1 })).toThrow();
  });
});

describe("LENS_CATALOG", () => {
  it("contains exactly 12 lenses", () => {
    expect(LENS_CATALOG).toHaveLength(12);
  });

  it("has unique IDs", () => {
    const ids = LENS_CATALOG.map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("contains 8 ISO 25010 lenses", () => {
    const iso = LENS_CATALOG.filter((l) => l.category === "iso25010");
    expect(iso).toHaveLength(8);
  });

  it("contains 3 ATAM lenses", () => {
    const atam = LENS_CATALOG.filter((l) => l.category === "atam");
    expect(atam).toHaveLength(3);
  });

  it("contains 1 supplementary lens", () => {
    const supp = LENS_CATALOG.filter((l) => l.category === "supplementary");
    expect(supp).toHaveLength(1);
  });

  it("every lens has non-empty guidance", () => {
    for (const lens of LENS_CATALOG) {
      expect(lens.guidance.length).toBeGreaterThan(10);
    }
  });

  it("every lens validates against schema", () => {
    for (const lens of LENS_CATALOG) {
      expect(() => LensDefinitionSchema.parse(lens)).not.toThrow();
    }
  });
});

describe("getLens", () => {
  it("returns lens by ID", () => {
    const lens = getLens("security");
    expect(lens).toBeDefined();
    expect(lens!.name).toContain("Security");
  });

  it("returns undefined for unknown ID", () => {
    expect(getLens("nonexistent")).toBeUndefined();
  });
});

describe("DEFAULT_LENS_IDS", () => {
  it("contains exactly 4 IDs", () => {
    expect(DEFAULT_LENS_IDS).toHaveLength(4);
  });

  it("all default IDs exist in catalog", () => {
    for (const id of DEFAULT_LENS_IDS) {
      expect(getLens(id)).toBeDefined();
    }
  });

  it("includes the expected defaults", () => {
    expect(DEFAULT_LENS_IDS).toContain("security");
    expect(DEFAULT_LENS_IDS).toContain("maintainability");
    expect(DEFAULT_LENS_IDS).toContain("performance");
    expect(DEFAULT_LENS_IDS).toContain("critical-review");
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/generate/lens-catalog.test.ts`
Expected: FAIL — cannot find module `../../src/generate/lens-catalog.js`

### Task 2: Lens Catalog Implementation

**Files:**
- Create: `src/generate/lens-catalog.ts`

- [ ] **Step 3: Implement the lens catalog module**

Create `src/generate/lens-catalog.ts` with:
- `LensCategorySchema` — Zod enum for `"iso25010" | "atam" | "supplementary"`
- `LensDefinitionSchema` — Zod object schema (id, name, category, standardMapping, guidance, defaultWeight)
- `LensDefinition` type inferred via `z.infer<>`
- `LENS_CATALOG` — readonly array of 12 lens definitions with JSDoc citing ISO/ATAM
- `getLens(id)` — lookup helper
- `DEFAULT_LENS_IDS` — `["security", "maintainability", "performance", "critical-review"]`

The 12 lenses (each with 2-3 sentence guidance prompts):

**ISO 25010:**
1. `functional-suitability` — Feature completeness, correctness, appropriateness
2. `reliability` — Fault tolerance, recoverability, availability
3. `security` — Confidentiality, integrity, authentication, accountability
4. `maintainability` — Modularity, reusability, analyzability, testability
5. `performance` — Time behavior, resource utilization, capacity
6. `compatibility` — Co-existence, interoperability
7. `usability` — Learnability, operability, error protection
8. `portability` — Adaptability, installability, replaceability

**ATAM:**
9. `stakeholder-impact` — Business value, ROI, organizational constraints
10. `operational` — Deployment, monitoring, incident response
11. `end-user-experience` — User workflows, accessibility, error recovery

**Supplementary:**
12. `critical-review` — Challenge assumptions, find weaknesses, devil's advocate

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run test/generate/lens-catalog.test.ts`
Expected: PASS — all catalog tests green

- [ ] **Step 5: Commit**

```bash
git add src/generate/lens-catalog.ts test/generate/lens-catalog.test.ts
git commit -m "feat(I1): add 12-lens catalog grounded in ISO 25010 + ATAM

8 ISO/IEC 25010:2023 quality characteristics + 3 ATAM stakeholder
viewpoints + 1 adversarial (critical-review). Each lens has
standardMapping, guidance prompt, and defaultWeight."
```

---

## Chunk 2: Variant Resolution and Default Change

### Task 3: Variant Resolution Logic — Tests

**Files:**
- Modify: `test/generate/prompt-builder.test.ts`

- [ ] **Step 1: Write failing tests for resolveVariantGuidance**

Add to `test/generate/prompt-builder.test.ts` after existing imports:

```typescript
import { resolveVariantGuidance } from "../../src/generate/prompt-builder.js";
```

Then add a new describe block:

```typescript
describe("resolveVariantGuidance", () => {
  it("fills guidance from catalog when variant name matches and guidance is empty", () => {
    const variant = { name: "security", guidance: "" };
    const resolved = resolveVariantGuidance(variant);
    expect(resolved.guidance.length).toBeGreaterThan(10);
    expect(resolved.name).toBe("security");
  });

  it("preserves user guidance when provided (override)", () => {
    const variant = { name: "security", guidance: "My custom guidance" };
    const resolved = resolveVariantGuidance(variant);
    expect(resolved.guidance).toBe("My custom guidance");
  });

  it("passes through unknown variant names unchanged", () => {
    const variant = { name: "my-custom-lens", guidance: "Custom" };
    const resolved = resolveVariantGuidance(variant);
    expect(resolved).toEqual(variant);
  });

  it("passes through unknown variant with empty guidance unchanged", () => {
    const variant = { name: "not-in-catalog", guidance: "" };
    const resolved = resolveVariantGuidance(variant);
    expect(resolved.guidance).toBe("");
  });

  it("returns a new object (immutability)", () => {
    const variant = { name: "security", guidance: "" };
    const resolved = resolveVariantGuidance(variant);
    expect(resolved).not.toBe(variant);
  });
});
```

- [ ] **Step 2: Run tests to verify new tests fail**

Run: `npx vitest run test/generate/prompt-builder.test.ts`
Expected: FAIL — `resolveVariantGuidance` not exported

### Task 4: Variant Resolution Implementation

**Files:**
- Modify: `src/generate/prompt-builder.ts`

- [ ] **Step 3: Implement resolveVariantGuidance and wire into buildPrompts**

In `src/generate/prompt-builder.ts`:
1. Import `getLens` from `./lens-catalog.js`
2. Add exported function `resolveVariantGuidance(variant: Variant): Variant`
3. In `buildPrompts()`, call `resolveVariantGuidance(variant)` on each variant before building the prompt

```typescript
import { getLens } from "./lens-catalog.js";

/** Resolve variant guidance from lens catalog if name matches and guidance is empty */
export function resolveVariantGuidance(variant: Variant): Variant {
  if (variant.guidance) return { ...variant };
  const lens = getLens(variant.name);
  if (!lens) return { ...variant };
  return { ...variant, guidance: lens.guidance };
}
```

In `buildPrompts()`, change the variants.map callback to resolve first:

```typescript
return variants.map((variant) => {
  const resolved = resolveVariantGuidance(variant);
  const prompt = variantPromptContents.get(resolved.name) ?? basePrompt ?? "";
  // ... rest uses resolved.guidance
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run test/generate/prompt-builder.test.ts`
Expected: PASS — all tests green (existing + new resolution tests)

- [ ] **Step 5: Commit**

```bash
git add src/generate/prompt-builder.ts test/generate/prompt-builder.test.ts
git commit -m "feat(I1): add variant resolution from lens catalog

resolveVariantGuidance() fills guidance from catalog when variant name
matches a catalog ID and guidance is empty. User guidance overrides
catalog. Unknown names pass through unchanged."
```

### Task 5: Change Default Variants

**Files:**
- Modify: `src/types/config.ts`

- [ ] **Step 1: Update default variants to use catalog-backed lenses**

In `src/types/config.ts`, change the `variants` default from:

```typescript
variants: z.array(VariantSchema).default([
  { name: "baseline", guidance: "" },
  { name: "simplicity", guidance: "Prioritize minimalism..." },
  { name: "depth", guidance: "Go deep on implementation..." },
  { name: "breadth", guidance: "Take a wide view..." },
]),
```

To:

```typescript
variants: z.array(VariantSchema).default([
  { name: "security", guidance: "" },
  { name: "maintainability", guidance: "" },
  { name: "performance", guidance: "" },
  { name: "critical-review", guidance: "" },
]),
```

Note: guidance is empty — `resolveVariantGuidance()` in `buildPrompts()` fills it from the catalog at runtime.

- [ ] **Step 2: Update config snapshots**

Run: `npx vitest run test/regression/config-snapshots.test.ts --update`
Expected: 7 snapshots updated

- [ ] **Step 3: Run full test suite**

Run: `npx tsc --noEmit && npx vitest run`
Expected: Types clean, all tests pass

- [ ] **Step 4: Commit**

```bash
git add src/types/config.ts test/regression/
git commit -m "feat(I1): change default variants to ISO-grounded lenses

Default 4 variants: security, maintainability, performance,
critical-review. Guidance filled from lens catalog at runtime.
Users with custom variants: in config are unaffected."
```

---

## Chunk 3: Barrel Exports and CI

### Task 6: Barrel Exports

**Files:**
- Modify: `src/index.ts`

- [ ] **Step 1: Export lens catalog types and functions**

Add to `src/index.ts` after the config schema exports:

```typescript
// Lens catalog (ISO 25010 + ATAM grounded)
export {
  LensDefinitionSchema,
  LensCategorySchema,
  LENS_CATALOG,
  getLens,
  DEFAULT_LENS_IDS,
} from "./generate/lens-catalog.js";
export type { LensDefinition } from "./generate/lens-catalog.js";
```

Also export `resolveVariantGuidance` from prompt-builder:

```typescript
export { resolveVariantGuidance } from "./generate/prompt-builder.js";
```

- [ ] **Step 2: Run full CI check**

Run: `make -f dev.mk check`
Expected: PASS — build, lint, all tests pass

- [ ] **Step 3: Commit**

```bash
git add src/index.ts
git commit -m "feat(I1): export lens catalog through public API barrel

LensDefinitionSchema, LensCategorySchema, LENS_CATALOG, getLens,
DEFAULT_LENS_IDS, resolveVariantGuidance exported from index.ts."
```

---

## Success Criteria

- [ ] 12 lenses in catalog (8 ISO + 3 ATAM + 1 supplementary)
- [ ] Each lens has JSDoc citing ISO/ATAM standard
- [ ] Zod schema validates all lens definitions
- [ ] `resolveVariantGuidance()` resolves, overrides, and passes through correctly
- [ ] Default variants changed to 4 ISO-grounded lenses
- [ ] `make -f dev.mk check` passes
- [ ] `make -f dev.mk eval-compare NAME=pre-I1` — diversity not regressed
- [ ] No changes to auto-lenses, merge strategies, or eval harness
