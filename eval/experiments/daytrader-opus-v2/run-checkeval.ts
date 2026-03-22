/**
 * DayTrader v2 CheckEval — 30-item binary checklist on 3 plans x N judges.
 *
 * Plans: daytrader-c0, daytrader-c3-simple, daytrader-c3-teams
 * Judges: Claude Sonnet (required), Claude Opus (required), Gemini, GPT-4o, o3
 *
 * Usage: npx tsx eval/experiments/daytrader-opus-v2/run-checkeval.ts
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { loadEnvFile } from "../../../src/evaluate/gemini-judge.js";
import {
  JUDGE_PROMPT_TEMPLATE,
  type Checklist,
  type ChecklistResult,
  type ChecklistAnswer,
  parseChecklistResponse,
  computeChecklistStats,
} from "../../../src/evaluate/checkeval.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// -- Configuration --

interface PlanDef {
  readonly id: string;
  readonly path: string;
}

const PLANS: readonly PlanDef[] = [
  { id: "daytrader-c0", path: "eval/experiments/daytrader-opus-v2/c0/plan-baseline.md" },
  { id: "daytrader-c3-simple", path: "eval/experiments/daytrader-opus-v2/c3/merged-plan.md" },
  { id: "daytrader-c3-teams", path: "eval/experiments/daytrader-opus-v2/c3-teams/merged-plan.md" },
] as const;

interface JudgeDef {
  readonly name: string;
  readonly modelId: string;
  readonly family: "claude" | "openai" | "gemini";
  readonly fileName: string;
  readonly required: boolean;
  readonly fallback?: string;
}

const JUDGES: readonly JudgeDef[] = [
  { name: "Claude Sonnet", modelId: "claude-sonnet-4-20250514", family: "claude", fileName: "sonnet", required: true },
  { name: "Claude Opus", modelId: "claude-opus-4-6", family: "claude", fileName: "opus", required: true },
  { name: "Gemini 2.5 Pro", modelId: "gemini-2.5-pro", family: "gemini", fileName: "gemini", required: false },
  { name: "GPT-4o", modelId: "gpt-4o", family: "openai", fileName: "gpt4o", required: false },
  { name: "o3", modelId: "o3", family: "openai", fileName: "o3", required: false, fallback: "o3-mini" },
] as const;

const RESULTS_DIR = join(__dirname, "results", "checkeval");

// -- Prompt formatting --

function formatChecklistText(checklist: Checklist): string {
  return checklist.items
    .map((i) => `${i.id}. [${i.category}] ${i.question}`)
    .join("\n");
}

function buildPrompt(checklist: Checklist, planText: string): string {
  const checklistText = formatChecklistText(checklist);
  return JUDGE_PROMPT_TEMPLATE
    .replace("{CHECKLIST}", checklistText)
    .replace("{PLAN}", planText);
}

// -- Judge callers --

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
  if (text.length === 0) {
    throw new Error(`Agent SDK (${model}) returned an empty response`);
  }
  return text;
}

async function callOpenAI(prompt: string, model: string): Promise<string> {
  const OpenAI = (await import("openai")).default;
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
  const { GoogleGenAI } = await import("@google/genai");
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

// -- Single evaluation --

async function evaluateSingle(
  planDef: PlanDef,
  planText: string,
  checklist: Checklist,
  judge: JudgeDef,
): Promise<ChecklistResult> {
  const prompt = buildPrompt(checklist, planText);

  let responseText: string;
  try {
    responseText = await callJudge(prompt, judge);
  } catch (err) {
    if (judge.fallback && String(err).includes("rate")) {
      console.log(`  WARNING: ${judge.name} rate limit, falling back to ${judge.fallback}`);
      const fallbackJudge: JudgeDef = { ...judge, modelId: judge.fallback };
      responseText = await callJudge(prompt, fallbackJudge);
    } else {
      throw err;
    }
  }

  let items: ChecklistAnswer[];
  try {
    items = parseChecklistResponse(responseText, checklist.totalItems);
  } catch {
    console.log(`  Retry: malformed JSON from ${judge.name}, retrying...`);
    responseText = await callJudge(prompt, judge);
    items = parseChecklistResponse(responseText, checklist.totalItems);
  }

  const score = items.filter((i) => i.answer === "YES").length;

  if (score === checklist.totalItems || score === 0) {
    console.warn(
      `  WARNING: ${planDef.id}/${judge.fileName} scored ${score}/${checklist.totalItems} -- investigate!`,
    );
  }

  return {
    plan: planDef.id,
    judge: judge.modelId,
    items,
    score,
    total: checklist.totalItems,
    percentage: Number(((score / checklist.totalItems) * 100).toFixed(1)),
  };
}

// -- Majority vote --

interface MajorityVote {
  readonly planId: string;
  readonly votes: ReadonlyMap<number, string>;
  readonly score: number;
  readonly total: number;
}

function computeMajorityVotes(
  allResults: readonly ChecklistResult[],
  checklist: Checklist,
  minVotes: number,
): readonly MajorityVote[] {
  const planIds = [...new Set(allResults.map((r) => r.plan))];
  return planIds.map((planId) => {
    const planResults = allResults.filter((r) => r.plan === planId);
    const votes = new Map<number, string>();
    for (const item of checklist.items) {
      const answers = planResults
        .map((r) => r.items.find((ri) => ri.id === item.id)?.answer)
        .filter((a): a is string => a !== undefined);
      const yesCount = answers.filter((a) => a === "YES").length;
      const threshold = Math.ceil(answers.length / 2);
      votes.set(item.id, yesCount >= threshold ? "YES" : "NO");
    }
    const score = [...votes.values()].filter((v) => v === "YES").length;
    return { planId, votes, score, total: checklist.totalItems };
  });
}

// -- Main --

async function main(): Promise<void> {
  loadEnvFile();

  // Load checklist
  const checklistPath = join(__dirname, "..", "..", "checkeval", "checklist.json");
  const checklistRaw = await readFile(checklistPath, "utf-8");
  const checklist: Checklist = JSON.parse(checklistRaw) as Checklist;
  console.log(`Loaded checklist: ${checklist.totalItems} items in ${checklist.categories.length} categories\n`);

  const repoRoot = resolve(__dirname, "../../..");

  // Load plans
  const planTexts = new Map<string, string>();
  for (const plan of PLANS) {
    const fullPath = join(repoRoot, plan.path);
    if (!existsSync(fullPath)) {
      console.error(`ERROR: Plan not found: ${fullPath}`);
      process.exit(1);
    }
    const text = await readFile(fullPath, "utf-8");
    planTexts.set(plan.id, text);
    console.log(`Loaded plan: ${plan.id} (${text.length} chars)`);
  }
  console.log("");

  // Create results dirs
  for (const plan of PLANS) {
    await mkdir(join(RESULTS_DIR, plan.id), { recursive: true });
  }

  const allResults: ChecklistResult[] = [];

  for (const judge of JUDGES) {
    console.log(`\n=== Judge: ${judge.name} (${judge.modelId}) ===\n`);

    if (judge.family === "openai" && !process.env.OPENAI_API_KEY) {
      console.log(`  SKIP: OPENAI_API_KEY not set, skipping ${judge.name}`);
      continue;
    }
    if (
      judge.family === "gemini" &&
      !process.env.GEMINI_API_KEY &&
      !process.env.GOOGLE_API_KEY
    ) {
      console.log(`  SKIP: GEMINI_API_KEY not set, skipping ${judge.name}`);
      continue;
    }

    for (const plan of PLANS) {
      const resultPath = join(RESULTS_DIR, plan.id, `${judge.fileName}.json`);

      if (existsSync(resultPath)) {
        console.log(`  ${plan.id}: already evaluated, loading...`);
        const existing = JSON.parse(await readFile(resultPath, "utf-8")) as ChecklistResult;
        allResults.push(existing);
        continue;
      }

      console.log(`  ${plan.id}: evaluating...`);
      const planText = planTexts.get(plan.id);
      if (!planText) {
        console.error(`  ERROR: Plan text not found for ${plan.id}`);
        continue;
      }

      try {
        const result = await evaluateSingle(plan, planText, checklist, judge);
        await writeFile(resultPath, JSON.stringify(result, null, 2) + "\n");
        allResults.push(result);
        console.log(`  ${plan.id}: ${result.score}/${result.total} (${result.percentage}%)`);
      } catch (err) {
        if (judge.required) {
          console.error(`  FATAL: Required judge ${judge.name} failed on ${plan.id}:`, err);
          process.exit(1);
        }
        console.error(`  ERROR: ${judge.name} failed on ${plan.id}:`, err);
      }
    }
  }

  console.log(`\n=== Computing summary (${allResults.length} results) ===\n`);

  const majorityVotes = computeMajorityVotes(allResults, checklist, 2);

  // Summary JSON
  const summaryJson = {
    totalRuns: allResults.length,
    judges: JUDGES.filter((j) => allResults.some((r) => r.judge === j.modelId)).map((j) => j.modelId),
    plans: PLANS.map((p) => p.id),
    perPlanMajority: Object.fromEntries(
      majorityVotes.map((mv) => [
        mv.planId,
        {
          score: mv.score,
          total: mv.total,
          percentage: Number(((mv.score / mv.total) * 100).toFixed(1)),
        },
      ]),
    ),
    perPlanRaw: Object.fromEntries(
      PLANS.map((p) => {
        const planResults = allResults.filter((r) => r.plan === p.id);
        return [
          p.id,
          Object.fromEntries(planResults.map((r) => [r.judge, { score: r.score, total: r.total, percentage: r.percentage }])),
        ];
      }),
    ),
  };

  await writeFile(join(RESULTS_DIR, "summary.json"), JSON.stringify(summaryJson, null, 2) + "\n");

  // Summary markdown
  const planIds = PLANS.map((p) => p.id);
  const activeJudges = JUDGES.filter((j) => allResults.some((r) => r.judge === j.modelId));

  let md = "# DayTrader v2 CheckEval Results\n\n";
  md += `${activeJudges.length} judges x ${PLANS.length} plans = ${allResults.length} evaluation runs\n`;
  md += `Checklist: ${checklist.totalItems} items in ${checklist.categories.length} categories\n\n`;

  // Per-plan majority scores
  md += "## Per-Plan Scores (Majority Vote)\n\n";
  md += "| Plan | YES | NO | Score | % |\n";
  md += "|------|-----|-----|-------|-----|\n";
  for (const mv of majorityVotes) {
    const no = mv.total - mv.score;
    const pct = ((mv.score / mv.total) * 100).toFixed(1);
    md += `| ${mv.planId} | ${mv.score} | ${no} | ${mv.score}/${mv.total} | ${pct}% |\n`;
  }
  md += "\n";

  // Raw per-judge scores
  md += "## Raw Per-Judge Scores\n\n";
  const judgeHeaders = activeJudges.map((j) => j.fileName);
  md += `| Plan | ${judgeHeaders.join(" | ")} | Avg |\n`;
  md += `|------|${judgeHeaders.map(() => "------").join("|")}|-----|\n`;
  for (const planId of planIds) {
    const planResults = allResults.filter((r) => r.plan === planId);
    const scores = activeJudges.map((j) => {
      const r = planResults.find((pr) => pr.judge === j.modelId);
      return r ? `${r.score}` : "-";
    });
    const numericScores = planResults.map((r) => r.score);
    const avg = numericScores.length > 0
      ? (numericScores.reduce((a, b) => a + b, 0) / numericScores.length).toFixed(1)
      : "-";
    md += `| ${planId} | ${scores.join(" | ")} | ${avg} |\n`;
  }
  md += "\n";

  // Per-category breakdown
  md += "## Per-Category Breakdown (Majority Vote)\n\n";
  const categories = checklist.categories;
  md += `| Category | ${planIds.join(" | ")} |\n`;
  md += `|----------|${planIds.map(() => "------").join("|")}|\n`;
  for (const cat of categories) {
    const catItems = checklist.items.filter((i) => i.category === cat);
    const planScores = planIds.map((planId) => {
      const mv = majorityVotes.find((v) => v.planId === planId);
      if (!mv) return "-";
      const yesCount = catItems.filter((i) => mv.votes.get(i.id) === "YES").length;
      return `${yesCount}/${catItems.length}`;
    });
    md += `| ${cat} | ${planScores.join(" | ")} |\n`;
  }
  md += "\n";

  await writeFile(join(RESULTS_DIR, "summary.md"), md);
  console.log("Saved summary.md and summary.json");
  console.log(md);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
