import { describe, it, expect } from "vitest";
import { IdeaCatalogSchema } from "../../src/types/idea-catalog.js";

const validIdea = {
  id: 1,
  title: "Reframe as data quality",
  idea: "Audit the dataset before touching the method.",
  sourceLenses: ["data-quality-lens"],
  bet: "The blocker is data noise.",
  validation: "Re-run on a cleaned 100-sample subset.",
  risks: ["cleaning may not scale"],
  relatedIdeaIds: [],
};

describe("IdeaCatalogSchema null tolerance (LLM empty-array representation)", () => {
  it("accepts convergentThemes: null and normalizes to []", () => {
    const r = IdeaCatalogSchema.safeParse({
      ideas: [validIdea],
      convergentThemes: null,
      summary: "ok",
    });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.convergentThemes).toEqual([]);
  });

  it("accepts convergentThemes omitted and normalizes to []", () => {
    const r = IdeaCatalogSchema.safeParse({ ideas: [validIdea], summary: "ok" });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.convergentThemes).toEqual([]);
  });

  it("accepts risks: null and relatedIdeaIds: null on an idea", () => {
    const r = IdeaCatalogSchema.safeParse({
      ideas: [{ ...validIdea, risks: null, relatedIdeaIds: null }],
      summary: "ok",
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.ideas[0]!.risks).toEqual([]);
      expect(r.data.ideas[0]!.relatedIdeaIds).toEqual([]);
    }
  });
});

describe("IdeaCatalogSchema integrity constraints", () => {
  it("rejects a non-positive / non-integer id", () => {
    expect(
      IdeaCatalogSchema.safeParse({
        ideas: [{ ...validIdea, id: 0 }],
        summary: "ok",
      }).success,
    ).toBe(false);
    expect(
      IdeaCatalogSchema.safeParse({
        ideas: [{ ...validIdea, id: 1.5 }],
        summary: "ok",
      }).success,
    ).toBe(false);
  });

  it("rejects empty required strings", () => {
    expect(
      IdeaCatalogSchema.safeParse({
        ideas: [{ ...validIdea, title: "" }],
        summary: "ok",
      }).success,
    ).toBe(false);
  });

  it("requires at least one source lens", () => {
    expect(
      IdeaCatalogSchema.safeParse({
        ideas: [{ ...validIdea, sourceLenses: [] }],
        summary: "ok",
      }).success,
    ).toBe(false);
  });
});
