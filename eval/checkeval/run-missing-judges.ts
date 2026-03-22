/**
 * Run missing CheckEval judges (Gemini, GPT-4o, o3) on DayTrader v2 and DeepFRI v6.
 *
 * Produces 18 new JSON result files (3 judge families x 6 plans).
 * Then regenerates summary.json and summary.md for each experiment with all 5 judges.
 *
 * Usage: npx tsx eval/checkeval/run-missing-judges.ts
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import OpenAI from "openai";
import { GoogleGenAI } from "@google/genai";
import { loadEnvFile } from "../../src/evaluate/gemini-judge.js";
import {
  JUDGE_PROMPT_TEMPLATE,
  type Checklist,
  type ChecklistResult,
  type ChecklistAnswer,
  parseChecklistResponse,
  computeChecklistStats,
} from "../../src/evaluate/checkeval.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Configuration ─────────────────────────────────────────────────────────

interface PlanDef {
  readonly id: string;
  readonly path: string;
  readonly experiment: "daytrader" | "deepfri";
}

const PLANS: readonly PlanDef[] = [
  // DayTrader v2
  { id: "daytrader-c0", path: "eval/experiments/daytrader-opus-v2/c0/plan-baseline.md", experiment: "daytrader" },
  { id: "daytrader-c3-simple", path: "eval/experiments/daytrader-opus-v2/c3/merged-plan.md", experiment: "daytrader" },
  { id: "daytrader-c3-teams", path: "eval/experiments/daytrader-opus-v2/c3-teams/merged-plan.md", experiment: "daytrader" },
  // DeepFRI v6
  { id: "deepfri-v6-c0", path: "eval/experiments/deepfri-opus-v6/c0/plan-baseline.md", experiment: "deepfri" },
  { id: "deepfri-v6-c3-simple", path: "eval/experiments/deepfri-opus-v6/c3/merged-plan.md", experiment: "deepfri" },
  { id: "deepfri-v6-c3-teams", path: "eval/experiments/deepfri-opus-v6/c3-teams/merged-plan.md", experiment: "deepfri" },
] as const;

interface JudgeDef {
  readonly name: string;
  readonly modelId: string;
  readonly family: "openai" | "gemini";
  readonly fileName: string;
  readonly fallback?: string;
}

/** Only the 3 missing judge families — sonnet and opus already exist. */
const MISSING_JUDGES: readonly JudgeDef[] = [
  { name: "Gemini 2.5 Pro", modelId: "gemini-2.5-pro", family: "gemini", fileName: "gemini" },
  { name: "GPT-4o", modelId: "gpt-4o", family: "openai", fileName: "gpt4o" },
  { name: "o3", modelId: "o3", family: "openai", fileName: "o3", fallback: "o3-mini" },
] as const;

/** All 5 judge families for summary regeneration. */
interface FullJudgeDef {
  readonly name: string;
  readonly modelId: string;
  readonly fileName: string;
}

const ALL_JUDGES: readonly FullJudgeDef[] = [
  { name: "Claude Sonnet", modelId: "claude-sonnet-4-20250514", fileName: "sonnet" },
  { name: "Claude Opus", modelId: "claude-opus-4-6", fileName: "opus" },
  { name: "Gemini 2.5 Pro", modelId: "gemini-2.5-pro", fileName: "gemini" },
  { name: "GPT-4o", modelId: "gpt-4o", fileName: "gpt4o" },
  { name: "o3", modelId: "o3", fileName: "o3" },
] as const;

function getResultsDir(plan: PlanDef): string {
  const repoRoot = resolve(__dirname, "../..");
  if (plan.experiment === "daytrader") {
    return join(repoRoot, "eval/experiments/daytrader-opus-v2/results/checkeval");
  }
  return join(repoRoot, "eval/experiments/deepfri-opus-v6/results/checkeval");
}

// ── Env loading ───────────────────────────────────────────────────────────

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

// ── Prompt formatting ─────────────────────────────────────────────────────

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

// ── Judge callers ─────────────────────────────────────────────────────────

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
    // For o3, try fallback on TPM/rate limit
    if (judge.fallback && (String(err).includes("rate") || String(err).includes("TPM") || String(err).includes("tokens_per_min"))) {
      console.log(`  WARNING: ${judge.name} rate limit hit, falling back to ${judge.fallback}`);
      const fallbackJudge: JudgeDef = { ...judge, modelId: judge.fallback };
      responseText = await callJudge(prompt, fallbackJudge);
    } else {
      throw err;
    }
  }

  // Parse with one retry on malformed JSON
  let items: ChecklistAnswer[];
  try {
    items = parseChecklistResponse(responseText, checklist.totalItems);
  } catch (_firstErr) {
    console.log(`  Retry: malformed JSON from ${judge.name}, retrying...`);
    responseText = await callJudge(prompt, judge);
    items = parseChecklistResponse(responseText, checklist.totalItems);
  }

  const score = items.filter((i) => i.answer === "YES").length;

  // Sanity check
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
      // Majority: >= ceil(N/2) for N judges present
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
      if (maxAgreement === 5) fiveOfFive++;
      else if (maxAgreement === 4) fourOfFive++;
      else if (maxAgreement === 3) threeOfFive++;
      else twoOrLess++;
    }
  }

  return { fiveOfFive, fourOfFive, threeOfFive, twoOrLess, total };
}

function generateSummaryMarkdown(
  experimentName: string,
  plans: readonly PlanDef[],
  allResults: readonly ChecklistResult[],
  checklist: Checklist,
  majorityVotes: readonly MajorityVote[],
  agreement: AgreementBucket,
  activeJudges: readonly FullJudgeDef[],
): string {
  const lines: string[] = [];
  const planIds = plans.map((p) => p.id);

  lines.push(`# ${experimentName} CheckEval Results\n`);
  lines.push(`${activeJudges.length} judges x ${plans.length} plans = ${allResults.length} evaluation runs`);
  lines.push(`Checklist: ${checklist.totalItems} items in ${checklist.categories.length} categories\n`);

  // Per-plan majority scores
  lines.push("## Per-Plan Scores (Majority Vote)\n");
  lines.push("| Plan | YES | NO | Score | % |");
  lines.push("|------|-----|-----|-------|-----|");
  for (const mv of majorityVotes) {
    const no = mv.total - mv.score;
    const pct = ((mv.score / mv.total) * 100).toFixed(1);
    lines.push(`| ${mv.planId} | ${mv.score} | ${no} | ${mv.score}/${mv.total} | ${pct}% |`);
  }
  lines.push("");

  // Raw per-judge scores
  lines.push("## Raw Per-Judge Scores\n");
  const judgeHeaders = activeJudges.map((j) => j.fileName);
  lines.push(`| Plan | ${judgeHeaders.join(" | ")} | Avg |`);
  lines.push(`|------|${judgeHeaders.map(() => "------").join("|")}|-----|`);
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
    lines.push(`| ${planId} | ${scores.join(" | ")} | ${avg} |`);
  }
  lines.push("");

  // Inter-judge agreement
  lines.push("## Inter-Judge Agreement\n");
  lines.push("| Agreement Level | Count | % |");
  lines.push("|-----------------|-------|-----|");
  const pct = (n: number) => agreement.total > 0 ? ((n / agreement.total) * 100).toFixed(1) : "0.0";
  lines.push(`| 5/5 (unanimous) | ${agreement.fiveOfFive} | ${pct(agreement.fiveOfFive)}% |`);
  lines.push(`| 4/5 | ${agreement.fourOfFive} | ${pct(agreement.fourOfFive)}% |`);
  lines.push(`| 3/5 | ${agreement.threeOfFive} | ${pct(agreement.threeOfFive)}% |`);
  lines.push(`| <= 2/5 (split) | ${agreement.twoOrLess} | ${pct(agreement.twoOrLess)}% |`);
  lines.push(`| **Total** | **${agreement.total}** | |`);
  lines.push("");

  // Per-category breakdown
  lines.push("## Per-Category Breakdown (Majority Vote)\n");
  const categories = checklist.categories;
  lines.push(`| Category | ${planIds.join(" | ")} |`);
  lines.push(`|----------|${planIds.map(() => "------").join("|")}|`);
  for (const cat of categories) {
    const catItems = checklist.items.filter((i) => i.category === cat);
    const planScores = planIds.map((planId) => {
      const mv = majorityVotes.find((v) => v.planId === planId);
      if (!mv) return "-";
      const yesCount = catItems.filter((i) => mv.votes.get(i.id) === "YES").length;
      return `${yesCount}/${catItems.length}`;
    });
    lines.push(`| ${cat} | ${planScores.join(" | ")} |`);
  }
  lines.push("");

  return lines.join("\n");
}

// ── Main ──────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  // Load environment
  const envPath = findEnvFile();
  if (envPath) {
    loadEnvFile(envPath);
    console.log(`Loaded .env from ${envPath}`);
  } else {
    loadEnvFile();
    console.log("Loaded .env from cwd");
  }

  // Validate API keys early
  if (!process.env.OPENAI_API_KEY) {
    console.error("FATAL: OPENAI_API_KEY not set");
    process.exit(1);
  }
  if (!process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY) {
    console.error("FATAL: GEMINI_API_KEY (or GOOGLE_API_KEY) not set");
    process.exit(1);
  }

  // Load checklist
  const checklistPath = join(__dirname, "checklist.json");
  const checklistRaw = await readFile(checklistPath, "utf-8");
  const checklist: Checklist = JSON.parse(checklistRaw) as Checklist;
  console.log(`Loaded checklist: ${checklist.totalItems} items in ${checklist.categories.length} categories\n`);

  // Find repo root for plan paths
  const repoRoot = resolve(__dirname, "../..");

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
    const resultsDir = getResultsDir(plan);
    await mkdir(join(resultsDir, plan.id), { recursive: true });
  }

  // ── Phase 1: Run missing judges ──────────────────────────────────────

  let newResults = 0;
  let skippedResults = 0;

  for (const judge of MISSING_JUDGES) {
    console.log(`\n=== Judge: ${judge.name} (${judge.modelId}) ===\n`);

    for (const plan of PLANS) {
      const resultsDir = getResultsDir(plan);
      const resultPath = join(resultsDir, plan.id, `${judge.fileName}.json`);

      // Idempotent: skip if already exists
      if (existsSync(resultPath)) {
        console.log(`  ${plan.id}: already evaluated, skipping`);
        skippedResults++;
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
        newResults++;
        console.log(`  ${plan.id}: ${result.score}/${result.total} (${result.percentage}%)`);
      } catch (err) {
        console.error(`  ERROR: ${judge.name} failed on ${plan.id}:`, err);
        // Non-fatal: continue to next plan
      }
    }
  }

  console.log(`\n=== Phase 1 complete: ${newResults} new results, ${skippedResults} skipped ===\n`);

  // ── Phase 2: Regenerate summaries for each experiment ────────────────

  const experiments = [
    {
      name: "DayTrader v2",
      plans: PLANS.filter((p) => p.experiment === "daytrader"),
      resultsDir: join(repoRoot, "eval/experiments/daytrader-opus-v2/results/checkeval"),
    },
    {
      name: "DeepFRI v6",
      plans: PLANS.filter((p) => p.experiment === "deepfri"),
      resultsDir: join(repoRoot, "eval/experiments/deepfri-opus-v6/results/checkeval"),
    },
  ] as const;

  for (const exp of experiments) {
    console.log(`\n=== Regenerating summary: ${exp.name} ===\n`);

    // Load ALL results (sonnet + opus + gemini + gpt4o + o3)
    const allResults: ChecklistResult[] = [];
    const activeJudges: FullJudgeDef[] = [];

    for (const judge of ALL_JUDGES) {
      let judgeHasResults = false;

      for (const plan of exp.plans) {
        const resultPath = join(exp.resultsDir, plan.id, `${judge.fileName}.json`);
        if (existsSync(resultPath)) {
          const result = JSON.parse(await readFile(resultPath, "utf-8")) as ChecklistResult;
          allResults.push(result);
          judgeHasResults = true;
          console.log(`  Loaded: ${plan.id}/${judge.fileName} (${result.score}/${result.total})`);
        } else {
          console.log(`  Missing: ${plan.id}/${judge.fileName}`);
        }
      }

      if (judgeHasResults) {
        activeJudges.push(judge);
      }
    }

    console.log(`\n  Total results: ${allResults.length} (${activeJudges.length} judges x ${exp.plans.length} plans)`);

    // Compute majority votes (>= ceil(N/2) judges say YES)
    const majorityVotes = computeMajorityVotes(allResults, checklist);

    // Compute agreement buckets
    const agreement = computeAgreementBuckets(allResults, checklist);

    // Compute stats using library function
    const stats = computeChecklistStats(allResults, checklist);

    // Generate summary JSON
    const summaryJson = {
      totalRuns: allResults.length,
      judges: activeJudges.map((j) => j.modelId),
      plans: exp.plans.map((p) => p.id),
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
        exp.plans.map((p) => {
          const planResults = allResults.filter((r) => r.plan === p.id);
          return [
            p.id,
            Object.fromEntries(
              planResults.map((r) => [
                r.judge,
                { score: r.score, total: r.total, percentage: r.percentage },
              ]),
            ),
          ];
        }),
      ),
      agreement: {
        fiveOfFive: agreement.fiveOfFive,
        fourOfFive: agreement.fourOfFive,
        threeOfFive: agreement.threeOfFive,
        twoOrLess: agreement.twoOrLess,
        total: agreement.total,
      },
    };

    await writeFile(
      join(exp.resultsDir, "summary.json"),
      JSON.stringify(summaryJson, null, 2) + "\n",
    );
    console.log(`  Saved summary.json`);

    // Generate summary markdown
    const md = generateSummaryMarkdown(
      exp.name,
      exp.plans,
      allResults,
      checklist,
      majorityVotes,
      agreement,
      activeJudges,
    );
    await writeFile(join(exp.resultsDir, "summary.md"), md + "\n");
    console.log(`  Saved summary.md`);

    // Print summary to console
    console.log("\n" + md);
  }

  console.log("\n=== All done ===");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
