import { describe, it, expect, vi, beforeEach } from "vitest";
import type {
  ChecklistItem,
  Checklist,
} from "../../src/evaluate/checkeval.js";

// ── Mock external dependencies ───────────────────────────────────────────

const mockQueryResults: unknown[] = [];

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => ({
    async *[Symbol.asyncIterator]() {
      const msg = mockQueryResults.shift();
      if (msg) yield msg;
    },
  }),
}));

const mockCreate = vi.fn();
vi.mock("openai", () => ({
  default: class MockOpenAI {
    chat = { completions: { create: mockCreate } };
  },
}));

const mockGenerateContent = vi.fn();
vi.mock("@google/genai", () => ({
  GoogleGenAI: class MockGoogleGenAI {
    models = { generateContent: mockGenerateContent };
  },
}));

vi.mock("../../src/evaluate/gemini-judge.js", () => ({
  loadEnvFile: vi.fn(),
}));

// ── Helpers ──────────────────────────────────────────────────────────────

function makeAssistantMessage(text: string): unknown {
  return {
    type: "assistant",
    message: {
      content: [{ type: "text", text }],
    },
  };
}

function makeGenerationItems(source: string, count = 25): object[] {
  const categories = [
    "technology-decisions",
    "configuration-values",
    "error-handling",
    "cost-analysis",
    "implementation-sequencing",
    "testing-validation",
    "monitoring-operations",
    "reasoning-quality",
  ];
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    category: categories[i % categories.length],
    question: `Does the plan address ${source} concern ${i + 1}?`,
  }));
}

function makeMergedItems(): object[] {
  const categories = [
    "technology-decisions",
    "configuration-values",
    "error-handling",
    "cost-analysis",
    "implementation-sequencing",
    "testing-validation",
    "monitoring-operations",
    "reasoning-quality",
  ];
  const items: object[] = [];
  let id = 1;
  for (let catIdx = 0; catIdx < categories.length; catIdx++) {
    const cat = categories[catIdx]!;
    // First 6 categories get 4, last 2 get 3 => 6*4 + 2*3 = 30
    const count = catIdx < 6 ? 4 : 3;
    for (let i = 0; i < count; i++) {
      items.push({
        id,
        category: cat,
        question: `Does the plan address ${cat} concern ${i + 1}?`,
        source: i === 0 ? "all-3" : i === 1 ? "opus-only" : "gpt-only",
      });
      id++;
    }
  }
  return items;
}

function makeJudgeAnswers(count: number): object[] {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    answer: i % 3 === 0 ? "NO" : "YES",
    justification: `Justification for item ${i + 1}`,
  }));
}

// ── Integration test: full pipeline with mocked LLM ─────────────────────

describe("checkeval integration — full pipeline", () => {
  beforeEach(() => {
    mockQueryResults.length = 0;
    mockCreate.mockReset();
    mockGenerateContent.mockReset();
  });

  it("generates items with mocked LLM responses for all 3 models", async () => {
    const { generateChecklistItems } = await import(
      "../../src/evaluate/checkeval.js"
    );

    // Opus: mock agent SDK
    const opusItems = makeGenerationItems("opus");
    mockQueryResults.push(
      makeAssistantMessage(JSON.stringify({ items: opusItems })),
    );
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.GEMINI_API_KEY = "test-gemini-key";

    const opusResult = await generateChecklistItems("opus");
    expect(opusResult).toHaveLength(25);
    expect(opusResult[0]?.source).toBe("opus");

    // GPT: mock OpenAI
    const gptItems = makeGenerationItems("gpt");
    mockCreate.mockResolvedValue({
      choices: [{ message: { content: JSON.stringify({ items: gptItems }) } }],
    });

    const gptResult = await generateChecklistItems("gpt");
    expect(gptResult).toHaveLength(25);
    expect(gptResult[0]?.source).toBe("gpt");

    // Gemini: mock @google/genai
    const geminiItems = makeGenerationItems("gemini");
    mockGenerateContent.mockResolvedValue({
      text: JSON.stringify({ items: geminiItems }),
    });

    const geminiResult = await generateChecklistItems("gemini");
    expect(geminiResult).toHaveLength(25);
    expect(geminiResult[0]?.source).toBe("gemini");
  });

  it("merges mocked items into final checklist", async () => {
    const { mergeChecklistItems } = await import(
      "../../src/evaluate/checkeval.js"
    );

    const mergedItems = makeMergedItems();
    mockQueryResults.push(
      makeAssistantMessage(
        JSON.stringify({ items: mergedItems, mergeNotes: "Merged" }),
      ),
    );

    const inputItems: ChecklistItem[] = Array.from(
      { length: 25 },
      (_, i) => ({
        id: i + 1,
        category: "technology-decisions",
        question: `Q${i + 1}`,
        source: "opus" as const,
      }),
    );

    const checklist = await mergeChecklistItems([
      { model: "opus", items: inputItems },
      {
        model: "gpt",
        items: inputItems.map((i) => ({ ...i, source: "gpt" as const })),
      },
      {
        model: "gemini",
        items: inputItems.map((i) => ({ ...i, source: "gemini" as const })),
      },
    ]);

    expect(checklist.totalItems).toBe(30);
    expect(checklist.categories.length).toBe(8);
    expect(checklist.generatedBy).toEqual(["opus", "gpt", "gemini"]);
  });

  it("evaluates a sample plan against the checklist with mocked judge", async () => {
    const { evaluatePlanWithChecklist } = await import(
      "../../src/evaluate/checkeval.js"
    );

    const checklist: Checklist = {
      items: makeMergedItems().map((raw: any) => ({
        id: raw.id,
        category: raw.category,
        question: raw.question,
        source: "merged" as const,
      })),
      generatedBy: ["opus", "gpt", "gemini"],
      mergedBy: "opus",
      totalItems: 30,
      categories: [
        "technology-decisions",
        "configuration-values",
        "error-handling",
        "cost-analysis",
        "implementation-sequencing",
        "testing-validation",
        "monitoring-operations",
        "reasoning-quality",
      ],
    };

    const judgeAnswers = makeJudgeAnswers(30);
    mockQueryResults.push(
      makeAssistantMessage(JSON.stringify({ items: judgeAnswers })),
    );

    const result = await evaluatePlanWithChecklist(
      "Sample plan content with specific details...",
      "test-plan-c3",
      checklist,
      "claude-opus-4-6",
    );

    expect(result.plan).toBe("test-plan-c3");
    expect(result.judge).toBe("claude-opus-4-6");
    expect(result.total).toBe(30);
    expect(result.items).toHaveLength(30);
    // Items with id % 3 === 0 are NO (ids 3,6,9,...,30 = 10 NOs), rest YES (20)
    expect(result.score).toBe(20);
    expect(result.percentage).toBeCloseTo(66.67, 1);
  });

  it("full pipeline: generate, merge, evaluate, stats", async () => {
    const {
      generateChecklistItems,
      mergeChecklistItems,
      evaluatePlanWithChecklist,
      computeChecklistStats,
    } = await import("../../src/evaluate/checkeval.js");

    // Step 1: Generate (opus via agent SDK)
    const opusItems = makeGenerationItems("opus");
    mockQueryResults.push(
      makeAssistantMessage(JSON.stringify({ items: opusItems })),
    );
    const opusResult = await generateChecklistItems("opus");
    expect(opusResult).toHaveLength(25);

    // Step 2: Generate (gpt via mock)
    process.env.OPENAI_API_KEY = "test-key";
    const gptItems = makeGenerationItems("gpt");
    mockCreate.mockResolvedValue({
      choices: [{ message: { content: JSON.stringify({ items: gptItems }) } }],
    });
    const gptResult = await generateChecklistItems("gpt");
    expect(gptResult).toHaveLength(25);

    // Step 3: Generate (gemini via mock)
    process.env.GEMINI_API_KEY = "test-key";
    const geminiItems = makeGenerationItems("gemini");
    mockGenerateContent.mockResolvedValue({
      text: JSON.stringify({ items: geminiItems }),
    });
    const geminiResult = await generateChecklistItems("gemini");
    expect(geminiResult).toHaveLength(25);

    // Step 4: Merge
    const mergedItems = makeMergedItems();
    mockQueryResults.push(
      makeAssistantMessage(
        JSON.stringify({ items: mergedItems, mergeNotes: "Merged" }),
      ),
    );
    const checklist = await mergeChecklistItems([
      { model: "opus", items: opusResult },
      { model: "gpt", items: gptResult },
      { model: "gemini", items: geminiResult },
    ]);
    expect(checklist.totalItems).toBe(30);

    // Step 5: Evaluate two plans
    const c0Answers = makeJudgeAnswers(30); // mixed YES/NO
    mockQueryResults.push(
      makeAssistantMessage(JSON.stringify({ items: c0Answers })),
    );
    const c0Result = await evaluatePlanWithChecklist(
      "C0 baseline plan — vague overview",
      "star-c0",
      checklist,
      "claude-opus-4-6",
    );

    const c3Answers = Array.from({ length: 30 }, (_, i) => ({
      id: i + 1,
      answer: "YES",
      justification: `Detailed for item ${i + 1}`,
    }));
    mockQueryResults.push(
      makeAssistantMessage(JSON.stringify({ items: c3Answers })),
    );
    const c3Result = await evaluatePlanWithChecklist(
      "C3 merged plan — highly detailed",
      "star-c3-simple",
      checklist,
      "claude-opus-4-6",
    );

    expect(c0Result.score).toBeLessThan(c3Result.score);
    expect(c3Result.score).toBe(30);
    expect(c3Result.percentage).toBe(100);

    // Step 6: Compute stats
    const stats = computeChecklistStats([c0Result, c3Result]);
    expect(stats.perPlan["star-c0"]).toBeDefined();
    expect(stats.perPlan["star-c3-simple"]).toBeDefined();
    expect(
      (stats.perPlan["star-c3-simple"]?.percentage ?? 0) >
        (stats.perPlan["star-c0"]?.percentage ?? 0),
    ).toBe(true);

    // Discriminating items should be found
    expect(stats.discriminatingItems.length).toBeGreaterThan(0);
  });
});
