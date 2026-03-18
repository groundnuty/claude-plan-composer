import { describe, it, expect } from "vitest";
import {
  buildLensSelectionPrompt,
  sanitizeLensName,
  parseLensSelectionResponse,
  applySelectionConstraints,
} from "../../src/generate/auto-lenses.js";
import { LensGenerationError } from "../../src/types/errors.js";
import { LENS_CATALOG } from "../../src/generate/lens-catalog.js";
import type { LensDefinition } from "../../src/generate/lens-catalog.js";
import type { Variant } from "../../src/types/plan.js";

describe("buildLensSelectionPrompt", () => {
  const task = "Design a caching layer for the API.";

  it("includes the lens count in the prompt", () => {
    const result = buildLensSelectionPrompt(task, 5);
    expect(result).toContain("select the 5 most relevant");
    expect(result).toContain("Select exactly 5 lenses");
  });

  it("includes all catalog lens summaries", () => {
    const result = buildLensSelectionPrompt(task, 4);
    for (const lens of LENS_CATALOG) {
      expect(result).toContain(lens.id);
      expect(result).toContain(lens.name);
      expect(result).toContain(`[${lens.category}]`);
    }
  });

  it("includes the task description", () => {
    const result = buildLensSelectionPrompt(task, 4);
    expect(result).toContain("## Task");
    expect(result).toContain("Design a caching layer for the API.");
  });

  it("includes selection rules about supplementary/atam and diversity", () => {
    const result = buildLensSelectionPrompt(task, 4);
    expect(result).toContain('"supplementary" or "atam"');
    expect(result).toContain("3 distinct quality areas");
  });

  it("includes YAML format instructions", () => {
    const result = buildLensSelectionPrompt(task, 3);
    expect(result).toContain("Output ONLY valid YAML");
    expect(result).toContain("selected:");
    expect(result).toContain("id:");
    expect(result).toContain("reason:");
  });
});

describe("sanitizeLensName", () => {
  it("converts to lowercase", () => {
    expect(sanitizeLensName("Risk-First")).toBe("risk-first");
  });

  it("replaces non-alphanumeric characters with dashes", () => {
    expect(sanitizeLensName("user centric")).toBe("user-centric");
    expect(sanitizeLensName("cost/benefit")).toBe("cost-benefit");
    expect(sanitizeLensName("data_driven")).toBe("data-driven");
  });

  it("collapses consecutive dashes", () => {
    expect(sanitizeLensName("a---b")).toBe("a-b");
    expect(sanitizeLensName("too   many   spaces")).toBe("too-many-spaces");
  });

  it("strips leading and trailing dashes", () => {
    expect(sanitizeLensName("-leading")).toBe("leading");
    expect(sanitizeLensName("trailing-")).toBe("trailing");
    expect(sanitizeLensName("--both--")).toBe("both");
    expect(sanitizeLensName("  spaced  ")).toBe("spaced");
  });

  it("preserves valid kebab-case names", () => {
    expect(sanitizeLensName("risk-first")).toBe("risk-first");
    expect(sanitizeLensName("user-centric")).toBe("user-centric");
    expect(sanitizeLensName("a1-b2-c3")).toBe("a1-b2-c3");
  });
});

describe("parseLensSelectionResponse", () => {
  it("parses valid YAML with selected lens IDs", () => {
    const yaml = [
      "selected:",
      "  - id: security",
      "    reason: Security is critical for API design.",
      "  - id: performance",
      "    reason: Caching is all about performance.",
    ].join("\n");

    const result = parseLensSelectionResponse(yaml);

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      name: "security",
      guidance: expect.stringContaining("confidentiality"),
    });
    expect(result[1]).toEqual({
      name: "performance",
      guidance: expect.stringContaining("time behavior"),
    });
  });

  it("strips markdown code fences before parsing", () => {
    const yaml = [
      "```yaml",
      "selected:",
      "  - id: reliability",
      "    reason: Must be reliable.",
      "```",
    ].join("\n");

    const result = parseLensSelectionResponse(yaml);

    expect(result).toHaveLength(1);
    expect(result[0]!.name).toBe("reliability");
  });

  it("deduplicates lens IDs keeping the first occurrence", () => {
    const yaml = [
      "selected:",
      "  - id: security",
      "    reason: First mention.",
      "  - id: security",
      "    reason: Duplicate that should be skipped.",
    ].join("\n");

    const result = parseLensSelectionResponse(yaml);

    expect(result).toHaveLength(1);
    expect(result[0]!.name).toBe("security");
  });

  it("skips unknown lens IDs with a warning", () => {
    const yaml = [
      "selected:",
      "  - id: security",
      "    reason: Valid lens.",
      "  - id: nonexistent-lens",
      "    reason: This lens does not exist.",
      "  - id: maintainability",
      "    reason: Another valid lens.",
    ].join("\n");

    const result = parseLensSelectionResponse(yaml);

    expect(result).toHaveLength(2);
    expect(result[0]!.name).toBe("security");
    expect(result[1]!.name).toBe("maintainability");
  });

  it("skips entries with missing id", () => {
    const yaml = [
      "selected:",
      "  - id: security",
      "    reason: Valid.",
      "  - reason: No id field.",
      "  - id: reliability",
      "    reason: Also valid.",
    ].join("\n");

    const result = parseLensSelectionResponse(yaml);

    expect(result).toHaveLength(2);
    expect(result[0]!.name).toBe("security");
    expect(result[1]!.name).toBe("reliability");
  });

  it("throws LensGenerationError when no selected key", () => {
    const yaml = [
      "lenses:",
      "  - id: oops",
      "    reason: Wrong top-level key.",
    ].join("\n");

    expect(() => parseLensSelectionResponse(yaml)).toThrow(LensGenerationError);
    expect(() => parseLensSelectionResponse(yaml)).toThrow(
      "Response did not contain 'selected' array",
    );
  });

  it("returns empty array when all entries are invalid", () => {
    const yaml = [
      "selected:",
      "  - id: ''",
      "    reason: Empty id.",
      "  - id: totally-fake-lens",
      "    reason: Unknown lens.",
    ].join("\n");

    const result = parseLensSelectionResponse(yaml);

    expect(result).toEqual([]);
  });

  it("uses catalog guidance, not custom text", () => {
    const yaml = [
      "selected:",
      "  - id: critical-review",
      "    reason: Need adversarial perspective.",
    ].join("\n");

    const result = parseLensSelectionResponse(yaml);

    expect(result).toHaveLength(1);
    // Should use catalog guidance, not the reason text
    expect(result[0]!.guidance).toContain("devil's advocate");
  });
});

describe("applySelectionConstraints", () => {
  // Helper to make Variant from lens ID
  const variantFromId = (id: string): Variant => {
    const lens = LENS_CATALOG.find((l) => l.id === id);
    if (!lens) throw new Error(`Test helper: unknown lens ${id}`);
    return { name: lens.id, guidance: lens.guidance };
  };

  it("returns unchanged when all constraints are met", () => {
    const selected: Variant[] = [
      variantFromId("security"),        // iso25010
      variantFromId("stakeholder-impact"), // atam
      variantFromId("critical-review"), // supplementary
      variantFromId("performance"),     // iso25010
    ];

    const result = applySelectionConstraints(selected, LENS_CATALOG);

    expect(result).toHaveLength(4);
    expect(result.map((v) => v.name)).toEqual([
      "security",
      "stakeholder-impact",
      "critical-review",
      "performance",
    ]);
  });

  it("swaps last entry to add adversarial lens when none present", () => {
    // All iso25010, no supplementary/atam
    const selected: Variant[] = [
      variantFromId("security"),
      variantFromId("performance"),
      variantFromId("reliability"),
      variantFromId("maintainability"),
    ];

    const result = applySelectionConstraints(selected, LENS_CATALOG);

    // Should have replaced one with a supplementary or atam lens
    const categories = result.map((v) => {
      const lens = LENS_CATALOG.find((l) => l.id === v.name);
      return lens?.category;
    });
    expect(
      categories.some((c) => c === "supplementary" || c === "atam"),
    ).toBe(true);
    // Last entry should have been replaced
    expect(result).toHaveLength(4);
  });

  it("ensures at least 3 distinct categories when possible", () => {
    // All iso25010 lenses — only 1 category
    const selected: Variant[] = [
      variantFromId("security"),
      variantFromId("performance"),
      variantFromId("reliability"),
      variantFromId("maintainability"),
    ];

    const result = applySelectionConstraints(selected, LENS_CATALOG);

    const categories = new Set(
      result.map((v) => {
        const lens = LENS_CATALOG.find((l) => l.id === v.name);
        return lens?.category;
      }),
    );
    // Should have at least 3 categories after constraints applied
    // (adversarial constraint adds supplementary/atam, diversity adds another)
    expect(categories.size).toBeGreaterThanOrEqual(3);
  });

  it("does not duplicate lenses when applying constraints", () => {
    const selected: Variant[] = [
      variantFromId("security"),
      variantFromId("performance"),
      variantFromId("reliability"),
      variantFromId("usability"),
    ];

    const result = applySelectionConstraints(selected, LENS_CATALOG);

    const ids = result.map((v) => v.name);
    const uniqueIds = new Set(ids);
    expect(ids.length).toBe(uniqueIds.size);
  });

  it("handles empty input gracefully", () => {
    const result = applySelectionConstraints([], LENS_CATALOG);
    expect(result).toEqual([]);
  });

  it("handles single-element input", () => {
    const selected: Variant[] = [variantFromId("critical-review")];

    const result = applySelectionConstraints(selected, LENS_CATALOG);

    // Can't satisfy 3-category constraint with 1 lens, but adversarial is met
    expect(result).toHaveLength(1);
    expect(result[0]!.name).toBe("critical-review");
  });

  it("preserves top-ranked selections when possible", () => {
    // First two are high-priority; last two should be candidates for swap
    const selected: Variant[] = [
      variantFromId("security"),        // iso25010
      variantFromId("performance"),     // iso25010
      variantFromId("reliability"),     // iso25010
      variantFromId("maintainability"), // iso25010
    ];

    const result = applySelectionConstraints(selected, LENS_CATALOG);

    // Security and performance should still be present (top-ranked)
    const ids = result.map((v) => v.name);
    expect(ids).toContain("security");
    expect(ids).toContain("performance");
  });
});
