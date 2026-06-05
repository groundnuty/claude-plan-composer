/**
 * Multi-family judge runner — runs the same comparison through
 * Claude (Agent SDK), Gemini, and GPT in parallel.
 *
 * Claude is always required. Gemini and GPT are optional —
 * skipped with warning if API keys are missing.
 */

import { query } from "@anthropic-ai/claude-agent-sdk";
import {
  geminiJudge,
  loadEnvFile,
  fillJudgePrompt,
  extractJsonFromResponse,
} from "./gemini-judge.js";
import { gptJudge } from "./gpt-judge.js";

// ── Types ──────────────────────────────────────────────────────────────────

export interface FamilyJudgeResult {
  readonly model: string;
  readonly planAScore: number;
  readonly planBScore: number;
  readonly preference: "A" | "B" | "tie";
  readonly delta: number;
  readonly error?: string;
}

export interface MultiFamilyResult {
  readonly comparison: string;
  readonly families: {
    readonly claude: FamilyJudgeResult;
    readonly gemini?: FamilyJudgeResult;
    readonly gpt?: FamilyJudgeResult;
  };
  readonly agreement: "unanimous" | "majority" | "split";
  readonly summary: string;
}

export interface MultiFamilyOptions {
  readonly claudeModel?: string;
  readonly geminiModel?: string;
  readonly gptModel?: string;
}

// ── Helpers ────────────────────────────────────────────────────────────────

/** Sum dimension scores from a judge response */
export function sumScores(scores: Record<string, number>): number {
  return Object.values(scores).reduce((a, b) => a + b, 0);
}

/** Compute agreement level across a set of preferences */
export function computeAgreement(
  prefs: readonly string[],
): "unanimous" | "majority" | "split" {
  if (prefs.length === 0) return "unanimous";

  const counts: Record<string, number> = {};
  for (const p of prefs) {
    counts[p] = (counts[p] ?? 0) + 1;
  }
  const max = Math.max(...Object.values(counts));
  if (max === prefs.length) return "unanimous";
  if (max > prefs.length / 2) return "majority";
  return "split";
}

/** Build a one-line summary from family results */
export function buildSummary(
  families: MultiFamilyResult["families"],
  agreement: MultiFamilyResult["agreement"],
): string {
  const parts: readonly string[] = [
    `Claude: ${families.claude.preference}`,
    ...(families.gemini ? [`Gemini: ${families.gemini.preference}`] : []),
    ...(families.gpt ? [`GPT: ${families.gpt.preference}`] : []),
  ];
  return `${agreement} (${parts.join(", ")})`;
}

// ── Claude judge via Agent SDK ─────────────────────────────────────────────

import { SONNET_DEFAULT } from "../types/models.js";

const DEFAULT_CLAUDE_MODEL = SONNET_DEFAULT;

async function runClaudeJudge(
  planA: string,
  planB: string,
  judgePrompt: string,
  model?: string,
): Promise<FamilyJudgeResult> {
  const prompt = fillJudgePrompt(judgePrompt, planA, planB);
  const selectedModel = model ?? DEFAULT_CLAUDE_MODEL;

  let responseText = "";

  for await (const msg of query({
    prompt,
    options: {
      model: selectedModel,
      maxTurns: 3,
      tools: [],
      permissionMode: "bypassPermissions" as const,
      allowDangerouslySkipPermissions: true,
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
      const textBlocks = (message.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("\n");
      if (textBlocks) {
        responseText += textBlocks;
      }
    }
  }

  if (responseText.length === 0) {
    throw new Error("Claude judge returned an empty response");
  }

  const parsed = extractJsonFromResponse(responseText);
  const planAScore = sumScores(
    parsed.planA as unknown as Record<string, number>,
  );
  const planBScore = sumScores(
    parsed.planB as unknown as Record<string, number>,
  );

  return {
    model: selectedModel,
    planAScore,
    planBScore,
    preference: parsed.overallPreference,
    delta: planBScore - planAScore,
  };
}

// ── Main function ──────────────────────────────────────────────────────────

/**
 * Run a pairwise comparison through all available judge families in parallel.
 *
 * Claude is always required (uses Agent SDK query()).
 * Gemini and GPT are optional — skipped with a console warning when
 * their API keys are not set.
 *
 * @param planA - First plan text
 * @param planB - Second plan text
 * @param judgePrompt - Prompt template with {PLAN_A} and {PLAN_B} placeholders
 * @param comparisonName - Human-readable label for this comparison
 * @param options - Model overrides per family
 * @returns Combined result with per-family scores and agreement level
 */
export async function runMultiFamilyJudge(
  planA: string,
  planB: string,
  judgePrompt: string,
  comparisonName: string,
  options: MultiFamilyOptions = {},
): Promise<MultiFamilyResult> {
  loadEnvFile();

  // Run all families in parallel via Promise.allSettled
  const hasGeminiKey = Boolean(
    process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY,
  );
  const hasGptKey = Boolean(process.env.OPENAI_API_KEY);

  if (!hasGeminiKey) {
    console.warn(
      "[multi-family-judge] GEMINI_API_KEY/GOOGLE_API_KEY not set — skipping Gemini",
    );
  }
  if (!hasGptKey) {
    console.warn("[multi-family-judge] OPENAI_API_KEY not set — skipping GPT");
  }

  const [claudeSettled, geminiSettled, gptSettled] = await Promise.allSettled([
    runClaudeJudge(planA, planB, judgePrompt, options.claudeModel),
    hasGeminiKey
      ? geminiJudge(planA, planB, judgePrompt, { model: options.geminiModel })
      : Promise.reject(new Error("GEMINI_API_KEY not set")),
    hasGptKey
      ? gptJudge(planA, planB, judgePrompt, { model: options.gptModel })
      : Promise.reject(new Error("OPENAI_API_KEY not set")),
  ]);

  // Claude is required — throw if it failed
  if (claudeSettled.status === "rejected") {
    throw new Error(
      `Claude judge failed: ${String((claudeSettled as PromiseRejectedResult).reason)}`,
    );
  }
  const claudeResult = claudeSettled.value;

  // Gemini is optional
  let geminiResult: FamilyJudgeResult | undefined;
  if (geminiSettled.status === "fulfilled") {
    const r = geminiSettled.value;
    const aScore = sumScores(r.planA as unknown as Record<string, number>);
    const bScore = sumScores(r.planB as unknown as Record<string, number>);
    geminiResult = {
      model: options.geminiModel ?? "gemini-2.5-pro",
      planAScore: aScore,
      planBScore: bScore,
      preference: r.overallPreference,
      delta: bScore - aScore,
    };
  } else if (hasGeminiKey) {
    console.warn(
      `[multi-family-judge] Gemini judge failed: ${String((geminiSettled as PromiseRejectedResult).reason)}`,
    );
  }

  // GPT is optional
  let gptResult: FamilyJudgeResult | undefined;
  if (gptSettled.status === "fulfilled") {
    const r = gptSettled.value;
    const aScore = sumScores(r.planA as unknown as Record<string, number>);
    const bScore = sumScores(r.planB as unknown as Record<string, number>);
    gptResult = {
      model: options.gptModel ?? "gpt-4o",
      planAScore: aScore,
      planBScore: bScore,
      preference: r.overallPreference,
      delta: bScore - aScore,
    };
  } else if (hasGptKey) {
    console.warn(
      `[multi-family-judge] GPT judge failed: ${String((gptSettled as PromiseRejectedResult).reason)}`,
    );
  }

  // Compute agreement across available families
  const allPrefs: string[] = [claudeResult.preference];
  if (geminiResult) allPrefs.push(geminiResult.preference);
  if (gptResult) allPrefs.push(gptResult.preference);
  const agreement = computeAgreement(allPrefs);

  const families = {
    claude: claudeResult,
    ...(geminiResult ? { gemini: geminiResult } : {}),
    ...(gptResult ? { gpt: gptResult } : {}),
  } as MultiFamilyResult["families"];

  const summary = buildSummary(families, agreement);

  return {
    comparison: comparisonName,
    families,
    agreement,
    summary,
  };
}
