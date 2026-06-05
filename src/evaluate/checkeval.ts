/**
 * CheckEval binary checklist evaluation (Lee & Kim, EMNLP 2025).
 *
 * Replaces Likert-scale judges with binary YES/NO checklists to eliminate
 * ceiling effects and agreeableness bias. Multi-model generation (Opus,
 * GPT-4o, Gemini) with Opus-based merge for deduplication.
 */

import { z } from "zod";
import { query } from "@anthropic-ai/claude-agent-sdk";
import OpenAI from "openai";
import { GoogleGenAI } from "@google/genai";
import { loadEnvFile } from "./gemini-judge.js";
import { OPUS_DEFAULT } from "../types/models.js";
import {
  CHECKLIST_CATEGORIES as _CHECKLIST_CATEGORIES,
  GENERATION_PROMPT as _GENERATION_PROMPT,
  MERGE_PROMPT as _MERGE_PROMPT,
  JUDGE_PROMPT_TEMPLATE as _JUDGE_PROMPT_TEMPLATE,
  SOURCE_MAP,
} from "./checkeval-prompts.js";

// Re-export prompts/constants so consumers can import from checkeval.ts
export const CHECKLIST_CATEGORIES = _CHECKLIST_CATEGORIES;
export const GENERATION_PROMPT = _GENERATION_PROMPT;
export const MERGE_PROMPT = _MERGE_PROMPT;
export const JUDGE_PROMPT_TEMPLATE = _JUDGE_PROMPT_TEMPLATE;

// ── Schemas ──────────────────────────────────────────────────────────────

export const ChecklistItemSchema = z.object({
  id: z.number(),
  category: z.string(),
  question: z.string(),
  source: z.enum(["opus", "gpt", "gemini", "merged", "human"]),
});

export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;

export const ChecklistSchema = z.object({
  items: z.array(ChecklistItemSchema),
  generatedBy: z.array(z.string()),
  mergedBy: z.string(),
  totalItems: z.number(),
  categories: z.array(z.string()),
});

export type Checklist = z.infer<typeof ChecklistSchema>;

export const ChecklistAnswerSchema = z.object({
  id: z.number(),
  answer: z.enum(["YES", "NO"]),
  justification: z.string(),
});

export type ChecklistAnswer = z.infer<typeof ChecklistAnswerSchema>;

export const ChecklistResultSchema = z.object({
  plan: z.string(),
  judge: z.string(),
  items: z.array(ChecklistAnswerSchema),
  score: z.number(),
  total: z.number(),
  percentage: z.number(),
});

export type ChecklistResult = z.infer<typeof ChecklistResultSchema>;

// ── Parsing ──────────────────────────────────────────────────────────────

/**
 * Parse and validate a JSON response from the LLM into ChecklistAnswer[].
 * Handles markdown fences, trailing text, and nested wrapper objects.
 */
export function parseChecklistResponse(
  responseText: string,
  expectedItemCount: number,
): ChecklistAnswer[] {
  // Strip markdown code fences
  const fenceMatch = responseText.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const stripped = fenceMatch?.[1]?.trim() ?? responseText.trim();

  // Find the JSON object boundaries
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(
      `No JSON object found in response:\n${responseText.slice(0, 300)}`,
    );
  }

  const parsed: unknown = JSON.parse(stripped.slice(start, end + 1));

  // Handle wrapper object {"items": [...]}, or direct object with items
  let rawItems: unknown[];
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "items" in parsed &&
    Array.isArray((parsed as Record<string, unknown>).items)
  ) {
    rawItems = (parsed as Record<string, unknown>).items as unknown[];
  } else {
    throw new Error("Response JSON must contain an 'items' array");
  }

  if (rawItems.length !== expectedItemCount) {
    throw new Error(
      `Expected ${expectedItemCount} items but got ${rawItems.length}`,
    );
  }

  // Validate each item against the schema
  const items: ChecklistAnswer[] = rawItems.map((raw, idx) => {
    const result = ChecklistAnswerSchema.safeParse(raw);
    if (!result.success) {
      throw new Error(
        `Item ${idx + 1} validation failed: ${result.error.message}`,
      );
    }
    return result.data;
  });

  return items;
}

// ── Generation helpers ───────────────────────────────────────────────────

/** Extract text from Agent SDK query stream */
async function collectAgentText(
  prompt: string,
  model: string,
): Promise<string> {
  let text = "";
  for await (const msg of query({
    prompt,
    options: {
      model,
      maxTurns: 3,
      tools: [],
      permissionMode: "bypassPermissions" as const,
      settingSources: [],
      persistSession: false,
      env: {
        ...process.env,
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16000",
        CLAUDECODE: "",
      },
    },
  })) {
    if (
      msg.type === "assistant" &&
      "message" in msg &&
      (msg as Record<string, unknown>).message !== undefined
    ) {
      const message = (msg as Record<string, unknown>).message as {
        readonly content?: readonly {
          readonly type: string;
          readonly text?: string;
        }[];
      };
      const blocks = (message.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("\n");
      if (blocks) {
        text += blocks;
      }
    }
  }
  if (text.length === 0) {
    throw new Error(`Agent SDK (${model}) returned an empty response`);
  }
  return text;
}

/** Parse generation response: extract items array from JSON */
function parseGenerationResponse(text: string, model: string): ChecklistItem[] {
  const fenceMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const stripped = fenceMatch?.[1]?.trim() ?? text.trim();

  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(`No JSON found in ${model} generation response`);
  }

  const parsed = JSON.parse(stripped.slice(start, end + 1)) as Record<
    string,
    unknown
  >;
  const rawItems = parsed.items;
  if (!Array.isArray(rawItems)) {
    throw new Error(`${model} generation response missing 'items' array`);
  }

  const source = model as ChecklistItem["source"];
  return rawItems.map((raw: any, idx: number) => ({
    id: raw.id ?? idx + 1,
    category: String(raw.category),
    question: String(raw.question),
    source,
  }));
}

// ── Public functions ─────────────────────────────────────────────────────

/**
 * Generate 25 checklist items using a single model family.
 */
export async function generateChecklistItems(
  model: "opus" | "gpt" | "gemini",
  options?: { apiKey?: string },
): Promise<ChecklistItem[]> {
  loadEnvFile();

  if (model === "opus") {
    const text = await collectAgentText(GENERATION_PROMPT, OPUS_DEFAULT);
    return parseGenerationResponse(text, "opus");
  }

  if (model === "gpt") {
    const apiKey = options?.apiKey ?? process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error("OPENAI_API_KEY not set");
    }
    const client = new OpenAI({ apiKey });
    const response = await client.chat.completions.create({
      model: "gpt-4o",
      messages: [{ role: "user", content: GENERATION_PROMPT }],
    });
    const text = response.choices[0]?.message?.content;
    if (!text) {
      throw new Error("GPT returned an empty response");
    }
    return parseGenerationResponse(text, "gpt");
  }

  // gemini
  const apiKey =
    options?.apiKey ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY (or GOOGLE_API_KEY) not set");
  }
  const ai = new GoogleGenAI({ apiKey });
  const response = await ai.models.generateContent({
    model: "gemini-2.5-pro",
    contents: GENERATION_PROMPT,
  });
  const text = response.text;
  if (!text) {
    throw new Error("Gemini returned an empty response");
  }
  return parseGenerationResponse(text, "gemini");
}

/**
 * Merge items from multiple models into a deduplicated ~30-item checklist.
 * Uses Opus for the merge reasoning.
 */
export async function mergeChecklistItems(
  allItems: readonly {
    readonly model: string;
    readonly items: readonly ChecklistItem[];
  }[],
): Promise<Checklist> {
  loadEnvFile();

  // Format items for the merge prompt
  const formatted = allItems
    .map(
      ({ model, items }) =>
        `## ${model.toUpperCase()} (${items.length} items)\n` +
        items.map((i) => `${i.id}. [${i.category}] ${i.question}`).join("\n"),
    )
    .join("\n\n");

  const prompt = `${MERGE_PROMPT}\n\n${formatted}`;
  const text = await collectAgentText(prompt, OPUS_DEFAULT);

  // Parse merge response
  const fenceMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const stripped = fenceMatch?.[1]?.trim() ?? text.trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error("No JSON found in merge response");
  }

  const parsed = JSON.parse(stripped.slice(start, end + 1)) as Record<
    string,
    unknown
  >;
  const rawItems = parsed.items;
  if (!Array.isArray(rawItems)) {
    throw new Error("Merge response missing 'items' array");
  }

  const items: ChecklistItem[] = rawItems.map((raw: any, idx: number) => {
    const rawSource = String(raw.source ?? "merged");
    const mappedSource = SOURCE_MAP[rawSource] ?? "merged";
    return {
      id: idx + 1,
      category: String(raw.category),
      question: String(raw.question),
      source: mappedSource,
    };
  });

  const categories = [...new Set(items.map((i) => i.category))].sort();

  return {
    items,
    generatedBy: allItems.map((a) => a.model),
    mergedBy: "opus",
    totalItems: items.length,
    categories,
  };
}

/**
 * Run a single plan against a checklist using a specific judge model.
 */
export async function evaluatePlanWithChecklist(
  plan: string,
  planId: string,
  checklist: Checklist,
  judgeModel: string,
  options?: { apiKey?: string },
): Promise<ChecklistResult> {
  loadEnvFile();

  const checklistText = checklist.items
    .map((i) => `${i.id}. [${i.category}] ${i.question}`)
    .join("\n");

  const prompt = JUDGE_PROMPT_TEMPLATE.replace(
    "{CHECKLIST}",
    checklistText,
  ).replace("{PLAN}", plan);

  let responseText: string;

  if (judgeModel.startsWith("claude")) {
    responseText = await collectAgentText(prompt, judgeModel);
  } else if (judgeModel.startsWith("gpt")) {
    const apiKey = options?.apiKey ?? process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error("OPENAI_API_KEY not set");
    const client = new OpenAI({ apiKey });
    const response = await client.chat.completions.create({
      model: judgeModel,
      messages: [{ role: "user", content: prompt }],
    });
    responseText = response.choices[0]?.message?.content ?? "";
    if (!responseText) throw new Error("GPT judge returned an empty response");
  } else {
    const apiKey =
      options?.apiKey ??
      process.env.GEMINI_API_KEY ??
      process.env.GOOGLE_API_KEY;
    if (!apiKey) throw new Error("GEMINI_API_KEY not set");
    const ai = new GoogleGenAI({ apiKey });
    const response = await ai.models.generateContent({
      model: judgeModel,
      contents: prompt,
    });
    responseText = response.text ?? "";
    if (!responseText)
      throw new Error("Gemini judge returned an empty response");
  }

  const items = parseChecklistResponse(responseText, checklist.totalItems);
  const score = items.filter((i) => i.answer === "YES").length;

  return {
    plan: planId,
    judge: judgeModel,
    items,
    score,
    total: checklist.totalItems,
    percentage: (score / checklist.totalItems) * 100,
  };
}

// ── Statistics ────────────────────────────────────────────────────────────

export interface ChecklistStats {
  readonly perPlan: Record<
    string,
    {
      readonly score: number;
      readonly total: number;
      readonly percentage: number;
    }
  >;
  readonly perCategory: Record<
    string,
    Record<string, { readonly yes: number; readonly total: number }>
  >;
  readonly interJudgeAgreement: {
    readonly unanimous: number;
    readonly majority: number;
    readonly split: number;
    readonly total: number;
  };
  readonly discriminatingItems: readonly {
    readonly id: number;
    readonly question: string;
    readonly c0: string;
    readonly c3simple: string;
    readonly c3teams: string;
  }[];
}

/**
 * Compute aggregate statistics from multiple ChecklistResults.
 */
export function computeChecklistStats(
  results: readonly ChecklistResult[],
  checklist?: Checklist,
): ChecklistStats {
  if (results.length === 0) {
    return {
      perPlan: {},
      perCategory: {},
      interJudgeAgreement: { unanimous: 0, majority: 0, split: 0, total: 0 },
      discriminatingItems: [],
    };
  }

  // Per-plan: average across judges
  const planScores: Record<string, { scores: number[]; total: number }> = {};
  for (const r of results) {
    const entry = planScores[r.plan] ?? { scores: [], total: r.total };
    planScores[r.plan] = {
      scores: [...entry.scores, r.score],
      total: r.total,
    };
  }

  const perPlan: Record<
    string,
    { score: number; total: number; percentage: number }
  > = {};
  for (const [plan, data] of Object.entries(planScores)) {
    const avgScore =
      data.scores.reduce((a, b) => a + b, 0) / data.scores.length;
    perPlan[plan] = {
      score: avgScore,
      total: data.total,
      percentage: (avgScore / data.total) * 100,
    };
  }

  // Per-category breakdown
  const idToCategory: Record<number, string> = {};
  if (checklist) {
    for (const ci of checklist.items) {
      idToCategory[ci.id] = ci.category;
    }
  }

  const perCategory: Record<
    string,
    Record<string, { yes: number; total: number }>
  > = {};
  for (const r of results) {
    for (const item of r.items) {
      const catKey = idToCategory[item.id] ?? `item-${item.id}`;
      const planCats = perCategory[catKey] ?? {};
      const existing = planCats[r.plan] ?? { yes: 0, total: 0 };
      perCategory[catKey] = {
        ...planCats,
        [r.plan]: {
          yes: existing.yes + (item.answer === "YES" ? 1 : 0),
          total: existing.total + 1,
        },
      };
    }
  }

  // Inter-judge agreement: for each item, check if all judges agree
  const itemsByPlanAndId: Record<string, Record<number, string[]>> = {};
  for (const r of results) {
    const planItems = itemsByPlanAndId[r.plan] ?? {};
    for (const item of r.items) {
      const existing = planItems[item.id] ?? [];
      planItems[item.id] = [...existing, item.answer];
    }
    itemsByPlanAndId[r.plan] = planItems;
  }

  let unanimous = 0;
  let majority = 0;
  let split = 0;
  let total = 0;

  for (const planItems of Object.values(itemsByPlanAndId)) {
    for (const answers of Object.values(planItems)) {
      total++;
      const yesCount = answers.filter((a) => a === "YES").length;
      const noCount = answers.length - yesCount;
      if (yesCount === answers.length || noCount === answers.length) {
        unanimous++;
      } else if (
        yesCount > answers.length / 2 ||
        noCount > answers.length / 2
      ) {
        majority++;
      } else {
        split++;
      }
    }
  }

  const interJudgeAgreement = { unanimous, majority, split, total };

  // Discriminating items: find items where c3 gets YES and c0 gets NO
  // This requires results with specific plan IDs containing "c0", "c3"
  const discriminatingItems: {
    id: number;
    question: string;
    c0: string;
    c3simple: string;
    c3teams: string;
  }[] = [];

  const c0Results = results.filter((r) => r.plan.includes("c0"));
  const c3SimpleResults = results.filter(
    (r) => r.plan.includes("c3") && r.plan.includes("simple"),
  );
  const c3TeamsResults = results.filter(
    (r) => r.plan.includes("c3") && r.plan.includes("teams"),
  );

  if (
    c0Results.length > 0 &&
    (c3SimpleResults.length > 0 || c3TeamsResults.length > 0)
  ) {
    const firstResult = results[0];
    if (firstResult) {
      for (const item of firstResult.items) {
        const c0Answers = c0Results
          .flatMap((r) => r.items.filter((i) => i.id === item.id))
          .map((i) => i.answer);
        const c3sAnswers = c3SimpleResults
          .flatMap((r) => r.items.filter((i) => i.id === item.id))
          .map((i) => i.answer);
        const c3tAnswers = c3TeamsResults
          .flatMap((r) => r.items.filter((i) => i.id === item.id))
          .map((i) => i.answer);

        const c0Majority = majorityAnswer(c0Answers);
        const c3sMajority = majorityAnswer(c3sAnswers);
        const c3tMajority = majorityAnswer(c3tAnswers);

        // Discriminating: NO for c0, YES for at least one c3
        if (
          c0Majority === "NO" &&
          (c3sMajority === "YES" || c3tMajority === "YES")
        ) {
          const questionText = checklist
            ? (checklist.items.find((ci) => ci.id === item.id)?.question ??
              item.justification)
            : item.justification;
          discriminatingItems.push({
            id: item.id,
            question: questionText,
            c0: c0Majority,
            c3simple: c3sMajority,
            c3teams: c3tMajority,
          });
        }
      }
    }
  }

  return { perPlan, perCategory, interJudgeAgreement, discriminatingItems };
}

function majorityAnswer(answers: readonly string[]): string {
  if (answers.length === 0) return "N/A";
  const yesCount = answers.filter((a) => a === "YES").length;
  return yesCount > answers.length / 2 ? "YES" : "NO";
}
