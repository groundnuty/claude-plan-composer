/**
 * CheckEval for C0-enriched plan — 35-item specificity binary checklist, 5 judges.
 *
 * Judges: Claude Sonnet, Claude Opus, Gemini 2.5 Pro, GPT-4o, o3
 *
 * Usage: npx tsx eval/experiments/daytrader-opus-v8/run-ablation-checkeval.ts
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";
import OpenAI from "openai";
import { GoogleGenAI } from "@google/genai";
import { loadEnvFile } from "../../../src/evaluate/gemini-judge.js";
import {
  JUDGE_PROMPT_TEMPLATE,
  type Checklist,
  type ChecklistResult,
  type ChecklistAnswer,
  parseChecklistResponse,
} from "../../../src/evaluate/checkeval.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Configuration ─────────────────────────────────────────────────────────

interface PlanDef {
  readonly id: string;
  readonly path: string;
}

const PLAN: PlanDef = {
  id: "daytrader-v8-c0-enriched",
  path: "eval/experiments/daytrader-opus-v8/c0-enriched/plan-enriched.md",
};

interface JudgeDef {
  readonly name: string;
  readonly modelId: string;
  readonly family: "claude" | "openai" | "gemini";
  readonly fileName: string;
  readonly required: boolean;
  readonly fallback?: string;
}

const JUDGES: readonly JudgeDef[] = [
  {
    name: "Claude Sonnet",
    modelId: "claude-sonnet-4-20250514",
    family: "claude",
    fileName: "sonnet",
    required: true,
  },
  {
    name: "Claude Opus",
    modelId: "claude-opus-4-6",
    family: "claude",
    fileName: "opus",
    required: true,
  },
  {
    name: "Gemini 2.5 Pro",
    modelId: "gemini-2.5-pro",
    family: "gemini",
    fileName: "gemini",
    required: false,
  },
  {
    name: "GPT-4o",
    modelId: "gpt-4o",
    family: "openai",
    fileName: "gpt4o",
    required: false,
  },
  {
    name: "o3",
    modelId: "o3",
    family: "openai",
    fileName: "o3",
    required: false,
    fallback: "o3-mini",
  },
] as const;

const RESULTS_DIR = join(__dirname, "results", "specificity");

// ── Prompt formatting ─────────────────────────────────────────────────────

function formatChecklistText(checklist: Checklist): string {
  return checklist.items
    .map((i) => `${i.id}. [${i.category}] ${i.question}`)
    .join("\n");
}

function buildPrompt(checklist: Checklist, planText: string): string {
  const checklistText = formatChecklistText(checklist);
  return JUDGE_PROMPT_TEMPLATE.replace("{CHECKLIST}", checklistText).replace(
    "{PLAN}",
    planText,
  );
}

// ── Judge callers ─────────────────────────────────────────────────────────

async function callClaude(prompt: string, model: string): Promise<string> {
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
      if (blocks) text += blocks;
    }
  }
  if (text.length === 0) {
    throw new Error(`Agent SDK (${model}) returned an empty response`);
  }
  return text;
}

async function callOpenAI(prompt: string, model: string): Promise<string> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY not set");
  const client = new OpenAI({ apiKey });
  const response = await client.chat.completions.create({
    model,
    messages: [{ role: "user", content: prompt }],
  });
  const text = response.choices[0]?.message?.content ?? "";
  if (!text) throw new Error(`OpenAI (${model}) returned an empty response`);
  return text;
}

async function callGemini(prompt: string, model: string): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY (or GOOGLE_API_KEY) not set");
  const ai = new GoogleGenAI({ apiKey });
  const response = await ai.models.generateContent({
    model,
    contents: prompt,
  });
  const text = response.text ?? "";
  if (!text) throw new Error(`Gemini (${model}) returned an empty response`);
  return text;
}

async function callJudge(prompt: string, judge: JudgeDef): Promise<string> {
  switch (judge.family) {
    case "claude":
      return callClaude(prompt, judge.modelId);
    case "openai":
      return callOpenAI(prompt, judge.modelId);
    case "gemini":
      return callGemini(prompt, judge.modelId);
  }
}

// ── Main ──────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  loadEnvFile();

  const checklistPath = join(
    __dirname,
    "..",
    "..",
    "checkeval",
    "specificity",
    "daytrader",
    "checklist.json",
  );
  const checklistRaw = await readFile(checklistPath, "utf-8");
  const checklist: Checklist = JSON.parse(checklistRaw) as Checklist;
  console.log(
    `Loaded checklist: ${checklist.totalItems} items in ${checklist.categories.length} categories\n`,
  );

  const repoRoot = resolve(__dirname, "../../..");
  const fullPath = join(repoRoot, PLAN.path);
  if (!existsSync(fullPath)) {
    console.error(`ERROR: Plan not found: ${fullPath}`);
    process.exit(1);
  }
  const planText = await readFile(fullPath, "utf-8");
  console.log(`Loaded plan: ${PLAN.id} (${planText.length} chars)\n`);

  const planDir = join(RESULTS_DIR, PLAN.id);
  await mkdir(planDir, { recursive: true });

  const allResults: ChecklistResult[] = [];

  for (const judge of JUDGES) {
    console.log(`\n=== Judge: ${judge.name} (${judge.modelId}) ===\n`);

    if (judge.family === "openai" && !process.env.OPENAI_API_KEY) {
      console.log(
        `  SKIP: OPENAI_API_KEY not set, skipping ${judge.name}`,
      );
      continue;
    }
    if (
      judge.family === "gemini" &&
      !process.env.GEMINI_API_KEY &&
      !process.env.GOOGLE_API_KEY
    ) {
      console.log(
        `  SKIP: GEMINI_API_KEY not set, skipping ${judge.name}`,
      );
      continue;
    }

    const resultPath = join(planDir, `${judge.fileName}.json`);

    if (existsSync(resultPath)) {
      console.log(`  ${PLAN.id}: already evaluated, loading...`);
      const existing = JSON.parse(
        await readFile(resultPath, "utf-8"),
      ) as ChecklistResult;
      allResults.push(existing);
      continue;
    }

    console.log(`  ${PLAN.id}: evaluating...`);
    const prompt = buildPrompt(checklist, planText);

    try {
      let responseText: string;
      try {
        responseText = await callJudge(prompt, judge);
      } catch (err) {
        if (judge.fallback && String(err).includes("rate")) {
          console.log(
            `  WARNING: ${judge.name} rate limit hit, falling back to ${judge.fallback}`,
          );
          const fallbackJudge: JudgeDef = { ...judge, modelId: judge.fallback };
          responseText = await callJudge(prompt, fallbackJudge);
        } else {
          throw err;
        }
      }

      let items: ChecklistAnswer[];
      try {
        items = parseChecklistResponse(responseText, checklist.totalItems);
      } catch (_firstErr) {
        console.log(`  Retry: malformed JSON from ${judge.name}, retrying...`);
        responseText = await callJudge(prompt, judge);
        items = parseChecklistResponse(responseText, checklist.totalItems);
      }

      const score = items.filter((i) => i.answer === "YES").length;
      if (score === checklist.totalItems || score === 0) {
        console.warn(
          `  WARNING: ${PLAN.id}/${judge.fileName} scored ${score}/${checklist.totalItems} — investigate!`,
        );
      }

      const result: ChecklistResult = {
        plan: PLAN.id,
        judge: judge.modelId,
        items,
        score,
        total: checklist.totalItems,
        percentage: Number(((score / checklist.totalItems) * 100).toFixed(1)),
      };

      await writeFile(resultPath, JSON.stringify(result, null, 2) + "\n");
      allResults.push(result);
      console.log(
        `  ${PLAN.id}: ${result.score}/${result.total} (${result.percentage}%)`,
      );
    } catch (err) {
      if (judge.required) {
        console.error(
          `  FATAL: Required judge ${judge.name} failed on ${PLAN.id}:`,
          err,
        );
        process.exit(1);
      }
      console.error(
        `  ERROR: ${judge.name} failed on ${PLAN.id}:`,
        err,
      );
    }
  }

  // Compute majority vote
  const votes = new Map<number, string>();
  for (const item of checklist.items) {
    const answers = allResults
      .map((r) => r.items.find((ri) => ri.id === item.id)?.answer)
      .filter((a): a is string => a !== undefined);
    const yesCount = answers.filter((a) => a === "YES").length;
    const threshold = Math.ceil(answers.length / 2);
    votes.set(item.id, yesCount >= threshold ? "YES" : "NO");
  }
  const majorityScore = [...votes.values()].filter((v) => v === "YES").length;

  console.log(`\n=== RESULTS ===`);
  console.log(`Judges completed: ${allResults.length}`);
  console.log(`Majority vote: ${majorityScore}/${checklist.totalItems}`);
  console.log(`Raw scores: ${allResults.map((r) => `${r.judge.split("-").pop()}=${r.score}`).join(", ")}`);

  // Write summary
  const summary = {
    plan: PLAN.id,
    judgesCompleted: allResults.length,
    majorityVote: {
      score: majorityScore,
      total: checklist.totalItems,
      percentage: Number(((majorityScore / checklist.totalItems) * 100).toFixed(1)),
    },
    rawScores: Object.fromEntries(
      allResults.map((r) => [r.judge, { score: r.score, total: r.total, percentage: r.percentage }]),
    ),
  };

  await writeFile(
    join(planDir, "summary.json"),
    JSON.stringify(summary, null, 2) + "\n",
  );
  console.log(`\nSaved to: ${planDir}/`);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
