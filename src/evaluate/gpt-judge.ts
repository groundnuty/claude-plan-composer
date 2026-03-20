/**
 * Cross-family judge using OpenAI GPT API.
 *
 * Third model family for cross-family bias detection
 * (Zheng et al., MT-Bench, NeurIPS 2023).
 *
 * API key: OPENAI_API_KEY environment variable.
 * Default model: gpt-4o (configurable).
 */

import OpenAI from "openai";
import { fillJudgePrompt, extractJsonFromResponse, loadEnvFile } from "./gemini-judge.js";

// ── Types ──────────────────────────────────────────────────────────────────

export interface GptDimensionScores {
  readonly completeness: number;
  readonly actionability: number;
  readonly consistency: number;
  readonly coverageBreadth: number;
  readonly technicalDepth: number;
}

export interface GptJudgeResponse {
  readonly planA: GptDimensionScores;
  readonly planB: GptDimensionScores;
  readonly overallPreference: "A" | "B" | "tie";
  readonly reasoning: string;
}

export interface GptJudgeOptions {
  /** GPT model name (default: "gpt-4o") */
  readonly model?: string;
  /** API key override (default: process.env.OPENAI_API_KEY) */
  readonly apiKey?: string;
}

// ── Main function ──────────────────────────────────────────────────────────

const DEFAULT_MODEL = "gpt-4o";

/**
 * Run a pairwise judge comparison using an OpenAI GPT model.
 *
 * Uses the exact same prompt template as the Claude and Gemini judges —
 * only the model family changes, not the evaluation criteria.
 *
 * @param planA - First plan text
 * @param planB - Second plan text
 * @param judgePrompt - Prompt template with {PLAN_A} and {PLAN_B} placeholders
 * @param options - Model name and API key overrides
 * @returns Parsed judge response with per-dimension scores and preference
 */
export async function gptJudge(
  planA: string,
  planB: string,
  judgePrompt: string,
  options: GptJudgeOptions = {},
): Promise<GptJudgeResponse> {
  // Auto-load .env if key not in environment
  if (!options.apiKey && !process.env.OPENAI_API_KEY) {
    loadEnvFile();
  }

  const apiKey = options.apiKey ?? process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "OPENAI_API_KEY environment variable is not set. " +
        "Set it or pass apiKey in options.",
    );
  }

  const model = options.model ?? DEFAULT_MODEL;
  const prompt = fillJudgePrompt(judgePrompt, planA, planB);

  const client = new OpenAI({ apiKey });
  const response = await client.chat.completions.create({
    model,
    messages: [{ role: "user", content: prompt }],
  });

  const text = response.choices[0]?.message?.content;
  if (!text) {
    throw new Error("GPT returned an empty response");
  }

  return extractJsonFromResponse(text) as unknown as GptJudgeResponse;
}
