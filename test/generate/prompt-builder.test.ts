import { describe, it, expect } from "vitest";
import * as path from "node:path";
import {
  buildBlocklistSection,
  buildOutputInstruction,
  buildPrompts,
  buildSelfReflectionInstruction,
  resolveVariantGuidance,
} from "../../src/generate/prompt-builder.js";
import {
  validatePlanOutput,
  isValidMergeInput,
} from "../../src/generate/validation.js";
import type { Variant } from "../../src/types/plan.js";
import type { GenerateConfig } from "../../src/types/config.js";
import { GenerateConfigSchema } from "../../src/types/config.js";

const RUN_DIR = "/tmp/test-run-dir";

/** Minimal valid GenerateConfig for tests (all defaults). */
const defaultConfig: GenerateConfig = GenerateConfigSchema.parse({});

describe("buildOutputInstruction", () => {
  it("includes the correct file path", () => {
    const result = buildOutputInstruction(RUN_DIR, "baseline");
    const expected = path.join(RUN_DIR, "plan-baseline.md");
    expect(result).toContain(expected);
  });

  it("includes all 6 rules", () => {
    const result = buildOutputInstruction(RUN_DIR, "v1");
    for (let i = 1; i <= 6; i++) {
      expect(result).toContain(`${i}.`);
    }
  });

  it("resolves relative runDir to absolute path", () => {
    const result = buildOutputInstruction("generated-plans/plan/run-001", "v1");
    const match = result.match(/Write the COMPLETE plan.*?\n\s+(.+\.md)/);
    expect(match).toBeTruthy();
    expect(path.isAbsolute(match![1]!)).toBe(true);
  });
});

describe("buildPrompts", () => {
  const basePrompt = "Create a deployment plan for the API service.";
  const context = "The project uses Node.js 22 and PostgreSQL 16.";

  const variants: readonly Variant[] = [
    { name: "baseline", guidance: "" },
    { name: "depth", guidance: "Go deep on implementation specifics." },
    { name: "breadth", guidance: "Take a wide view." },
  ];

  it("uses base prompt for variants without promptFile content (empty map)", () => {
    const results = buildPrompts(
      basePrompt,
      undefined,
      variants,
      new Map(),
      defaultConfig,
      RUN_DIR,
    );
    for (const vp of results) {
      expect(vp.fullPrompt).toContain(basePrompt);
    }
  });

  it("uses variant-specific content when present in map", () => {
    const variantContent = "Override content for baseline.";
    const map = new Map([["baseline", variantContent]]);
    const results = buildPrompts(
      basePrompt,
      undefined,
      variants,
      map,
      defaultConfig,
      RUN_DIR,
    );
    const baseline = results.find((r) => r.variant.name === "baseline");
    expect(baseline).toBeDefined();
    expect(baseline!.fullPrompt).toContain(variantContent);
    expect(baseline!.fullPrompt).not.toContain(basePrompt);
  });

  it("appends guidance when non-empty", () => {
    const results = buildPrompts(
      basePrompt,
      undefined,
      variants,
      new Map(),
      defaultConfig,
      RUN_DIR,
    );
    const depth = results.find((r) => r.variant.name === "depth");
    expect(depth).toBeDefined();
    expect(depth!.fullPrompt).toContain("## Additional guidance");
    expect(depth!.fullPrompt).toContain("Go deep on implementation specifics.");
  });

  it("omits guidance section when guidance is empty", () => {
    const results = buildPrompts(
      basePrompt,
      undefined,
      variants,
      new Map(),
      defaultConfig,
      RUN_DIR,
    );
    const baseline = results.find((r) => r.variant.name === "baseline");
    expect(baseline).toBeDefined();
    expect(baseline!.fullPrompt).not.toContain("## Additional guidance");
  });

  it("appends context when provided (under '## Shared context' heading)", () => {
    const results = buildPrompts(
      basePrompt,
      context,
      variants,
      new Map(),
      defaultConfig,
      RUN_DIR,
    );
    for (const vp of results) {
      expect(vp.fullPrompt).toContain("## Shared context");
      expect(vp.fullPrompt).toContain(context);
    }
  });

  it("omits context section when undefined", () => {
    const results = buildPrompts(
      basePrompt,
      undefined,
      variants,
      new Map(),
      defaultConfig,
      RUN_DIR,
    );
    for (const vp of results) {
      expect(vp.fullPrompt).not.toContain("## Shared context");
    }
  });

  it("appends guidance to variant with promptFile content (both applied)", () => {
    const variantContent = "Security-focused analysis prompt.";
    const guidanceVariant: Variant = {
      name: "secure",
      guidance: "Focus on threat modeling.",
    };
    const map = new Map([["secure", variantContent]]);
    const results = buildPrompts(
      basePrompt,
      undefined,
      [guidanceVariant],
      map,
      defaultConfig,
      RUN_DIR,
    );
    expect(results[0]!.fullPrompt).toContain(variantContent);
    expect(results[0]!.fullPrompt).toContain("## Additional guidance");
    expect(results[0]!.fullPrompt).toContain("Focus on threat modeling.");
  });

  it("appends context to variant with promptFile content (both applied)", () => {
    const variantContent = "Security-focused analysis prompt.";
    const map = new Map([["secure", variantContent]]);
    const results = buildPrompts(
      basePrompt,
      context,
      [{ name: "secure", guidance: "" }],
      map,
      defaultConfig,
      RUN_DIR,
    );
    expect(results[0]!.fullPrompt).toContain(variantContent);
    expect(results[0]!.fullPrompt).toContain("## Shared context");
    expect(results[0]!.fullPrompt).toContain(context);
  });

  it("sets correct planPath for each variant", () => {
    const results = buildPrompts(
      basePrompt,
      undefined,
      variants,
      new Map(),
      defaultConfig,
      RUN_DIR,
    );
    for (const vp of results) {
      const expected = path.join(RUN_DIR, `plan-${vp.variant.name}.md`);
      expect(vp.planPath).toBe(expected);
    }
  });

  it("produces absolute planPath even when runDir is relative", () => {
    const relativeRunDir = "generated-plans/plan/run-001";
    const results = buildPrompts(
      basePrompt,
      undefined,
      variants,
      new Map(),
      defaultConfig,
      relativeRunDir,
    );
    for (const vp of results) {
      expect(path.isAbsolute(vp.planPath)).toBe(true);
    }
  });

  it("embeds absolute path in output instruction even when runDir is relative", () => {
    const relativeRunDir = "generated-plans/plan/run-001";
    const results = buildPrompts(
      basePrompt,
      undefined,
      variants,
      new Map(),
      defaultConfig,
      relativeRunDir,
    );
    for (const vp of results) {
      // The fullPrompt must contain an absolute path for the Write tool
      const match = vp.fullPrompt.match(
        /Write the COMPLETE plan to this exact file path.*?\n\s+(.+\.md)/,
      );
      expect(match).toBeTruthy();
      expect(path.isAbsolute(match![1]!)).toBe(true);
    }
  });
});

describe("buildSelfReflectionInstruction", () => {
  it("includes blind spots, low confidence, and suggestions", () => {
    const result = buildSelfReflectionInstruction();
    expect(result).toContain("Blind spots");
    expect(result).toContain("Low confidence");
    expect(result).toContain("Suggestions");
  });

  it("includes Self-Assessment heading", () => {
    const result = buildSelfReflectionInstruction();
    expect(result).toContain("## Self-Assessment");
  });
});

describe("buildPrompts with selfReflection", () => {
  const basePrompt = "Create a deployment plan.";
  const variants: readonly Variant[] = [
    { name: "security", guidance: "Focus on security." },
  ];

  it("includes self-assessment when selfReflection is true", () => {
    const config = GenerateConfigSchema.parse({ selfReflection: true });
    const results = buildPrompts(basePrompt, undefined, variants, new Map(), config, RUN_DIR);
    expect(results[0]!.fullPrompt).toContain("## Self-Assessment");
    expect(results[0]!.fullPrompt).toContain("Blind spots");
  });

  it("omits self-assessment when selfReflection is false", () => {
    const config = GenerateConfigSchema.parse({ selfReflection: false });
    const results = buildPrompts(basePrompt, undefined, variants, new Map(), config, RUN_DIR);
    expect(results[0]!.fullPrompt).not.toContain("## Self-Assessment");
  });

  it("omits self-assessment by default", () => {
    const config = GenerateConfigSchema.parse({});
    const results = buildPrompts(basePrompt, undefined, variants, new Map(), config, RUN_DIR);
    expect(results[0]!.fullPrompt).not.toContain("## Self-Assessment");
  });
});

describe("validatePlanOutput", () => {
  it("returns valid for content >= minBytes", () => {
    const content = "x".repeat(5000);
    const result = validatePlanOutput(content, 5000);
    expect(result.valid).toBe(true);
    expect(result.sizeBytes).toBe(5000);
    expect(result.error).toBeUndefined();
  });

  it("returns invalid with error for empty content", () => {
    const result = validatePlanOutput("", 5000);
    expect(result.valid).toBe(false);
    expect(result.sizeBytes).toBe(0);
    expect(result.error).toContain("not created");
  });

  it("returns invalid for content < minBytes", () => {
    const content = "x".repeat(100);
    const result = validatePlanOutput(content, 5000);
    expect(result.valid).toBe(false);
    expect(result.sizeBytes).toBe(100);
    expect(result.error).toContain("too small");
  });
});

describe("isValidMergeInput", () => {
  it("returns true for >= 1000 bytes", () => {
    expect(isValidMergeInput("a".repeat(1000))).toBe(true);
    expect(isValidMergeInput("a".repeat(2000))).toBe(true);
  });

  it("returns false for < 1000 bytes", () => {
    expect(isValidMergeInput("a".repeat(999))).toBe(false);
    expect(isValidMergeInput("")).toBe(false);
  });
});

describe("buildBlocklistSection", () => {
  it("returns empty string for empty blocklist", () => {
    expect(buildBlocklistSection([])).toBe("");
  });

  it("returns section with single item and reason", () => {
    const result = buildBlocklistSection([
      { pattern: "Kica et al.", reason: "Would bias planning" },
    ]);
    expect(result).toContain("HARD CONSTRAINT");
    expect(result).toContain('"Kica et al." — Would bias planning');
  });

  it("returns section with multiple items", () => {
    const result = buildBlocklistSection([
      { pattern: "Kica et al.", reason: "Would bias planning" },
      { pattern: "legacy-guide.md", reason: "Outdated" },
    ]);
    expect(result).toContain('"Kica et al." — Would bias planning');
    expect(result).toContain('"legacy-guide.md" — Outdated');
  });

  it("omits reason dash when reason is empty", () => {
    const result = buildBlocklistSection([
      { pattern: "secret-doc.pdf", reason: "" },
    ]);
    expect(result).toContain('"secret-doc.pdf"');
    // The item line itself should not have a dash-reason, only the heading has "—"
    const itemLine = result.split("\n").find((l) => l.includes("secret-doc.pdf"));
    expect(itemLine).not.toContain("—");
  });

  it("contains HARD CONSTRAINT heading", () => {
    const result = buildBlocklistSection([
      { pattern: "foo", reason: "bar" },
    ]);
    expect(result).toContain("HARD CONSTRAINT");
  });

  it("contains FORBIDDEN keyword", () => {
    const result = buildBlocklistSection([
      { pattern: "foo", reason: "bar" },
    ]);
    expect(result).toContain("FORBIDDEN");
  });

  it("contains automatically rejected warning", () => {
    const result = buildBlocklistSection([
      { pattern: "foo", reason: "bar" },
    ]);
    expect(result).toContain("automatically rejected");
  });

  it("instructs not to search for blocklisted terms", () => {
    const result = buildBlocklistSection([
      { pattern: "foo", reason: "bar" },
    ]);
    expect(result).toContain("Do NOT search for these terms");
  });

  it("instructs to skip web search results mentioning terms", () => {
    const result = buildBlocklistSection([
      { pattern: "foo", reason: "bar" },
    ]);
    expect(result).toContain("skip those results entirely");
  });
});

describe("blocklist in GenerateConfigSchema", () => {
  it("defaults to empty blocklist", () => {
    const config = GenerateConfigSchema.parse({});
    expect(config.blocklist).toEqual([]);
  });

  it("parses blocklist from config object", () => {
    const config = GenerateConfigSchema.parse({
      blocklist: [
        { pattern: "Kica et al.", reason: "Would bias planning" },
        { pattern: "old-guide.md" },
      ],
    });
    expect(config.blocklist).toHaveLength(2);
    expect(config.blocklist[0]!.pattern).toBe("Kica et al.");
    expect(config.blocklist[0]!.reason).toBe("Would bias planning");
    expect(config.blocklist[1]!.reason).toBe("");
  });
});

describe("buildPrompts with blocklist", () => {
  const basePrompt = "Create a deployment plan.";
  const variants: readonly Variant[] = [
    { name: "security", guidance: "Focus on security." },
  ];

  it("includes blocklist section when blocklist is non-empty", () => {
    const config = GenerateConfigSchema.parse({
      blocklist: [{ pattern: "Kica et al.", reason: "Would bias planning" }],
    });
    const results = buildPrompts(basePrompt, undefined, variants, new Map(), config, RUN_DIR);
    expect(results[0]!.fullPrompt).toContain("Context Protection — HARD CONSTRAINT");
    expect(results[0]!.fullPrompt).toContain("Kica et al.");
  });

  it("omits blocklist section when blocklist is empty", () => {
    const config = GenerateConfigSchema.parse({});
    const results = buildPrompts(basePrompt, undefined, variants, new Map(), config, RUN_DIR);
    expect(results[0]!.fullPrompt).not.toContain("Context Protection");
  });

  it("places blocklist before output instruction", () => {
    const config = GenerateConfigSchema.parse({
      blocklist: [{ pattern: "test-doc", reason: "irrelevant" }],
    });
    const results = buildPrompts(basePrompt, undefined, variants, new Map(), config, RUN_DIR);
    const prompt = results[0]!.fullPrompt;
    const blocklistIdx = prompt.indexOf("Context Protection — HARD CONSTRAINT");
    const outputIdx = prompt.indexOf("## Output format");
    expect(blocklistIdx).toBeGreaterThan(-1);
    expect(outputIdx).toBeGreaterThan(blocklistIdx);
  });
});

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
