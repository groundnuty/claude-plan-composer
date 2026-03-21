/**
 * CheckEval Phase 3 — Run 30-item binary checklist on 6 plans × 5 judges.
 *
 * Judges: Claude Sonnet, Claude Opus, Gemini 2.5 Pro, GPT-4o, o3
 * Plans: star-c0, star-c3-simple, star-c3-teams, deepfri-c0, deepfri-c3-simple, deepfri-c3-teams
 *
 * Usage: npx tsx eval/checkeval/run-phase3.ts
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";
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
}

const PLANS: readonly PlanDef[] = [
  { id: "star-c0", path: "eval/experiments/star-pipeline-opus-v3/c0/plan-baseline.md" },
  { id: "star-c3-simple", path: "eval/experiments/star-pipeline-opus-v3/c3/merged-plan.md" },
  { id: "star-c3-teams", path: "eval/experiments/star-pipeline-opus-v3/c3-teams/merged-plan.md" },
  { id: "deepfri-c0", path: "eval/experiments/deepfri-opus-v5/results/c0/plan-baseline.md" },
  { id: "deepfri-c3-simple", path: "eval/experiments/deepfri-opus-v5/results/c3/merged-plan.md" },
  { id: "deepfri-c3-teams", path: "eval/experiments/deepfri-opus-v5/results/c3-teams/merged-plan.md" },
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

const RESULTS_DIR = join(__dirname, "results");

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

async function callJudge(
  prompt: string,
  judge: JudgeDef,
): Promise<string> {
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
    // For o3, try fallback on TPM limit
    if (judge.fallback && String(err).includes("rate")) {
      console.log(`  ⚠ ${judge.name} rate limit hit, falling back to ${judge.fallback}`);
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
      votes.set(item.id, yesCount >= 3 ? "YES" : "NO");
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

function computeDiscriminatingItems(
  majorityVotes: readonly MajorityVote[],
  checklist: Checklist,
): readonly { id: number; question: string; category: string; starC0: string; starC3s: string; starC3t: string; dfrC0: string; dfrC3s: string; dfrC3t: string }[] {
  const items: { id: number; question: string; category: string; starC0: string; starC3s: string; starC3t: string; dfrC0: string; dfrC3s: string; dfrC3t: string }[] = [];
  const getMajority = (planId: string, itemId: number): string => {
    const mv = majorityVotes.find((v) => v.planId === planId);
    return mv?.votes.get(itemId) ?? "N/A";
  };
  for (const item of checklist.items) {
    const starC0 = getMajority("star-c0", item.id);
    const starC3s = getMajority("star-c3-simple", item.id);
    const starC3t = getMajority("star-c3-teams", item.id);
    const dfrC0 = getMajority("deepfri-c0", item.id);
    const dfrC3s = getMajority("deepfri-c3-simple", item.id);
    const dfrC3t = getMajority("deepfri-c3-teams", item.id);
    const anyC0No = starC0 === "NO" || dfrC0 === "NO";
    const anyC3Yes = starC3s === "YES" || starC3t === "YES" || dfrC3s === "YES" || dfrC3t === "YES";
    if (anyC0No && anyC3Yes) {
      items.push({
        id: item.id,
        question: item.question.slice(0, 80) + (item.question.length > 80 ? "..." : ""),
        category: item.category,
        starC0, starC3s, starC3t, dfrC0, dfrC3s, dfrC3t,
      });
    }
  }
  return items;
}

function generateSummaryMarkdown(
  allResults: readonly ChecklistResult[],
  checklist: Checklist,
  majorityVotes: readonly MajorityVote[],
  agreement: AgreementBucket,
  stats: ReturnType<typeof computeChecklistStats>,
): string {
  const lines: string[] = [];
  lines.push("# CheckEval Phase 3 — Binary Checklist Results\n");
  lines.push(`5 judges x 6 plans = ${allResults.length} evaluation runs`);
  lines.push(`Checklist: ${checklist.totalItems} items in ${checklist.categories.length} categories\n`);

  // Table 1: Per-plan score (majority vote)
  lines.push("## 1. Per-Plan Scores (Majority Vote >= 3/5 judges)\n");
  lines.push("| Plan | YES | NO | Score | % |");
  lines.push("|------|-----|-----|-------|-----|");
  for (const mv of majorityVotes) {
    const no = mv.total - mv.score;
    const pct = ((mv.score / mv.total) * 100).toFixed(1);
    lines.push(`| ${mv.planId} | ${mv.score} | ${no} | ${mv.score}/${mv.total} | ${pct}% |`);
  }
  lines.push("");

  // Also show per-judge raw scores
  lines.push("### Raw Per-Judge Scores\n");
  lines.push("| Plan | Sonnet | Opus | Gemini | GPT-4o | o3 | Avg |");
  lines.push("|------|--------|------|--------|--------|-----|-----|");
  const planIds = [...new Set(allResults.map((r) => r.plan))];
  for (const planId of planIds) {
    const planResults = allResults.filter((r) => r.plan === planId);
    const scores = JUDGES.map((j) => {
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

  // Table 2: Per-category breakdown
  lines.push("## 2. Per-Category Breakdown (Majority Vote)\n");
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

  // Table 3: Inter-judge agreement
  lines.push("## 3. Inter-Judge Agreement\n");
  lines.push("| Agreement Level | Count | % |");
  lines.push("|-----------------|-------|-----|");
  const pct = (n: number) => ((n / agreement.total) * 100).toFixed(1);
  lines.push(`| 5/5 (unanimous) | ${agreement.fiveOfFive} | ${pct(agreement.fiveOfFive)}% |`);
  lines.push(`| 4/5 | ${agreement.fourOfFive} | ${pct(agreement.fourOfFive)}% |`);
  lines.push(`| 3/5 | ${agreement.threeOfFive} | ${pct(agreement.threeOfFive)}% |`);
  lines.push(`| <= 2/5 (split) | ${agreement.twoOrLess} | ${pct(agreement.twoOrLess)}% |`);
  lines.push(`| **Total** | **${agreement.total}** | |`);
  lines.push("");

  // Table 4: Top discriminating items (C0=NO, C3=YES)
  // Build per-task discriminating items (across both STAR and DeepFRI)
  const allDiscItems = new Map<number, {
    question: string;
    category: string;
    starC0: string; starC3s: string; starC3t: string;
    dfrC0: string; dfrC3s: string; dfrC3t: string;
  }>();

  for (const item of checklist.items) {
    const getMajority = (planId: string): string => {
      const mv = majorityVotes.find((v) => v.planId === planId);
      return mv?.votes.get(item.id) ?? "N/A";
    };
    const starC0 = getMajority("star-c0");
    const starC3s = getMajority("star-c3-simple");
    const starC3t = getMajority("star-c3-teams");
    const dfrC0 = getMajority("deepfri-c0");
    const dfrC3s = getMajority("deepfri-c3-simple");
    const dfrC3t = getMajority("deepfri-c3-teams");

    // Discriminating = at least one C0=NO and at least one C3=YES
    const anyC0No = starC0 === "NO" || dfrC0 === "NO";
    const anyC3Yes = starC3s === "YES" || starC3t === "YES" || dfrC3s === "YES" || dfrC3t === "YES";

    if (anyC0No && anyC3Yes) {
      allDiscItems.set(item.id, {
        question: item.question.slice(0, 80) + (item.question.length > 80 ? "..." : ""),
        category: item.category,
        starC0, starC3s, starC3t, dfrC0, dfrC3s, dfrC3t,
      });
    }
  }

  lines.push("## 4. Discriminating Items (C0=NO, C3=YES by majority vote)\n");
  if (allDiscItems.size > 0) {
    lines.push("| # | Category | Question | STAR-C0 | STAR-C3s | STAR-C3t | DFR-C0 | DFR-C3s | DFR-C3t |");
    lines.push("|---|----------|----------|---------|----------|----------|--------|---------|---------|");

    for (const [id, d] of allDiscItems) {
      lines.push(
        `| ${id} | ${d.category} | ${d.question} | ${d.starC0} | ${d.starC3s} | ${d.starC3t} | ${d.dfrC0} | ${d.dfrC3s} | ${d.dfrC3t} |`,
      );
    }
  } else {
    lines.push("No discriminating items found (all C0 items also scored YES in C3).\n");
  }
  lines.push("");

  // Table 5: Three-tier comparison
  lines.push("## 5. Three-Tier Comparison: Likert vs Binary Checklist vs Human Expert\n");
  lines.push("| Metric | Likert (1-10) | Binary Checklist | Human Expert |");
  lines.push("|--------|---------------|------------------|--------------|");
  lines.push("| Scale | 1-10 per dimension | YES/NO per item | Pairwise preference |");
  lines.push("| Ceiling effect | Severe (90-100 range) | Moderate | None |");

  // Compute C3>C0 deltas for STAR from majority votes
  const starC0mv = majorityVotes.find((v) => v.planId === "star-c0");
  const starC3smv = majorityVotes.find((v) => v.planId === "star-c3-simple");
  const dfrC0mv = majorityVotes.find((v) => v.planId === "deepfri-c0");
  const dfrC3smv = majorityVotes.find((v) => v.planId === "deepfri-c3-simple");

  const starDelta = starC0mv && starC3smv ? starC3smv.score - starC0mv.score : 0;
  const dfrDelta = dfrC0mv && dfrC3smv ? dfrC3smv.score - dfrC0mv.score : 0;

  lines.push(
    `| STAR C3>C0 delta | +22.0/100 (Likert avg) | +${starDelta}/${checklist.totalItems} (majority) | C3 preferred |`,
  );
  lines.push(
    `| DeepFRI C3>C0 delta | +20.0/100 (Likert avg) | +${dfrDelta}/${checklist.totalItems} (majority) | C3 preferred |`,
  );
  lines.push(`| Agreement rate | N/A | ${pct(agreement.fiveOfFive + agreement.fourOfFive)}% (4+/5) | N/A |`);
  lines.push(`| Discriminating items | N/A | ${allDiscItems.size} items | N/A |`);
  lines.push(`| Agreeableness bias | HIGH (inflated scores) | LOW (binary forces commitment) | LOW |`);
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
    await mkdir(join(RESULTS_DIR, plan.id), { recursive: true });
  }

  // Check for existing results to skip
  const allResults: ChecklistResult[] = [];

  // Run sequentially: one judge at a time across all plans
  for (const judge of JUDGES) {
    console.log(`\n=== Judge: ${judge.name} (${judge.modelId}) ===\n`);

    // Check if API key available for non-Claude judges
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

      // Skip if already evaluated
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

  // Compute stats using library function
  const stats = computeChecklistStats(allResults, checklist);

  // Compute majority votes and agreement
  const majorityVotes = computeMajorityVotes(allResults, checklist);
  const agreement = computeAgreementBuckets(allResults, checklist);

  // Generate summary JSON
  const summaryJson = {
    totalRuns: allResults.length,
    judges: JUDGES.map((j) => j.modelId),
    plans: PLANS.map((p) => p.id),
    perPlanMajority: Object.fromEntries(
      majorityVotes.map((mv) => [mv.planId, { score: mv.score, total: mv.total, percentage: Number(((mv.score / mv.total) * 100).toFixed(1)) }]),
    ),
    perPlanRaw: stats.perPlan,
    agreement: {
      fiveOfFive: agreement.fiveOfFive,
      fourOfFive: agreement.fourOfFive,
      threeOfFive: agreement.threeOfFive,
      twoOrLess: agreement.twoOrLess,
      total: agreement.total,
    },
    discriminatingItems: computeDiscriminatingItems(majorityVotes, checklist),
    perCategory: stats.perCategory,
  };

  await writeFile(join(RESULTS_DIR, "summary.json"), JSON.stringify(summaryJson, null, 2) + "\n");
  console.log("Saved summary.json");

  // Generate summary markdown
  const md = generateSummaryMarkdown(allResults, checklist, majorityVotes, agreement, stats);
  await writeFile(join(RESULTS_DIR, "summary.md"), md + "\n");
  console.log("Saved summary.md");

  // Print summary
  console.log("\n" + md);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
