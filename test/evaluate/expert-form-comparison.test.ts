import { describe, it, expect } from "vitest";
import {
  computeCohensKappa,
  compareWithHuman,
} from "../../src/evaluate/expert-form-comparison.js";
import type { HumanVsLLMComparison } from "../../src/evaluate/expert-form-comparison.js";
import type { ExpertFormOutput } from "../../src/evaluate/expert-form-evaluator.js";

// ── computeCohensKappa ───────────────────────────────────────────────────

describe("computeCohensKappa", () => {
  it("returns 1.0 for perfect agreement", () => {
    const human = ["Discovered", "Partial", "Missed", "Discovered", "Missed"];
    const llm = ["Discovered", "Partial", "Missed", "Discovered", "Missed"];

    const kappa = computeCohensKappa(human, llm);
    expect(kappa).toBeCloseTo(1.0);
  });

  it("returns approximately 0.0 for random agreement", () => {
    // Construct a case where observed agreement equals expected agreement
    // Rater 1: D, D, D, P, P, P, M, M, M (3 of each)
    // Rater 2: D, P, M, D, P, M, D, P, M (3 of each)
    // Observed agreement: positions 0(D=D), 4(P=P), 8(M=M) = 3/9 = 0.333
    // Expected: p(D)*p(D) + p(P)*p(P) + p(M)*p(M) = (3/9)^2 * 3 = 0.333
    // kappa = (0.333 - 0.333) / (1 - 0.333) = 0
    const human = [
      "Discovered", "Discovered", "Discovered",
      "Partial", "Partial", "Partial",
      "Missed", "Missed", "Missed",
    ];
    const llm = [
      "Discovered", "Partial", "Missed",
      "Discovered", "Partial", "Missed",
      "Discovered", "Partial", "Missed",
    ];

    const kappa = computeCohensKappa(human, llm);
    expect(kappa).toBeCloseTo(0.0, 5);
  });

  it("returns negative kappa for systematic disagreement", () => {
    // Human: 2D + 1M, LLM: 2M + 1D — but positioned to maximally disagree
    // Observed: 0 agreements out of 3 => po = 0
    // pe = p_h(D)*p_l(D) + p_h(P)*p_l(P) + p_h(M)*p_l(M)
    //    = (2/3)*(1/3) + 0 + (1/3)*(2/3) = 4/9 ≈ 0.444
    // kappa = (0 - 4/9) / (1 - 4/9) = (-4/9) / (5/9) = -0.8
    const human = ["Discovered", "Discovered", "Missed"];
    const llm = ["Missed", "Missed", "Discovered"];

    const kappa = computeCohensKappa(human, llm);
    expect(kappa).toBeLessThan(0);
    expect(kappa).toBeCloseTo(-0.8);
  });

  it("handles empty input", () => {
    const kappa = computeCohensKappa([], []);
    expect(kappa).toBe(0);
  });

  it("handles mismatched lengths", () => {
    const kappa = computeCohensKappa(["Discovered"], ["Discovered", "Missed"]);
    expect(kappa).toBe(0);
  });
});

// ── compareWithHuman ─────────────────────────────────────────────────────

describe("compareWithHuman", () => {
  const makeOutput = (
    verdicts: Record<string, Record<string, string>>,
    preferences: Array<{ question: string; preference: string }>,
  ): ExpertFormOutput => ({
    evaluator: "test",
    date: "2026-03-25",
    groundTruth: Object.entries(verdicts).map(([item, planVerdicts]) => ({
      item,
      verdicts: planVerdicts as Record<string, "Discovered" | "Partial" | "Missed">,
      reasoning: "test",
    })),
    targetedQuestions: preferences.map((p) => ({
      question: p.question,
      preference: p.preference,
      why: "test reason",
    })),
    perPlanCritique: {},
    scores: {},
  });

  it("computes correct overall agreement percentage", () => {
    const human = makeOutput(
      {
        "Error handling": { planA: "Discovered", planB: "Missed" },
        "Logging": { planA: "Partial", planB: "Discovered" },
      },
      [],
    );

    const llm = makeOutput(
      {
        "Error handling": { planA: "Discovered", planB: "Missed" },
        "Logging": { planA: "Missed", planB: "Discovered" },
      },
      [],
    );

    const result = compareWithHuman(llm, human);

    // 4 pairs total: (Error/planA: agree), (Error/planB: agree), (Logging/planA: disagree), (Logging/planB: agree)
    expect(result.overallAgreement).toBeCloseTo(0.75);
    expect(result.itemAgreement).toHaveLength(4);
  });

  it("computes 100% agreement when all match", () => {
    const output = makeOutput(
      { "Item1": { planA: "Discovered" } },
      [],
    );

    const result = compareWithHuman(output, output);
    expect(result.overallAgreement).toBe(1.0);
  });

  it("identifies preference agreement", () => {
    const human = makeOutput({}, [
      { question: "Which is better?", preference: "planA" },
      { question: "Which is safer?", preference: "planB" },
    ]);

    const llm = makeOutput({}, [
      { question: "Which is better?", preference: "planA" },
      { question: "Which is safer?", preference: "planA" },
    ]);

    const result = compareWithHuman(llm, human);

    expect(result.preferenceAgreement).toHaveLength(2);
    expect(result.preferenceAgreement[0]?.agrees).toBe(true);
    expect(result.preferenceAgreement[1]?.agrees).toBe(false);
  });

  it("handles empty inputs", () => {
    const empty: ExpertFormOutput = {
      evaluator: "test",
      date: "2026-03-25",
      groundTruth: [],
      targetedQuestions: [],
      perPlanCritique: {},
      scores: {},
    };

    const result: HumanVsLLMComparison = compareWithHuman(empty, empty);

    expect(result.itemAgreement).toHaveLength(0);
    expect(result.overallAgreement).toBe(0);
    expect(result.cohensKappa).toBe(0);
    expect(result.preferenceAgreement).toHaveLength(0);
  });

  it("handles mismatched items gracefully (only matches shared items)", () => {
    const human = makeOutput(
      { "Item1": { planA: "Discovered" } },
      [],
    );

    const llm = makeOutput(
      { "Item2": { planA: "Missed" } },
      [],
    );

    const result = compareWithHuman(llm, human);
    expect(result.itemAgreement).toHaveLength(0);
    expect(result.overallAgreement).toBe(0);
  });
});
