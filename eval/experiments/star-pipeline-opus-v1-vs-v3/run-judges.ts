/**
 * Judge assessment for STAR pipeline v1 vs v3 plan comparison.
 *
 * Pairwise comparisons (each with 2 position-randomized runs):
 *   1. C0-v1 vs C0-v3 (tag: "c0-v1-vs-v3")
 *   2. C3-simple-v1 vs C3-simple-v3 (tag: "c3simple-v1-vs-v3")
 *   3. C3-teams-v1 vs C3-teams-v3 (tag: "c3teams-v1-vs-v3")
 *
 * v1: default lenses, no system prompt, no refinement
 * v3: task-specific lenses, system prompt, context protection
 *
 * Judge model: claude-sonnet-4-20250514
 */

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ── Paths ──────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const JUDGE_DIR = join(__dirname, "results", "judge");

// Use the STAR judge prompt (10 dimensions, /50)
const JUDGE_TEMPLATE = join(
  __dirname,
  "..",
  "star-pipeline",
  "judge-prompt.md",
);

// v1 plans (default lenses, no system prompt, no refinement)
const V1_DIR = join(
  __dirname,
  "..",
  "star-pipeline-opus-no-papers",
  "results",
);

// v3 plans (task-specific lenses, system prompt, context protection)
const V3_DIR = join(
  __dirname,
  "..",
  "star-pipeline-opus-v2-no-papers",
  "results",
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

    // Run 1: left=A, right=B (with retry on parse failure)
    const prompt1 = buildPairwisePrompt(template, leftPlan, rightPlan);
    let response1: JudgeResponse | undefined;
    let raw1 = "";
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      raw1 = await runJudgeCall(
        prompt1,
        `${comp.tag} Run 1 (${comp.leftLabel}=A, ${comp.rightLabel}=B)`,
      );
      try {
        response1 = extractJson<JudgeResponse>(raw1);
        break;
      } catch (err) {
        console.log(
          `  Run 1 attempt ${attempt} failed to parse JSON, retrying...`,
        );
        if (attempt === MAX_RETRIES) throw err;
      }
    }
    result1 = {
      run: 1,
      planALabel: comp.leftLabel,
      planBLabel: comp.rightLabel,
      response: response1!,
      rawText: raw1,
    };

    // Run 2: right=A, left=B (position swap, with retry on parse failure)
    const prompt2 = buildPairwisePrompt(template, rightPlan, leftPlan);
    let response2: JudgeResponse | undefined;
    let raw2 = "";
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      raw2 = await runJudgeCall(
        prompt2,
        `${comp.tag} Run 2 (${comp.rightLabel}=A, ${comp.leftLabel}=B)`,
      );
      try {
        response2 = extractJson<JudgeResponse>(raw2);
        break;
      } catch (err) {
        console.log(
          `  Run 2 attempt ${attempt} failed to parse JSON, retrying...`,
        );
        if (attempt === MAX_RETRIES) throw err;
      }
    }
    result2 = {
      run: 2,
      planALabel: comp.rightLabel,
      planBLabel: comp.leftLabel,
      response: response2!,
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

  lines.push("# STAR Pipeline: v1 vs v3 Plan Comparison");
  lines.push("");
  lines.push("## Experimental Setup");
  lines.push("");
  lines.push("**v1** (default lenses, basic config):");
  lines.push(
    "- Lenses: security, maintainability, performance, critical-review",
  );
  lines.push("- System prompt: none");
  lines.push("- Refinement: none");
  lines.push("- Source: eval/experiments/star-pipeline-opus-no-papers/ (#194)");
  lines.push("");
  lines.push("**v3** (task-specific lenses, improved config):");
  lines.push(
    "- Lenses: portability, reliability, performance, critical-review",
  );
  lines.push("- System prompt: yes (with context protection)");
  lines.push("- Refinement: not available (pre-#229)");
  lines.push(
    "- Source: eval/experiments/star-pipeline-opus-v2-no-papers/ (#226)",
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
    "| # | Comparison | v1 Avg | v3 Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |",
  );
  lines.push(
    "|---|-----------|--------|--------|-------|-----------|-----------|-------|",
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

  const c0 = summaries.find((s) => s.tag === "c0-v1-vs-v3");
  const c3simple = summaries.find((s) => s.tag === "c3simple-v1-vs-v3");
  const c3teams = summaries.find((s) => s.tag === "c3teams-v1-vs-v3");

  if (c0) {
    const delta = c0.rightTotal - c0.leftTotal;
    if (delta > 1) {
      lines.push(
        `- **C0-v3 > C0-v1** (+${delta.toFixed(1)}): Improved config improves baseline plan quality.`,
      );
    } else if (delta < -1) {
      lines.push(
        `- **C0-v1 > C0-v3** (${delta.toFixed(1)}): Original config produces better baseline plans.`,
      );
    } else {
      lines.push(
        "- **C0-v1 ~ C0-v3**: Baseline plans are comparable across configs.",
      );
    }
  }

  if (c3simple) {
    const delta = c3simple.rightTotal - c3simple.leftTotal;
    if (delta > 1) {
      lines.push(
        `- **C3-simple-v3 > C3-simple-v1** (+${delta.toFixed(1)}): Task-specific lenses improve simple merge quality.`,
      );
    } else if (delta < -1) {
      lines.push(
        `- **C3-simple-v1 > C3-simple-v3** (${delta.toFixed(1)}): Default lenses produce better simple merge.`,
      );
    } else {
      lines.push(
        "- **C3-simple-v1 ~ C3-simple-v3**: Simple merge quality is comparable across configs.",
      );
    }
  }

  if (c3teams) {
    const delta = c3teams.rightTotal - c3teams.leftTotal;
    if (delta > 1) {
      lines.push(
        `- **C3-teams-v3 > C3-teams-v1** (+${delta.toFixed(1)}): Task-specific lenses improve teams merge quality.`,
      );
    } else if (delta < -1) {
      lines.push(
        `- **C3-teams-v1 > C3-teams-v3** (${delta.toFixed(1)}): Default lenses produce better teams merge.`,
      );
    } else {
      lines.push(
        "- **C3-teams-v1 ~ C3-teams-v3**: Teams merge quality is comparable across configs.",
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

  // Build comparison list: v1 (left) vs v3 (right)
  const comparisons: Comparison[] = [
    {
      leftLabel: "C0-v1",
      rightLabel: "C0-v3",
      leftPath: join(V1_DIR, "c0", "plan-baseline.md"),
      rightPath: join(V3_DIR, "c0", "plan-baseline.md"),
      tag: "c0-v1-vs-v3",
    },
    {
      leftLabel: "C3-simple-v1",
      rightLabel: "C3-simple-v3",
      leftPath: join(V1_DIR, "c3", "merged-plan.md"),
      rightPath: join(V3_DIR, "c3", "merged-plan.md"),
      tag: "c3simple-v1-vs-v3",
    },
    {
      leftLabel: "C3-teams-v1",
      rightLabel: "C3-teams-v3",
      leftPath: join(V1_DIR, "c3-teams", "merged-plan.md"),
      rightPath: join(V3_DIR, "c3-teams", "merged-plan.md"),
      tag: "c3teams-v1-vs-v3",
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
  console.log("STAR v1 vs v3 ASSESSMENT: FULL SUMMARY");
  console.log("=".repeat(70));

  console.log(
    `\n  # | Comparison              | v1     | v3     | Delta  | Pref 1      | Pref 2      | Bias?`,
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
    join(__dirname, "results", "summary.md"),
    summaryMd + "\n",
  );

  // Save raw summary JSON
  await writeFile(
    join(JUDGE_DIR, "v1-vs-v3-summary.json"),
    JSON.stringify(
      {
        comparisons: summaries,
      },
      null,
      2,
    ) + "\n",
  );

  console.log("\nResults saved to:");
  console.log(`  ${join(__dirname, "results", "summary.md")}`);
  console.log(`  ${JUDGE_DIR}/`);
  for (const comp of comparisons) {
    console.log(`  - judge-${comp.tag}-run1.json`);
    console.log(`  - judge-${comp.tag}-run2.json`);
  }
  console.log("  - v1-vs-v3-summary.json");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
