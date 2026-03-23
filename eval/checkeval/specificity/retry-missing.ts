/**
 * Retry missing judge evaluations for CheckEval v2 specificity.
 * Reads existing checklists, retries failed judge calls with more retries.
 *
 * Usage: devbox run -- npx tsx eval/checkeval/specificity/retry-missing.ts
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
  type Checklist,
  type ChecklistResult,
  type ChecklistAnswer,
  parseChecklistResponse,
} from "../../../src/evaluate/checkeval.js";
import {
  TASKS,
  JUDGES,
  buildStrictJudgePrompt,
  type TaskDef,
  type JudgeDef,
} from "./config.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MAX_RETRIES = 4;

function findEnvFile(): string | undefined {
  let dir = process.cwd();
  for (let i = 0; i < 10; i++) {
    const candidate = resolve(dir, ".env");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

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
        readonly content?: readonly { readonly type: string; readonly text?: string }[];
      };
      const blocks = (message.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("\n");
      if (blocks) text += blocks;
    }
  }
  if (text.length === 0) throw new Error(`Agent SDK (${model}) returned empty`);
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
  if (!text) throw new Error(`OpenAI (${model}) returned empty`);
  return text;
}

async function callGemini(prompt: string, model: string): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY not set");
  const ai = new GoogleGenAI({ apiKey });
  const response = await ai.models.generateContent({
    model,
    contents: prompt,
  });
  const text = response.text ?? "";
  if (!text) throw new Error(`Gemini (${model}) returned empty`);
  return text;
}

async function callJudge(prompt: string, judge: JudgeDef): Promise<string> {
  switch (judge.family) {
    case "claude": return callClaude(prompt, judge.modelId);
    case "openai": return callOpenAI(prompt, judge.modelId);
    case "gemini": return callGemini(prompt, judge.modelId);
  }
}

async function evaluateWithRetries(
  planId: string,
  planText: string,
  checklist: Checklist,
  judge: JudgeDef,
): Promise<ChecklistResult | null> {
  const checklistText = checklist.items
    .map((i) => `${i.id}. [${i.category}] ${i.question}`)
    .join("\n");

  // Add explicit JSON-only instruction to help flaky models
  const prompt = buildStrictJudgePrompt(checklistText, planText) +
    "\n\nIMPORTANT: Output ONLY a valid JSON object. No markdown, no explanatory text before or after the JSON.";

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      let modelId = judge.modelId;
      if (attempt >= 3 && judge.fallback) {
        console.log(`    Attempt ${attempt}: using fallback ${judge.fallback}`);
        modelId = judge.fallback;
      }

      const activeJudge: JudgeDef = { ...judge, modelId };
      const responseText = await callJudge(prompt, activeJudge);
      const items = parseChecklistResponse(responseText, checklist.totalItems);
      const score = items.filter((i) => i.answer === "YES").length;

      return {
        plan: planId,
        judge: judge.modelId,
        items,
        score,
        total: checklist.totalItems,
        percentage: Number(((score / checklist.totalItems) * 100).toFixed(1)),
      };
    } catch (err) {
      console.log(`    Attempt ${attempt}/${MAX_RETRIES} failed: ${String(err).slice(0, 100)}`);
      if (attempt === MAX_RETRIES) {
        console.error(`    GIVING UP on ${planId}/${judge.fileName} after ${MAX_RETRIES} attempts`);
        return null;
      }
    }
  }
  return null;
}

async function main(): Promise<void> {
  const envPath = findEnvFile();
  if (envPath) {
    loadEnvFile(envPath);
    console.log(`Loaded .env from ${envPath}`);
  } else {
    loadEnvFile();
  }

  const repoRoot = resolve(__dirname, "../../..");
  let retried = 0;
  let succeeded = 0;

  for (const task of TASKS) {
    const taskDir = join(__dirname, task.name);
    const checklistPath = join(taskDir, "checklist.json");
    if (!existsSync(checklistPath)) {
      console.log(`SKIP: No checklist for ${task.name}`);
      continue;
    }
    const checklist: Checklist = JSON.parse(await readFile(checklistPath, "utf-8"));

    const planTexts = new Map<string, string>();
    for (const plan of task.plans) {
      const fullPath = join(repoRoot, plan.path);
      planTexts.set(plan.id, await readFile(fullPath, "utf-8"));
    }

    for (const judge of JUDGES) {
      if (judge.family === "openai" && !process.env.OPENAI_API_KEY) continue;
      if (judge.family === "gemini" && !process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY) continue;

      for (const plan of task.plans) {
        const resultsDir = join(taskDir, "results", plan.id);
        await mkdir(resultsDir, { recursive: true });
        const resultPath = join(resultsDir, `${judge.fileName}.json`);

        if (existsSync(resultPath)) continue;

        retried++;
        console.log(`\nRetrying: ${plan.id} / ${judge.fileName}`);
        const planText = planTexts.get(plan.id);
        if (!planText) continue;

        const result = await evaluateWithRetries(plan.id, planText, checklist, judge);
        if (result) {
          await writeFile(resultPath, JSON.stringify(result, null, 2) + "\n");
          succeeded++;
          console.log(`  SUCCESS: ${result.score}/${result.total} (${result.percentage}%)`);
        }
      }
    }
  }

  console.log(`\nRetried ${retried} evaluations, ${succeeded} succeeded, ${retried - succeeded} still missing`);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
