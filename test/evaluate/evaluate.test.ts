import { describe, it, expect } from "vitest";
import { buildEvalPrompt } from "../../src/evaluate/prompt-builder.js";
import {
  parseEvalResponse,
  buildEvalResult,
} from "../../src/evaluate/scorer.js";
import { DEFAULT_EVAL_MODEL } from "../../src/evaluate/index.js";
import type { EvalResult } from "../../src/types/evaluation.js";
import { makePlan, makeDefaultMergeConfig } from "../helpers/factories.js";

// ---------------------------------------------------------------------------
// DEFAULT_EVAL_MODEL — defaults sanity. The "is a non-empty string"
// tautology and the EvaluateOptions interface-shape tests (which only
// checked that TS compiles) are removed as not load-bearing.
// ---------------------------------------------------------------------------

describe("DEFAULT_EVAL_MODEL", () => {
  it("defaults to a haiku model (cost-efficient eval phase)", () => {
    expect(DEFAULT_EVAL_MODEL).toMatch(/haiku/i);
  });
});

// ---------------------------------------------------------------------------
// Integration: buildEvalPrompt → parseEvalResponse → buildEvalResult
// ---------------------------------------------------------------------------

describe("evaluate pipeline integration — binary scoring", () => {
  const planA = makePlan({
    variant: { name: "alpha", guidance: "" },
    content: "Alpha plan content here",
  });
  const planB = makePlan({
    variant: { name: "beta", guidance: "" },
    content: "Beta plan content here",
  });
  const config = makeDefaultMergeConfig({
    evalScoring: "binary",
    evalConsensus: "majority",
  });

  const mockResponseJson = {
    planScores: [
      {
        variantName: "alpha",
        dimensions: [
          { dimension: "Approach", pass: true, critique: "Good approach" },
          {
            dimension: "Technical depth",
            pass: false,
            critique: "Too shallow",
          },
        ],
      },
      {
        variantName: "beta",
        dimensions: [
          { dimension: "Approach", pass: true, critique: "Solid strategy" },
          {
            dimension: "Technical depth",
            pass: true,
            critique: "Well detailed",
          },
        ],
      },
    ],
    gaps: [
      { dimension: "Risk", description: "Neither plan covers failure modes" },
    ],
    convergence: 0.7,
    summary: "Plans are broadly aligned with differences in technical depth.",
  };

  it("buildEvalPrompt produces a non-empty prompt containing plan content", () => {
    const prompt = buildEvalPrompt([planA, planB], config);
    expect(prompt.length).toBeGreaterThan(100);
    expect(prompt).toContain("Alpha plan content here");
    expect(prompt).toContain("Beta plan content here");
  });

  it("parseEvalResponse + buildEvalResult returns correct EvalResult shape", () => {
    const parsed = parseEvalResponse(JSON.stringify(mockResponseJson));
    const result: EvalResult = buildEvalResult(parsed, config.evalConsensus);

    expect(result.planScores).toHaveLength(2);
    expect(result.gaps).toHaveLength(1);
    expect(result.convergence).toBe(0.7);
    expect(result.summary).toContain("broadly aligned");
    // scores: aggregated per-dimension
    expect(result.scores).toHaveLength(2);
  });

  it("majority consensus passes Approach (2 of 2 pass)", () => {
    const parsed = parseEvalResponse(JSON.stringify(mockResponseJson));
    const result = buildEvalResult(parsed, "majority");
    const approach = result.scores.find((s) => s.dimension === "Approach");
    expect(approach?.pass).toBe(true);
  });

  it("majority consensus fails Technical depth (1 of 2 pass = 50%, not >50%)", () => {
    const parsed = parseEvalResponse(JSON.stringify(mockResponseJson));
    const result = buildEvalResult(parsed, "majority");
    const depth = result.scores.find((s) => s.dimension === "Technical depth");
    // 1 out of 2 = 50%, not strictly > 50% → fail
    expect(depth?.pass).toBe(false);
  });

  it("min consensus fails Technical depth (alpha fails)", () => {
    const parsed = parseEvalResponse(JSON.stringify(mockResponseJson));
    const result = buildEvalResult(parsed, "min");
    const depth = result.scores.find((s) => s.dimension === "Technical depth");
    expect(depth?.pass).toBe(false);
  });
});

describe("evaluate pipeline integration — likert scoring", () => {
  const planA = makePlan({
    variant: { name: "v1", guidance: "" },
    content: "Version 1 plan",
  });
  const planB = makePlan({
    variant: { name: "v2", guidance: "" },
    content: "Version 2 plan",
  });
  const planC = makePlan({
    variant: { name: "v3", guidance: "" },
    content: "Version 3 plan",
  });
  const config = makeDefaultMergeConfig({
    evalScoring: "likert",
    evalConsensus: "median",
  });

  const mockLikertJson = {
    planScores: [
      {
        variantName: "v1",
        dimensions: [{ dimension: "Approach", score: 2, critique: "Weak" }],
      },
      {
        variantName: "v2",
        dimensions: [{ dimension: "Approach", score: 4, critique: "Good" }],
      },
      {
        variantName: "v3",
        dimensions: [{ dimension: "Approach", score: 3, critique: "Adequate" }],
      },
    ],
    gaps: [],
    convergence: 0.3,
    summary: "Wide variation across plans.",
  };

  it("median consensus produces correct score for [2, 4, 3] sorted = [2, 3, 4] → 3", () => {
    const parsed = parseEvalResponse(JSON.stringify(mockLikertJson));
    const result = buildEvalResult(parsed, "median");
    const approach = result.scores.find((s) => s.dimension === "Approach");
    expect(approach?.score).toBe(3);
  });

  it("buildEvalPrompt in likert mode requests 1-5 scale", () => {
    const prompt = buildEvalPrompt([planA, planB, planC], config);
    expect(prompt).toMatch(/1.*5|likert|score/i);
  });
});

describe("evaluate pipeline integration — consensus variants", () => {
  const mockJson = {
    planScores: [
      {
        variantName: "a",
        dimensions: [{ dimension: "D", score: 1, critique: "low" }],
      },
      {
        variantName: "b",
        dimensions: [{ dimension: "D", score: 5, critique: "high" }],
      },
    ],
    gaps: [],
    convergence: 0.0,
    summary: "Maximally divergent.",
  };

  it("min consensus picks the lowest likert score", () => {
    const parsed = parseEvalResponse(JSON.stringify(mockJson));
    const result = buildEvalResult(parsed, "min");
    const d = result.scores.find((s) => s.dimension === "D");
    expect(d?.score).toBe(1);
  });

  it("majority consensus uses mean rounded for [1, 5] → 3", () => {
    const parsed = parseEvalResponse(JSON.stringify(mockJson));
    const result = buildEvalResult(parsed, "majority");
    const d = result.scores.find((s) => s.dimension === "D");
    expect(d?.score).toBe(3);
  });
});
