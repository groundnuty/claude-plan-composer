/**
 * Judge assessment for STAR pipeline opus refinement validation.
 *
 * Pairwise comparisons (each with 2 position-randomized runs):
 *   1. Refinement delta (BLIND): pre-refine vs refined (tag: "pre-vs-refined")
 *   2. Refined vs non-refined baseline: refined vs #226 C3 (tag: "refined-vs-baseline")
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

// Plan paths
const PRE_REFINE_PATH = join(__dirname, "c3", "merged-plan-pre-refine.md");
const REFINED_PATH = join(__dirname, "c3", "merged-plan.md");
const BASELINE_PATH = join(
  __dirname,
  "..",
  "star-pipeline-opus-v2-no-papers",
  "results",
  "c3",
  "merged-plan.md",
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

// ── Summary formatting ─────────────────────────────────────────────────────

function buildSummaryMarkdown(
  summaries: readonly ComparisonSummary[],
): string {
  const lines: string[] = [];

  lines.push("# STAR Pipeline Opus Refinement: Judge Assessment");
  lines.push("");
  lines.push(
    "Lenses: security, maintainability, performance, critical-review.",
  );
  lines.push(
    "Config: C3-simple merge with refinement enabled, opus model, no papers in work_dir.",
  );
  lines.push("");
  lines.push("Generation model: claude-opus-4-20250514");
  lines.push("Judge model: claude-sonnet-4-20250514");
  lines.push(
    `10 dimensions scored on 1-5 scale (max total: ${MAX_PAIRWISE_SCORE}).`,
  );
  lines.push("");

  // Pairwise overview table
  lines.push("## Pairwise Judge Comparisons");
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

  // Interpretation
  lines.push("## Interpretation");
  lines.push("");

  const preVsRefined = summaries.find((s) => s.tag === "pre-vs-refined");
  const refinedVsBaseline = summaries.find(
    (s) => s.tag === "refined-vs-baseline",
  );

  if (preVsRefined) {
    const delta = preVsRefined.rightTotal - preVsRefined.leftTotal;
    if (delta > 1) {
      lines.push(
        `- **Refined > Pre-refine** (+${delta.toFixed(1)}/${MAX_PAIRWISE_SCORE}): Refinement step improves plan quality.`,
      );
    } else if (delta < -1) {
      lines.push(
        `- **Pre-refine > Refined** (${delta.toFixed(1)}/${MAX_PAIRWISE_SCORE}): Refinement step degrades plan quality.`,
      );
    } else {
      lines.push(
        `- **Pre-refine ~ Refined** (delta=${delta.toFixed(1)}/${MAX_PAIRWISE_SCORE}): Refinement step has negligible effect.`,
      );
    }
  }

  if (refinedVsBaseline) {
    const delta =
      refinedVsBaseline.rightTotal - refinedVsBaseline.leftTotal;
    if (delta > 1) {
      lines.push(
        `- **Refined > Baseline** (+${delta.toFixed(1)}/${MAX_PAIRWISE_SCORE}): Refined plan outperforms non-refined baseline from #226.`,
      );
    } else if (delta < -1) {
      lines.push(
        `- **Baseline > Refined** (${delta.toFixed(1)}/${MAX_PAIRWISE_SCORE}): Non-refined baseline from #226 outperforms refined plan.`,
      );
    } else {
      lines.push(
        `- **Refined ~ Baseline** (delta=${delta.toFixed(1)}/${MAX_PAIRWISE_SCORE}): Refined plan and non-refined baseline are comparable.`,
      );
    }
  }

  lines.push("");

  return lines.join("\n");
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  await mkdir(JUDGE_DIR, { recursive: true });

  const template = await readFile(JUDGE_TEMPLATE, "utf-8");

  // Verify all plan files exist
  for (const [label, path] of [
    ["pre-refine", PRE_REFINE_PATH],
    ["refined", REFINED_PATH],
    ["baseline (#226)", BASELINE_PATH],
  ] as const) {
    if (!(await fileExists(path))) {
      throw new Error(`Missing plan file for ${label}: ${path}`);
    }
  }

  // Build comparison list
  const comparisons: Comparison[] = [
    {
      leftLabel: "pre-refine",
      rightLabel: "refined",
      leftPath: PRE_REFINE_PATH,
      rightPath: REFINED_PATH,
      tag: "pre-vs-refined",
    },
    {
      leftLabel: "baseline-226",
      rightLabel: "refined",
      leftPath: BASELINE_PATH,
      rightPath: REFINED_PATH,
      tag: "refined-vs-baseline",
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

  // ── Final summary ──────────────────────────────────────────────────────

  console.log(`\n${"=".repeat(70)}`);
  console.log("STAR OPUS REFINEMENT ASSESSMENT: FULL SUMMARY");
  console.log("=".repeat(70));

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

  console.log("\n" + "=".repeat(70));

  // Save summary markdown
  const summaryMd = buildSummaryMarkdown(summaries);
  await writeFile(
    join(JUDGE_DIR, "refinement-assessment-summary.md"),
    summaryMd + "\n",
  );

  // Save raw summary JSON
  await writeFile(
    join(JUDGE_DIR, "refinement-assessment-summary.json"),
    JSON.stringify(
      {
        comparisons: summaries,
      },
      null,
      2,
    ) + "\n",
  );

  console.log("\nResults saved to:");
  console.log(`  ${JUDGE_DIR}/`);
  console.log("  - refinement-assessment-summary.md");
  console.log("  - refinement-assessment-summary.json");
  for (const comp of comparisons) {
    console.log(`  - judge-${comp.tag}-run1.json`);
    console.log(`  - judge-${comp.tag}-run2.json`);
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
