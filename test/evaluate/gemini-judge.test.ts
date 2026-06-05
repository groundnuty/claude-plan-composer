import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  fillJudgePrompt,
  extractJsonFromResponse,
} from "../../src/evaluate/gemini-judge.js";

// ── Mock @google/genai at top level ────────────────────────────────────────

const mockGenerateContent = vi.fn();

vi.mock("@google/genai", () => {
  return {
    GoogleGenAI: class MockGoogleGenAI {
      models = { generateContent: mockGenerateContent };
    },
  };
});

describe("fillJudgePrompt", () => {
  it("replaces {PLAN_A} and {PLAN_B} placeholders", () => {
    const template = "Compare:\n{PLAN_A}\nvs\n{PLAN_B}";
    const result = fillJudgePrompt(template, "Plan Alpha", "Plan Beta");
    expect(result).toBe("Compare:\nPlan Alpha\nvs\nPlan Beta");
  });

  it("handles template with no placeholders gracefully", () => {
    const template = "No placeholders here";
    const result = fillJudgePrompt(template, "A", "B");
    expect(result).toBe("No placeholders here");
  });

  it("handles multi-line plan content", () => {
    const template = "<plan_a>{PLAN_A}</plan_a>\n<plan_b>{PLAN_B}</plan_b>";
    const planA = "# Title\n\n## Section 1\nContent here";
    const planB = "# Other\n\n## Part A\nDifferent content";
    const result = fillJudgePrompt(template, planA, planB);
    expect(result).toContain(planA);
    expect(result).toContain(planB);
  });
});

describe("extractJsonFromResponse", () => {
  const validResponse = {
    planA: {
      completeness: 4,
      actionability: 3,
      consistency: 5,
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
    reasoning: "Plan B provides more actionable steps.",
  };

  it("parses raw JSON response", () => {
    const text = JSON.stringify(validResponse);
    const result = extractJsonFromResponse(text);
    expect(result).toEqual(validResponse);
  });

  it("parses JSON wrapped in markdown code fence", () => {
    const text = `Here is my assessment:\n\n\`\`\`json\n${JSON.stringify(validResponse, null, 2)}\n\`\`\``;
    const result = extractJsonFromResponse(text);
    expect(result).toEqual(validResponse);
  });

  it("parses JSON with surrounding prose", () => {
    const text = `After careful analysis:\n\n${JSON.stringify(validResponse)}\n\nThat's my assessment.`;
    const result = extractJsonFromResponse(text);
    expect(result).toEqual(validResponse);
  });

  it("throws on empty text", () => {
    expect(() => extractJsonFromResponse("No JSON here")).toThrow(
      "No JSON object found",
    );
  });

  it("throws on missing required fields", () => {
    const incomplete = JSON.stringify({ planA: {}, foo: "bar" });
    expect(() => extractJsonFromResponse(incomplete)).toThrow(
      "missing required fields",
    );
  });

  it("handles tie preference", () => {
    const tied = { ...validResponse, overallPreference: "tie" as const };
    const result = extractJsonFromResponse(JSON.stringify(tied));
    expect(result.overallPreference).toBe("tie");
  });

  it("handles code fence without json language tag", () => {
    const text = `\`\`\`\n${JSON.stringify(validResponse)}\n\`\`\``;
    const result = extractJsonFromResponse(text);
    expect(result).toEqual(validResponse);
  });
});

describe("geminiJudge", () => {
  beforeEach(() => {
    mockGenerateContent.mockReset();
  });

  it("throws when no API key is available", async () => {
    const { geminiJudge } = await import("../../src/evaluate/gemini-judge.js");

    const origGemini = process.env.GEMINI_API_KEY;
    const origGoogle = process.env.GOOGLE_API_KEY;
    // Set to empty string instead of delete: loadEnvFile checks
    // `if (!(key in process.env))` and would otherwise reload the key
    // from the developer's local .env, defeating the no-key test.
    process.env.GEMINI_API_KEY = "";
    process.env.GOOGLE_API_KEY = "";

    try {
      await expect(
        geminiJudge("Plan A", "Plan B", "template {PLAN_A} {PLAN_B}"),
      ).rejects.toThrow("GEMINI_API_KEY");
    } finally {
      if (origGemini !== undefined) process.env.GEMINI_API_KEY = origGemini;
      else delete process.env.GEMINI_API_KEY;
      if (origGoogle !== undefined) process.env.GOOGLE_API_KEY = origGoogle;
      else delete process.env.GOOGLE_API_KEY;
    }
  });

  it("calls Gemini API and parses response", async () => {
    const { geminiJudge } = await import("../../src/evaluate/gemini-judge.js");

    const mockResponse = {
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
      overallPreference: "B",
      reasoning: "Plan B is better.",
    };

    mockGenerateContent.mockResolvedValue({
      text: JSON.stringify(mockResponse),
    });

    const result = await geminiJudge(
      "Plan A content",
      "Plan B content",
      "Compare {PLAN_A} vs {PLAN_B}",
      { apiKey: "test-key-123", model: "gemini-2.5-pro" },
    );

    expect(result.overallPreference).toBe("B");
    expect(result.planB.completeness).toBe(5);
    expect(mockGenerateContent).toHaveBeenCalledOnce();
    expect(mockGenerateContent).toHaveBeenCalledWith({
      model: "gemini-2.5-pro",
      contents: "Compare Plan A content vs Plan B content",
    });
  });

  it("throws on empty Gemini response", async () => {
    const { geminiJudge } = await import("../../src/evaluate/gemini-judge.js");

    mockGenerateContent.mockResolvedValue({ text: undefined });

    await expect(
      geminiJudge("A", "B", "{PLAN_A} {PLAN_B}", {
        apiKey: "test-key",
      }),
    ).rejects.toThrow("empty response");
  });

  it("uses default model when not specified", async () => {
    const { geminiJudge } = await import("../../src/evaluate/gemini-judge.js");

    mockGenerateContent.mockResolvedValue({
      text: JSON.stringify({
        planA: {
          completeness: 3,
          actionability: 3,
          consistency: 3,
          coverageBreadth: 3,
          technicalDepth: 3,
        },
        planB: {
          completeness: 3,
          actionability: 3,
          consistency: 3,
          coverageBreadth: 3,
          technicalDepth: 3,
        },
        overallPreference: "tie",
        reasoning: "Both plans are equivalent.",
      }),
    });

    await geminiJudge("A", "B", "{PLAN_A} {PLAN_B}", {
      apiKey: "test-key",
    });

    expect(mockGenerateContent).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gemini-2.5-pro" }),
    );
  });
});
