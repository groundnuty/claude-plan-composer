import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mock openai at top level ─────────────────────────────────────────────

const mockCreate = vi.fn();

vi.mock("openai", () => {
  return {
    default: class MockOpenAI {
      chat = { completions: { create: mockCreate } };
    },
  };
});

// Mock loadEnvFile so the test isolating "no API key" doesn't get the key
// reloaded from a real .env file (test isolation).
vi.mock("../../src/evaluate/gemini-judge.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/evaluate/gemini-judge.js")>();
  return {
    ...actual,
    loadEnvFile: vi.fn(),
  };
});

describe("gptJudge", () => {
  beforeEach(() => {
    mockCreate.mockReset();
  });

  it("throws when no API key is available", async () => {
    const { gptJudge } = await import("../../src/evaluate/gpt-judge.js");

    const origKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    try {
      await expect(
        gptJudge("Plan A", "Plan B", "template {PLAN_A} {PLAN_B}"),
      ).rejects.toThrow("OPENAI_API_KEY");
    } finally {
      if (origKey !== undefined) process.env.OPENAI_API_KEY = origKey;
    }
  });

  it("calls GPT API and parses response", async () => {
    const { gptJudge } = await import("../../src/evaluate/gpt-judge.js");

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

    mockCreate.mockResolvedValue({
      choices: [{ message: { content: JSON.stringify(mockResponse) } }],
    });

    const result = await gptJudge(
      "Plan A content",
      "Plan B content",
      "Compare {PLAN_A} vs {PLAN_B}",
      { apiKey: "test-key-123", model: "gpt-4o" },
    );

    expect(result.overallPreference).toBe("B");
    expect(result.planB.completeness).toBe(5);
    expect(mockCreate).toHaveBeenCalledOnce();
    expect(mockCreate).toHaveBeenCalledWith({
      model: "gpt-4o",
      messages: [
        { role: "user", content: "Compare Plan A content vs Plan B content" },
      ],
    });
  });

  it("throws on empty GPT response", async () => {
    const { gptJudge } = await import("../../src/evaluate/gpt-judge.js");

    mockCreate.mockResolvedValue({
      choices: [{ message: { content: null } }],
    });

    await expect(
      gptJudge("A", "B", "{PLAN_A} {PLAN_B}", {
        apiKey: "test-key",
      }),
    ).rejects.toThrow("empty response");
  });

  it("uses default model gpt-4o when not specified", async () => {
    const { gptJudge } = await import("../../src/evaluate/gpt-judge.js");

    mockCreate.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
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
          },
        },
      ],
    });

    await gptJudge("A", "B", "{PLAN_A} {PLAN_B}", {
      apiKey: "test-key",
    });

    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gpt-4o" }),
    );
  });

  it("handles response with empty choices array", async () => {
    const { gptJudge } = await import("../../src/evaluate/gpt-judge.js");

    mockCreate.mockResolvedValue({ choices: [] });

    await expect(
      gptJudge("A", "B", "{PLAN_A} {PLAN_B}", {
        apiKey: "test-key",
      }),
    ).rejects.toThrow("empty response");
  });
});
