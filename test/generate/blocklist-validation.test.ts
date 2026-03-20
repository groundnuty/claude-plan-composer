import { describe, it, expect } from "vitest";
import { validateBlocklist } from "../../src/generate/blocklist.js";
import type { PlanSet, Plan, Variant } from "../../src/types/plan.js";

function makePlan(name: string, content: string): Plan {
  const variant: Variant = { name, guidance: "" };
  return {
    variant,
    content,
    metadata: {
      model: "sonnet",
      turns: 1,
      durationMs: 100,
      durationApiMs: 80,
      tokenUsage: {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUsd: 0.001,
      },
      costUsd: 0.001,
      stopReason: "end_turn",
      sessionId: "test-session",
    },
  };
}

function makePlanSet(plans: Plan[]): PlanSet {
  return {
    plans,
    timestamp: new Date().toISOString(),
    runDir: "/tmp/test-run",
  };
}

describe("validateBlocklist", () => {
  it("returns empty for clean plans", () => {
    const planSet = makePlanSet([
      makePlan("security", "This plan focuses on firewalls and auth."),
    ]);
    const blocklist = [{ pattern: "Kica et al.", reason: "bias" }];
    const result = validateBlocklist(planSet, blocklist);
    expect(result).toEqual([]);
  });

  it("returns empty for empty blocklist", () => {
    const planSet = makePlanSet([
      makePlan("security", "Mentions Kica et al. explicitly."),
    ]);
    const result = validateBlocklist(planSet, []);
    expect(result).toEqual([]);
  });

  it("detects pattern in plan content", () => {
    const planSet = makePlanSet([
      makePlan("security", "Based on Kica et al. framework for deployment."),
    ]);
    const blocklist = [{ pattern: "Kica et al.", reason: "Would bias planning" }];
    const result = validateBlocklist(planSet, blocklist);
    expect(result).toHaveLength(1);
    expect(result[0]!.plan).toBe("security");
    expect(result[0]!.pattern).toBe("Kica et al.");
    expect(result[0]!.count).toBe(1);
    expect(result[0]!.reason).toBe("Would bias planning");
  });

  it("counts multiple occurrences", () => {
    const planSet = makePlanSet([
      makePlan(
        "security",
        "Kica et al. proposed X. Later, Kica et al. extended it. See Kica et al. for details.",
      ),
    ]);
    const blocklist = [{ pattern: "Kica et al.", reason: "bias" }];
    const result = validateBlocklist(planSet, blocklist);
    expect(result).toHaveLength(1);
    expect(result[0]!.count).toBe(3);
  });

  it("checks all plans against all patterns", () => {
    const planSet = makePlanSet([
      makePlan("security", "Uses old-guide.md as reference."),
      makePlan("performance", "References Kica et al. approach."),
    ]);
    const blocklist = [
      { pattern: "Kica et al.", reason: "bias" },
      { pattern: "old-guide.md", reason: "outdated" },
    ];
    const result = validateBlocklist(planSet, blocklist);
    expect(result).toHaveLength(2);
    const plans = result.map((v) => v.plan);
    const patterns = result.map((v) => v.pattern);
    expect(plans).toContain("security");
    expect(plans).toContain("performance");
    expect(patterns).toContain("Kica et al.");
    expect(patterns).toContain("old-guide.md");
  });

  it("is case-insensitive", () => {
    const planSet = makePlanSet([
      makePlan("security", "Uses KICA ET AL. framework and kica et al. method."),
    ]);
    const blocklist = [{ pattern: "Kica et al.", reason: "bias" }];
    const result = validateBlocklist(planSet, blocklist);
    expect(result).toHaveLength(1);
    expect(result[0]!.count).toBe(2);
  });

  it("handles regex special characters in pattern", () => {
    const planSet = makePlanSet([
      makePlan("security", "See file (draft).txt for details."),
    ]);
    const blocklist = [{ pattern: "\\(draft\\)\\.txt", reason: "draft file" }];
    const result = validateBlocklist(planSet, blocklist);
    expect(result).toHaveLength(1);
    expect(result[0]!.count).toBe(1);
  });

  it("returns empty when no plans match any pattern", () => {
    const planSet = makePlanSet([
      makePlan("security", "A completely clean plan about firewalls."),
      makePlan("performance", "Another clean plan about caching."),
    ]);
    const blocklist = [
      { pattern: "Kica et al.", reason: "bias" },
      { pattern: "old-guide.md", reason: "outdated" },
    ];
    const result = validateBlocklist(planSet, blocklist);
    expect(result).toEqual([]);
  });
});
