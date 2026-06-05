import { describe, it, expect } from "vitest";
import { buildPreservePrompt } from "../../src/merge/prompt-builder.js";
import {
  makePlan,
  makePlanSet,
  makeDefaultMergeConfig,
  makeBinaryEvalResult,
} from "../helpers/factories.js";

describe("buildPreservePrompt", () => {
  const plans = makePlanSet([
    makePlan({
      variant: { name: "data-quality-lens", guidance: "" },
      content: "A".repeat(500),
    }),
    makePlan({
      variant: { name: "measurement-lens", guidance: "" },
      content: "B".repeat(500),
    }),
    makePlan({
      variant: { name: "adversarial-lens", guidance: "" },
      content: "C".repeat(500),
    }),
  ]);
  const config = makeDefaultMergeConfig();
  const mdPath = "/run/idea-catalog.md";
  const jsonPath = "/run/idea-catalog.json";

  it("instructs the model NOT to merge or pick a winner", () => {
    const p = buildPreservePrompt(plans, config, mdPath, jsonPath);
    expect(p).toMatch(/PRESERVE, do not merge/i);
    expect(p).toMatch(/do NOT pick a\s+single winner/i);
    expect(p).toMatch(/Contradiction between ideas is expected/i);
  });

  it("embeds every lens by name", () => {
    const p = buildPreservePrompt(plans, config, mdPath, jsonPath);
    expect(p).toContain("data-quality-lens");
    expect(p).toContain("measurement-lens");
    expect(p).toContain("adversarial-lens");
  });

  it("requires both output paths and the per-idea fields", () => {
    const p = buildPreservePrompt(plans, config, mdPath, jsonPath);
    expect(p).toContain(jsonPath);
    expect(p).toContain(mdPath);
    for (const field of [
      "sourceLenses",
      "bet",
      "validation",
      "risks",
      "relatedIdeaIds",
    ]) {
      expect(p).toContain(field);
    }
  });

  it("uses the configured output title and role", () => {
    const custom = makeDefaultMergeConfig({
      outputTitle: "Candidate Directions",
      role: "a research strategist",
    });
    const p = buildPreservePrompt(plans, custom, mdPath, jsonPath);
    expect(p).toContain("# Candidate Directions");
    expect(p).toContain("a research strategist");
  });

  it("rewrites the default merge title to a catalog title (no merge priming)", () => {
    // makeDefaultMergeConfig() leaves outputTitle = "Merged Plan"
    const p = buildPreservePrompt(plans, config, mdPath, jsonPath);
    expect(p).toContain("# Idea Catalog");
    expect(p).not.toContain("# Merged Plan");
  });

  it("requires a unique id contract for relatedIdeaIds integrity", () => {
    const p = buildPreservePrompt(plans, config, mdPath, jsonPath);
    expect(p).toMatch(/unique sequential integer/i);
    expect(p).toMatch(/every value must be the id of another idea/i);
  });

  it("includes the eval summary but overrides its pick-a-plan directive", () => {
    const p = buildPreservePrompt(
      plans,
      config,
      mdPath,
      jsonPath,
      makeBinaryEvalResult(),
    );
    expect(p).toMatch(/Pre-merge evaluation summary/i);
    // The override neutralizes formatEvalSummary's "which plan to draw from"
    expect(p).toMatch(/BACKGROUND ONLY/i);
    expect(p).toMatch(/Do NOT use it to pick a plan/i);
  });

  it("omits the eval summary when no EvalResult is provided", () => {
    const p = buildPreservePrompt(plans, config, mdPath, jsonPath);
    expect(p).not.toMatch(/Pre-merge evaluation summary/i);
  });
});
