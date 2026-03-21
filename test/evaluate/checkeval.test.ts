import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  parseChecklistResponse,
  computeChecklistStats,
  ChecklistItemSchema,
  ChecklistAnswerSchema,
  CHECKLIST_CATEGORIES,
} from "../../src/evaluate/checkeval.js";
import type {
  ChecklistResult,
  ChecklistItem,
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

// ── parseChecklistResponse ───────────────────────────────────────────────

describe("parseChecklistResponse", () => {
  const validItems = [
    { id: 1, answer: "YES", justification: "Plan specifies concrete values" },
    { id: 2, answer: "NO", justification: "Plan lacks detail on this topic" },
    { id: 3, answer: "YES", justification: "Explicit failure modes listed" },
  ];

  it("parses clean JSON with items array", () => {
    const text = JSON.stringify({ items: validItems });
    const result = parseChecklistResponse(text, 3);
    expect(result).toHaveLength(3);
    expect(result[0]?.answer).toBe("YES");
    expect(result[1]?.answer).toBe("NO");
  });

  it("parses JSON wrapped in ```json fences", () => {
    const text = `Here is my evaluation:\n\n\`\`\`json\n${JSON.stringify({ items: validItems }, null, 2)}\n\`\`\``;
    const result = parseChecklistResponse(text, 3);
    expect(result).toHaveLength(3);
    expect(result[0]?.id).toBe(1);
  });

  it("parses JSON with trailing text", () => {
    const text = `${JSON.stringify({ items: validItems })}\n\nThat concludes my analysis.`;
    const result = parseChecklistResponse(text, 3);
    expect(result).toHaveLength(3);
  });

  it("throws on invalid JSON", () => {
    expect(() => parseChecklistResponse("not valid json {{{", 3)).toThrow();
  });

  it("throws when item count doesn't match expected", () => {
    const text = JSON.stringify({ items: validItems.slice(0, 2) });
    expect(() => parseChecklistResponse(text, 3)).toThrow(
      "Expected 3 items but got 2",
    );
  });

  it("validates YES/NO enum — rejects MAYBE", () => {
    const badItems = [
      { id: 1, answer: "MAYBE", justification: "Uncertain" },
    ];
    const text = JSON.stringify({ items: badItems });
    expect(() => parseChecklistResponse(text, 1)).toThrow();
  });

  it("validates YES/NO enum — rejects lowercase yes", () => {
    const badItems = [
      { id: 1, answer: "yes", justification: "Lowercase" },
    ];
    const text = JSON.stringify({ items: badItems });
    expect(() => parseChecklistResponse(text, 1)).toThrow();
  });

  it("validates YES/NO enum — rejects mixed case No", () => {
    const badItems = [
      { id: 1, answer: "No", justification: "Mixed case" },
    ];
    const text = JSON.stringify({ items: badItems });
    expect(() => parseChecklistResponse(text, 1)).toThrow();
  });

  it("handles items nested in wrapper object {items: [...]}", () => {
    const nested = { items: validItems, metadata: { model: "test" } };
    const text = JSON.stringify(nested);
    const result = parseChecklistResponse(text, 3);
    expect(result).toHaveLength(3);
  });

  it("throws when response has no items array", () => {
    const text = JSON.stringify({ data: [{ id: 1 }] });
    expect(() => parseChecklistResponse(text, 1)).toThrow(
      "must contain an 'items' array",
    );
  });
});

// ── ChecklistItem schema ─────────────────────────────────────────────────

describe("ChecklistItem schema", () => {
  it("validates correct item", () => {
    const item = {
      id: 1,
      category: "technology-decisions",
      question: "Does the plan specify a database choice?",
      source: "opus",
    };
    const result = ChecklistItemSchema.safeParse(item);
    expect(result.success).toBe(true);
  });

  it("rejects item missing id", () => {
    const item = {
      category: "error-handling",
      question: "Does it list failure modes?",
      source: "gpt",
    };
    const result = ChecklistItemSchema.safeParse(item);
    expect(result.success).toBe(false);
  });

  it("rejects item with invalid source enum", () => {
    const item = {
      id: 1,
      category: "cost-analysis",
      question: "Does it include cost estimates?",
      source: "invalid-model",
    };
    const result = ChecklistItemSchema.safeParse(item);
    expect(result.success).toBe(false);
  });

  it("rejects item missing question", () => {
    const item = {
      id: 1,
      category: "testing-validation",
      source: "gemini",
    };
    const result = ChecklistItemSchema.safeParse(item);
    expect(result.success).toBe(false);
  });

  it("accepts all valid source values", () => {
    const sources = ["opus", "gpt", "gemini", "merged", "human"] as const;
    for (const source of sources) {
      const item = { id: 1, category: "test", question: "Q?", source };
      expect(ChecklistItemSchema.safeParse(item).success).toBe(true);
    }
  });
});

// ── ChecklistAnswer schema ───────────────────────────────────────────────

describe("ChecklistAnswer schema", () => {
  it("accepts YES answer", () => {
    const answer = { id: 1, answer: "YES", justification: "Reason" };
    expect(ChecklistAnswerSchema.safeParse(answer).success).toBe(true);
  });

  it("accepts NO answer", () => {
    const answer = { id: 2, answer: "NO", justification: "Reason" };
    expect(ChecklistAnswerSchema.safeParse(answer).success).toBe(true);
  });

  it("rejects lowercase yes", () => {
    const answer = { id: 1, answer: "yes", justification: "Reason" };
    expect(ChecklistAnswerSchema.safeParse(answer).success).toBe(false);
  });

  it("rejects MAYBE", () => {
    const answer = { id: 1, answer: "MAYBE", justification: "Reason" };
    expect(ChecklistAnswerSchema.safeParse(answer).success).toBe(false);
  });
});

// ── CHECKLIST_CATEGORIES constant ────────────────────────────────────────

describe("CHECKLIST_CATEGORIES", () => {
  it("has exactly 8 categories", () => {
    expect(CHECKLIST_CATEGORIES).toHaveLength(8);
  });

  it("includes all expected categories", () => {
    const expected = [
      "technology-decisions",
      "configuration-values",
      "error-handling",
      "cost-analysis",
      "implementation-sequencing",
      "testing-validation",
      "monitoring-operations",
      "reasoning-quality",
    ];
    expect([...CHECKLIST_CATEGORIES]).toEqual(expected);
  });
});

// ── computeChecklistStats ────────────────────────────────────────────────

describe("computeChecklistStats", () => {
  function makeResult(
    plan: string,
    judge: string,
    answers: readonly { id: number; answer: "YES" | "NO" }[],
  ): ChecklistResult {
    const items = answers.map((a) => ({
      ...a,
      justification: `Reason for ${a.id}`,
    }));
    const score = items.filter((i) => i.answer === "YES").length;
    return {
      plan,
      judge,
      items,
      score,
      total: items.length,
      percentage: (score / items.length) * 100,
    };
  }

  it("computes per-plan score correctly", () => {
    const results = [
      makeResult("plan-a", "claude", [
        { id: 1, answer: "YES" },
        { id: 2, answer: "NO" },
        { id: 3, answer: "YES" },
      ]),
    ];

    const stats = computeChecklistStats(results);

    expect(stats.perPlan["plan-a"]?.score).toBeCloseTo(2);
    expect(stats.perPlan["plan-a"]?.total).toBe(3);
    expect(stats.perPlan["plan-a"]?.percentage).toBeCloseTo(66.67, 1);
  });

  it("averages scores across multiple judges for same plan", () => {
    const results = [
      makeResult("plan-a", "claude", [
        { id: 1, answer: "YES" },
        { id: 2, answer: "YES" },
      ]),
      makeResult("plan-a", "gpt", [
        { id: 1, answer: "YES" },
        { id: 2, answer: "NO" },
      ]),
    ];

    const stats = computeChecklistStats(results);
    // claude: 2, gpt: 1 => avg 1.5
    expect(stats.perPlan["plan-a"]?.score).toBeCloseTo(1.5);
  });

  it("computes per-category breakdown", () => {
    const results = [
      makeResult("plan-a", "claude", [
        { id: 1, answer: "YES" },
        { id: 2, answer: "NO" },
      ]),
    ];

    const stats = computeChecklistStats(results);
    expect(stats.perCategory["item-1"]).toBeDefined();
    expect(stats.perCategory["item-1"]?.["plan-a"]?.yes).toBe(1);
  });

  it("computes inter-judge agreement — unanimous", () => {
    const results = [
      makeResult("plan-a", "claude", [{ id: 1, answer: "YES" }]),
      makeResult("plan-a", "gpt", [{ id: 1, answer: "YES" }]),
      makeResult("plan-a", "gemini", [{ id: 1, answer: "YES" }]),
    ];

    const stats = computeChecklistStats(results);
    expect(stats.interJudgeAgreement.unanimous).toBe(1);
    expect(stats.interJudgeAgreement.split).toBe(0);
    expect(stats.interJudgeAgreement.total).toBe(1);
  });

  it("computes inter-judge agreement — majority", () => {
    const results = [
      makeResult("plan-a", "claude", [{ id: 1, answer: "YES" }]),
      makeResult("plan-a", "gpt", [{ id: 1, answer: "YES" }]),
      makeResult("plan-a", "gemini", [{ id: 1, answer: "NO" }]),
    ];

    const stats = computeChecklistStats(results);
    expect(stats.interJudgeAgreement.majority).toBe(1);
  });

  it("computes inter-judge agreement — split", () => {
    const results = [
      makeResult("plan-a", "claude", [{ id: 1, answer: "YES" }]),
      makeResult("plan-a", "gpt", [{ id: 1, answer: "NO" }]),
    ];

    const stats = computeChecklistStats(results);
    // 1 YES, 1 NO — neither > 50% strictly
    expect(stats.interJudgeAgreement.split).toBe(1);
  });

  it("identifies discriminating items (YES for C3, NO for C0)", () => {
    const results = [
      makeResult("star-c0", "claude", [
        { id: 1, answer: "NO" },
        { id: 2, answer: "YES" },
      ]),
      makeResult("star-c3-simple", "claude", [
        { id: 1, answer: "YES" },
        { id: 2, answer: "YES" },
      ]),
    ];

    const stats = computeChecklistStats(results);
    // Item 1: c0=NO, c3-simple=YES => discriminating
    expect(stats.discriminatingItems.length).toBeGreaterThanOrEqual(1);
    expect(stats.discriminatingItems[0]?.id).toBe(1);
    expect(stats.discriminatingItems[0]?.c0).toBe("NO");
    expect(stats.discriminatingItems[0]?.c3simple).toBe("YES");
  });

  it("handles empty results array", () => {
    const stats = computeChecklistStats([]);
    expect(stats.perPlan).toEqual({});
    expect(stats.perCategory).toEqual({});
    expect(stats.interJudgeAgreement.total).toBe(0);
    expect(stats.discriminatingItems).toEqual([]);
  });

  it("handles single judge", () => {
    const results = [
      makeResult("plan-a", "claude", [
        { id: 1, answer: "YES" },
        { id: 2, answer: "NO" },
      ]),
    ];

    const stats = computeChecklistStats(results);
    // Single judge = all items unanimous
    expect(stats.interJudgeAgreement.unanimous).toBe(2);
    expect(stats.interJudgeAgreement.total).toBe(2);
  });
});

// ── mergeChecklistItems (mocked LLM) ─────────────────────────────────────

describe("mergeChecklistItems", () => {
  beforeEach(() => {
    mockQueryResults.length = 0;
  });

  function makeAssistantMessage(text: string): unknown {
    return {
      type: "assistant",
      message: {
        content: [{ type: "text", text }],
      },
    };
  }

  function makeMergedItems(): object[] {
    const items: object[] = [];
    let id = 1;
    const cats = [...CHECKLIST_CATEGORIES];
    for (let catIdx = 0; catIdx < cats.length; catIdx++) {
      const cat = cats[catIdx]!;
      // First 6 categories get 4, last 2 get 3 => 6*4 + 2*3 = 30
      const count = catIdx < 6 ? 4 : 3;
      for (let i = 0; i < count; i++) {
        items.push({
          id,
          category: cat,
          question: `Does the plan address ${cat} item ${i + 1}?`,
          source: i === 0 ? "all-3" : i === 1 ? "opus-only" : "gpt-only",
        });
        id++;
      }
    }
    return items;
  }

  it("merges items into ~30", async () => {
    const { mergeChecklistItems } = await import(
      "../../src/evaluate/checkeval.js"
    );

    const mergedItems = makeMergedItems();
    mockQueryResults.push(
      makeAssistantMessage(
        JSON.stringify({ items: mergedItems, mergeNotes: "Merged by topic" }),
      ),
    );

    const inputItems: ChecklistItem[] = Array.from({ length: 5 }, (_, i) => ({
      id: i + 1,
      category: "technology-decisions",
      question: `Question ${i + 1}`,
      source: "opus" as const,
    }));

    const result = await mergeChecklistItems([
      { model: "opus", items: inputItems },
      { model: "gpt", items: inputItems.map((i) => ({ ...i, source: "gpt" as const })) },
      { model: "gemini", items: inputItems.map((i) => ({ ...i, source: "gemini" as const })) },
    ]);

    expect(result.totalItems).toBe(30);
    expect(result.mergedBy).toBe("opus");
    expect(result.generatedBy).toEqual(["opus", "gpt", "gemini"]);
  });

  it("all 8 categories have at least 3 items", async () => {
    const { mergeChecklistItems } = await import(
      "../../src/evaluate/checkeval.js"
    );

    const mergedItems = makeMergedItems();
    mockQueryResults.push(
      makeAssistantMessage(
        JSON.stringify({ items: mergedItems, mergeNotes: "Merged" }),
      ),
    );

    const inputItems: ChecklistItem[] = [
      { id: 1, category: "technology-decisions", question: "Q1", source: "opus" },
    ];

    const result = await mergeChecklistItems([
      { model: "opus", items: inputItems },
      { model: "gpt", items: inputItems.map((i) => ({ ...i, source: "gpt" as const })) },
      { model: "gemini", items: inputItems.map((i) => ({ ...i, source: "gemini" as const })) },
    ]);

    const catCounts: Record<string, number> = {};
    for (const item of result.items) {
      catCounts[item.category] = (catCounts[item.category] ?? 0) + 1;
    }

    for (const cat of CHECKLIST_CATEGORIES) {
      expect(catCounts[cat] ?? 0).toBeGreaterThanOrEqual(3);
    }
  });

  it("source provenance is preserved", async () => {
    const { mergeChecklistItems } = await import(
      "../../src/evaluate/checkeval.js"
    );

    const mergedItems = makeMergedItems();
    mockQueryResults.push(
      makeAssistantMessage(
        JSON.stringify({ items: mergedItems, mergeNotes: "Merged" }),
      ),
    );

    const inputItems: ChecklistItem[] = [
      { id: 1, category: "cost-analysis", question: "Q1", source: "opus" },
    ];

    const result = await mergeChecklistItems([
      { model: "opus", items: inputItems },
      { model: "gpt", items: inputItems.map((i) => ({ ...i, source: "gpt" as const })) },
      { model: "gemini", items: inputItems.map((i) => ({ ...i, source: "gemini" as const })) },
    ]);

    // Items with "all-3" should map to "merged", "opus-only" to "opus", etc.
    const sources = new Set(result.items.map((i) => i.source));
    expect(sources.size).toBeGreaterThan(1);

    // Verify specific mappings
    const mergedSource = result.items.find((i) => i.source === "merged");
    const opusSource = result.items.find((i) => i.source === "opus");
    expect(mergedSource).toBeDefined();
    expect(opusSource).toBeDefined();
  });
});
