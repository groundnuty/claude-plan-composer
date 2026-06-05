/**
 * Cross-family judge using Google Gemini API.
 *
 * Sends the same pairwise judge prompt used for Claude to a Gemini model,
 * enabling same-family bias detection (Zheng et al., MT-Bench, NeurIPS 2023).
 *
 * API key: GEMINI_API_KEY or GOOGLE_API_KEY environment variable.
 * Reads from .env file when scripts are run with --env-file=.env flag.
 * Default model: gemini-2.5-pro (configurable).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { GoogleGenAI } from "@google/genai";

// ── Types ──────────────────────────────────────────────────────────────────

export interface GeminiDimensionScores {
  readonly completeness: number;
  readonly actionability: number;
  readonly consistency: number;
  readonly coverageBreadth: number;
  readonly technicalDepth: number;
}

export interface GeminiJudgeResponse {
  readonly planA: GeminiDimensionScores;
  readonly planB: GeminiDimensionScores;
  readonly overallPreference: "A" | "B" | "tie";
  readonly reasoning: string;
}

export interface GeminiJudgeOptions {
  /** Gemini model name (default: "gemini-2.5-pro" — newest/best available) */
  readonly model?: string;
  /** API key override (default: process.env.GEMINI_API_KEY) */
  readonly apiKey?: string;
}

// ── Helpers ────────────────────────────────────────────────────────────────

/** Fill the judge prompt template with plan texts */
export function fillJudgePrompt(
  template: string,
  planA: string,
  planB: string,
): string {
  return template.replace("{PLAN_A}", planA).replace("{PLAN_B}", planB);
}

/** Extract JSON object from a response that may contain markdown fences */
export function extractJsonFromResponse(text: string): GeminiJudgeResponse {
  const codeBlockMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const captured = codeBlockMatch?.[1];
  const jsonStr = captured !== undefined ? captured.trim() : text.trim();

  const start = jsonStr.indexOf("{");
  const end = jsonStr.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(
      `No JSON object found in Gemini response:\n${text.slice(0, 500)}`,
    );
  }

  const parsed = JSON.parse(jsonStr.slice(start, end + 1));

  // Validate required fields
  if (!parsed.planA || !parsed.planB || !parsed.overallPreference) {
    throw new Error(
      `Gemini response missing required fields (planA, planB, overallPreference):\n${JSON.stringify(parsed).slice(0, 500)}`,
    );
  }

  return parsed as GeminiJudgeResponse;
}

/**
 * Load .env file from project root into process.env (if it exists).
 * Simple key=value parser — no dependency needed.
 */
export function loadEnvFile(envPath?: string): void {
  const filePath = envPath ?? path.resolve(process.cwd(), ".env");
  if (!fs.existsSync(filePath)) return;

  const content = fs.readFileSync(filePath, "utf-8");
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

// ── Main function ──────────────────────────────────────────────────────────

const DEFAULT_MODEL = "gemini-2.5-pro";

/**
 * Run a pairwise judge comparison using a Gemini model.
 *
 * Uses the exact same prompt template as the Claude judge — only the model
 * family changes, not the evaluation criteria.
 *
 * @param planA - First plan text
 * @param planB - Second plan text
 * @param judgePrompt - Prompt template with {PLAN_A} and {PLAN_B} placeholders
 * @param options - Model name and API key overrides
 * @returns Parsed judge response with per-dimension scores and preference
 */
export async function geminiJudge(
  planA: string,
  planB: string,
  judgePrompt: string,
  options: GeminiJudgeOptions = {},
): Promise<GeminiJudgeResponse> {
  // Auto-load .env if key not in environment (parity with gptJudge)
  if (
    !options.apiKey &&
    !process.env.GEMINI_API_KEY &&
    !process.env.GOOGLE_API_KEY
  ) {
    loadEnvFile();
  }

  const apiKey =
    options.apiKey ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY (or GOOGLE_API_KEY) environment variable is not set. " +
        "Set it or pass apiKey in options.",
    );
  }

  const model = options.model ?? DEFAULT_MODEL;
  const prompt = fillJudgePrompt(judgePrompt, planA, planB);

  const ai = new GoogleGenAI({ apiKey });
  const response = await ai.models.generateContent({
    model,
    contents: prompt,
  });

  const text = response.text;
  if (!text) {
    throw new Error("Gemini returned an empty response");
  }

  return extractJsonFromResponse(text);
}
