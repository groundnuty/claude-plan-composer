/**
 * Task-specific CheckEval — Generate, merge, and evaluate problem-driven checklists.
 *
 * Phase 1: Generate items from 3 models (Opus, GPT-4o, Gemini) for 3 tasks
 * Phase 2: Merge per task using Opus
 * Phase 3: Evaluate 9 plans with 5 judges using task-specific checklists
 *
 * Usage: npx tsx eval/checkeval/task-specific/run-task-specific.ts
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
  type ChecklistItem,
  type ChecklistResult,
  type ChecklistAnswer,
  parseChecklistResponse,
  computeChecklistStats,
} from "../../../src/evaluate/checkeval.js";
import {
  TASKS,
  JUDGES,
  GENERIC_SCORES,
  buildGenerationPrompt,
  buildMergePrompt,
  type TaskDef,
  type JudgeDef,
} from "./config.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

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

// ── LLM callers ──────────────────────────────────────────────────────────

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

// ── JSON parsing helpers ─────────────────────────────────────────────────

function extractJson(text: string): Record<string, unknown> {
  const fenceMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const stripped = fenceMatch?.[1]?.trim() ?? text.trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error("No JSON object found in response");
  }
  return JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>;
}

interface RawItem {
  readonly id: number;
  readonly category: string;
  readonly question: string;
  readonly source?: string;
}

function parseGenerationItems(text: string, source: string): readonly RawItem[] {
  const parsed = extractJson(text);
  const rawItems = parsed.items;
  if (!Array.isArray(rawItems)) {
    throw new Error("Response missing 'items' array");
  }
  return rawItems.map((raw: any, idx: number) => ({
    id: raw.id ?? idx + 1,
    category: String(raw.category),
    question: String(raw.question),
    source,
  }));
}

// ── Source mapping ────────────────────────────────────────────────────────

type ChecklistSource = "opus" | "gpt" | "gemini" | "merged" | "human";

const SOURCE_MAP: Record<string, ChecklistSource> = {
  "all-3": "merged",
  "opus+gpt": "merged",
  "opus+gemini": "merged",
  "gpt+gemini": "merged",
  "gpt+opus": "merged",
  "gemini+opus": "merged",
  "gemini+gpt": "merged",
  "opus-only": "opus",
  "gpt-only": "gpt",
  "gemini-only": "gemini",
};

// ── Phase 1: Generate items ──────────────────────────────────────────────

async function generateItemsForTask(
  task: TaskDef,
  repoRoot: string,
): Promise<void> {
  const taskDir = join(__dirname, task.name);
  await mkdir(taskDir, { recursive: true });

  // Read task prompt
  const promptPath = join(repoRoot, task.promptPath);
  const taskDescription = await readFile(promptPath, "utf-8");

  const models: readonly { name: string; fileName: string; caller: (prompt: string) => Promise<string> }[] = [
    { name: "Opus", fileName: "raw-opus.json", caller: (p) => callClaude(p, "claude-opus-4-6") },
    { name: "GPT-4o", fileName: "raw-gpt.json", caller: (p) => callOpenAI(p, "gpt-4o") },
    { name: "Gemini", fileName: "raw-gemini.json", caller: (p) => callGemini(p, "gemini-2.5-pro") },
  ];

  const prompt = buildGenerationPrompt(task.name, taskDescription, task.sourceSummary);

  for (const model of models) {
    const outputPath = join(taskDir, model.fileName);

    // Idempotent: skip if already exists
    if (existsSync(outputPath)) {
      console.log(`  [${task.name}] ${model.name}: already generated, skipping`);
      continue;
    }

    console.log(`  [${task.name}] ${model.name}: generating...`);
    const text = await model.caller(prompt);
    const items = parseGenerationItems(text, model.name.toLowerCase());
    await writeFile(outputPath, JSON.stringify(items, null, 2) + "\n");
    console.log(`  [${task.name}] ${model.name}: ${items.length} items`);
  }
}

// ── Phase 2: Merge items ─────────────────────────────────────────────────

async function mergeItemsForTask(task: TaskDef): Promise<Checklist> {
  const taskDir = join(__dirname, task.name);
  const checklistPath = join(taskDir, "checklist.json");

  // Idempotent: return existing if present
  if (existsSync(checklistPath)) {
    console.log(`  [${task.name}] Already merged, loading...`);
    return JSON.parse(await readFile(checklistPath, "utf-8")) as Checklist;
  }

  // Load raw items from all 3 models
  const opusItems: readonly RawItem[] = JSON.parse(
    await readFile(join(taskDir, "raw-opus.json"), "utf-8"),
  );
  const gptItems: readonly RawItem[] = JSON.parse(
    await readFile(join(taskDir, "raw-gpt.json"), "utf-8"),
  );
  const geminiItems: readonly RawItem[] = JSON.parse(
    await readFile(join(taskDir, "raw-gemini.json"), "utf-8"),
  );

  // Format for merge prompt
  const formatted = [
    { label: "OPUS", items: opusItems },
    { label: "GPT", items: gptItems },
    { label: "GEMINI", items: geminiItems },
  ]
    .map(
      ({ label, items }) =>
        `## ${label} (${items.length} items)\n` +
        items.map((i) => `${i.id}. [${i.category}] ${i.question}`).join("\n"),
    )
    .join("\n\n");

  const mergePrompt = buildMergePrompt(task.name);
  const fullPrompt = `${mergePrompt}\n\n${formatted}`;

  console.log(`  [${task.name}] Merging with Opus...`);
  const text = await callClaude(fullPrompt, "claude-opus-4-6");

  const parsed = extractJson(text);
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
  const checklist: Checklist = {
    items,
    generatedBy: ["opus", "gpt", "gemini"],
    mergedBy: "opus",
    totalItems: items.length,
    categories,
  };

  await writeFile(checklistPath, JSON.stringify(checklist, null, 2) + "\n");

  // Human-readable markdown
  const md =
    `# ${task.name.toUpperCase()} Task-Specific Checklist (${checklist.totalItems} items)\n\n` +
    `Generated by: ${checklist.generatedBy.join(", ")}\n` +
    `Merged by: ${checklist.mergedBy}\n` +
    `Categories: ${checklist.categories.join(", ")}\n\n` +
    checklist.items
      .map((item) => `${item.id}. [${item.category}] ${item.question} (source: ${item.source})`)
      .join("\n");
  await writeFile(join(taskDir, "checklist.md"), md + "\n");

  console.log(`  [${task.name}] Merged: ${checklist.totalItems} items in ${categories.length} categories`);

  // Category distribution
  const catCounts: Record<string, number> = {};
  for (const item of checklist.items) {
    catCounts[item.category] = (catCounts[item.category] ?? 0) + 1;
  }
  for (const [cat, count] of Object.entries(catCounts).sort()) {
    const warning = count < 2 ? " WARNING: BELOW MINIMUM" : "";
    console.log(`    ${cat}: ${count}${warning}`);
  }

  return checklist;
}

// ── Phase 3: Evaluate ────────────────────────────────────────────────────

function buildJudgePrompt(checklist: Checklist, planText: string): string {
  const checklistText = checklist.items
    .map((i) => `${i.id}. [${i.category}] ${i.question}`)
    .join("\n");
  return JUDGE_PROMPT_TEMPLATE
    .replace("{CHECKLIST}", checklistText)
    .replace("{PLAN}", planText);
}

async function evaluateSingle(
  planId: string,
  planText: string,
  checklist: Checklist,
  judge: JudgeDef,
): Promise<ChecklistResult> {
  const prompt = buildJudgePrompt(checklist, planText);

  let responseText: string;
  try {
    responseText = await callJudge(prompt, judge);
  } catch (err) {
    // For o3, try fallback on TPM/rate limit
    if (
      judge.fallback &&
      (String(err).includes("rate") ||
        String(err).includes("TPM") ||
        String(err).includes("tokens_per_min"))
    ) {
      console.log(`    WARNING: ${judge.name} rate limit, falling back to ${judge.fallback}`);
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
    console.log(`    Retry: malformed JSON from ${judge.name}, retrying...`);
    responseText = await callJudge(prompt, judge);
    items = parseChecklistResponse(responseText, checklist.totalItems);
  }

  const score = items.filter((i) => i.answer === "YES").length;

  if (score === checklist.totalItems || score === 0) {
    console.warn(
      `    WARNING: ${planId}/${judge.fileName} scored ${score}/${checklist.totalItems} -- investigate!`,
    );
  }

  return {
    plan: planId,
    judge: judge.modelId,
    items,
    score,
    total: checklist.totalItems,
    percentage: Number(((score / checklist.totalItems) * 100).toFixed(1)),
  };
}

async function evaluateTask(
  task: TaskDef,
  checklist: Checklist,
  repoRoot: string,
): Promise<readonly ChecklistResult[]> {
  const resultsDir = join(__dirname, task.name, "results");

  // Load all plan texts
  const planTexts = new Map<string, string>();
  for (const plan of task.plans) {
    const fullPath = join(repoRoot, plan.path);
    if (!existsSync(fullPath)) {
      console.error(`  ERROR: Plan not found: ${fullPath}`);
      process.exit(1);
    }
    const text = await readFile(fullPath, "utf-8");
    planTexts.set(plan.id, text);
  }

  // Create result subdirectories
  for (const plan of task.plans) {
    await mkdir(join(resultsDir, plan.id), { recursive: true });
  }

  const allResults: ChecklistResult[] = [];

  for (const judge of JUDGES) {
    console.log(`  [${task.name}] Judge: ${judge.name}`);

    // Check API key availability
    if (judge.family === "openai" && !process.env.OPENAI_API_KEY) {
      console.log(`    SKIP: OPENAI_API_KEY not set`);
      continue;
    }
    if (
      judge.family === "gemini" &&
      !process.env.GEMINI_API_KEY &&
      !process.env.GOOGLE_API_KEY
    ) {
      console.log(`    SKIP: GEMINI_API_KEY not set`);
      continue;
    }

    for (const plan of task.plans) {
      const resultPath = join(resultsDir, plan.id, `${judge.fileName}.json`);

      // Idempotent: skip if already exists
      if (existsSync(resultPath)) {
        console.log(`    ${plan.id}: already evaluated, loading...`);
        const existing = JSON.parse(await readFile(resultPath, "utf-8")) as ChecklistResult;
        allResults.push(existing);
        continue;
      }

      console.log(`    ${plan.id}: evaluating...`);
      const planText = planTexts.get(plan.id);
      if (!planText) {
        console.error(`    ERROR: Plan text not found for ${plan.id}`);
        continue;
      }

      try {
        const result = await evaluateSingle(plan.id, planText, checklist, judge);
        await writeFile(resultPath, JSON.stringify(result, null, 2) + "\n");
        allResults.push(result);
        console.log(`    ${plan.id}: ${result.score}/${result.total} (${result.percentage}%)`);
      } catch (err) {
        console.error(`    ERROR: ${judge.name} failed on ${plan.id}:`, err);
      }
    }
  }

  return allResults;
}

// ── Summary generation ───────────────────────────────────────────────────

interface MajorityVote {
  readonly planId: string;
  readonly votes: ReadonlyMap<number, string>;
  readonly score: number;
  readonly total: number;
}

function computeMajorityVotes(
  results: readonly ChecklistResult[],
  checklist: Checklist,
): readonly MajorityVote[] {
  const planIds = [...new Set(results.map((r) => r.plan))];
  return planIds.map((planId) => {
    const planResults = results.filter((r) => r.plan === planId);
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
  results: readonly ChecklistResult[],
  checklist: Checklist,
): AgreementBucket {
  const planIds = [...new Set(results.map((r) => r.plan))];
  let fiveOfFive = 0;
  let fourOfFive = 0;
  let threeOfFive = 0;
  let twoOrLess = 0;
  let total = 0;

  for (const planId of planIds) {
    const planResults = results.filter((r) => r.plan === planId);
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

function generateTaskSummaryMarkdown(
  task: TaskDef,
  results: readonly ChecklistResult[],
  checklist: Checklist,
  majorityVotes: readonly MajorityVote[],
  agreement: AgreementBucket,
): string {
  const lines: string[] = [];
  const planIds = task.plans.map((p) => p.id);
  const activeJudges = JUDGES.filter((j) =>
    results.some((r) => r.judge === j.modelId),
  );
  const pct = (n: number) =>
    agreement.total > 0 ? ((n / agreement.total) * 100).toFixed(1) : "0.0";

  lines.push(`# ${task.name.toUpperCase()} Task-Specific CheckEval Results\n`);
  lines.push(`${activeJudges.length} judges x ${task.plans.length} plans = ${results.length} evaluation runs`);
  lines.push(`Checklist: ${checklist.totalItems} task-specific items in ${checklist.categories.length} categories\n`);

  // Per-plan majority scores
  lines.push("## 1. Per-Plan Scores (Majority Vote)\n");
  lines.push("| Plan | YES | NO | Score | % |");
  lines.push("|------|-----|-----|-------|-----|");
  for (const mv of majorityVotes) {
    const no = mv.total - mv.score;
    const mvPct = ((mv.score / mv.total) * 100).toFixed(1);
    lines.push(`| ${mv.planId} | ${mv.score} | ${no} | ${mv.score}/${mv.total} | ${mvPct}% |`);
  }
  lines.push("");

  // Raw per-judge scores
  lines.push("## 2. Raw Per-Judge Scores\n");
  const judgeHeaders = activeJudges.map((j) => j.fileName);
  lines.push(`| Plan | ${judgeHeaders.join(" | ")} | Avg |`);
  lines.push(`|------|${judgeHeaders.map(() => "------").join("|")}|-----|`);
  for (const planId of planIds) {
    const planResults = results.filter((r) => r.plan === planId);
    const scores = activeJudges.map((j) => {
      const r = planResults.find((pr) => pr.judge === j.modelId);
      return r ? `${r.score}` : "-";
    });
    const numericScores = planResults.map((r) => r.score);
    const avg =
      numericScores.length > 0
        ? (numericScores.reduce((a, b) => a + b, 0) / numericScores.length).toFixed(1)
        : "-";
    lines.push(`| ${planId} | ${scores.join(" | ")} | ${avg} |`);
  }
  lines.push("");

  // Per-category breakdown
  lines.push("## 3. Per-Category Breakdown (Majority Vote)\n");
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

  // Inter-judge agreement
  lines.push("## 4. Inter-Judge Agreement\n");
  lines.push("| Agreement Level | Count | % |");
  lines.push("|-----------------|-------|-----|");
  lines.push(`| 5/5 (unanimous) | ${agreement.fiveOfFive} | ${pct(agreement.fiveOfFive)}% |`);
  lines.push(`| 4/5 | ${agreement.fourOfFive} | ${pct(agreement.fourOfFive)}% |`);
  lines.push(`| 3/5 | ${agreement.threeOfFive} | ${pct(agreement.threeOfFive)}% |`);
  lines.push(`| <= 2/5 (split) | ${agreement.twoOrLess} | ${pct(agreement.twoOrLess)}% |`);
  lines.push(`| **Total** | **${agreement.total}** | |`);
  lines.push("");

  // Comparison with generic CheckEval
  const genericScores = GENERIC_SCORES[task.name] ?? {};
  lines.push("## 5. Comparison with Generic CheckEval\n");
  lines.push("| Plan | Task-Specific | Generic | Delta |");
  lines.push("|------|---------------|---------|-------|");
  for (const mv of majorityVotes) {
    const tsPct = ((mv.score / mv.total) * 100).toFixed(1);
    const genPct = genericScores[mv.planId] ?? 0;
    const delta = (parseFloat(tsPct) - genPct).toFixed(1);
    const sign = parseFloat(delta) >= 0 ? "+" : "";
    lines.push(`| ${mv.planId} | ${tsPct}% | ${genPct}% | ${sign}${delta}pp |`);
  }
  lines.push("");

  // Discriminating items (C0=NO, C3=YES)
  lines.push("## 6. Top Discriminating Items (C0=NO, C3=YES)\n");
  const c0Id = task.plans[0]?.id;
  const c3sId = task.plans[1]?.id;
  const c3tId = task.plans[2]?.id;
  const discItems: { id: number; question: string; category: string; c0: string; c3s: string; c3t: string }[] = [];

  if (c0Id && c3sId && c3tId) {
    const getMv = (planId: string) => majorityVotes.find((v) => v.planId === planId);
    const c0Mv = getMv(c0Id);
    const c3sMv = getMv(c3sId);
    const c3tMv = getMv(c3tId);

    for (const item of checklist.items) {
      const c0Vote = c0Mv?.votes.get(item.id) ?? "N/A";
      const c3sVote = c3sMv?.votes.get(item.id) ?? "N/A";
      const c3tVote = c3tMv?.votes.get(item.id) ?? "N/A";

      if (c0Vote === "NO" && (c3sVote === "YES" || c3tVote === "YES")) {
        discItems.push({
          id: item.id,
          question: item.question.slice(0, 80) + (item.question.length > 80 ? "..." : ""),
          category: item.category,
          c0: c0Vote,
          c3s: c3sVote,
          c3t: c3tVote,
        });
      }
    }
  }

  if (discItems.length > 0) {
    lines.push("| # | Category | Question | C0 | C3-simple | C3-teams |");
    lines.push("|---|----------|----------|----|-----------|----------|");
    for (const d of discItems) {
      lines.push(`| ${d.id} | ${d.category} | ${d.question} | ${d.c0} | ${d.c3s} | ${d.c3t} |`);
    }
  } else {
    lines.push("No discriminating items found.");
  }
  lines.push("");

  return lines.join("\n");
}

// ── Cross-task summary ───────────────────────────────────────────────────

function generateCrossTaskSummary(
  allTaskResults: ReadonlyMap<string, {
    results: readonly ChecklistResult[];
    checklist: Checklist;
    majorityVotes: readonly MajorityVote[];
    agreement: AgreementBucket;
  }>,
): string {
  const lines: string[] = [];

  lines.push("# Cross-Task Task-Specific CheckEval Summary\n");

  // Table 1: All scores at a glance
  lines.push("## 1. Per-Plan Scores (Majority Vote) — All Tasks\n");
  lines.push("| Task | Plan | Task-Specific % | Generic % | Delta |");
  lines.push("|------|------|------------------|-----------|-------|");

  for (const task of TASKS) {
    const data = allTaskResults.get(task.name);
    if (!data) continue;
    const genericScores = GENERIC_SCORES[task.name] ?? {};
    for (const mv of data.majorityVotes) {
      const tsPct = ((mv.score / mv.total) * 100).toFixed(1);
      const genPct = genericScores[mv.planId] ?? 0;
      const delta = (parseFloat(tsPct) - genPct).toFixed(1);
      const sign = parseFloat(delta) >= 0 ? "+" : "";
      lines.push(`| ${task.name} | ${mv.planId} | ${tsPct}% | ${genPct}% | ${sign}${delta}pp |`);
    }
  }
  lines.push("");

  // Table 2: C3>C0 delta comparison
  lines.push("## 2. C3 > C0 Delta Comparison\n");
  lines.push("| Task | Metric | C0 | C3-simple | C3-teams | C3s-C0 | C3t-C0 |");
  lines.push("|------|--------|-----|-----------|----------|--------|--------|");

  for (const task of TASKS) {
    const data = allTaskResults.get(task.name);
    if (!data) continue;
    const mvMap = new Map(data.majorityVotes.map((mv) => [mv.planId, mv]));
    const c0 = mvMap.get(task.plans[0]?.id ?? "");
    const c3s = mvMap.get(task.plans[1]?.id ?? "");
    const c3t = mvMap.get(task.plans[2]?.id ?? "");
    if (!c0 || !c3s || !c3t) continue;

    const c0Pct = ((c0.score / c0.total) * 100).toFixed(1);
    const c3sPct = ((c3s.score / c3s.total) * 100).toFixed(1);
    const c3tPct = ((c3t.score / c3t.total) * 100).toFixed(1);
    const deltaS = (parseFloat(c3sPct) - parseFloat(c0Pct)).toFixed(1);
    const deltaT = (parseFloat(c3tPct) - parseFloat(c0Pct)).toFixed(1);

    lines.push(
      `| ${task.name} | task-specific | ${c0Pct}% | ${c3sPct}% | ${c3tPct}% | +${deltaS}pp | +${deltaT}pp |`,
    );

    const genScores = GENERIC_SCORES[task.name] ?? {};
    const genC0 = genScores[task.plans[0]?.id ?? ""] ?? 0;
    const genC3s = genScores[task.plans[1]?.id ?? ""] ?? 0;
    const genC3t = genScores[task.plans[2]?.id ?? ""] ?? 0;
    lines.push(
      `| ${task.name} | generic | ${genC0}% | ${genC3s}% | ${genC3t}% | +${genC3s - genC0}pp | +${genC3t - genC0}pp |`,
    );
  }
  lines.push("");

  // Table 3: Inter-judge agreement per task
  lines.push("## 3. Inter-Judge Agreement Per Task\n");
  lines.push("| Task | 5/5 | 4/5 | 3/5 | <=2/5 | Total | High Agreement (4+/5) |");
  lines.push("|------|-----|-----|-----|-------|-------|----------------------|");

  for (const task of TASKS) {
    const data = allTaskResults.get(task.name);
    if (!data) continue;
    const a = data.agreement;
    const pct = (n: number) => a.total > 0 ? ((n / a.total) * 100).toFixed(1) : "0.0";
    const highPct = pct(a.fiveOfFive + a.fourOfFive);
    lines.push(
      `| ${task.name} | ${a.fiveOfFive} (${pct(a.fiveOfFive)}%) | ${a.fourOfFive} (${pct(a.fourOfFive)}%) | ${a.threeOfFive} (${pct(a.threeOfFive)}%) | ${a.twoOrLess} (${pct(a.twoOrLess)}%) | ${a.total} | ${highPct}% |`,
    );
  }
  lines.push("");

  // Table 4: Checklist sizes
  lines.push("## 4. Checklist Characteristics\n");
  lines.push("| Task | Items | Categories | Avg Items/Category |");
  lines.push("|------|-------|------------|-------------------|");

  for (const task of TASKS) {
    const data = allTaskResults.get(task.name);
    if (!data) continue;
    const cl = data.checklist;
    const avgPerCat = (cl.totalItems / cl.categories.length).toFixed(1);
    lines.push(`| ${task.name} | ${cl.totalItems} | ${cl.categories.length} | ${avgPerCat} |`);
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

  const repoRoot = resolve(__dirname, "../../..");

  // ── Phase 1: Generate items ────────────────────────────────────────────
  console.log("\n=== Phase 1: Generate task-specific items ===\n");

  for (const task of TASKS) {
    console.log(`\nTask: ${task.name}`);
    await generateItemsForTask(task, repoRoot);
  }

  // ── Phase 2: Merge items ───────────────────────────────────────────────
  console.log("\n=== Phase 2: Merge items per task ===\n");

  const checklists = new Map<string, Checklist>();
  for (const task of TASKS) {
    console.log(`\nTask: ${task.name}`);
    const checklist = await mergeItemsForTask(task);
    checklists.set(task.name, checklist);
  }

  // ── Phase 3: Evaluate ──────────────────────────────────────────────────
  console.log("\n=== Phase 3: Evaluate all plans ===\n");

  const allTaskResults = new Map<
    string,
    {
      results: readonly ChecklistResult[];
      checklist: Checklist;
      majorityVotes: readonly MajorityVote[];
      agreement: AgreementBucket;
    }
  >();

  for (const task of TASKS) {
    console.log(`\nTask: ${task.name}`);
    const checklist = checklists.get(task.name);
    if (!checklist) {
      console.error(`ERROR: No checklist for ${task.name}`);
      continue;
    }

    const results = await evaluateTask(task, checklist, repoRoot);

    // Compute per-task stats
    const majorityVotes = computeMajorityVotes(results, checklist);
    const agreement = computeAgreementBuckets(results, checklist);

    allTaskResults.set(task.name, { results, checklist, majorityVotes, agreement });

    // Save per-task summary
    const resultsDir = join(__dirname, task.name, "results");

    const summaryJson = {
      task: task.name,
      totalRuns: results.length,
      judges: JUDGES.map((j) => j.modelId),
      plans: task.plans.map((p) => p.id),
      checklistItems: checklist.totalItems,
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
        task.plans.map((p) => {
          const planResults = results.filter((r) => r.plan === p.id);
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
      genericComparison: GENERIC_SCORES[task.name] ?? {},
    };

    await writeFile(join(resultsDir, "summary.json"), JSON.stringify(summaryJson, null, 2) + "\n");

    const taskMd = generateTaskSummaryMarkdown(
      task,
      results,
      checklist,
      majorityVotes,
      agreement,
    );
    await writeFile(join(resultsDir, "summary.md"), taskMd + "\n");
    console.log(`  Saved summary.json and summary.md for ${task.name}`);
  }

  // ── Cross-task summary ─────────────────────────────────────────────────
  console.log("\n=== Generating cross-task summary ===\n");

  const crossMd = generateCrossTaskSummary(allTaskResults);
  await writeFile(join(__dirname, "summary.md"), crossMd + "\n");

  // Cross-task summary JSON
  const crossJson = {
    tasks: TASKS.map((t) => t.name),
    perTask: Object.fromEntries(
      [...allTaskResults.entries()].map(([taskName, data]) => [
        taskName,
        {
          checklistItems: data.checklist.totalItems,
          perPlanMajority: Object.fromEntries(
            data.majorityVotes.map((mv) => [
              mv.planId,
              {
                score: mv.score,
                total: mv.total,
                percentage: Number(((mv.score / mv.total) * 100).toFixed(1)),
              },
            ]),
          ),
          agreement: {
            fiveOfFive: data.agreement.fiveOfFive,
            fourOfFive: data.agreement.fourOfFive,
            threeOfFive: data.agreement.threeOfFive,
            twoOrLess: data.agreement.twoOrLess,
            total: data.agreement.total,
          },
        },
      ]),
    ),
    genericComparison: GENERIC_SCORES,
  };
  await writeFile(join(__dirname, "summary.json"), JSON.stringify(crossJson, null, 2) + "\n");

  console.log("Saved cross-task summary.json and summary.md");
  console.log("\n" + crossMd);
  console.log("\n=== All done ===");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
