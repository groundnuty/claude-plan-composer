/**
 * Cross-family judging with Gemini 2.5 Pro on all tied/inconclusive comparisons.
 *
 * Re-judges comparisons that were "tied" or showed position bias with Claude-as-judge,
 * now using Gemini as an independent cross-family judge.
 *
 * 8 comparisons x 2 position-randomized runs = 16 Gemini API calls.
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import {
  geminiJudge,
  loadEnvFile,
  type GeminiJudgeResponse,
} from "../../src/evaluate/gemini-judge.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

loadEnvFile();

// ── Paths ──────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const STAR_BASE = join(__dirname, "star-pipeline-opus");
const DAYTRADER_BASE = join(__dirname, "daytrader");

// ── Types ──────────────────────────────────────────────────────────────────

interface DimensionScores {
  readonly [key: string]: number;
}

interface Comparison {
  readonly id: number;
  readonly tag: string;
  readonly task: string;
  readonly leftLabel: string;
  readonly rightLabel: string;
  readonly leftPath: string;
  readonly rightPath: string;
  readonly templatePath: string;
  readonly outputDir: string;
  readonly maxScore: number;
  readonly claudeLeft: number;
  readonly claudeRight: number;
  readonly claudeBias: boolean;
}

interface RunResult {
  readonly run: number;
  readonly planALabel: string;
  readonly planBLabel: string;
  readonly response: GeminiJudgeResponse;
}

interface ComparisonResult {
  readonly comparison: Comparison;
  readonly leftAvg: DimensionScores;
  readonly rightAvg: DimensionScores;
  readonly leftTotal: number;
  readonly rightTotal: number;
  readonly pref1: string;
  readonly pref2: string;
  readonly positionBias: boolean;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function sumScores(scores: DimensionScores): number {
  return Object.values(scores).reduce(
    (sum: number, v: number) => sum + v,
    0,
  );
}

function avgTwoScores(
  a: DimensionScores,
  b: DimensionScores,
): DimensionScores {
  const dims = new Set([...Object.keys(a), ...Object.keys(b)]);
  const result: Record<string, number> = {};
  for (const dim of dims) {
    result[dim] = ((a[dim] ?? 0) + (b[dim] ?? 0)) / 2;
  }
  return result;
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

async function callGeminiWithRetry(
  planA: string,
  planB: string,
  template: string,
  maxAttempts: number = 3,
): Promise<GeminiJudgeResponse> {
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await geminiJudge(planA, planB, template);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      console.warn(
        `  Attempt ${attempt}/${maxAttempts} failed: ${lastError.message}`,
      );
      if (attempt < maxAttempts) {
        const delayMs = attempt * 5000;
        console.log(`  Retrying in ${delayMs / 1000}s...`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastError ?? new Error("All retry attempts failed");
}

// ── Comparisons ────────────────────────────────────────────────────────────

function buildComparisons(): readonly Comparison[] {
  const starTemplate = join(STAR_BASE, "judge-prompt.md");
  const daytraderTemplate = join(DAYTRADER_BASE, "judge-prompt.md");
  const starJudgeDir = join(STAR_BASE, "results", "gemini-judge");
  const daytraderJudgeDir = join(DAYTRADER_BASE, "results", "gemini-judge");

  return [
    // Priority 1: Merge strategy (all "tied" on Claude)
    {
      id: 1,
      tag: "c3-simple-vs-c3-debate",
      task: "STAR opus",
      leftLabel: "C3-simple",
      rightLabel: "C3-debate",
      leftPath: join(STAR_BASE, "results", "c3", "merged-plan.md"),
      rightPath: join(STAR_BASE, "results", "c3-debate", "merged-plan.md"),
      templatePath: starTemplate,
      outputDir: starJudgeDir,
      maxScore: 50,
      claudeLeft: 49.5,
      claudeRight: 45.0,
      claudeBias: true,
    },
    {
      id: 2,
      tag: "c3-simple-vs-c3-teams",
      task: "STAR opus",
      leftLabel: "C3-simple",
      rightLabel: "C3-teams",
      leftPath: join(STAR_BASE, "results", "c3", "merged-plan.md"),
      rightPath: join(STAR_BASE, "results", "c3-teams", "merged-plan.md"),
      templatePath: starTemplate,
      outputDir: starJudgeDir,
      maxScore: 50,
      claudeLeft: 48.0,
      claudeRight: 48.5,
      claudeBias: true,
    },
    {
      id: 3,
      tag: "c3-simple-vs-c3-debate",
      task: "DayTrader",
      leftLabel: "C3-simple",
      rightLabel: "C3-debate",
      leftPath: join(DAYTRADER_BASE, "results", "c3", "merged-plan.md"),
      rightPath: join(
        DAYTRADER_BASE,
        "results",
        "c3-debate",
        "merged-plan.md",
      ),
      templatePath: daytraderTemplate,
      outputDir: daytraderJudgeDir,
      maxScore: 25,
      claudeLeft: 23.0,
      claudeRight: 22.5,
      claudeBias: true,
    },
    {
      id: 4,
      tag: "c3-simple-vs-c3-teams",
      task: "DayTrader",
      leftLabel: "C3-simple",
      rightLabel: "C3-teams",
      leftPath: join(DAYTRADER_BASE, "results", "c3", "merged-plan.md"),
      rightPath: join(
        DAYTRADER_BASE,
        "results",
        "c3-teams",
        "merged-plan.md",
      ),
      templatePath: daytraderTemplate,
      outputDir: daytraderJudgeDir,
      maxScore: 25,
      claudeLeft: 23.5,
      claudeRight: 24.0,
      claudeBias: true,
    },
    // Priority 2: Pipeline sophistication
    {
      id: 5,
      tag: "c3-vs-c4",
      task: "STAR opus",
      leftLabel: "C3",
      rightLabel: "C4",
      leftPath: join(STAR_BASE, "results", "c3", "merged-plan.md"),
      rightPath: join(STAR_BASE, "results", "c4", "merged-plan.md"),
      templatePath: starTemplate,
      outputDir: starJudgeDir,
      maxScore: 50,
      claudeLeft: 49.0,
      claudeRight: 41.0,
      claudeBias: false,
    },
    {
      id: 6,
      tag: "c4-vs-c5",
      task: "STAR opus",
      leftLabel: "C4",
      rightLabel: "C5",
      leftPath: join(STAR_BASE, "results", "c4", "merged-plan.md"),
      rightPath: join(STAR_BASE, "results", "c5", "merged-plan.md"),
      templatePath: starTemplate,
      outputDir: starJudgeDir,
      maxScore: 50,
      claudeLeft: 47.0,
      claudeRight: 47.0,
      claudeBias: false,
    },
    // Priority 3: Validation
    {
      id: 7,
      tag: "c0-vs-c3",
      task: "STAR opus",
      leftLabel: "C0",
      rightLabel: "C3",
      leftPath: join(STAR_BASE, "results", "c0", "plan-baseline.md"),
      rightPath: join(STAR_BASE, "results", "c3", "merged-plan.md"),
      templatePath: starTemplate,
      outputDir: starJudgeDir,
      maxScore: 50,
      claudeLeft: 37.5,
      claudeRight: 49.5,
      claudeBias: false,
    },
    {
      id: 8,
      tag: "c3-vs-c3h",
      task: "STAR opus",
      leftLabel: "C3",
      rightLabel: "C3-holistic",
      leftPath: join(STAR_BASE, "results", "c3", "merged-plan.md"),
      rightPath: join(
        STAR_BASE,
        "results",
        "c3-holistic",
        "merged-plan.md",
      ),
      templatePath: starTemplate,
      outputDir: starJudgeDir,
      maxScore: 50,
      claudeLeft: 50.0,
      claudeRight: 45.5,
      claudeBias: false,
    },
  ];
}

// ── Run one comparison ─────────────────────────────────────────────────────

async function runComparison(
  comp: Comparison,
): Promise<ComparisonResult> {
  console.log(`\n${"=".repeat(60)}`);
  console.log(
    `[${comp.id}/8] ${comp.task}: ${comp.leftLabel} vs ${comp.rightLabel}`,
  );
  console.log("=".repeat(60));

  await mkdir(comp.outputDir, { recursive: true });

  const [leftPlan, rightPlan, template] = await Promise.all([
    readFile(comp.leftPath, "utf-8"),
    readFile(comp.rightPath, "utf-8"),
    readFile(comp.templatePath, "utf-8"),
  ]);

  // Run 1: left=A, right=B
  console.log(
    `  Run 1: ${comp.leftLabel}=A, ${comp.rightLabel}=B`,
  );
  const response1 = await callGeminiWithRetry(leftPlan, rightPlan, template);
  const result1: RunResult = {
    run: 1,
    planALabel: comp.leftLabel,
    planBLabel: comp.rightLabel,
    response: response1,
  };
  await writeFile(
    join(comp.outputDir, `${comp.tag}-run1.json`),
    JSON.stringify(result1, null, 2) + "\n",
  );
  console.log(
    `  Run 1 done. Pref: ${response1.overallPreference} | A=${sumScores(response1.planA)} B=${sumScores(response1.planB)}`,
  );

  // Run 2: right=A, left=B (position swap)
  console.log(
    `  Run 2: ${comp.rightLabel}=A, ${comp.leftLabel}=B`,
  );
  const response2 = await callGeminiWithRetry(rightPlan, leftPlan, template);
  const result2: RunResult = {
    run: 2,
    planALabel: comp.rightLabel,
    planBLabel: comp.leftLabel,
    response: response2,
  };
  await writeFile(
    join(comp.outputDir, `${comp.tag}-run2.json`),
    JSON.stringify(result2, null, 2) + "\n",
  );
  console.log(
    `  Run 2 done. Pref: ${response2.overallPreference} | A=${sumScores(response2.planA)} B=${sumScores(response2.planB)}`,
  );

  // Normalize scores back to left/right
  const leftRun1 = response1.planA; // Run 1: A=left
  const rightRun1 = response1.planB; // Run 1: B=right
  const rightRun2 = response2.planA; // Run 2: A=right
  const leftRun2 = response2.planB; // Run 2: B=left

  const leftAvg = avgTwoScores(leftRun1, leftRun2);
  const rightAvg = avgTwoScores(rightRun1, rightRun2);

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

  const leftTotal = sumScores(leftAvg);
  const rightTotal = sumScores(rightAvg);

  console.log(`  Normalized: ${comp.leftLabel}=${leftTotal.toFixed(1)}/${comp.maxScore}, ${comp.rightLabel}=${rightTotal.toFixed(1)}/${comp.maxScore}`);
  console.log(`  Pref 1: ${pref1} | Pref 2: ${pref2} | Bias: ${pref1 !== pref2 ? "YES" : "no"}`);

  return {
    comparison: comp,
    leftAvg,
    rightAvg,
    leftTotal,
    rightTotal,
    pref1,
    pref2,
    positionBias: pref1 !== pref2,
  };
}

// ── Summary generation ─────────────────────────────────────────────────────

function generateSummary(results: readonly ComparisonResult[]): string {
  const lines: string[] = [
    "# Cross-Family Judge Summary: Claude vs Gemini 2.5 Pro",
    "",
    "All comparisons use position-randomized pairwise judging (2 runs per comparison, positions swapped).",
    "Claude judge: claude-sonnet-4-20250514. Gemini judge: gemini-2.5-pro.",
    "",
  ];

  // Group by priority
  const priorities = [
    {
      title: "Priority 1: Merge Strategy (all tied/biased on Claude)",
      ids: [1, 2, 3, 4],
    },
    { title: "Priority 2: Pipeline Sophistication", ids: [5, 6] },
    { title: "Priority 3: Validation", ids: [7, 8] },
  ];

  for (const priority of priorities) {
    lines.push(`## ${priority.title}`, "");

    for (const id of priority.ids) {
      const r = results.find((x) => x.comparison.id === id);
      if (!r) continue;
      const c = r.comparison;
      const claudeDelta = c.claudeRight - c.claudeLeft;
      const geminiDelta = r.rightTotal - r.leftTotal;
      const claudeSign = claudeDelta > 0 ? "+" : "";
      const geminiSign = geminiDelta > 0 ? "+" : "";

      lines.push(
        `### ${c.leftLabel} vs ${c.rightLabel} (${c.task})`,
        "",
        `| Judge  | ${c.leftLabel} | ${c.rightLabel} | Delta | Bias? |`,
        `|--------|${"---------|".repeat(2)}-------|-------|`,
        `| Claude | ${c.claudeLeft.toFixed(1)}/${c.maxScore} | ${c.claudeRight.toFixed(1)}/${c.maxScore} | ${claudeSign}${claudeDelta.toFixed(1)} | ${c.claudeBias ? "YES" : "no"} |`,
        `| Gemini | ${r.leftTotal.toFixed(1)}/${c.maxScore} | ${r.rightTotal.toFixed(1)}/${c.maxScore} | ${geminiSign}${geminiDelta.toFixed(1)} | ${r.positionBias ? "YES" : "no"} |`,
        "",
      );
    }
  }

  // Overall agreement table
  lines.push("## Agreement Summary", "");
  lines.push(
    "| # | Task | Comparison | Claude Winner | Gemini Winner | Agree? |",
    "|---|------|------------|---------------|---------------|--------|",
  );

  for (const r of results) {
    const c = r.comparison;
    const claudeDelta = c.claudeRight - c.claudeLeft;
    const geminiDelta = r.rightTotal - r.leftTotal;
    const claudeWinner =
      Math.abs(claudeDelta) < 0.5
        ? "tie"
        : claudeDelta > 0
          ? c.rightLabel
          : c.leftLabel;
    const geminiWinner =
      Math.abs(geminiDelta) < 0.5
        ? "tie"
        : geminiDelta > 0
          ? c.rightLabel
          : c.leftLabel;
    const agree = claudeWinner === geminiWinner ? "YES" : "NO";
    lines.push(
      `| ${c.id} | ${c.task} | ${c.leftLabel} vs ${c.rightLabel} | ${claudeWinner} | ${geminiWinner} | ${agree} |`,
    );
  }

  lines.push("");
  return lines.join("\n");
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("Cross-family judging: Gemini 2.5 Pro");
  console.log("=====================================\n");

  const comparisons = buildComparisons();
  const results: ComparisonResult[] = [];

  for (const comp of comparisons) {
    const result = await runComparison(comp);
    results.push(result);
  }

  // Print final summary table
  console.log(`\n${"=".repeat(70)}`);
  console.log("CROSS-FAMILY JUDGE: FULL RESULTS");
  console.log("=".repeat(70));
  console.log(
    "\n# | Task       | Comparison                    | Claude L/R       | Gemini L/R       | Claude Delta | Gemini Delta | Bias?",
  );
  console.log(
    "--+------------+-------------------------------+------------------+------------------+--------------+--------------+------",
  );

  for (const r of results) {
    const c = r.comparison;
    const claudeDelta = c.claudeRight - c.claudeLeft;
    const geminiDelta = r.rightTotal - r.leftTotal;
    const cs = claudeDelta > 0 ? "+" : "";
    const gs = geminiDelta > 0 ? "+" : "";
    const comp = `${c.leftLabel} vs ${c.rightLabel}`.padEnd(29);
    console.log(
      `${String(c.id).padStart(2)} | ${c.task.padEnd(10)} | ${comp} | ${c.claudeLeft.toFixed(1)}/${c.claudeRight.toFixed(1)} (/${c.maxScore}) | ${r.leftTotal.toFixed(1)}/${r.rightTotal.toFixed(1)} (/${c.maxScore}) | ${(cs + claudeDelta.toFixed(1)).padStart(12)} | ${(gs + geminiDelta.toFixed(1)).padStart(12)} | ${r.positionBias ? "YES" : "no"}`,
    );
  }

  // Save summary markdown
  const summaryContent = generateSummary(results);
  const summaryPath = join(__dirname, "cross-family-judge-summary.md");
  await writeFile(summaryPath, summaryContent);
  console.log(`\nSummary saved to: ${summaryPath}`);

  // Save raw results JSON
  const jsonResults = results.map((r) => ({
    id: r.comparison.id,
    tag: r.comparison.tag,
    task: r.comparison.task,
    leftLabel: r.comparison.leftLabel,
    rightLabel: r.comparison.rightLabel,
    maxScore: r.comparison.maxScore,
    claudeLeft: r.comparison.claudeLeft,
    claudeRight: r.comparison.claudeRight,
    claudeBias: r.comparison.claudeBias,
    geminiLeft: r.leftTotal,
    geminiRight: r.rightTotal,
    geminiBias: r.positionBias,
    geminiPref1: r.pref1,
    geminiPref2: r.pref2,
    geminiLeftAvg: r.leftAvg,
    geminiRightAvg: r.rightAvg,
  }));
  const jsonPath = join(__dirname, "cross-family-judge-results.json");
  await writeFile(jsonPath, JSON.stringify(jsonResults, null, 2) + "\n");
  console.log(`JSON results saved to: ${jsonPath}`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
