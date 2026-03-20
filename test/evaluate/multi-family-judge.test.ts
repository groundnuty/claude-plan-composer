import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  sumScores,
  computeAgreement,
  buildSummary,
} from "../../src/evaluate/multi-family-judge.js";
import type {
  FamilyJudgeResult,
  MultiFamilyResult,
} from "../../src/evaluate/multi-family-judge.js";

// ── Mock all external dependencies ──────────────────────────────────────

const mockGeminiJudge = vi.fn();
const mockGptJudge = vi.fn();
const mockLoadEnvFile = vi.fn();
const mockFillJudgePrompt = vi.fn(
  (template: string, a: string, b: string) =>
    template.replace("{PLAN_A}", a).replace("{PLAN_B}", b),
);
const mockExtractJsonFromResponse = vi.fn();

vi.mock("../../src/evaluate/gemini-judge.js", () => ({
  geminiJudge: (...args: unknown[]) => mockGeminiJudge(...args),
  loadEnvFile: (...args: unknown[]) => mockLoadEnvFile(...args),
  fillJudgePrompt: (...args: unknown[]) => mockFillJudgePrompt(...args),
  extractJsonFromResponse: (...args: unknown[]) =>
    mockExtractJsonFromResponse(...args),
}));

vi.mock("../../src/evaluate/gpt-judge.js", () => ({
  gptJudge: (...args: unknown[]) => mockGptJudge(...args),
}));

// Mock the Agent SDK query — yields one assistant message then ends
const mockQueryResults: unknown[] = [];
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => ({
    async *[Symbol.asyncIterator]() {
      for (const msg of mockQueryResults) {
        yield msg;
      }
    },
  }),
}));

// ── Helper factories ────────────────────────────────────────────────────

function makeJudgeResponse(pref: "A" | "B" | "tie") {
  return {
    planA: {
      completeness: 4,
      actionability: 4,
      consistency: 4,
      coverageBreadth: 4,
      technicalDepth: 4,
    },
    planB: {
      completeness: 5,
      actionability: 5,
      consistency: 5,
      coverageBreadth: 5,
      technicalDepth: 5,
    },
    overallPreference: pref,
    reasoning: "test reasoning",
  };
}

function makeAssistantMessage(jsonResponse: unknown): unknown {
  return {
    type: "assistant",
    message: {
      content: [{ type: "text", text: JSON.stringify(jsonResponse) }],
    },
  };
}

function makeFamilyResult(
  model: string,
  pref: "A" | "B" | "tie",
): FamilyJudgeResult {
  return {
    model,
    planAScore: 20,
    planBScore: 25,
    preference: pref,
    delta: 5,
  };
}

// ── Tests: sumScores ────────────────────────────────────────────────────

describe("sumScores", () => {
  it("sums all values in a record", () => {
    expect(sumScores({ a: 1, b: 2, c: 3 })).toBe(6);
  });

  it("returns 0 for empty record", () => {
    expect(sumScores({})).toBe(0);
  });

  it("handles single value", () => {
    expect(sumScores({ x: 42 })).toBe(42);
  });
});

// ── Tests: computeAgreement ──────────────────────────────────────────────

describe("computeAgreement", () => {
  it("returns unanimous when all preferences match", () => {
    expect(computeAgreement(["A", "A", "A"])).toBe("unanimous");
  });

  it("returns unanimous for a single preference", () => {
    expect(computeAgreement(["B"])).toBe("unanimous");
  });

  it("returns unanimous for two matching preferences", () => {
    expect(computeAgreement(["A", "A"])).toBe("unanimous");
  });

  it("returns majority when 2 of 3 agree", () => {
    expect(computeAgreement(["A", "A", "B"])).toBe("majority");
  });

  it("returns majority when 2 of 3 agree (different value)", () => {
    expect(computeAgreement(["B", "A", "B"])).toBe("majority");
  });

  it("returns split when all 3 differ", () => {
    expect(computeAgreement(["A", "B", "tie"])).toBe("split");
  });

  it("returns unanimous for empty array", () => {
    expect(computeAgreement([])).toBe("unanimous");
  });
});

// ── Tests: buildSummary ──────────────────────────────────────────────────

describe("buildSummary", () => {
  it("includes all three families when present", () => {
    const families: MultiFamilyResult["families"] = {
      claude: makeFamilyResult("claude-sonnet-4-20250514", "A"),
      gemini: makeFamilyResult("gemini-2.5-pro", "A"),
      gpt: makeFamilyResult("gpt-4o", "B"),
    };

    const result = buildSummary(families, "majority");

    expect(result).toBe("majority (Claude: A, Gemini: A, GPT: B)");
  });

  it("includes only Claude when others are absent", () => {
    const families: MultiFamilyResult["families"] = {
      claude: makeFamilyResult("claude-sonnet-4-20250514", "B"),
    };

    const result = buildSummary(families, "unanimous");

    expect(result).toBe("unanimous (Claude: B)");
  });

  it("includes Claude and Gemini when GPT is absent", () => {
    const families: MultiFamilyResult["families"] = {
      claude: makeFamilyResult("claude-sonnet-4-20250514", "tie"),
      gemini: makeFamilyResult("gemini-2.5-pro", "tie"),
    };

    const result = buildSummary(families, "unanimous");

    expect(result).toBe("unanimous (Claude: tie, Gemini: tie)");
  });
});

// ── Tests: runMultiFamilyJudge ───────────────────────────────────────────

describe("runMultiFamilyJudge", () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    mockGeminiJudge.mockReset();
    mockGptJudge.mockReset();
    mockLoadEnvFile.mockReset();
    mockFillJudgePrompt.mockClear();
    mockExtractJsonFromResponse.mockReset();
    mockQueryResults.length = 0;

    // Save environment
    savedEnv.GEMINI_API_KEY = process.env.GEMINI_API_KEY;
    savedEnv.GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;
    savedEnv.OPENAI_API_KEY = process.env.OPENAI_API_KEY;
  });

  afterEach(() => {
    // Restore environment
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it("runs all three families when keys are present", async () => {
    const { runMultiFamilyJudge } = await import(
      "../../src/evaluate/multi-family-judge.js"
    );

    process.env.GEMINI_API_KEY = "test-gemini-key";
    process.env.OPENAI_API_KEY = "test-openai-key";

    // Claude: mock Agent SDK response
    const claudeResponse = makeJudgeResponse("A");
    mockQueryResults.push(makeAssistantMessage(claudeResponse));
    mockExtractJsonFromResponse.mockReturnValue(claudeResponse);

    // Gemini: mock judge
    const geminiResponse = makeJudgeResponse("A");
    mockGeminiJudge.mockResolvedValue(geminiResponse);

    // GPT: mock judge
    const gptResponse = makeJudgeResponse("B");
    mockGptJudge.mockResolvedValue(gptResponse);

    const result = await runMultiFamilyJudge(
      "Plan A text",
      "Plan B text",
      "Compare {PLAN_A} vs {PLAN_B}",
      "test-comparison",
    );

    expect(result.comparison).toBe("test-comparison");
    expect(result.families.claude.preference).toBe("A");
    expect(result.families.gemini?.preference).toBe("A");
    expect(result.families.gpt?.preference).toBe("B");
    expect(result.agreement).toBe("majority");
    expect(result.summary).toContain("majority");
  });

  it("skips Gemini and GPT when keys are missing", async () => {
    const { runMultiFamilyJudge } = await import(
      "../../src/evaluate/multi-family-judge.js"
    );

    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.OPENAI_API_KEY;

    // Claude: mock Agent SDK response
    const claudeResponse = makeJudgeResponse("B");
    mockQueryResults.push(makeAssistantMessage(claudeResponse));
    mockExtractJsonFromResponse.mockReturnValue(claudeResponse);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await runMultiFamilyJudge(
      "Plan A text",
      "Plan B text",
      "Compare {PLAN_A} vs {PLAN_B}",
      "test-no-keys",
    );

    expect(result.families.claude.preference).toBe("B");
    expect(result.families.gemini).toBeUndefined();
    expect(result.families.gpt).toBeUndefined();
    expect(result.agreement).toBe("unanimous");

    // Should warn about missing keys
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("GEMINI_API_KEY"),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("OPENAI_API_KEY"),
    );

    warnSpy.mockRestore();
  });

  it("handles Gemini failure gracefully when key is set", async () => {
    const { runMultiFamilyJudge } = await import(
      "../../src/evaluate/multi-family-judge.js"
    );

    process.env.GEMINI_API_KEY = "test-gemini-key";
    delete process.env.OPENAI_API_KEY;

    // Claude: mock Agent SDK response
    const claudeResponse = makeJudgeResponse("A");
    mockQueryResults.push(makeAssistantMessage(claudeResponse));
    mockExtractJsonFromResponse.mockReturnValue(claudeResponse);

    // Gemini: fails
    mockGeminiJudge.mockRejectedValue(new Error("API rate limit"));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await runMultiFamilyJudge(
      "Plan A text",
      "Plan B text",
      "Compare {PLAN_A} vs {PLAN_B}",
      "test-gemini-fail",
    );

    expect(result.families.claude.preference).toBe("A");
    expect(result.families.gemini).toBeUndefined();
    expect(result.families.gpt).toBeUndefined();
    expect(result.agreement).toBe("unanimous");

    // Should warn about Gemini failure
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Gemini judge failed"),
    );

    warnSpy.mockRestore();
  });

  it("throws when Claude judge fails", async () => {
    const { runMultiFamilyJudge } = await import(
      "../../src/evaluate/multi-family-judge.js"
    );

    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.OPENAI_API_KEY;

    // Claude: empty response (no messages yielded)
    // mockQueryResults stays empty

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      runMultiFamilyJudge(
        "Plan A text",
        "Plan B text",
        "Compare {PLAN_A} vs {PLAN_B}",
        "test-claude-fail",
      ),
    ).rejects.toThrow("Claude judge failed");

    warnSpy.mockRestore();
  });

  it("computes correct scores from dimension values", async () => {
    const { runMultiFamilyJudge } = await import(
      "../../src/evaluate/multi-family-judge.js"
    );

    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.OPENAI_API_KEY;

    // Claude: custom scores
    const claudeResponse = {
      planA: {
        completeness: 3,
        actionability: 4,
        consistency: 3,
        coverageBreadth: 4,
        technicalDepth: 3,
      },
      planB: {
        completeness: 5,
        actionability: 5,
        consistency: 4,
        coverageBreadth: 5,
        technicalDepth: 4,
      },
      overallPreference: "B" as const,
      reasoning: "Plan B is more detailed",
    };
    mockQueryResults.push(makeAssistantMessage(claudeResponse));
    mockExtractJsonFromResponse.mockReturnValue(claudeResponse);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await runMultiFamilyJudge(
      "Plan A text",
      "Plan B text",
      "Compare {PLAN_A} vs {PLAN_B}",
      "test-scores",
    );

    // planA: 3+4+3+4+3 = 17, planB: 5+5+4+5+4 = 23
    expect(result.families.claude.planAScore).toBe(17);
    expect(result.families.claude.planBScore).toBe(23);
    expect(result.families.claude.delta).toBe(6);

    warnSpy.mockRestore();
  });

  it("uses Promise.allSettled for parallel execution", async () => {
    const { runMultiFamilyJudge } = await import(
      "../../src/evaluate/multi-family-judge.js"
    );

    process.env.GEMINI_API_KEY = "test-gemini-key";
    process.env.OPENAI_API_KEY = "test-openai-key";

    const claudeResponse = makeJudgeResponse("tie");
    mockQueryResults.push(makeAssistantMessage(claudeResponse));
    mockExtractJsonFromResponse.mockReturnValue(claudeResponse);

    const geminiResponse = makeJudgeResponse("tie");
    mockGeminiJudge.mockResolvedValue(geminiResponse);

    const gptResponse = makeJudgeResponse("tie");
    mockGptJudge.mockResolvedValue(gptResponse);

    const result = await runMultiFamilyJudge(
      "Plan A",
      "Plan B",
      "Compare {PLAN_A} vs {PLAN_B}",
      "test-parallel",
    );

    // All three should be present and agree
    expect(result.families.claude).toBeDefined();
    expect(result.families.gemini).toBeDefined();
    expect(result.families.gpt).toBeDefined();
    expect(result.agreement).toBe("unanimous");

    // Verify both external judges were called
    expect(mockGeminiJudge).toHaveBeenCalledOnce();
    expect(mockGptJudge).toHaveBeenCalledOnce();
  });
});
