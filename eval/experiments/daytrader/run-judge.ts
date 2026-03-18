/**
 * LLM-as-judge comparison: C0 (baseline) vs C5 (merged) DayTrader plans.
 *
 * Runs two position-randomized evaluations to control for position bias,
 * then saves results and prints a summary table.
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ── Paths ──────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(__dirname, "results");
const TEMPLATE_PATH = join(__dirname, "judge-prompt.md");
const C0_PATH = join(RESULTS_DIR, "c0", "plan-baseline.md");
const C5_PATH = join(RESULTS_DIR, "c5", "merged-plan.md");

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

// ── Helpers ─────────────────────────────────────────────────────────────────

function buildPrompt(
  template: string,
  planA: string,
  planB: string,
): string {
  return template.replace("{PLAN_A}", planA).replace("{PLAN_B}", planB);
}

function extractJson(text: string): JudgeResponse {
  // Try to find JSON in a code block first, then raw JSON
  const codeBlockMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const jsonStr = codeBlockMatch ? codeBlockMatch[1].trim() : text.trim();

  // Find the first { ... } block
  const start = jsonStr.indexOf("{");
  const end = jsonStr.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(`No JSON object found in response:\n${text.slice(0, 500)}`);
  }
  return JSON.parse(jsonStr.slice(start, end + 1)) as JudgeResponse;
}

async function runJudge(
  prompt: string,
  runLabel: string,
): Promise<string> {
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

function formatScores(label: string, scores: DimensionScores): string {
  return [
    `  ${label}:`,
    `    completeness:    ${scores.completeness}`,
    `    actionability:   ${scores.actionability}`,
    `    consistency:     ${scores.consistency}`,
    `    coverageBreadth: ${scores.coverageBreadth}`,
    `    technicalDepth:  ${scores.technicalDepth}`,
    `    TOTAL:           ${dimTotal(scores)}/25`,
  ].join("\n");
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const [template, c0Plan, c5Plan] = await Promise.all([
    readFile(TEMPLATE_PATH, "utf-8"),
    readFile(C0_PATH, "utf-8"),
    readFile(C5_PATH, "utf-8"),
  ]);

  // Run 1: C0=A, C5=B
  const prompt1 = buildPrompt(template, c0Plan, c5Plan);
  const raw1 = await runJudge(prompt1, "Run 1 (C0=A, C5=B)");
  const response1 = extractJson(raw1);
  const result1: JudgeResult = {
    run: 1,
    planALabel: "C0 (baseline)",
    planBLabel: "C5 (merged)",
    response: response1,
    rawText: raw1,
  };

  // Run 2: C5=A, C0=B (position swap)
  const prompt2 = buildPrompt(template, c5Plan, c0Plan);
  const raw2 = await runJudge(prompt2, "Run 2 (C5=A, C0=B)");
  const response2 = extractJson(raw2);
  const result2: JudgeResult = {
    run: 2,
    planALabel: "C5 (merged)",
    planBLabel: "C0 (baseline)",
    response: response2,
    rawText: raw2,
  };

  // Save results
  await writeFile(
    join(RESULTS_DIR, "judge-run1.json"),
    JSON.stringify(result1, null, 2) + "\n",
  );
  await writeFile(
    join(RESULTS_DIR, "judge-run2.json"),
    JSON.stringify(result2, null, 2) + "\n",
  );

  // ── Summary ─────────────────────────────────────────────────────────────

  // Normalize: map scores back to C0/C5 regardless of position
  const c0Run1 = response1.planA; // Run 1: A=C0
  const c5Run1 = response1.planB; // Run 1: B=C5
  const c5Run2 = response2.planA; // Run 2: A=C5
  const c0Run2 = response2.planB; // Run 2: B=C0

  // Run 1 preference normalized
  const pref1 =
    response1.overallPreference === "A"
      ? "C0"
      : response1.overallPreference === "B"
        ? "C5"
        : "tie";

  // Run 2 preference normalized
  const pref2 =
    response2.overallPreference === "A"
      ? "C5"
      : response2.overallPreference === "B"
        ? "C0"
        : "tie";

  console.log("\n" + "=".repeat(70));
  console.log("LLM-AS-JUDGE COMPARISON: C0 (baseline) vs C5 (merged)");
  console.log("=".repeat(70));

  console.log("\n--- Run 1 (C0=Plan A, C5=Plan B) ---");
  console.log(formatScores("C0 (Plan A)", c0Run1));
  console.log(formatScores("C5 (Plan B)", c5Run1));
  console.log(`  Preference: ${pref1}`);
  console.log(`  Reasoning: ${response1.reasoning}`);

  console.log("\n--- Run 2 (C5=Plan A, C0=Plan B) ---");
  console.log(formatScores("C5 (Plan A)", c5Run2));
  console.log(formatScores("C0 (Plan B)", c0Run2));
  console.log(`  Preference: ${pref2}`);
  console.log(`  Reasoning: ${response2.reasoning}`);

  // Average scores
  const dims = [
    "completeness",
    "actionability",
    "consistency",
    "coverageBreadth",
    "technicalDepth",
  ] as const;

  console.log("\n--- Average Scores (across both runs) ---");
  console.log("  Dimension        | C0 avg | C5 avg | Delta");
  console.log("  -----------------+--------+--------+------");
  let c0Total = 0;
  let c5Total = 0;
  for (const dim of dims) {
    const c0Avg = (c0Run1[dim] + c0Run2[dim]) / 2;
    const c5Avg = (c5Run1[dim] + c5Run2[dim]) / 2;
    c0Total += c0Avg;
    c5Total += c5Avg;
    const delta = c5Avg - c0Avg;
    const sign = delta > 0 ? "+" : "";
    const padDim = dim.padEnd(17);
    console.log(
      `  ${padDim}| ${c0Avg.toFixed(1).padStart(6)} | ${c5Avg.toFixed(1).padStart(6)} | ${sign}${delta.toFixed(1)}`,
    );
  }
  console.log("  -----------------+--------+--------+------");
  const totalDelta = c5Total - c0Total;
  const totalSign = totalDelta > 0 ? "+" : "";
  console.log(
    `  ${"TOTAL".padEnd(17)}| ${c0Total.toFixed(1).padStart(6)} | ${c5Total.toFixed(1).padStart(6)} | ${totalSign}${totalDelta.toFixed(1)}`,
  );

  console.log(`\n  Overall preference: Run 1 = ${pref1}, Run 2 = ${pref2}`);

  const consistent = pref1 === pref2;
  if (consistent) {
    console.log(`  Position bias: None detected (both runs prefer ${pref1})`);
  } else {
    console.log(
      `  Position bias: DETECTED (Run 1 prefers ${pref1}, Run 2 prefers ${pref2})`,
    );
  }

  console.log("\n" + "=".repeat(70));
  console.log("Results saved to:");
  console.log(`  ${join(RESULTS_DIR, "judge-run1.json")}`);
  console.log(`  ${join(RESULTS_DIR, "judge-run2.json")}`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
