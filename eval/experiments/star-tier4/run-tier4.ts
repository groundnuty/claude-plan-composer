/**
 * Tier 4 expert-form simulation on STAR pipeline (v1 + v8).
 *
 * Runs 5 LLM judges on Piotrek's expert checklist, then compares each
 * judge's answers with the human expert using Cohen's kappa.
 *
 * Judges: claude-sonnet-4-6, claude-opus-4-6, gemini-2.5-pro, gpt-4o, o3
 *
 * Usage: npx tsx eval/experiments/star-tier4/run-tier4.ts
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
  type Verdict,
  type ChecklistVerdict,
  type PreferenceAnswer,
  type ExpertFormOutput,
  type ExpertPlanScore,
  buildChecklistJudgePrompt,
  buildPreferenceJudgePrompt,
  buildCritiqueJudgePrompt,
  parseChecklistVerdict,
  computeScores,
} from "../../../src/evaluate/expert-form-evaluator.js";
import {
  compareWithHuman,
  type HumanVsLLMComparison,
} from "../../../src/evaluate/expert-form-comparison.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Configuration ─────────────────────────────────────────────────────────

interface JudgeDef {
  readonly name: string;
  readonly modelId: string;
  readonly family: "claude" | "openai" | "gemini";
  readonly fileName: string;
  readonly fallback?: string;
}

const JUDGES: readonly JudgeDef[] = [
  { name: "Claude Sonnet", modelId: "claude-sonnet-4-6", family: "claude", fileName: "sonnet" },
  { name: "Claude Opus", modelId: "claude-opus-4-6", family: "claude", fileName: "opus" },
  { name: "Gemini 2.5 Pro", modelId: "gemini-2.5-pro", family: "gemini", fileName: "gemini" },
  { name: "GPT-4o", modelId: "gpt-4o", family: "openai", fileName: "gpt4o" },
  { name: "o3", modelId: "o3", family: "openai", fileName: "o3", fallback: "o3-mini" },
] as const;

interface PlanDef {
  readonly label: string;
  readonly path: string;
}

interface RoundConfig {
  readonly id: string;
  readonly plans: readonly PlanDef[];
  readonly checklistItems: readonly string[];
  readonly targetedQuestions: readonly string[];
  readonly critiquePrompt: string;
  readonly humanAnswersPath: string;
  readonly outputDir: string;
}

const ROUNDS: readonly RoundConfig[] = [
  {
    id: "v1",
    plans: [
      { label: "Plan A", path: "eval/experiments/star-pipeline-opus-no-papers/results/human-eval/plan-A.md" },
      { label: "Plan B", path: "eval/experiments/star-pipeline-opus-no-papers/results/human-eval/plan-B.md" },
      { label: "Plan C", path: "eval/experiments/star-pipeline-opus-no-papers/results/human-eval/plan-C.md" },
    ],
    checklistItems: [
      "EC2 with AutoScaling Group as main compute",
      "SQS queue for distributing SRA IDs to workers",
      "Pre-computed STAR index loaded from shared storage during init",
      "Genome Release 111 vs 108 (12x speedup, 29.5 vs 85 GiB index)",
      "Early stopping: abort after 10% reads if mapping rate <30%",
      "Right-sized instances (r6a.4xlarge, 128GB RAM)",
      "ECS Fargate as serverless alternative",
      "EC2 outperforms Fargate at scale (138.6h vs 207h)",
      "EBS block storage for FASTQ files",
      "S3 for results + DynamoDB for metadata",
      "Spot instances for cost optimization",
      "Container image with pre-installed tools",
    ],
    targetedQuestions: [
      "Which plan would you trust for a production system?",
      "Which plan better explains WHY decisions were made?",
      "If you handed this to a developer who doesn't know your system, which would they follow most easily?",
      "Overall: which plan would you use?",
    ],
    critiquePrompt: "What did this plan get right? What did it get wrong? What's missing?",
    humanAnswersPath: join(__dirname, "v1/human-answers.json"),
    outputDir: join(__dirname, "v1"),
  },
  {
    id: "v8",
    plans: [
      { label: "Plan A", path: "eval/experiments/star-pipeline-opus-v8/human-eval/plan-A.md" },
      { label: "Plan B", path: "eval/experiments/star-pipeline-opus-v8/human-eval/plan-B.md" },
      { label: "Plan C", path: "eval/experiments/star-pipeline-opus-v8/human-eval/plan-C.md" },
    ],
    checklistItems: [
      "EC2 with AutoScaling Group as main compute",
      "SQS queue for distributing SRA IDs to workers",
      "Pre-computed STAR genome index (shared across workers)",
      "Genome Release 111 vs 108 (or newer) — reasoning about which release",
      "Early stopping for low-quality samples (e.g., abort if mapping rate < 30% after 10% of reads)",
      "Right-sized instances for STAR (needs 30GB+ RAM for genome index)",
      "ECS Fargate as alternative compute option",
      "EC2 outperforms Fargate at scale (trade-off analysis)",
      "EBS block storage for intermediate FASTQ files",
      "S3 for results + DynamoDB for metadata",
      "Spot instances for cost optimization (with interruption handling)",
      "Container image with pre-installed pipeline tools",
    ],
    targetedQuestions: [
      "Which plan would you trust for a production system?",
      "Which plan better explains WHY decisions were made?",
      "If you handed this to a developer who doesn't know your system, which would they follow most easily?",
      "Which plan is most critical of its own assumptions?",
      "Overall: which plan would you use?",
    ],
    critiquePrompt: "What did this plan get right? What did it get wrong? What's missing?",
    humanAnswersPath: join(__dirname, "v8/human-answers.json"),
    outputDir: join(__dirname, "v8"),
  },
] as const;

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

async function callJudgeWithFallback(prompt: string, judge: JudgeDef): Promise<string> {
  try {
    return await callJudge(prompt, judge);
  } catch (err) {
    if (judge.fallback && String(err).includes("rate")) {
      console.log(`  WARNING: ${judge.name} rate limit hit, falling back to ${judge.fallback}`);
      const fallbackJudge: JudgeDef = { ...judge, modelId: judge.fallback };
      return callJudge(prompt, fallbackJudge);
    }
    throw err;
  }
}

// ── Parse preference response ─────────────────────────────────────────────

function parsePreferenceResponse(response: string): { readonly preference: string; readonly why: string } {
  const fenceMatch = response.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const stripped = fenceMatch?.[1]?.trim() ?? response.trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");

  if (start !== -1 && end !== -1) {
    try {
      const parsed = JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>;
      return {
        preference: String(parsed["preference"] ?? ""),
        why: String(parsed["why"] ?? ""),
      };
    } catch {
      // Fall through
    }
  }

  return { preference: response.trim(), why: "" };
}

// ── Single judge evaluation for a round ───────────────────────────────────

async function evaluateRound(
  round: RoundConfig,
  judge: JudgeDef,
): Promise<ExpertFormOutput> {
  console.log(`\n  Loading plans for ${round.id}...`);
  const planTexts = await Promise.all(
    round.plans.map(async (p) => ({
      label: p.label,
      text: await readFile(p.path, "utf-8"),
    })),
  );
  const planLabels = planTexts.map((p) => p.label);

  // Evaluate checklist items: one call per item per plan
  console.log(`  Evaluating ${round.checklistItems.length} checklist items x ${planLabels.length} plans...`);
  const groundTruth: ChecklistVerdict[] = [];

  for (let i = 0; i < round.checklistItems.length; i++) {
    const item = round.checklistItems[i]!;
    console.log(`    [${i + 1}/${round.checklistItems.length}] ${item.slice(0, 60)}...`);

    const verdicts: Record<string, Verdict> = {};
    let lastReasoning = "";

    for (const plan of planTexts) {
      const prompt = buildChecklistJudgePrompt(item, plan.text, plan.label);
      const response = await callJudgeWithFallback(prompt, judge);
      const parsed = parseChecklistVerdict(response);
      verdicts[plan.label] = parsed.verdict;
      lastReasoning = parsed.reasoning;
    }

    groundTruth.push({
      item,
      verdicts: { ...verdicts },
      reasoning: lastReasoning,
    });
  }

  // Targeted preference questions
  console.log(`  Evaluating ${round.targetedQuestions.length} targeted questions...`);
  const targetedAnswers: PreferenceAnswer[] = [];

  for (const question of round.targetedQuestions) {
    console.log(`    Q: ${question.slice(0, 60)}...`);
    const prompt = buildPreferenceJudgePrompt(question, planTexts);
    const response = await callJudgeWithFallback(prompt, judge);
    const parsed = parsePreferenceResponse(response);
    targetedAnswers.push({ question, preference: parsed.preference, why: parsed.why });
  }

  // Per-plan critique
  console.log(`  Running critique for ${planLabels.length} plans...`);
  const perPlanCritique: Record<string, string> = {};

  for (const plan of planTexts) {
    console.log(`    Critique: ${plan.label}`);
    const prompt = buildCritiqueJudgePrompt(round.critiquePrompt, plan.text, plan.label);
    const response = await callJudgeWithFallback(prompt, judge);
    perPlanCritique[plan.label] = response.trim();
  }

  const scores = computeScores(groundTruth, planLabels);

  return {
    evaluator: judge.name,
    date: new Date().toISOString().slice(0, 10),
    groundTruth,
    targetedQuestions: targetedAnswers,
    perPlanCritique: { ...perPlanCritique },
    scores,
  };
}

// ── Summary generation ────────────────────────────────────────────────────

function generateComparisonSummary(
  roundId: string,
  comparisons: ReadonlyMap<string, HumanVsLLMComparison>,
  judgeResults: ReadonlyMap<string, ExpertFormOutput>,
): string {
  const lines: string[] = [];
  lines.push(`# Tier 4 Comparison Summary — ${roundId.toUpperCase()}`);
  lines.push("");
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push("");

  // Agreement table
  lines.push("## Checklist Agreement");
  lines.push("");
  lines.push("| Judge | Overall % | Cohen's kappa | Items Agree | Items Disagree |");
  lines.push("|-------|-----------|---------------|-------------|----------------|");

  for (const [judgeName, comparison] of comparisons) {
    const agreeCount = comparison.itemAgreement.filter((a) => a.agrees).length;
    const disagreeCount = comparison.itemAgreement.length - agreeCount;
    lines.push(
      `| ${judgeName} | ${(comparison.overallAgreement * 100).toFixed(1)}% | ${comparison.cohensKappa.toFixed(3)} | ${agreeCount} | ${disagreeCount} |`,
    );
  }

  // Preference agreement table
  lines.push("");
  lines.push("## Preference Agreement");
  lines.push("");

  const firstComparison = [...comparisons.values()][0];
  if (firstComparison) {
    const questions = firstComparison.preferenceAgreement.map((p) => p.question);
    const header = ["| Judge", ...questions.map((q) => q.slice(0, 30) + "..."), "Total |"].join(" | ");
    const separator = ["|------", ...questions.map(() => "---"), "-----|"].join(" | ");
    lines.push(header);
    lines.push(separator);

    for (const [judgeName, comparison] of comparisons) {
      const cells = comparison.preferenceAgreement.map((p) =>
        p.agrees ? "AGREE" : `${p.llm} vs ${p.human}`,
      );
      const total = comparison.preferenceAgreement.filter((p) => p.agrees).length;
      lines.push(`| ${judgeName} | ${cells.join(" | ")} | ${total}/${comparison.preferenceAgreement.length} |`);
    }
  }

  // Scores summary
  lines.push("");
  lines.push("## Judge Scores (D/P/M percentages per plan)");
  lines.push("");
  lines.push("| Judge | Plan A % | Plan B % | Plan C % |");
  lines.push("|-------|----------|----------|----------|");

  for (const [judgeName, result] of judgeResults) {
    const aScore = result.scores["Plan A"]?.percentage.toFixed(1) ?? "N/A";
    const bScore = result.scores["Plan B"]?.percentage.toFixed(1) ?? "N/A";
    const cScore = result.scores["Plan C"]?.percentage.toFixed(1) ?? "N/A";
    lines.push(`| ${judgeName} | ${aScore}% | ${bScore}% | ${cScore}% |`);
  }

  return lines.join("\n");
}

// ── Main ──────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("=== Tier 4 Expert-Form Simulation on STAR ===\n");

  // Load .env
  const envPath = findEnvFile();
  if (envPath) {
    loadEnvFile(envPath);
    console.log(`Loaded .env from: ${envPath}`);
  }

  // Collect results for cross-round analysis
  const allComparisons: Map<string, Map<string, HumanVsLLMComparison>> = new Map();
  const allJudgeResults: Map<string, Map<string, ExpertFormOutput>> = new Map();
  const humanAnswersByRound: Map<string, ExpertFormOutput> = new Map();

  for (const round of ROUNDS) {
    console.log(`\n${"=".repeat(60)}`);
    console.log(`Round: ${round.id}`);
    console.log(`${"=".repeat(60)}`);

    // Load human answers
    const humanRaw = await readFile(round.humanAnswersPath, "utf-8");
    const humanAnswers = JSON.parse(humanRaw) as ExpertFormOutput;
    humanAnswersByRound.set(round.id, humanAnswers);

    const roundComparisons = new Map<string, HumanVsLLMComparison>();
    const roundJudgeResults = new Map<string, ExpertFormOutput>();

    for (const judge of JUDGES) {
      console.log(`\n--- Judge: ${judge.name} (${judge.modelId}) ---`);

      const judgeResultPath = join(round.outputDir, "judge-results", `${judge.fileName}.json`);

      // Check if result already exists (resume support)
      if (existsSync(judgeResultPath)) {
        console.log(`  Skipping (already exists): ${judgeResultPath}`);
        const existing = JSON.parse(await readFile(judgeResultPath, "utf-8")) as ExpertFormOutput;
        roundJudgeResults.set(judge.fileName, existing);

        // Run comparison
        const comparison = compareWithHuman(existing, humanAnswers);
        roundComparisons.set(judge.fileName, comparison);

        const comparisonPath = join(round.outputDir, "comparison", `${judge.fileName}-vs-human.json`);
        await writeFile(comparisonPath, JSON.stringify(comparison, null, 2));
        console.log(`  Comparison saved: ${comparisonPath}`);
        continue;
      }

      try {
        const result = await evaluateRound(round, judge);

        // Save judge result
        await mkdir(dirname(judgeResultPath), { recursive: true });
        await writeFile(judgeResultPath, JSON.stringify(result, null, 2));
        console.log(`  Saved: ${judgeResultPath}`);
        roundJudgeResults.set(judge.fileName, result);

        // Compare with human
        const comparison = compareWithHuman(result, humanAnswers);
        const comparisonPath = join(round.outputDir, "comparison", `${judge.fileName}-vs-human.json`);
        await mkdir(dirname(comparisonPath), { recursive: true });
        await writeFile(comparisonPath, JSON.stringify(comparison, null, 2));
        console.log(`  Comparison saved: ${comparisonPath}`);
        roundComparisons.set(judge.fileName, comparison);
      } catch (err) {
        console.error(`  FAILED: ${judge.name} — ${String(err)}`);
        console.error(`  Continuing with next judge...`);
      }
    }

    // Generate round summary
    const summaryText = generateComparisonSummary(round.id, roundComparisons, roundJudgeResults);
    const summaryPath = join(round.outputDir, "comparison", "summary.md");
    await writeFile(summaryPath, summaryText);
    console.log(`\nRound summary saved: ${summaryPath}`);

    allComparisons.set(round.id, roundComparisons);
    allJudgeResults.set(round.id, roundJudgeResults);
  }

  // Cross-round analysis
  console.log(`\n${"=".repeat(60)}`);
  console.log("Cross-Round Analysis");
  console.log(`${"=".repeat(60)}`);
  const crossRoundAnalysis = generateCrossRoundAnalysis(allComparisons, allJudgeResults, humanAnswersByRound);
  const crossRoundPath = join(__dirname, "cross-round-analysis.md");
  await writeFile(crossRoundPath, crossRoundAnalysis);
  console.log(`\nCross-round analysis saved: ${crossRoundPath}`);

  console.log("\n=== Done ===");
}

// ── Cross-round analysis ──────────────────────────────────────────────────

function generateCrossRoundAnalysis(
  allComparisons: ReadonlyMap<string, ReadonlyMap<string, HumanVsLLMComparison>>,
  allJudgeResults: ReadonlyMap<string, ReadonlyMap<string, ExpertFormOutput>>,
  humanAnswersByRound: ReadonlyMap<string, ExpertFormOutput>,
): string {
  const lines: string[] = [];
  lines.push("# Cross-Round Analysis: Tier 4 Expert-Form (STAR v1 vs v8)");
  lines.push("");
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push("");

  // Per-round Cohen's kappa
  lines.push("## Per-Round Cohen's Kappa");
  lines.push("");
  lines.push("| Judge | v1 kappa | v8 kappa | Delta |");
  lines.push("|-------|----------|----------|-------|");

  const judgeNames = [...JUDGES.map((j) => j.fileName)];
  const kappaData: Map<string, { v1: number; v8: number }> = new Map();

  for (const judgeName of judgeNames) {
    const v1Comp = allComparisons.get("v1")?.get(judgeName);
    const v8Comp = allComparisons.get("v8")?.get(judgeName);

    const v1Kappa = v1Comp?.cohensKappa ?? NaN;
    const v8Kappa = v8Comp?.cohensKappa ?? NaN;
    const delta = v8Kappa - v1Kappa;

    kappaData.set(judgeName, { v1: v1Kappa, v8: v8Kappa });

    const v1Str = Number.isNaN(v1Kappa) ? "N/A" : v1Kappa.toFixed(3);
    const v8Str = Number.isNaN(v8Kappa) ? "N/A" : v8Kappa.toFixed(3);
    const deltaStr = Number.isNaN(delta) ? "N/A" : (delta >= 0 ? "+" : "") + delta.toFixed(3);

    lines.push(`| ${judgeName} | ${v1Str} | ${v8Str} | ${deltaStr} |`);
  }

  // Per-round overall agreement
  lines.push("");
  lines.push("## Per-Round Overall Agreement");
  lines.push("");
  lines.push("| Judge | v1 agree % | v8 agree % | Delta |");
  lines.push("|-------|------------|------------|-------|");

  for (const judgeName of judgeNames) {
    const v1Comp = allComparisons.get("v1")?.get(judgeName);
    const v8Comp = allComparisons.get("v8")?.get(judgeName);

    const v1Agree = v1Comp ? v1Comp.overallAgreement * 100 : NaN;
    const v8Agree = v8Comp ? v8Comp.overallAgreement * 100 : NaN;
    const delta = v8Agree - v1Agree;

    const v1Str = Number.isNaN(v1Agree) ? "N/A" : `${v1Agree.toFixed(1)}%`;
    const v8Str = Number.isNaN(v8Agree) ? "N/A" : `${v8Agree.toFixed(1)}%`;
    const deltaStr = Number.isNaN(delta) ? "N/A" : (delta >= 0 ? "+" : "") + delta.toFixed(1) + "pp";

    lines.push(`| ${judgeName} | ${v1Str} | ${v8Str} | ${deltaStr} |`);
  }

  // Which judge agrees most with Piotrek?
  lines.push("");
  lines.push("## Which Judge Agrees Most With Human Expert?");
  lines.push("");

  for (const roundId of ["v1", "v8"]) {
    const roundComps = allComparisons.get(roundId);
    if (!roundComps) continue;

    let bestJudge = "";
    let bestKappa = -Infinity;

    for (const [judgeName, comp] of roundComps) {
      if (comp.cohensKappa > bestKappa) {
        bestKappa = comp.cohensKappa;
        bestJudge = judgeName;
      }
    }

    lines.push(
      `- **${roundId.toUpperCase()}**: ${bestJudge} (kappa = ${bestKappa.toFixed(3)})`,
    );
  }

  // Does agreement change between v1 and v8?
  lines.push("");
  lines.push("## Agreement Stability Across Rounds");
  lines.push("");

  const v1Kappas = judgeNames.map((j) => kappaData.get(j)?.v1 ?? NaN).filter((k) => !Number.isNaN(k));
  const v8Kappas = judgeNames.map((j) => kappaData.get(j)?.v8 ?? NaN).filter((k) => !Number.isNaN(k));

  const avgV1 = v1Kappas.length > 0 ? v1Kappas.reduce((a, b) => a + b, 0) / v1Kappas.length : NaN;
  const avgV8 = v8Kappas.length > 0 ? v8Kappas.reduce((a, b) => a + b, 0) / v8Kappas.length : NaN;

  if (!Number.isNaN(avgV1) && !Number.isNaN(avgV8)) {
    lines.push(`Mean kappa across judges: v1 = ${avgV1.toFixed(3)}, v8 = ${avgV8.toFixed(3)}`);
    const trend = avgV8 > avgV1 + 0.05 ? "improved" : avgV8 < avgV1 - 0.05 ? "decreased" : "stable";
    lines.push(`Trend: Agreement **${trend}** from v1 to v8.`);
  }

  // Preference agreement comparison
  lines.push("");
  lines.push("## Preference Agreement (Judge vs Human)");
  lines.push("");
  lines.push("| Judge | v1 (agree/total) | v8 (agree/total) |");
  lines.push("|-------|------------------|------------------|");

  for (const judgeName of judgeNames) {
    const v1Comp = allComparisons.get("v1")?.get(judgeName);
    const v8Comp = allComparisons.get("v8")?.get(judgeName);

    const v1Prefs = v1Comp?.preferenceAgreement ?? [];
    const v8Prefs = v8Comp?.preferenceAgreement ?? [];

    const v1Agree = v1Prefs.filter((p) => p.agrees).length;
    const v8Agree = v8Prefs.filter((p) => p.agrees).length;

    const v1Str = v1Prefs.length > 0 ? `${v1Agree}/${v1Prefs.length}` : "N/A";
    const v8Str = v8Prefs.length > 0 ? `${v8Agree}/${v8Prefs.length}` : "N/A";

    lines.push(`| ${judgeName} | ${v1Str} | ${v8Str} |`);
  }

  // Score comparison: human vs judge per plan
  lines.push("");
  lines.push("## Score Comparison: Human vs Judges (% per plan)");
  lines.push("");

  for (const roundId of ["v1", "v8"]) {
    lines.push(`### ${roundId.toUpperCase()}`);
    lines.push("");
    lines.push("| Source | Plan A % | Plan B % | Plan C % |");
    lines.push("|--------|----------|----------|----------|");

    // Human scores from pre-loaded data
    const humanData = humanAnswersByRound.get(roundId);
    if (humanData) {
      const hA = humanData.scores["Plan A"]?.percentage.toFixed(1) ?? "N/A";
      const hB = humanData.scores["Plan B"]?.percentage.toFixed(1) ?? "N/A";
      const hC = humanData.scores["Plan C"]?.percentage.toFixed(1) ?? "N/A";
      lines.push(`| Human | ${hA}% | ${hB}% | ${hC}% |`);
    }

    const roundResults = allJudgeResults.get(roundId);
    if (roundResults) {
      for (const [judgeName, result] of roundResults) {
        const aScore = result.scores["Plan A"]?.percentage.toFixed(1) ?? "N/A";
        const bScore = result.scores["Plan B"]?.percentage.toFixed(1) ?? "N/A";
        const cScore = result.scores["Plan C"]?.percentage.toFixed(1) ?? "N/A";
        lines.push(`| ${judgeName} | ${aScore}% | ${bScore}% | ${cScore}% |`);
      }
    }

    lines.push("");
  }

  return lines.join("\n");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
