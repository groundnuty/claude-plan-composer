/**
 * CheckEval for DeepFRI v7 — Run 35-item specificity binary checklist on 3 plans x 5 judges.
 *
 * Plans: c0-v7, c3-simple-v7, c3-full-harness-v7
 * Judges: Claude Sonnet, Claude Opus, Gemini 2.5 Pro, GPT-4o, o3
 *
 * Usage: npx tsx eval/experiments/deepfri-opus-v7/run-checkeval.ts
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
  computeChecklistStats,
} from "../../../src/evaluate/checkeval.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Configuration ─────────────────────────────────────────────────────────

interface PlanDef {
  readonly id: string;
  readonly path: string;
}

const PLANS: readonly PlanDef[] = [
  {
    id: "deepfri-v7-c0",
    path: "eval/experiments/deepfri-opus-v7/c0/plan-baseline.md",
  },
  {
    id: "deepfri-v7-c3-simple",
    path: "eval/experiments/deepfri-opus-v7/c3-simple/merged-plan.md",
  },
  {
    id: "deepfri-v7-c3-full-harness",
    path: "eval/experiments/deepfri-opus-v7/c3-full-harness/merged-plan.md",
  },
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

const RESULTS_DIR = join(__dirname, "results", "checkeval");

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

// ── Single evaluation ─────────────────────────────────────────────────────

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
      `  WARNING: ${planDef.id}/${judge.fileName} scored ${score}/${checklist.totalItems} — investigate!`,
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

// ── Summary generation ────────────────────────────────────────────────────

interface MajorityVote {
  readonly planId: string;
  readonly votes: ReadonlyMap<number, string>;
  readonly score: number;
  readonly total: number;
}

function computeMajorityVotes(
  allResults: readonly ChecklistResult[],
  checklist: Checklist,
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

interface AgreementBucket {
  readonly fiveOfFive: number;
  readonly fourOfFive: number;
  readonly threeOfFive: number;
  readonly twoOrLess: number;
  readonly total: number;
}

function computeAgreementBuckets(
  allResults: readonly ChecklistResult[],
  checklist: Checklist,
): AgreementBucket {
  const planIds = [...new Set(allResults.map((r) => r.plan))];
  let fiveOfFive = 0;
  let fourOfFive = 0;
  let threeOfFive = 0;
  let twoOrLess = 0;
  let total = 0;

  for (const planId of planIds) {
    const planResults = allResults.filter((r) => r.plan === planId);
    for (const item of checklist.items) {
      const answers = planResults
        .map((r) => r.items.find((ri) => ri.id === item.id)?.answer)
        .filter((a): a is string => a !== undefined);
      if (answers.length === 0) continue;
      total++;
      const yesCount = answers.filter((a) => a === "YES").length;
      const maxAgreement = Math.max(yesCount, answers.length - yesCount);
      if (maxAgreement >= 5) fiveOfFive++;
      else if (maxAgreement === 4) fourOfFive++;
      else if (maxAgreement === 3) threeOfFive++;
      else twoOrLess++;
    }
  }

  return { fiveOfFive, fourOfFive, threeOfFive, twoOrLess, total };
}

function generateSummaryMarkdown(
  allResults: readonly ChecklistResult[],
  checklist: Checklist,
  majorityVotes: readonly MajorityVote[],
  agreement: AgreementBucket,
): string {
  const lines: string[] = [];
  lines.push(
    "# CheckEval — DeepFRI v7 (Full Harness + Question Lenses)\n",
  );
  lines.push(
    `${allResults.length} evaluation runs (${JUDGES.length} judges x ${PLANS.length} plans)`,
  );
  lines.push(
    `Checklist: ${checklist.totalItems} items in ${checklist.categories.length} categories\n`,
  );

  // Section 1: Majority vote
  lines.push("## 1. Per-Plan Scores (Majority Vote)\n");
  lines.push("| Plan | YES | NO | Score | % |");
  lines.push("|------|-----|-----|-------|-----|");
  for (const mv of majorityVotes) {
    const no = mv.total - mv.score;
    const pct = ((mv.score / mv.total) * 100).toFixed(1);
    lines.push(
      `| ${mv.planId} | ${mv.score} | ${no} | ${mv.score}/${mv.total} | ${pct}% |`,
    );
  }
  lines.push("");

  // Raw per-judge scores
  const planIds = [...new Set(allResults.map((r) => r.plan))];
  const availableJudges = JUDGES.filter((j) =>
    allResults.some((r) => r.judge === j.modelId),
  );
  lines.push("### Raw Per-Judge Scores\n");
  const judgeHeaders = availableJudges.map((j) => j.fileName);
  lines.push(`| Plan | ${judgeHeaders.join(" | ")} | Avg |`);
  lines.push(
    `|------|${judgeHeaders.map(() => "------").join("|")}|-----|`,
  );
  for (const planId of planIds) {
    const planResults = allResults.filter((r) => r.plan === planId);
    const scores = availableJudges.map((j) => {
      const r = planResults.find((pr) => pr.judge === j.modelId);
      return r ? `${r.score}` : "-";
    });
    const numericScores = planResults.map((r) => r.score);
    const avg =
      numericScores.length > 0
        ? (
            numericScores.reduce((a, b) => a + b, 0) / numericScores.length
          ).toFixed(1)
        : "-";
    lines.push(`| ${planId} | ${scores.join(" | ")} | ${avg} |`);
  }
  lines.push("");

  // Section 2: Per-category
  lines.push("## 2. Per-Category Breakdown (Majority Vote)\n");
  const categories = checklist.categories;
  lines.push(`| Category | ${planIds.join(" | ")} |`);
  lines.push(`|----------|${planIds.map(() => "------").join("|")}|`);
  for (const cat of categories) {
    const catItems = checklist.items.filter((i) => i.category === cat);
    const planScores = planIds.map((pId) => {
      const mv = majorityVotes.find((v) => v.planId === pId);
      if (!mv) return "-";
      const yesCount = catItems.filter(
        (i) => mv.votes.get(i.id) === "YES",
      ).length;
      return `${yesCount}/${catItems.length}`;
    });
    lines.push(`| ${cat} | ${planScores.join(" | ")} |`);
  }
  lines.push("");

  // Section 3: Agreement
  lines.push("## 3. Inter-Judge Agreement\n");
  lines.push("| Agreement Level | Count | % |");
  lines.push("|-----------------|-------|-----|");
  const pct = (n: number) =>
    agreement.total > 0
      ? ((n / agreement.total) * 100).toFixed(1)
      : "0.0";
  lines.push(
    `| 5/5 (unanimous) | ${agreement.fiveOfFive} | ${pct(agreement.fiveOfFive)}% |`,
  );
  lines.push(
    `| 4/5 | ${agreement.fourOfFive} | ${pct(agreement.fourOfFive)}% |`,
  );
  lines.push(
    `| 3/5 | ${agreement.threeOfFive} | ${pct(agreement.threeOfFive)}% |`,
  );
  lines.push(
    `| <= 2/5 (split) | ${agreement.twoOrLess} | ${pct(agreement.twoOrLess)}% |`,
  );
  lines.push(`| **Total** | **${agreement.total}** | |`);
  lines.push("");

  // Section 4: Discriminating items
  lines.push(
    "## 4. Discriminating Items (C0=NO, any C3=YES by majority vote)\n",
  );

  const discItems: {
    readonly id: number;
    readonly category: string;
    readonly question: string;
    readonly c0: string;
    readonly c3s: string;
    readonly c3fh: string;
  }[] = [];

  for (const item of checklist.items) {
    const getMv = (planId: string): string => {
      const mv = majorityVotes.find((v) => v.planId === planId);
      return mv?.votes.get(item.id) ?? "N/A";
    };
    const c0 = getMv("deepfri-v7-c0");
    const c3s = getMv("deepfri-v7-c3-simple");
    const c3fh = getMv("deepfri-v7-c3-full-harness");

    if (c0 === "NO" && (c3s === "YES" || c3fh === "YES")) {
      discItems.push({
        id: item.id,
        category: item.category,
        question:
          item.question.slice(0, 80) +
          (item.question.length > 80 ? "..." : ""),
        c0,
        c3s,
        c3fh,
      });
    }
  }

  if (discItems.length > 0) {
    lines.push(
      "| # | Category | Question | C0 | C3-simple | C3-full-harness |",
    );
    lines.push(
      "|---|----------|----------|----|-----------|-----------------|",
    );
    for (const d of discItems) {
      lines.push(
        `| ${d.id} | ${d.category} | ${d.question} | ${d.c0} | ${d.c3s} | ${d.c3fh} |`,
      );
    }
  } else {
    lines.push("No discriminating items found.\n");
  }
  lines.push("");

  return lines.join("\n");
}

// ── Main ──────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  // Load environment
  loadEnvFile();

  // Load checklist
  const checklistPath = join(
    __dirname,
    "..",
    "..",
    "checkeval",
    "specificity",
    "deepfri",
    "checklist.json",
  );
  const checklistRaw = await readFile(checklistPath, "utf-8");
  const checklist: Checklist = JSON.parse(checklistRaw) as Checklist;
  console.log(
    `Loaded checklist: ${checklist.totalItems} items in ${checklist.categories.length} categories\n`,
  );

  // Find repo root for plan paths
  const repoRoot = resolve(__dirname, "../../..");

  // Load all plans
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

  // Create results directories
  for (const plan of PLANS) {
    await mkdir(join(RESULTS_DIR, plan.id), { recursive: true });
  }

  // Run evaluations sequentially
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

    for (const plan of PLANS) {
      const resultPath = join(
        RESULTS_DIR,
        plan.id,
        `${judge.fileName}.json`,
      );

      if (existsSync(resultPath)) {
        console.log(`  ${plan.id}: already evaluated, loading...`);
        const existing = JSON.parse(
          await readFile(resultPath, "utf-8"),
        ) as ChecklistResult;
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
        const result = await evaluateSingle(
          plan,
          planText,
          checklist,
          judge,
        );
        await writeFile(
          resultPath,
          JSON.stringify(result, null, 2) + "\n",
        );
        allResults.push(result);
        console.log(
          `  ${plan.id}: ${result.score}/${result.total} (${result.percentage}%)`,
        );
      } catch (err) {
        if (judge.required) {
          console.error(
            `  FATAL: Required judge ${judge.name} failed on ${plan.id}:`,
            err,
          );
          process.exit(1);
        }
        console.error(
          `  ERROR: ${judge.name} failed on ${plan.id}:`,
          err,
        );
      }
    }
  }

  console.log(
    `\n=== Computing summary (${allResults.length} results) ===\n`,
  );

  const stats = computeChecklistStats(allResults, checklist);
  const majorityVotes = computeMajorityVotes(allResults, checklist);
  const agreement = computeAgreementBuckets(allResults, checklist);

  // Summary JSON
  const summaryJson = {
    totalRuns: allResults.length,
    judges: JUDGES.map((j) => j.modelId),
    plans: PLANS.map((p) => p.id),
    perPlanMajority: Object.fromEntries(
      majorityVotes.map((mv) => [
        mv.planId,
        {
          score: mv.score,
          total: mv.total,
          percentage: Number(
            ((mv.score / mv.total) * 100).toFixed(1),
          ),
        },
      ]),
    ),
    perPlanRaw: stats.perPlan,
    agreement: {
      fiveOfFive: agreement.fiveOfFive,
      fourOfFive: agreement.fourOfFive,
      threeOfFive: agreement.threeOfFive,
      twoOrLess: agreement.twoOrLess,
      total: agreement.total,
    },
    perCategory: stats.perCategory,
  };

  await writeFile(
    join(RESULTS_DIR, "summary.json"),
    JSON.stringify(summaryJson, null, 2) + "\n",
  );
  console.log("Saved summary.json");

  const md = generateSummaryMarkdown(
    allResults,
    checklist,
    majorityVotes,
    agreement,
  );
  await writeFile(join(RESULTS_DIR, "summary.md"), md + "\n");
  console.log("Saved summary.md");

  console.log("\n" + md);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
