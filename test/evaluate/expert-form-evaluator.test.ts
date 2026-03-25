import { describe, it, expect, vi } from "vitest";
import {
  computeScores,
  parseChecklistVerdict,
  buildChecklistJudgePrompt,
  buildPreferenceJudgePrompt,
  buildCritiqueJudgePrompt,
} from "../../src/evaluate/expert-form-evaluator.js";
import type {
  ChecklistVerdict,
  ExpertFormOutput,
  ExpertPlanScore,
} from "../../src/evaluate/expert-form-evaluator.js";

// ── Mock external dependencies (prevent real API calls) ──────────────────

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => ({
    async *[Symbol.asyncIterator]() {
      // No messages — tests use pure functions only
    },
  }),
}));

// ── computeScores ────────────────────────────────────────────────────────

describe("computeScores", () => {
  const verdicts: readonly ChecklistVerdict[] = [
    {
      item: "Error handling",
      verdicts: { planA: "Discovered", planB: "Missed" },
      reasoning: "test",
    },
    {
      item: "Logging",
      verdicts: { planA: "Partial", planB: "Discovered" },
      reasoning: "test",
    },
    {
      item: "Security",
      verdicts: { planA: "Missed", planB: "Partial" },
      reasoning: "test",
    },
  ];

  it("correctly counts D/P/M per plan", () => {
    const scores = computeScores(verdicts, ["planA", "planB"]);

    const planA = scores["planA"] as ExpertPlanScore;
    expect(planA.discovered).toBe(1);
    expect(planA.partial).toBe(1);
    expect(planA.missed).toBe(1);

    const planB = scores["planB"] as ExpertPlanScore;
    expect(planB.discovered).toBe(1);
    expect(planB.partial).toBe(1);
    expect(planB.missed).toBe(1);
  });

  it("computes correct percentages (D + 0.5*P) / total * 100", () => {
    const scores = computeScores(verdicts, ["planA", "planB"]);

    const planA = scores["planA"] as ExpertPlanScore;
    // (1 + 0.5*1) / 3 * 100 = 50%
    expect(planA.percentage).toBeCloseTo(50);
    expect(planA.total).toBe(3);

    const planB = scores["planB"] as ExpertPlanScore;
    // (1 + 0.5*1) / 3 * 100 = 50%
    expect(planB.percentage).toBeCloseTo(50);
  });

  it("computes 100% when all discovered", () => {
    const allDiscovered: readonly ChecklistVerdict[] = [
      {
        item: "A",
        verdicts: { planX: "Discovered" },
        reasoning: "test",
      },
      {
        item: "B",
        verdicts: { planX: "Discovered" },
        reasoning: "test",
      },
    ];

    const scores = computeScores(allDiscovered, ["planX"]);
    const planX = scores["planX"] as ExpertPlanScore;
    expect(planX.percentage).toBe(100);
    expect(planX.discovered).toBe(2);
    expect(planX.missed).toBe(0);
  });

  it("computes 0% when all missed", () => {
    const allMissed: readonly ChecklistVerdict[] = [
      {
        item: "A",
        verdicts: { planX: "Missed" },
        reasoning: "test",
      },
    ];

    const scores = computeScores(allMissed, ["planX"]);
    const planX = scores["planX"] as ExpertPlanScore;
    expect(planX.percentage).toBe(0);
  });

  it("handles empty verdicts", () => {
    const scores = computeScores([], ["planA"]);
    const planA = scores["planA"] as ExpertPlanScore;
    expect(planA.discovered).toBe(0);
    expect(planA.total).toBe(0);
    expect(planA.percentage).toBe(0);
  });
});

// ── parseChecklistVerdict ────────────────────────────────────────────────

describe("parseChecklistVerdict", () => {
  it("extracts D/P/M from clean JSON response", () => {
    const response = '{"verdict": "Discovered", "reasoning": "The plan states X"}';
    const result = parseChecklistVerdict(response);
    expect(result.verdict).toBe("Discovered");
    expect(result.reasoning).toBe("The plan states X");
  });

  it("handles lowercase verdict", () => {
    const response = '{"verdict": "partial", "reasoning": "Vague mention"}';
    const result = parseChecklistVerdict(response);
    expect(result.verdict).toBe("Partial");
  });

  it("handles uppercase verdict", () => {
    const response = '{"verdict": "MISSED", "reasoning": "Not found"}';
    const result = parseChecklistVerdict(response);
    expect(result.verdict).toBe("Missed");
  });

  it("handles markdown code fences", () => {
    const response = '```json\n{"verdict": "Discovered", "reasoning": "Found it"}\n```';
    const result = parseChecklistVerdict(response);
    expect(result.verdict).toBe("Discovered");
    expect(result.reasoning).toBe("Found it");
  });

  it("handles extra text around JSON", () => {
    const response =
      'Here is my analysis:\n{"verdict": "Partial", "reasoning": "Some mention"}\nEnd of analysis.';
    const result = parseChecklistVerdict(response);
    expect(result.verdict).toBe("Partial");
  });

  it("falls back to regex when JSON is malformed", () => {
    const response = "After analysis, the verdict is Discovered because the plan clearly states...";
    const result = parseChecklistVerdict(response);
    expect(result.verdict).toBe("Discovered");
  });

  it("defaults to Missed when no verdict found", () => {
    const response = "I cannot determine the answer.";
    const result = parseChecklistVerdict(response);
    expect(result.verdict).toBe("Missed");
  });
});

// ── buildChecklistJudgePrompt ────────────────────────────────────────────

describe("buildChecklistJudgePrompt", () => {
  it("includes item text and plan text", () => {
    const prompt = buildChecklistJudgePrompt(
      "Error handling strategy",
      "The plan uses try/catch blocks...",
      "Plan A",
    );

    expect(prompt).toContain("Error handling strategy");
    expect(prompt).toContain("The plan uses try/catch blocks...");
    expect(prompt).toContain("Plan A");
  });

  it("includes D/P/M definitions", () => {
    const prompt = buildChecklistJudgePrompt("item", "plan text", "label");
    expect(prompt).toContain("Discovered");
    expect(prompt).toContain("Partial");
    expect(prompt).toContain("Missed");
  });
});

// ── buildPreferenceJudgePrompt ───────────────────────────────────────────

describe("buildPreferenceJudgePrompt", () => {
  it("includes question and all plan texts", () => {
    const prompt = buildPreferenceJudgePrompt("Which plan is better?", [
      { label: "Plan A", text: "Plan A content" },
      { label: "Plan B", text: "Plan B content" },
    ]);

    expect(prompt).toContain("Which plan is better?");
    expect(prompt).toContain("Plan A content");
    expect(prompt).toContain("Plan B content");
  });
});

// ── buildCritiqueJudgePrompt ─────────────────────────────────────────────

describe("buildCritiqueJudgePrompt", () => {
  it("includes critique prompt, plan text, and label", () => {
    const prompt = buildCritiqueJudgePrompt(
      "Evaluate completeness",
      "Plan content here",
      "Plan X",
    );

    expect(prompt).toContain("Evaluate completeness");
    expect(prompt).toContain("Plan content here");
    expect(prompt).toContain("Plan X");
  });
});

// ── Output structure ─────────────────────────────────────────────────────

describe("ExpertFormOutput structure", () => {
  it("matches expected schema shape", () => {
    const output: ExpertFormOutput = {
      evaluator: "claude-haiku-4-5-20251001",
      date: "2026-03-25",
      groundTruth: [
        {
          item: "Error handling",
          verdicts: { planA: "Discovered", planB: "Missed" },
          reasoning: "Plan A has try/catch",
        },
      ],
      targetedQuestions: [
        {
          question: "Which plan is more complete?",
          preference: "planA",
          why: "More comprehensive",
        },
      ],
      perPlanCritique: {
        planA: "Good overall",
        planB: "Needs improvement",
      },
      scores: {
        planA: { discovered: 1, partial: 0, missed: 0, total: 1, percentage: 100 },
        planB: { discovered: 0, partial: 0, missed: 1, total: 1, percentage: 0 },
      },
    };

    expect(output.evaluator).toBe("claude-haiku-4-5-20251001");
    expect(output.groundTruth).toHaveLength(1);
    expect(output.targetedQuestions).toHaveLength(1);
    expect(Object.keys(output.perPlanCritique)).toHaveLength(2);
    expect(Object.keys(output.scores)).toHaveLength(2);
  });
});

// ── Integration: mock checklist ──────────────────────────────────────────

describe("integration: mock checklist with 3 items and 2 plans", () => {
  it("produces correct structure from computeScores", () => {
    const verdicts: readonly ChecklistVerdict[] = [
      {
        item: "Error handling",
        verdicts: { C0: "Missed", C3: "Discovered" },
        reasoning: "C3 has detailed error handling",
      },
      {
        item: "Logging strategy",
        verdicts: { C0: "Partial", C3: "Discovered" },
        reasoning: "C3 specifies log levels",
      },
      {
        item: "Security review",
        verdicts: { C0: "Missed", C3: "Partial" },
        reasoning: "C3 mentions security but incomplete",
      },
    ];

    const scores = computeScores(verdicts, ["C0", "C3"]);

    // C0: 0D, 1P, 2M -> (0 + 0.5) / 3 * 100 = 16.67%
    const c0 = scores["C0"] as ExpertPlanScore;
    expect(c0.discovered).toBe(0);
    expect(c0.partial).toBe(1);
    expect(c0.missed).toBe(2);
    expect(c0.total).toBe(3);
    expect(c0.percentage).toBeCloseTo(16.67, 1);

    // C3: 2D, 1P, 0M -> (2 + 0.5) / 3 * 100 = 83.33%
    const c3 = scores["C3"] as ExpertPlanScore;
    expect(c3.discovered).toBe(2);
    expect(c3.partial).toBe(1);
    expect(c3.missed).toBe(0);
    expect(c3.total).toBe(3);
    expect(c3.percentage).toBeCloseTo(83.33, 1);
  });
});
