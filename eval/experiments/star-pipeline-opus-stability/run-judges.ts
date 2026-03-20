/**
 * Judge assessment for STAR pipeline opus stability test.
 *
 * 3 identical C3-simple runs compared pairwise and against C0 baseline.
 *
 * Inter-run comparisons (each with 2 position-randomized runs):
 *   1. run-1 vs run-2 (tag: "run1-vs-run2")
 *   2. run-1 vs run-3 (tag: "run1-vs-run3")
 *   3. run-2 vs run-3 (tag: "run2-vs-run3")
 *
 * All vs C0:
 *   4. run-1 vs C0 (tag: "run1-vs-c0")
 *   5. run-2 vs C0 (tag: "run2-vs-c0")
 *   6. run-3 vs C0 (tag: "run3-vs-c0")
 *
 * Judge model: claude-sonnet-4-20250514
 */

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ── Paths ──────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(__dirname, "results");
const JUDGE_DIR = join(RESULTS_DIR, "judge");
const JUDGE_TEMPLATE = join(__dirname, "judge-prompt.md");

const C0_BASELINE = join(
  __dirname,
  "..",
  "star-pipeline-opus-v2-no-papers",
  "results",
  "c0",
  "plan-baseline.md",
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

interface GDimension {
  readonly score: number;
  readonly justification: string;
}

interface GResponse {
  readonly coherence: GDimension;
  readonly consistency: GDimension;
  readonly relevance: GDimension;
  readonly specificity: GDimension;
  readonly total: number;
}

interface GResult {
  readonly planLabel: string;
  readonly response: GResponse;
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

const MAX_RETRIES = 3;

// ── Helpers ────────────────────────────────────────────────────────────────

function buildPairwisePrompt(
  template: string,
  planA: string,
  planB: string,
): string {
  return template.replace("{PLAN_A}", planA).replace("{PLAN_B}", planB);
}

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

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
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

async function runJudgeCall(
  prompt: string,
  runLabel: string,
): Promise<string> {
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

// ── Pairwise Comparison ────────────────────────────────────────────────────

async function runComparison(
  template: string,
  comp: Comparison,
): Promise<ComparisonSummary> {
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
    const raw1 = await runJudgeCall(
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
    const raw2 = await runJudgeCall(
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

// ── G-Score Assessment ─────────────────────────────────────────────────────

function buildGScoringPrompt(plan: string): string {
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

async function runGScoring(
  planLabel: string,
  planPath: string,
  fileLabel: string,
): Promise<GResult> {
  const outputPath = join(JUDGE_DIR, `${fileLabel}-gscoring.json`);

  // Idempotency: reuse existing result if available
  if (await fileExists(outputPath)) {
    console.log(`  G-Score ${planLabel}: reusing existing ${outputPath}`);
    const existing = JSON.parse(
      await readFile(outputPath, "utf-8"),
    ) as GResult;
    console.log(
      `  G-Score ${planLabel}: coherence=${existing.response.coherence.score} consistency=${existing.response.consistency.score} relevance=${existing.response.relevance.score} specificity=${existing.response.specificity.score} total=${existing.response.total}`,
    );
    return existing;
  }

  const plan = await readFile(planPath, "utf-8");
  const prompt = buildGScoringPrompt(plan);

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const rawText = await runJudgeCall(prompt, `G-Score ${planLabel}`);
    try {
      const response = extractJson<GResponse>(rawText);

      const result: GResult = {
        planLabel,
        response,
        rawText,
      };

      await writeFile(outputPath, JSON.stringify(result, null, 2) + "\n");

      console.log(
        `  G-Score ${planLabel}: coherence=${response.coherence.score} consistency=${response.consistency.score} relevance=${response.relevance.score} specificity=${response.specificity.score} total=${response.total}`,
      );
      return result;
    } catch (err) {
      console.log(
        `  G-Score ${planLabel}: attempt ${attempt} failed to parse JSON, retrying...`,
      );
      if (attempt === MAX_RETRIES) throw err;
    }
  }

  throw new Error(`G-Score ${planLabel}: all retries exhausted`);
}

// ── Summary formatting ─────────────────────────────────────────────────────

function buildSummaryMarkdown(
  summaries: readonly ComparisonSummary[],
  gResults: readonly GResult[],
  structuralMetrics: readonly { label: string; wordCount: number; sectionCount: number }[],
): string {
  const lines: string[] = [];

  lines.push("# STAR Pipeline Opus Stability Test: 3 Repeated C3 Runs");
  lines.push("");
  lines.push("Lenses: security, maintainability, performance, critical-review.");
  lines.push("Config: C3-simple with refinement, 200 max turns, weighted dimensions, no papers in work_dir.");
  lines.push("");
  lines.push("Generation model: claude-opus-4-20250514");
  lines.push("Judge model: claude-sonnet-4-20250514");
  lines.push(`10 dimensions scored on 1-5 scale (max total: ${MAX_PAIRWISE_SCORE}).`);
  lines.push("");

  // Structural metrics
  lines.push("## Structural Metrics");
  lines.push("");
  lines.push("| Run | Word Count | Section Count |");
  lines.push("|-----|-----------|---------------|");
  for (const m of structuralMetrics) {
    lines.push(`| ${m.label} | ${m.wordCount} | ${m.sectionCount} |`);
  }
  const wordCounts = structuralMetrics.map((m) => m.wordCount);
  const avgWords = wordCounts.reduce((a, b) => a + b, 0) / wordCounts.length;
  const stdDevWords = Math.sqrt(
    wordCounts.reduce((sum, w) => sum + (w - avgWords) ** 2, 0) / wordCounts.length,
  );
  const cvWords = (stdDevWords / avgWords) * 100;
  lines.push("");
  lines.push(`Word count: mean=${avgWords.toFixed(0)}, std=${stdDevWords.toFixed(0)}, CV=${cvWords.toFixed(1)}%`);
  lines.push("");

  // Inter-run comparisons
  const interRunComps = summaries.filter(
    (s) => s.tag.startsWith("run") && !s.tag.includes("c0"),
  );
  const vsC0Comps = summaries.filter((s) => s.tag.includes("c0"));

  lines.push("## Inter-Run Pairwise Comparisons (Stability)");
  lines.push("");
  lines.push(
    "| # | Comparison | Left Avg | Right Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |",
  );
  lines.push(
    "|---|-----------|----------|-----------|-------|-----------|-----------|-------|",
  );

  for (let i = 0; i < interRunComps.length; i++) {
    const s = interRunComps[i];
    const delta = s.rightTotal - s.leftTotal;
    const sign = delta > 0 ? "+" : "";
    const biasFlag = s.positionBias ? "YES" : "no";
    lines.push(
      `| ${i + 1} | ${s.leftLabel} vs ${s.rightLabel} | ${s.leftTotal.toFixed(1)}/${MAX_PAIRWISE_SCORE} | ${s.rightTotal.toFixed(1)}/${MAX_PAIRWISE_SCORE} | ${sign}${delta.toFixed(1)} | ${s.pref1} | ${s.pref2} | ${biasFlag} |`,
    );
  }
  lines.push("");

  // Variance analysis
  const interDeltas = interRunComps.map((s) =>
    Math.abs(s.rightTotal - s.leftTotal),
  );
  const avgDelta =
    interDeltas.reduce((a, b) => a + b, 0) / interDeltas.length;
  const maxDelta = Math.max(...interDeltas);
  lines.push(
    `Inter-run variance: mean |delta|=${avgDelta.toFixed(1)}, max |delta|=${maxDelta.toFixed(1)}/${MAX_PAIRWISE_SCORE}`,
  );
  lines.push("");

  // vs C0 comparisons
  lines.push("## All Runs vs C0 Baseline");
  lines.push("");
  lines.push(
    "| # | Comparison | Left Avg | Right Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |",
  );
  lines.push(
    "|---|-----------|----------|-----------|-------|-----------|-----------|-------|",
  );

  for (let i = 0; i < vsC0Comps.length; i++) {
    const s = vsC0Comps[i];
    const delta = s.rightTotal - s.leftTotal;
    const sign = delta > 0 ? "+" : "";
    const biasFlag = s.positionBias ? "YES" : "no";
    lines.push(
      `| ${i + 1} | ${s.leftLabel} vs ${s.rightLabel} | ${s.leftTotal.toFixed(1)}/${MAX_PAIRWISE_SCORE} | ${s.rightTotal.toFixed(1)}/${MAX_PAIRWISE_SCORE} | ${sign}${delta.toFixed(1)} | ${s.pref1} | ${s.pref2} | ${biasFlag} |`,
    );
  }
  lines.push("");

  // C0 delta variance
  const c0Deltas = vsC0Comps.map((s) => s.leftTotal - s.rightTotal); // C3 - C0
  const avgC0Delta = c0Deltas.reduce((a, b) => a + b, 0) / c0Deltas.length;
  const stdC0Delta = Math.sqrt(
    c0Deltas.reduce((sum, d) => sum + (d - avgC0Delta) ** 2, 0) /
      c0Deltas.length,
  );
  lines.push(
    `C3 vs C0 delta: mean=${avgC0Delta.toFixed(1)}, std=${stdC0Delta.toFixed(1)}`,
  );
  lines.push("");

  // G-Score
  lines.push("## G-Score Per-Dimension Scoring");
  lines.push("");
  lines.push(
    "| Plan | Coherence | Consistency | Relevance | Specificity | Total |",
  );
  lines.push(
    "|------|-----------|-------------|-----------|-------------|-------|",
  );
  for (const g of gResults) {
    const r = g.response;
    lines.push(
      `| ${g.planLabel} | ${r.coherence.score}/5 | ${r.consistency.score}/5 | ${r.relevance.score}/5 | ${r.specificity.score}/5 | ${r.total}/20 |`,
    );
  }
  lines.push("");

  // G-Score variance
  const gTotals = gResults
    .filter((g) => g.planLabel.startsWith("run-"))
    .map((g) => g.response.total);
  if (gTotals.length > 0) {
    const avgG = gTotals.reduce((a, b) => a + b, 0) / gTotals.length;
    const stdG = Math.sqrt(
      gTotals.reduce((sum, t) => sum + (t - avgG) ** 2, 0) / gTotals.length,
    );
    lines.push(`G-Score variance: mean=${avgG.toFixed(1)}, std=${stdG.toFixed(1)}`);
    lines.push("");
  }

  // Interpretation
  lines.push("## Interpretation");
  lines.push("");

  if (maxDelta <= 3) {
    lines.push(
      `- **High stability**: Inter-run max delta is ${maxDelta.toFixed(1)}/${MAX_PAIRWISE_SCORE} (${((maxDelta / MAX_PAIRWISE_SCORE) * 100).toFixed(1)}%). Repeated C3 runs produce comparable quality.`,
    );
  } else if (maxDelta <= 6) {
    lines.push(
      `- **Moderate stability**: Inter-run max delta is ${maxDelta.toFixed(1)}/${MAX_PAIRWISE_SCORE} (${((maxDelta / MAX_PAIRWISE_SCORE) * 100).toFixed(1)}%). Some variance across runs but within acceptable bounds.`,
    );
  } else {
    lines.push(
      `- **Low stability**: Inter-run max delta is ${maxDelta.toFixed(1)}/${MAX_PAIRWISE_SCORE} (${((maxDelta / MAX_PAIRWISE_SCORE) * 100).toFixed(1)}%). Significant variance across runs.`,
    );
  }

  const allBeatC0 = vsC0Comps.every(
    (s) => s.leftTotal > s.rightTotal,
  );
  if (allBeatC0) {
    lines.push(
      `- **Consistent C3 > C0**: All 3 runs beat C0 baseline (mean delta: +${avgC0Delta.toFixed(1)}).`,
    );
  } else {
    const beatsC0Count = vsC0Comps.filter(
      (s) => s.leftTotal > s.rightTotal,
    ).length;
    lines.push(
      `- **C3 vs C0**: ${beatsC0Count}/3 runs beat C0 baseline (mean delta: ${avgC0Delta.toFixed(1)}).`,
    );
  }

  lines.push("");

  return lines.join("\n");
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  await mkdir(JUDGE_DIR, { recursive: true });

  const template = await readFile(JUDGE_TEMPLATE, "utf-8");

  // Build comparison list
  const comparisons: Comparison[] = [
    // Inter-run comparisons
    {
      leftLabel: "run-1",
      rightLabel: "run-2",
      leftPath: join(__dirname, "run-1", "merged-plan.md"),
      rightPath: join(__dirname, "run-2", "merged-plan.md"),
      tag: "run1-vs-run2",
    },
    {
      leftLabel: "run-1",
      rightLabel: "run-3",
      leftPath: join(__dirname, "run-1", "merged-plan.md"),
      rightPath: join(__dirname, "run-3", "merged-plan.md"),
      tag: "run1-vs-run3",
    },
    {
      leftLabel: "run-2",
      rightLabel: "run-3",
      leftPath: join(__dirname, "run-2", "merged-plan.md"),
      rightPath: join(__dirname, "run-3", "merged-plan.md"),
      tag: "run2-vs-run3",
    },
    // All vs C0
    {
      leftLabel: "run-1",
      rightLabel: "C0",
      leftPath: join(__dirname, "run-1", "merged-plan.md"),
      rightPath: C0_BASELINE,
      tag: "run1-vs-c0",
    },
    {
      leftLabel: "run-2",
      rightLabel: "C0",
      leftPath: join(__dirname, "run-2", "merged-plan.md"),
      rightPath: C0_BASELINE,
      tag: "run2-vs-c0",
    },
    {
      leftLabel: "run-3",
      rightLabel: "C0",
      leftPath: join(__dirname, "run-3", "merged-plan.md"),
      rightPath: C0_BASELINE,
      tag: "run3-vs-c0",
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

  // ── G-Score on all runs + C0 ────────────────────────────────────────────

  console.log(`\n${"#".repeat(70)}`);
  console.log("# G-SCORE ASSESSMENTS");
  console.log("#".repeat(70));

  const gC0 = await runGScoring("C0", C0_BASELINE, "c0");
  const gRun1 = await runGScoring(
    "run-1",
    join(__dirname, "run-1", "merged-plan.md"),
    "run-1",
  );
  const gRun2 = await runGScoring(
    "run-2",
    join(__dirname, "run-2", "merged-plan.md"),
    "run-2",
  );
  const gRun3 = await runGScoring(
    "run-3",
    join(__dirname, "run-3", "merged-plan.md"),
    "run-3",
  );

  const gResults = [gC0, gRun1, gRun2, gRun3];

  // ── Structural metrics ──────────────────────────────────────────────────

  const structuralMetrics: { label: string; wordCount: number; sectionCount: number }[] = [];
  for (const runName of ["run-1", "run-2", "run-3"]) {
    const content = await readFile(
      join(__dirname, runName, "merged-plan.md"),
      "utf-8",
    );
    const wordCount = content.split(/\s+/).filter(Boolean).length;
    const sectionCount = (content.match(/^#+\s/gm) ?? []).length;
    structuralMetrics.push({ label: runName, wordCount, sectionCount });
  }

  // ── Final summary ──────────────────────────────────────────────────────

  console.log(`\n${"=".repeat(70)}`);
  console.log("STABILITY TEST: FULL SUMMARY");
  console.log("=".repeat(70));

  console.log("\nStructural metrics:");
  for (const m of structuralMetrics) {
    console.log(`  ${m.label}: ${m.wordCount} words, ${m.sectionCount} sections`);
  }

  console.log(
    `\n  # | Comparison              | Left   | Right  | Delta  | Pref 1      | Pref 2      | Bias?`,
  );
  console.log(
    "  --+-------------------------+--------+--------+--------+-------------+-------------+------",
  );

  for (let i = 0; i < summaries.length; i++) {
    const s = summaries[i];
    const delta = s.rightTotal - s.leftTotal;
    const sign = delta > 0 ? "+" : "";
    const compLabel = `${s.leftLabel} vs ${s.rightLabel}`.padEnd(23);
    const biasFlag = s.positionBias ? "YES" : "no";
    console.log(
      `  ${i + 1} | ${compLabel} | ${s.leftTotal.toFixed(1).padStart(5)}/${MAX_PAIRWISE_SCORE} | ${s.rightTotal.toFixed(1).padStart(5)}/${MAX_PAIRWISE_SCORE} | ${(sign + delta.toFixed(1)).padStart(6)} | ${s.pref1.padEnd(11)} | ${s.pref2.padEnd(11)} | ${biasFlag}`,
    );
  }

  console.log("\n  G-Scores:");
  for (const g of gResults) {
    const r = g.response;
    console.log(
      `  ${g.planLabel}: coherence=${r.coherence.score} consistency=${r.consistency.score} relevance=${r.relevance.score} specificity=${r.specificity.score} total=${r.total}/20`,
    );
  }

  console.log("\n" + "=".repeat(70));

  // Save summary markdown
  const summaryMd = buildSummaryMarkdown(summaries, gResults, structuralMetrics);
  await writeFile(join(RESULTS_DIR, "summary.md"), summaryMd + "\n");

  // Save raw summary JSON
  await writeFile(
    join(JUDGE_DIR, "stability-assessment-summary.json"),
    JSON.stringify(
      {
        comparisons: summaries,
        gscoring: gResults.map((g) => ({
          planLabel: g.planLabel,
          response: g.response,
        })),
        structuralMetrics,
      },
      null,
      2,
    ) + "\n",
  );

  console.log("\nResults saved to:");
  console.log(`  ${RESULTS_DIR}/summary.md`);
  console.log(`  ${JUDGE_DIR}/stability-assessment-summary.json`);
  for (const comp of comparisons) {
    console.log(`  - judge-${comp.tag}-run1.json`);
    console.log(`  - judge-${comp.tag}-run2.json`);
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
