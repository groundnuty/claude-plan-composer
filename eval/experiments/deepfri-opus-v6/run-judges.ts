/**
 * DeepFRI v6 judge assessment: 10-dimension, 1-10 scale.
 *
 * Comparisons (position-randomized, 2 runs each):
 *   1. C0-v6 vs C3-v6-simple
 *   2. C3-simple-v6 vs C3-teams-v6
 *   3. C3-v5 (no knowledge) vs C3-v6 (rich knowledge)
 *
 * Judge model: claude-sonnet-4-20250514
 */

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const JUDGE_DIR = join(__dirname, "results", "judge");
const TEMPLATE_PATH = join(__dirname, "judge-prompt-10scale.md");

// ── Types ──────────────────────────────────────────────────────────────────

interface DimensionScores {
  readonly [key: string]: number;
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

const MAX_PAIRWISE_SCORE = PAIRWISE_DIMS.length * 10; // 100
const MAX_RETRIES = 3;

// ── Helpers ────────────────────────────────────────────────────────────────

function extractJson<T>(text: string): T {
  const codeBlockMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const jsonStr = codeBlockMatch ? codeBlockMatch[1].trim() : text.trim();
  const start = jsonStr.indexOf("{");
  const end = jsonStr.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(`No JSON object found:\n${text.slice(0, 500)}`);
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

function buildPrompt(
  template: string,
  planA: string,
  planB: string,
): string {
  return template.replace("{PLAN_A}", planA).replace("{PLAN_B}", planB);
}

function dimTotal(scores: DimensionScores): number {
  return PAIRWISE_DIMS.reduce((sum, dim) => sum + (scores[dim] ?? 0), 0);
}

function avgScores(a: DimensionScores, b: DimensionScores): DimensionScores {
  const result: Record<string, number> = {};
  for (const dim of PAIRWISE_DIMS) {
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

// ── Claude judge ───────────────────────────────────────────────────────────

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
      if (textBlocks) responseText += textBlocks;
    }
  }
  return responseText;
}

async function callJudge(prompt: string, label: string): Promise<string> {
  console.log(`\n--- Running ${label} ---`);
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const raw = await runJudgeOnce(prompt);
    if (raw.length > 0) {
      try {
        const parsed = extractJson<JudgeResponse>(raw);
        if (Object.keys(parsed.planA).length >= 10) {
          console.log(
            `${label} done (attempt ${attempt}). Response: ${raw.length} chars`,
          );
          return raw;
        }
        console.log(
          `${label} attempt ${attempt}: only ${Object.keys(parsed.planA).length} dims, retrying...`,
        );
      } catch {
        console.log(`${label} attempt ${attempt}: JSON parse failed, retrying...`);
      }
    } else {
      console.log(`${label} attempt ${attempt}: empty response, retrying...`);
    }
  }
  throw new Error(`${label}: all ${MAX_RETRIES} attempts failed`);
}

// ── Run comparison ─────────────────────────────────────────────────────────

async function runComparison(
  template: string,
  comp: Comparison,
): Promise<ComparisonSummary> {
  const run1Path = join(JUDGE_DIR, `${comp.tag}-run1.json`);
  const run2Path = join(JUDGE_DIR, `${comp.tag}-run2.json`);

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
    const prompt1 = buildPrompt(template, leftPlan, rightPlan);
    const raw1 = await callJudge(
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
    await writeFile(run1Path, JSON.stringify(result1, null, 2) + "\n");

    // Run 2: right=A, left=B (position swap)
    const prompt2 = buildPrompt(template, rightPlan, leftPlan);
    const raw2 = await callJudge(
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
    await writeFile(run2Path, JSON.stringify(result2, null, 2) + "\n");
  }

  // Normalize scores
  const leftRun1 = result1.response.planA;
  const rightRun1 = result1.response.planB;
  const rightRun2 = result2.response.planA;
  const leftRun2 = result2.response.planB;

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

  console.log(`\n${"=".repeat(60)}`);
  console.log(`${comp.leftLabel} vs ${comp.rightLabel}`);
  console.log("=".repeat(60));
  console.log(`  Run 1 pref: ${pref1} | Run 2 pref: ${pref2}`);
  console.log(
    `  Position bias: ${summary.positionBias ? "DETECTED" : "None"}`,
  );
  console.log(
    `  ${comp.leftLabel}: ${summary.leftTotal.toFixed(1)}/${MAX_PAIRWISE_SCORE}`,
  );
  console.log(
    `  ${comp.rightLabel}: ${summary.rightTotal.toFixed(1)}/${MAX_PAIRWISE_SCORE}`,
  );

  return summary;
}

// ── Summary builder ────────────────────────────────────────────────────────

function buildSummaryMarkdown(
  summaries: readonly ComparisonSummary[],
): string {
  const lines: string[] = [];

  lines.push("# DeepFRI v6: Rich Knowledge Base — Judge Results");
  lines.push("");
  lines.push("**Date:** 2026-03-21");
  lines.push("**Task:** DeepFRI protein function prediction scalability redesign");
  lines.push("**Generation model:** Claude Opus 4 (1M context)");
  lines.push("**Judge model:** Claude Sonnet 4");
  lines.push("**Scale:** 1-10 per dimension (max 100)");
  lines.push("**v6 change:** Domain knowledge added to work_dir (papers, architecture docs, key source files)");
  lines.push("");
  lines.push("---");
  lines.push("");

  lines.push(
    "## Pairwise Judge Comparisons (position-randomized, 2 runs, 10 dimensions, /100)",
  );
  lines.push("");
  lines.push(
    "| # | Comparison | Left | Right | Delta | Winner |",
  );
  lines.push(
    "|---|-----------|------|-------|-------|--------|",
  );

  for (let i = 0; i < summaries.length; i++) {
    const s = summaries[i];
    const delta = s.rightTotal - s.leftTotal;
    const sign = delta > 0 ? "+" : "";
    const winner = s.positionBias
      ? "Inconclusive (bias)"
      : s.pref1 === "tie"
        ? "Tie"
        : `**${s.pref1}**`;
    lines.push(
      `| ${i + 1} | ${s.leftLabel} vs ${s.rightLabel} | ${s.leftTotal.toFixed(1)} | ${s.rightTotal.toFixed(1)} | ${sign}${delta.toFixed(1)} | ${winner} |`,
    );
  }
  lines.push("");

  // Dimension breakdown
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
      const lVal = s.leftAvg[dim] ?? 0;
      const rVal = s.rightAvg[dim] ?? 0;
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

  return lines.join("\n");
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  await mkdir(JUDGE_DIR, { recursive: true });

  const template = await readFile(TEMPLATE_PATH, "utf-8");

  const v6Dir = __dirname;
  const v5Dir = join(__dirname, "..", "deepfri-opus-v5", "results");

  const comparisons: readonly Comparison[] = [
    {
      leftLabel: "C0-v6",
      rightLabel: "C3-v6-simple",
      leftPath: join(v6Dir, "c0", "plan-baseline.md"),
      rightPath: join(v6Dir, "c3", "merged-plan.md"),
      tag: "c0-v6-vs-c3-v6-simple",
    },
    {
      leftLabel: "C3-simple-v6",
      rightLabel: "C3-teams-v6",
      leftPath: join(v6Dir, "c3", "merged-plan.md"),
      rightPath: join(v6Dir, "c3-teams", "merged-plan.md"),
      tag: "c3-simple-v6-vs-c3-teams-v6",
    },
    {
      leftLabel: "C3-v5-noknowledge",
      rightLabel: "C3-v6-richknowledge",
      leftPath: join(v5Dir, "c3", "merged-plan.md"),
      rightPath: join(v6Dir, "c3", "merged-plan.md"),
      tag: "c3-v5-vs-c3-v6",
    },
  ];

  const summaries: ComparisonSummary[] = [];

  for (const comp of comparisons) {
    if (!(await fileExists(comp.leftPath))) {
      console.log(`  Skipping ${comp.tag}: ${comp.leftPath} not found`);
      continue;
    }
    if (!(await fileExists(comp.rightPath))) {
      console.log(`  Skipping ${comp.tag}: ${comp.rightPath} not found`);
      continue;
    }

    console.log(`\n${"#".repeat(70)}`);
    console.log(`# COMPARISON: ${comp.leftLabel} vs ${comp.rightLabel}`);
    console.log("#".repeat(70));

    const summary = await runComparison(template, comp);
    summaries.push(summary);
  }

  // Write summary
  const summaryMd = buildSummaryMarkdown(summaries);
  await writeFile(join(JUDGE_DIR, "summary.md"), summaryMd);

  // Write JSON
  await writeFile(
    join(JUDGE_DIR, "judge-summary.json"),
    JSON.stringify(summaries, null, 2) + "\n",
  );

  console.log(`\nResults saved to: ${JUDGE_DIR}/`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
