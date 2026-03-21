/**
 * Cross-model judging for GPT-4o DayTrader experiment.
 *
 * Two comparisons with position-randomized runs:
 *   1. C0-gpt vs C3-gpt — pipeline value with GPT generation
 *   2. C3-gpt vs C3-claude — cross-model vs same-model generation
 *
 * Uses Sonnet as judge (same as other DayTrader experiments).
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ── Paths ──────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(__dirname, "results");
const JUDGE_DIR = join(RESULTS_DIR, "judge");
const TEMPLATE_PATH = join(__dirname, "judge-prompt.md");

// Claude C3 merged plan (sonnet — the standard DayTrader experiment)
const CLAUDE_C3_PATH = join(
  __dirname,
  "..",
  "daytrader",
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

// ── Helpers ─────────────────────────────────────────────────────────────────

const DIMS = [
  "completeness",
  "actionability",
  "consistency",
  "coverageBreadth",
  "technicalDepth",
] as const;

function buildPrompt(
  template: string,
  planA: string,
  planB: string,
): string {
  return template.replace("{PLAN_A}", planA).replace("{PLAN_B}", planB);
}

function extractJson(text: string): JudgeResponse {
  const codeBlockMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const jsonStr = codeBlockMatch ? codeBlockMatch[1].trim() : text.trim();

  const start = jsonStr.indexOf("{");
  const end = jsonStr.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(`No JSON object found in response:\n${text.slice(0, 500)}`);
  }
  return JSON.parse(jsonStr.slice(start, end + 1)) as JudgeResponse;
}

async function runJudge(prompt: string, runLabel: string): Promise<string> {
  console.log(`\n--- Running ${runLabel} ---`);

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

  console.log(`${runLabel} complete. Response length: ${responseText.length}`);
  return responseText;
}

function dimTotal(scores: DimensionScores): number {
  return (
    scores.completeness +
    scores.actionability +
    scores.consistency +
    scores.coverageBreadth +
    scores.technicalDepth
  );
}

function avgScores(a: DimensionScores, b: DimensionScores): DimensionScores {
  return {
    completeness: (a.completeness + b.completeness) / 2,
    actionability: (a.actionability + b.actionability) / 2,
    consistency: (a.consistency + b.consistency) / 2,
    coverageBreadth: (a.coverageBreadth + b.coverageBreadth) / 2,
    technicalDepth: (a.technicalDepth + b.technicalDepth) / 2,
  };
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
  const [leftPlan, rightPlan] = await Promise.all([
    readFile(comp.leftPath, "utf-8"),
    readFile(comp.rightPath, "utf-8"),
  ]);

  // Run 1: left=A, right=B
  const prompt1 = buildPrompt(template, leftPlan, rightPlan);
  const raw1 = await runJudge(
    prompt1,
    `${comp.tag} Run 1 (${comp.leftLabel}=A, ${comp.rightLabel}=B)`,
  );
  const response1 = extractJson(raw1);
  const result1: JudgeResult = {
    run: 1,
    planALabel: comp.leftLabel,
    planBLabel: comp.rightLabel,
    response: response1,
    rawText: raw1,
  };

  // Run 2: right=A, left=B (position swap)
  const prompt2 = buildPrompt(template, rightPlan, leftPlan);
  const raw2 = await runJudge(
    prompt2,
    `${comp.tag} Run 2 (${comp.rightLabel}=A, ${comp.leftLabel}=B)`,
  );
  const response2 = extractJson(raw2);
  const result2: JudgeResult = {
    run: 2,
    planALabel: comp.rightLabel,
    planBLabel: comp.leftLabel,
    response: response2,
    rawText: raw2,
  };

  // Save individual results
  await writeFile(
    join(JUDGE_DIR, `judge-${comp.tag}-run1.json`),
    JSON.stringify(result1, null, 2) + "\n",
  );
  await writeFile(
    join(JUDGE_DIR, `judge-${comp.tag}-run2.json`),
    JSON.stringify(result2, null, 2) + "\n",
  );

  // Normalize scores: map back to left/right regardless of position
  const leftRun1 = response1.planA;
  const rightRun1 = response1.planB;
  const rightRun2 = response2.planA;
  const leftRun2 = response2.planB;

  const leftAvg = avgScores(leftRun1, leftRun2);
  const rightAvg = avgScores(rightRun1, rightRun2);

  const pref1 = normalizePreference(
    response1.overallPreference,
    true,
    comp.leftLabel,
    comp.rightLabel,
  );
  const pref2 = normalizePreference(
    response2.overallPreference,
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
  console.log(`  ${comp.leftLabel} total: ${summary.leftTotal.toFixed(1)}/25`);
  console.log(
    `  ${comp.rightLabel} total: ${summary.rightTotal.toFixed(1)}/25`,
  );

  return summary;
}

// ── Summary formatting ──────────────────────────────────────────────────────

function buildSummaryMarkdown(
  summaries: readonly ComparisonSummary[],
): string {
  const lines: string[] = [];

  lines.push("# DayTrader GPT-4o Cross-Model: Judge Comparisons");
  lines.push("");
  lines.push(
    "Cross-model experiment: GPT-4o generates plans, Claude merges and judges.",
  );
  lines.push("Judge model: claude-sonnet-4-20250514");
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
      `| ${i + 1} | ${s.leftLabel} vs ${s.rightLabel} | ${s.leftTotal.toFixed(1)}/25 | ${s.rightTotal.toFixed(1)}/25 | ${sign}${delta.toFixed(1)} | ${s.pref1} | ${s.pref2} | ${biasFlag} |`,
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

    for (const dim of DIMS) {
      const lVal = s.leftAvg[dim];
      const rVal = s.rightAvg[dim];
      const d = rVal - lVal;
      const dSign = d > 0 ? "+" : "";
      lines.push(
        `| ${dim} | ${lVal.toFixed(1)} | ${rVal.toFixed(1)} | ${dSign}${d.toFixed(1)} |`,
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

  lines.push("");
  return lines.join("\n");
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  await mkdir(JUDGE_DIR, { recursive: true });

  const template = await readFile(TEMPLATE_PATH, "utf-8");

  const comparisons: readonly Comparison[] = [
    {
      leftLabel: "C0-gpt",
      rightLabel: "C3-gpt",
      leftPath: join(__dirname, "c0", "plan-baseline.md"),
      rightPath: join(RESULTS_DIR, "merged-plan.md"),
      tag: "c0gpt-vs-c3gpt",
    },
    {
      leftLabel: "C3-gpt",
      rightLabel: "C3-claude",
      leftPath: join(RESULTS_DIR, "merged-plan.md"),
      rightPath: CLAUDE_C3_PATH,
      tag: "c3gpt-vs-c3claude",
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

  // ── Final summary ─────────────────────────────────────────────────────────

  console.log(`\n${"=".repeat(70)}`);
  console.log("CROSS-MODEL EXPERIMENT: FULL SUMMARY");
  console.log("=".repeat(70));

  console.log(
    "\n  # | Comparison              | Left   | Right  | Delta  | Pref 1 | Pref 2 | Bias?",
  );
  console.log(
    "  --+-------------------------+--------+--------+--------+--------+--------+------",
  );

  for (let i = 0; i < summaries.length; i++) {
    const s = summaries[i];
    const delta = s.rightTotal - s.leftTotal;
    const sign = delta > 0 ? "+" : "";
    const compLabel =
      `${s.leftLabel} vs ${s.rightLabel}`.padEnd(23);
    const biasFlag = s.positionBias ? "YES" : "no";
    console.log(
      `  ${i + 1} | ${compLabel} | ${s.leftTotal.toFixed(1).padStart(5)}/25 | ${s.rightTotal.toFixed(1).padStart(5)}/25 | ${(sign + delta.toFixed(1)).padStart(6)} | ${s.pref1.padEnd(6)} | ${s.pref2.padEnd(6)} | ${biasFlag}`,
    );
  }

  console.log("\n" + "=".repeat(70));

  // Save summary
  const summaryMd = buildSummaryMarkdown(summaries);
  await writeFile(join(JUDGE_DIR, "cross-model-summary.md"), summaryMd + "\n");

  await writeFile(
    join(JUDGE_DIR, "cross-model-summary.json"),
    JSON.stringify(summaries, null, 2) + "\n",
  );

  console.log("\nResults saved to:");
  console.log(`  ${JUDGE_DIR}/`);
  console.log("  - cross-model-summary.md");
  console.log("  - cross-model-summary.json");
  for (const comp of comparisons) {
    console.log(`  - judge-${comp.tag}-run1.json`);
    console.log(`  - judge-${comp.tag}-run2.json`);
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
