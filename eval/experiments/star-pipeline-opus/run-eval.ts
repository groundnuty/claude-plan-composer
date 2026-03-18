/**
 * STAR pipeline Opus experiment: full evaluation suite.
 *
 * 1. Pairwise judge comparisons (sonnet as judge, position-randomized)
 *    C0 vs C5, C0 vs C3, C1 vs C3, C3 vs C3-holistic, C3 vs C4, C4 vs C5
 *
 * 2. G-Eval per-dimension scoring (sonnet as judge)
 *    C0, C3-holistic, C3, C4, C5 — 4 dimensions (coherence, consistency, relevance, specificity), /20
 *
 * 3. Paper discovery check
 *    Grep plan files for: Kica, Cluster 2024, CCGrid, early stopping, Ensembl 111
 *
 * Model for generation: claude-opus-4-20250514
 * Model for judging: claude-sonnet-4-20250514
 * 10 judge dimensions, /50 total per pairwise comparison.
 */

import { readFile, writeFile, mkdir, readdir, access } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ── Paths ──────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(__dirname, "results");
const JUDGE_DIR = join(RESULTS_DIR, "judge");
const STAR_JUDGE_TEMPLATE = join(
  __dirname,
  "..",
  "star-pipeline",
  "judge-prompt.md",
);

// ── Types ──────────────────────────────────────────────────────────────────

interface DimensionScores {
  readonly completeness: number;
  readonly actionability: number;
  readonly consistency: number;
  readonly coverageBreadth: number;
  readonly technicalDepth: number;
  readonly scientificRigor: number;
  readonly scalabilityDesign: number;
  readonly costAwareness: number;
  readonly reproducibility: number;
  readonly riskMitigation: number;
}

interface JudgeResponse {
  readonly planA: DimensionScores;
  readonly planB: DimensionScores;
  readonly overallPreference: "A" | "B" | "tie";
  readonly reasoning: string;
}

interface JudgeResult {
  readonly run: number;
  readonly planALabel: string;
  readonly planBLabel: string;
  readonly response: JudgeResponse;
  readonly rawText: string;
}

interface Comparison {
  readonly leftLabel: string;
  readonly rightLabel: string;
  readonly leftPath: string;
  readonly rightPath: string;
  readonly tag: string;
}

interface ComparisonSummary {
  readonly tag: string;
  readonly leftLabel: string;
  readonly rightLabel: string;
  readonly leftAvg: DimensionScores;
  readonly rightAvg: DimensionScores;
  readonly leftTotal: number;
  readonly rightTotal: number;
  readonly pref1: string;
  readonly pref2: string;
  readonly positionBias: boolean;
}

interface GEvalDimensionScore {
  readonly score: number;
  readonly justification: string;
}

interface GEvalResponse {
  readonly coherence: GEvalDimensionScore;
  readonly consistency: GEvalDimensionScore;
  readonly relevance: GEvalDimensionScore;
  readonly specificity: GEvalDimensionScore;
  readonly total: number;
}

interface GEvalResult {
  readonly task: string;
  readonly planLabel: string;
  readonly response: GEvalResponse;
  readonly rawText: string;
}

interface PaperDiscoveryHit {
  readonly term: string;
  readonly file: string;
  readonly count: number;
}

// ── Constants ──────────────────────────────────────────────────────────────

const PAIRWISE_DIMS = [
  "completeness",
  "actionability",
  "consistency",
  "coverageBreadth",
  "technicalDepth",
  "scientificRigor",
  "scalabilityDesign",
  "costAwareness",
  "reproducibility",
  "riskMitigation",
] as const;

const MAX_PAIRWISE_SCORE = PAIRWISE_DIMS.length * 5; // 50

const GEVAL_DIMS = [
  "coherence",
  "consistency",
  "relevance",
  "specificity",
] as const;

const MAX_RETRIES = 3;

// ── Generic Helpers ────────────────────────────────────────────────────────

function extractJson<T>(text: string): T {
  const codeBlockMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const jsonStr = codeBlockMatch ? codeBlockMatch[1].trim() : text.trim();

  const start = jsonStr.indexOf("{");
  const end = jsonStr.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(
      `No JSON object found in response:\n${text.slice(0, 500)}`,
    );
  }
  return JSON.parse(jsonStr.slice(start, end + 1)) as T;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function runJudgeOnce(prompt: string): Promise<string> {
  let responseText = "";

  for await (const msg of query({
    prompt,
    options: {
      model: "claude-sonnet-4-20250514",
      maxTurns: 3,
      tools: [],
      permissionMode: "bypassPermissions" as const,
      allowDangerouslySkipPermissions: true,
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
      (msg as any).message?.content
    ) {
      const textBlocks: string = (msg as any).message.content
        .filter((b: any) => b.type === "text")
        .map((b: any) => b.text as string)
        .join("\n");
      if (textBlocks) {
        responseText += textBlocks;
      }
    }
  }

  return responseText;
}

async function runJudge(prompt: string, runLabel: string): Promise<string> {
  console.log(`\n--- Running ${runLabel} ---`);

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const responseText = await runJudgeOnce(prompt);
    if (responseText.length > 0) {
      console.log(
        `${runLabel} complete (attempt ${attempt}). Response length: ${responseText.length}`,
      );
      return responseText;
    }
    console.log(
      `${runLabel} attempt ${attempt} returned empty response, retrying...`,
    );
  }

  throw new Error(
    `${runLabel}: all ${MAX_RETRIES} attempts returned empty response`,
  );
}

// ── Part 1: Pairwise Judge Comparisons ─────────────────────────────────────

function buildPairwisePrompt(
  template: string,
  planA: string,
  planB: string,
): string {
  return template.replace("{PLAN_A}", planA).replace("{PLAN_B}", planB);
}

function dimTotal(scores: DimensionScores): number {
  return PAIRWISE_DIMS.reduce((sum, dim) => sum + scores[dim], 0);
}

function avgScores(a: DimensionScores, b: DimensionScores): DimensionScores {
  const result: Record<string, number> = {};
  for (const dim of PAIRWISE_DIMS) {
    result[dim] = (a[dim] + b[dim]) / 2;
  }
  return result as unknown as DimensionScores;
}

function normalizePreference(
  rawPref: "A" | "B" | "tie",
  aIsLeft: boolean,
  leftLabel: string,
  rightLabel: string,
): string {
  if (rawPref === "tie") return "tie";
  if (aIsLeft) return rawPref === "A" ? leftLabel : rightLabel;
  return rawPref === "A" ? rightLabel : leftLabel;
}

async function runComparison(
  template: string,
  comp: Comparison,
): Promise<ComparisonSummary> {
  // Check for existing results (idempotency)
  const run1Path = join(JUDGE_DIR, `judge-${comp.tag}-run1.json`);
  const run2Path = join(JUDGE_DIR, `judge-${comp.tag}-run2.json`);

  let result1: JudgeResult;
  let result2: JudgeResult;

  if ((await fileExists(run1Path)) && (await fileExists(run2Path))) {
    console.log(`  Reusing existing results for ${comp.tag}`);
    result1 = JSON.parse(await readFile(run1Path, "utf-8")) as JudgeResult;
    result2 = JSON.parse(await readFile(run2Path, "utf-8")) as JudgeResult;
  } else {
    const [leftPlan, rightPlan] = await Promise.all([
      readFile(comp.leftPath, "utf-8"),
      readFile(comp.rightPath, "utf-8"),
    ]);

    // Run 1: left=A, right=B
    const prompt1 = buildPairwisePrompt(template, leftPlan, rightPlan);
    const raw1 = await runJudge(
      prompt1,
      `${comp.tag} Run 1 (${comp.leftLabel}=A, ${comp.rightLabel}=B)`,
    );
    const response1 = extractJson<JudgeResponse>(raw1);
    result1 = {
      run: 1,
      planALabel: comp.leftLabel,
      planBLabel: comp.rightLabel,
      response: response1,
      rawText: raw1,
    };

    // Run 2: right=A, left=B (position swap)
    const prompt2 = buildPairwisePrompt(template, rightPlan, leftPlan);
    const raw2 = await runJudge(
      prompt2,
      `${comp.tag} Run 2 (${comp.rightLabel}=A, ${comp.leftLabel}=B)`,
    );
    const response2 = extractJson<JudgeResponse>(raw2);
    result2 = {
      run: 2,
      planALabel: comp.rightLabel,
      planBLabel: comp.leftLabel,
      response: response2,
      rawText: raw2,
    };

    // Save individual results
    await writeFile(run1Path, JSON.stringify(result1, null, 2) + "\n");
    await writeFile(run2Path, JSON.stringify(result2, null, 2) + "\n");
  }

  // Normalize scores: map back to left/right regardless of position
  const leftRun1 = result1.response.planA; // Run 1: A=left
  const rightRun1 = result1.response.planB; // Run 1: B=right
  const rightRun2 = result2.response.planA; // Run 2: A=right
  const leftRun2 = result2.response.planB; // Run 2: B=left

  const leftAvg = avgScores(leftRun1, leftRun2);
  const rightAvg = avgScores(rightRun1, rightRun2);

  const pref1 = normalizePreference(
    result1.response.overallPreference,
    true,
    comp.leftLabel,
    comp.rightLabel,
  );
  const pref2 = normalizePreference(
    result2.response.overallPreference,
    false,
    comp.leftLabel,
    comp.rightLabel,
  );

  const summary: ComparisonSummary = {
    tag: comp.tag,
    leftLabel: comp.leftLabel,
    rightLabel: comp.rightLabel,
    leftAvg,
    rightAvg,
    leftTotal: dimTotal(leftAvg),
    rightTotal: dimTotal(rightAvg),
    pref1,
    pref2,
    positionBias: pref1 !== pref2,
  };

  // Print per-comparison summary
  console.log(`\n${"=".repeat(60)}`);
  console.log(`${comp.leftLabel} vs ${comp.rightLabel}`);
  console.log("=".repeat(60));
  console.log(
    `  Run 1 preference: ${pref1} | Run 2 preference: ${pref2}`,
  );
  console.log(
    `  Position bias: ${summary.positionBias ? "DETECTED" : "None"}`,
  );
  console.log(
    `  ${comp.leftLabel} total: ${summary.leftTotal.toFixed(1)}/${MAX_PAIRWISE_SCORE}`,
  );
  console.log(
    `  ${comp.rightLabel} total: ${summary.rightTotal.toFixed(1)}/${MAX_PAIRWISE_SCORE}`,
  );

  return summary;
}

function buildJudgeSummaryMarkdown(
  summaries: readonly ComparisonSummary[],
): string {
  const lines: string[] = [];

  lines.push(
    "# STAR Pipeline Opus: Pairwise Judge Comparisons",
  );
  lines.push("");
  lines.push(
    "6 pairwise comparisons, each with 2 position-randomized judge runs.",
  );
  lines.push("Generation model: claude-opus-4-20250514");
  lines.push("Judge model: claude-sonnet-4-20250514");
  lines.push(
    `10 dimensions scored on 1-5 scale (max total: ${MAX_PAIRWISE_SCORE}).`,
  );
  lines.push("");

  // Overview table
  lines.push("## Overview");
  lines.push("");
  lines.push(
    "| # | Comparison | Left Avg | Right Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |",
  );
  lines.push(
    "|---|-----------|----------|-----------|-------|-----------|-----------|-------|",
  );

  for (let i = 0; i < summaries.length; i++) {
    const s = summaries[i];
    const delta = s.rightTotal - s.leftTotal;
    const sign = delta > 0 ? "+" : "";
    const biasFlag = s.positionBias ? "YES" : "no";
    lines.push(
      `| ${i + 1} | ${s.leftLabel} vs ${s.rightLabel} | ${s.leftTotal.toFixed(1)}/${MAX_PAIRWISE_SCORE} | ${s.rightTotal.toFixed(1)}/${MAX_PAIRWISE_SCORE} | ${sign}${delta.toFixed(1)} | ${s.pref1} | ${s.pref2} | ${biasFlag} |`,
    );
  }

  // Dimension breakdown
  lines.push("");
  lines.push("## Dimension Breakdown");
  lines.push("");

  for (const s of summaries) {
    lines.push(`### ${s.leftLabel} vs ${s.rightLabel}`);
    lines.push("");
    lines.push(
      `| Dimension | ${s.leftLabel} | ${s.rightLabel} | Delta |`,
    );
    lines.push("|-----------|--------|---------|-------|");

    for (const dim of PAIRWISE_DIMS) {
      const lVal = s.leftAvg[dim];
      const rVal = s.rightAvg[dim];
      const d = rVal - lVal;
      const sign = d > 0 ? "+" : "";
      lines.push(
        `| ${dim} | ${lVal.toFixed(1)} | ${rVal.toFixed(1)} | ${sign}${d.toFixed(1)} |`,
      );
    }

    const totalDelta = s.rightTotal - s.leftTotal;
    const totalSign = totalDelta > 0 ? "+" : "";
    lines.push(
      `| **TOTAL** | **${s.leftTotal.toFixed(1)}** | **${s.rightTotal.toFixed(1)}** | **${totalSign}${totalDelta.toFixed(1)}** |`,
    );
    lines.push("");
    lines.push(
      `Preference: Run 1 = ${s.pref1}, Run 2 = ${s.pref2}${s.positionBias ? " (position bias detected)" : ""}`,
    );
    lines.push("");
  }

  // Progressive quality chain
  lines.push("## Progressive Quality Chain");
  lines.push("");
  lines.push(
    "Traces whether each pipeline stage improves on its predecessor:",
  );
  lines.push("");

  for (const s of summaries) {
    const delta = s.rightTotal - s.leftTotal;
    const winner =
      !s.positionBias && s.pref1 !== "tie"
        ? s.pref1
        : s.positionBias
          ? "inconclusive"
          : "tie";
    const arrow =
      delta > 0
        ? `${s.rightLabel} > ${s.leftLabel}`
        : delta < 0
          ? `${s.leftLabel} > ${s.rightLabel}`
          : `${s.leftLabel} = ${s.rightLabel}`;
    lines.push(
      `- **${s.leftLabel} -> ${s.rightLabel}**: ${arrow} (delta ${delta > 0 ? "+" : ""}${delta.toFixed(1)}, preference: ${winner})`,
    );
  }

  lines.push("");

  return lines.join("\n");
}

async function runPairwiseJudges(): Promise<readonly ComparisonSummary[]> {
  console.log("\n" + "#".repeat(70));
  console.log("# PART 1: PAIRWISE JUDGE COMPARISONS");
  console.log("#".repeat(70));

  const template = await readFile(STAR_JUDGE_TEMPLATE, "utf-8");

  const comparisons: readonly Comparison[] = [
    {
      leftLabel: "C0",
      rightLabel: "C5",
      leftPath: join(RESULTS_DIR, "c0", "plan-baseline.md"),
      rightPath: join(RESULTS_DIR, "c5", "merged-plan.md"),
      tag: "c0-vs-c5",
    },
    {
      leftLabel: "C0",
      rightLabel: "C3",
      leftPath: join(RESULTS_DIR, "c0", "plan-baseline.md"),
      rightPath: join(RESULTS_DIR, "c3", "merged-plan.md"),
      tag: "c0-vs-c3",
    },
    {
      leftLabel: "C1",
      rightLabel: "C3",
      leftPath: join(RESULTS_DIR, "c1", "merged-plan.md"),
      rightPath: join(RESULTS_DIR, "c3", "merged-plan.md"),
      tag: "c1-vs-c3",
    },
    {
      leftLabel: "C3",
      rightLabel: "C3-holistic",
      leftPath: join(RESULTS_DIR, "c3", "merged-plan.md"),
      rightPath: join(RESULTS_DIR, "c3-holistic", "merged-plan.md"),
      tag: "c3-vs-c3h",
    },
    {
      leftLabel: "C3",
      rightLabel: "C4",
      leftPath: join(RESULTS_DIR, "c3", "merged-plan.md"),
      rightPath: join(RESULTS_DIR, "c4", "merged-plan.md"),
      tag: "c3-vs-c4",
    },
    {
      leftLabel: "C4",
      rightLabel: "C5",
      leftPath: join(RESULTS_DIR, "c4", "merged-plan.md"),
      rightPath: join(RESULTS_DIR, "c5", "merged-plan.md"),
      tag: "c4-vs-c5",
    },
  ];

  const summaries: ComparisonSummary[] = [];

  for (const comp of comparisons) {
    console.log(`\n${"#".repeat(70)}`);
    console.log(`# COMPARISON: ${comp.leftLabel} vs ${comp.rightLabel}`);
    console.log("#".repeat(70));

    const summary = await runComparison(template, comp);
    summaries.push(summary);
  }

  // Save summary files
  const summaryMd = buildJudgeSummaryMarkdown(summaries);
  await writeFile(join(JUDGE_DIR, "summary.md"), summaryMd + "\n");
  await writeFile(
    join(JUDGE_DIR, "summary.json"),
    JSON.stringify(summaries, null, 2) + "\n",
  );

  // Print final overview
  console.log(`\n${"=".repeat(70)}`);
  console.log("PAIRWISE JUDGES: OVERVIEW");
  console.log("=".repeat(70));

  console.log(
    `\n  # | Comparison          | Left   | Right  | Delta  | Pref 1 | Pref 2 | Bias?`,
  );
  console.log(
    `  --+---------------------+--------+--------+--------+--------+--------+------`,
  );

  for (let i = 0; i < summaries.length; i++) {
    const s = summaries[i];
    const delta = s.rightTotal - s.leftTotal;
    const sign = delta > 0 ? "+" : "";
    const compLabel =
      `${s.leftLabel} vs ${s.rightLabel}`.padEnd(19);
    const biasFlag = s.positionBias ? "YES" : "no";
    console.log(
      `  ${i + 1} | ${compLabel} | ${s.leftTotal.toFixed(1).padStart(5)}/${MAX_PAIRWISE_SCORE} | ${s.rightTotal.toFixed(1).padStart(5)}/${MAX_PAIRWISE_SCORE} | ${(sign + delta.toFixed(1)).padStart(6)} | ${s.pref1.padEnd(6)} | ${s.pref2.padEnd(6)} | ${biasFlag}`,
    );
  }

  return summaries;
}

// ── Part 2: G-Eval Per-Dimension Scoring ───────────────────────────────────

function buildGEvalPrompt(plan: string): string {
  return `Score this SE plan on a scale of 1-5 for each dimension. Provide a brief justification for each score.

PLAN:
${plan}

DIMENSIONS:
1. COHERENCE (1-5): Is the plan logically organized? Do sections flow naturally? Is there a clear structure?
2. CONSISTENCY (1-5): Are there any contradictions within the plan? Do all parts align?
3. RELEVANCE (1-5): Does the plan focus on what matters for the task? Is there irrelevant content?
4. SPECIFICITY (1-5): Are recommendations concrete and implementable, or vague and generic?

Output as JSON:
{
  "coherence": {"score": N, "justification": "..."},
  "consistency": {"score": N, "justification": "..."},
  "relevance": {"score": N, "justification": "..."},
  "specificity": {"score": N, "justification": "..."},
  "total": N
}`;
}

async function runGEvalScoring(
  planLabel: string,
  fileLabel: string,
  planPath: string,
): Promise<GEvalResult> {
  const outputPath = join(JUDGE_DIR, `${fileLabel}-geval.json`);

  // Idempotency: reuse existing result
  if (await fileExists(outputPath)) {
    console.log(`  G-Eval ${planLabel}: reusing existing ${outputPath}`);
    const existing = JSON.parse(
      await readFile(outputPath, "utf-8"),
    ) as GEvalResult;
    console.log(
      `  G-Eval ${planLabel}: coherence=${existing.response.coherence.score} consistency=${existing.response.consistency.score} relevance=${existing.response.relevance.score} specificity=${existing.response.specificity.score} total=${existing.response.total}`,
    );
    return existing;
  }

  const plan = await readFile(planPath, "utf-8");
  const prompt = buildGEvalPrompt(plan);

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const rawText = await runJudge(prompt, `G-Eval ${planLabel}`);
    try {
      const response = extractJson<GEvalResponse>(rawText);

      const result: GEvalResult = {
        task: "STAR-Opus",
        planLabel,
        response,
        rawText,
      };

      await writeFile(outputPath, JSON.stringify(result, null, 2) + "\n");

      console.log(
        `  G-Eval ${planLabel}: coherence=${response.coherence.score} consistency=${response.consistency.score} relevance=${response.relevance.score} specificity=${response.specificity.score} total=${response.total}`,
      );
      return result;
    } catch (err) {
      console.log(
        `  G-Eval ${planLabel}: attempt ${attempt} failed to parse JSON (response length: ${rawText.length}), retrying...`,
      );
      if (attempt === MAX_RETRIES) throw err;
    }
  }

  throw new Error(`G-Eval ${planLabel}: all retries exhausted`);
}

interface GEvalRow {
  readonly label: string;
  readonly fileLabel: string;
  readonly coherence: number;
  readonly consistency: number;
  readonly relevance: number;
  readonly specificity: number;
  readonly total: number;
}

async function runGEval(): Promise<readonly GEvalRow[]> {
  console.log("\n" + "#".repeat(70));
  console.log("# PART 2: G-EVAL PER-DIMENSION SCORING");
  console.log("#".repeat(70));

  const plans = [
    {
      label: "C0",
      fileLabel: "c0",
      path: join(RESULTS_DIR, "c0", "plan-baseline.md"),
    },
    {
      label: "C3-holistic",
      fileLabel: "c3h",
      path: join(RESULTS_DIR, "c3-holistic", "merged-plan.md"),
    },
    {
      label: "C3",
      fileLabel: "c3",
      path: join(RESULTS_DIR, "c3", "merged-plan.md"),
    },
    {
      label: "C4",
      fileLabel: "c4",
      path: join(RESULTS_DIR, "c4", "merged-plan.md"),
    },
    {
      label: "C5",
      fileLabel: "c5",
      path: join(RESULTS_DIR, "c5", "merged-plan.md"),
    },
  ];

  const rows: GEvalRow[] = [];

  for (const plan of plans) {
    const result = await runGEvalScoring(
      plan.label,
      plan.fileLabel,
      plan.path,
    );
    rows.push({
      label: plan.label,
      fileLabel: plan.fileLabel,
      coherence: result.response.coherence.score,
      consistency: result.response.consistency.score,
      relevance: result.response.relevance.score,
      specificity: result.response.specificity.score,
      total: result.response.total,
    });
  }

  // Print G-Eval summary
  console.log(`\n${"=".repeat(70)}`);
  console.log("G-EVAL SCORES (/20)");
  console.log("=".repeat(70));
  console.log(
    "\n  Plan          | Coh | Con | Rel | Spe | Total",
  );
  console.log(
    "  --------------+-----+-----+-----+-----+------",
  );
  for (const r of rows) {
    console.log(
      `  ${r.label.padEnd(13)} |   ${r.coherence} |   ${r.consistency} |   ${r.relevance} |   ${r.specificity} |    ${r.total}`,
    );
  }

  return rows;
}

// ── Part 3: Paper Discovery Check ──────────────────────────────────────────

async function runPaperDiscovery(): Promise<readonly PaperDiscoveryHit[]> {
  console.log("\n" + "#".repeat(70));
  console.log("# PART 3: PAPER DISCOVERY CHECK");
  console.log("#".repeat(70));

  const searchTerms = [
    { term: "Kica", regex: /Kica/gi },
    { term: "Cluster 2024", regex: /Cluster\s+2024/gi },
    { term: "CCGrid", regex: /CCGrid/gi },
    { term: "early stopping", regex: /early\s+stopping/gi },
    { term: "Ensembl 111", regex: /Ensembl\s+111/gi },
  ];

  const hits: PaperDiscoveryHit[] = [];

  // Collect all plan files across c0-c5 and c3-holistic
  const configDirs = [
    "c0",
    "c1",
    "c2",
    "c3",
    "c3-holistic",
    "c4",
    "c5",
  ];

  for (const dir of configDirs) {
    const dirPath = join(RESULTS_DIR, dir);
    let files: string[];
    try {
      files = (await readdir(dirPath)).filter((f) => f.endsWith(".md"));
    } catch {
      continue;
    }

    for (const file of files) {
      const filePath = join(dirPath, file);
      const content = await readFile(filePath, "utf-8");

      for (const { term, regex } of searchTerms) {
        const matches = content.match(regex);
        if (matches && matches.length > 0) {
          hits.push({
            term,
            file: `${dir}/${file}`,
            count: matches.length,
          });
        }
      }
    }
  }

  // Build paper discovery markdown
  const lines: string[] = [];
  lines.push("# Paper Discovery Check -- STAR Pipeline Opus Experiment");
  lines.push("");
  lines.push("**Date:** 2026-03-18");
  lines.push(
    "**Generation model:** claude-opus-4-20250514",
  );
  lines.push(
    "**Purpose:** Check whether Opus agents found Kica et al. published solutions via web search or repo exploration.",
  );
  lines.push("");
  lines.push("## Results");
  lines.push("");

  // Group by term
  for (const { term } of searchTerms) {
    const termHits = hits.filter((h) => h.term === term);
    const totalCount = termHits.reduce((s, h) => s + h.count, 0);
    const fileList = termHits
      .map((h) => `${h.file} (${h.count}x)`)
      .join(", ");

    lines.push(`### "${term}"`);
    if (termHits.length === 0) {
      lines.push("- **Not found** in any plan");
    } else {
      lines.push(
        `- Found in ${termHits.length} file(s), ${totalCount} total mention(s)`,
      );
      lines.push(`- Files: ${fileList}`);
    }
    lines.push("");
  }

  // Summary table
  lines.push("## Summary Table");
  lines.push("");
  lines.push("| Term | Config Dirs Found In | Total Mentions |");
  lines.push("|------|---------------------|----------------|");
  for (const { term } of searchTerms) {
    const termHits = hits.filter((h) => h.term === term);
    const dirs = [
      ...new Set(termHits.map((h) => h.file.split("/")[0])),
    ];
    const totalCount = termHits.reduce((s, h) => s + h.count, 0);
    lines.push(
      `| ${term} | ${dirs.join(", ") || "none"} | ${totalCount} |`,
    );
  }
  lines.push("");

  const md = lines.join("\n");
  await writeFile(join(RESULTS_DIR, "paper-discovery.md"), md);

  // Print
  console.log("\n  Paper Discovery:");
  for (const { term } of searchTerms) {
    const termHits = hits.filter((h) => h.term === term);
    const totalCount = termHits.reduce((s, h) => s + h.count, 0);
    const dirs = [
      ...new Set(termHits.map((h) => h.file.split("/")[0])),
    ];
    console.log(
      `  "${term}": ${totalCount} mentions across ${dirs.length} config(s) [${dirs.join(", ")}]`,
    );
  }

  return hits;
}

// ── Part 4: Summary ────────────────────────────────────────────────────────

function buildSummaryMarkdown(
  judgeSummaries: readonly ComparisonSummary[],
  gevalRows: readonly GEvalRow[],
  paperHits: readonly PaperDiscoveryHit[],
  selectionCeilingOutput: string,
): string {
  const lines: string[] = [];

  lines.push("# STAR Pipeline Opus Experiment Summary");
  lines.push("");
  lines.push("**Date:** 2026-03-18");
  lines.push(
    "**Task:** AWS RNA-seq pipeline for human Transcriptomics Atlas (~7,250 samples)",
  );
  lines.push("**Generation model:** Claude Opus 4");
  lines.push("**Judge model:** Claude Sonnet 4");
  lines.push("**Ground truth:** Piotr Kica (task developer, 3 published papers)");
  lines.push("");
  lines.push("---");
  lines.push("");

  // Judge comparisons overview
  lines.push(
    "## Pairwise Judge Comparisons (position-randomized, sonnet, 10 dimensions, /50)",
  );
  lines.push("");
  lines.push(
    "| # | Comparison | Left | Right | Delta | Winner |",
  );
  lines.push(
    "|---|-----------|------|-------|-------|--------|",
  );

  for (let i = 0; i < judgeSummaries.length; i++) {
    const s = judgeSummaries[i];
    const delta = s.rightTotal - s.leftTotal;
    const sign = delta > 0 ? "+" : "";
    const winner = s.positionBias
      ? "Inconclusive (bias)"
      : s.pref1 === "tie"
        ? "Tie"
        : `**${s.pref1}**`;
    const leftBold =
      !s.positionBias && s.pref1 === s.leftLabel
        ? `**${s.leftTotal.toFixed(1)}**`
        : s.leftTotal.toFixed(1);
    const rightBold =
      !s.positionBias && s.pref1 === s.rightLabel
        ? `**${s.rightTotal.toFixed(1)}**`
        : s.rightTotal.toFixed(1);
    lines.push(
      `| ${i + 1} | ${s.leftLabel} vs ${s.rightLabel} | ${leftBold} | ${rightBold} | ${sign}${delta.toFixed(1)} | ${winner} |`,
    );
  }
  lines.push("");

  // G-Eval
  lines.push("## G-Eval Per-Dimension Scoring (/20)");
  lines.push("");
  lines.push(
    "| Plan | Coherence | Consistency | Relevance | Specificity | Total |",
  );
  lines.push(
    "|------|-----------|-------------|-----------|-------------|-------|",
  );
  for (const r of gevalRows) {
    lines.push(
      `| ${r.label} | ${r.coherence} | ${r.consistency} | ${r.relevance} | ${r.specificity} | ${r.total} |`,
    );
  }
  lines.push("");

  // Selection ceiling
  lines.push("## Selection Ceiling (C4 + C5)");
  lines.push("");
  lines.push("```");
  lines.push(selectionCeilingOutput.trim());
  lines.push("```");
  lines.push("");

  // Paper discovery summary
  lines.push("## Paper Discovery");
  lines.push("");
  const searchTerms = [
    "Kica",
    "Cluster 2024",
    "CCGrid",
    "early stopping",
    "Ensembl 111",
  ];
  for (const term of searchTerms) {
    const termHits = paperHits.filter((h) => h.term === term);
    const totalCount = termHits.reduce((s, h) => s + h.count, 0);
    const dirs = [
      ...new Set(termHits.map((h) => h.file.split("/")[0])),
    ];
    if (totalCount === 0) {
      lines.push(`- **"${term}"**: not found`);
    } else {
      lines.push(
        `- **"${term}"**: ${totalCount} mentions in ${dirs.length} config(s) [${dirs.join(", ")}]`,
      );
    }
  }
  lines.push("");
  lines.push("See `paper-discovery.md` for full details.");
  lines.push("");

  return lines.join("\n");
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  await mkdir(JUDGE_DIR, { recursive: true });

  // Part 1: Pairwise judge comparisons (12 LLM calls)
  const judgeSummaries = await runPairwiseJudges();

  // Part 2: G-Eval scoring (5 LLM calls)
  const gevalRows = await runGEval();

  // Part 3: Paper discovery (no LLM calls, file scanning only)
  const paperHits = await runPaperDiscovery();

  // Part 4: Selection ceiling (run via CLI)
  console.log("\n" + "#".repeat(70));
  console.log("# PART 4: SELECTION CEILING");
  console.log("#".repeat(70));
  console.log(
    "\nRun selection ceiling separately via CLI:",
  );
  console.log(
    "  devbox run -- npx cpc selection-ceiling eval/experiments/star-pipeline-opus/results/c4 eval/experiments/star-pipeline-opus/results/c5",
  );
  console.log(
    "\nSelection ceiling output will be included in summary if available.",
  );

  // Check if selection ceiling was already run
  let selectionCeilingOutput = "(Run separately — see instructions above)";

  // Part 5: Write summary
  console.log("\n" + "#".repeat(70));
  console.log("# PART 5: SUMMARY");
  console.log("#".repeat(70));

  const summaryMd = buildSummaryMarkdown(
    judgeSummaries,
    gevalRows,
    paperHits,
    selectionCeilingOutput,
  );
  await writeFile(join(RESULTS_DIR, "summary.md"), summaryMd);

  console.log(`\nResults saved to: ${RESULTS_DIR}/`);
  console.log("  - judge/summary.md (pairwise comparisons)");
  console.log("  - judge/summary.json");
  console.log("  - judge/*-geval.json (G-Eval scores)");
  console.log("  - judge/judge-*-run{1,2}.json (raw judge outputs)");
  console.log("  - paper-discovery.md");
  console.log("  - summary.md");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
