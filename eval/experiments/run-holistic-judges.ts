/**
 * C3-holistic ablation: LLM-as-judge comparisons across all 3 tasks.
 *
 * For each task (DayTrader, STAR, DeepFRI):
 *   1. C3 vs C3-holistic  — per-dimension merge vs holistic merge
 *   2. C0 vs C3-holistic  — single-shot baseline vs holistic merge
 *
 * Each comparison runs 2 position-randomized evaluations.
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ── Paths ──────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));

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
  readonly dims: readonly string[];
  readonly maxScore: number;
}

interface ComparisonSummary {
  readonly tag: string;
  readonly task: string;
  readonly leftLabel: string;
  readonly rightLabel: string;
  readonly leftAvg: DimensionScores;
  readonly rightAvg: DimensionScores;
  readonly leftTotal: number;
  readonly rightTotal: number;
  readonly maxScore: number;
  readonly pref1: string;
  readonly pref2: string;
  readonly positionBias: boolean;
  readonly reasoning1: string;
  readonly reasoning2: string;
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

function dimTotal(scores: DimensionScores, dims: readonly string[]): number {
  return dims.reduce((sum, dim) => sum + (scores[dim] ?? 0), 0);
}

function avgScores(
  a: DimensionScores,
  b: DimensionScores,
  dims: readonly string[],
): DimensionScores {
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

async function runComparison(
  template: string,
  comp: Comparison,
  judgeDir: string,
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
    join(judgeDir, `judge-${comp.tag}-run1.json`),
    JSON.stringify(result1, null, 2) + "\n",
  );
  await writeFile(
    join(judgeDir, `judge-${comp.tag}-run2.json`),
    JSON.stringify(result2, null, 2) + "\n",
  );

  // Normalize scores: map back to left/right regardless of position
  const leftRun1 = response1.planA; // Run 1: A=left
  const rightRun1 = response1.planB; // Run 1: B=right
  const rightRun2 = response2.planA; // Run 2: A=right
  const leftRun2 = response2.planB; // Run 2: B=left

  const leftAvg = avgScores(leftRun1, leftRun2, comp.dims);
  const rightAvg = avgScores(rightRun1, rightRun2, comp.dims);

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
    task: "",
    leftLabel: comp.leftLabel,
    rightLabel: comp.rightLabel,
    leftAvg,
    rightAvg,
    leftTotal: dimTotal(leftAvg, comp.dims),
    rightTotal: dimTotal(rightAvg, comp.dims),
    maxScore: comp.maxScore,
    pref1,
    pref2,
    positionBias: pref1 !== pref2,
    reasoning1: response1.reasoning,
    reasoning2: response2.reasoning,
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
    `  ${comp.leftLabel} total: ${summary.leftTotal.toFixed(1)}/${comp.maxScore}`,
  );
  console.log(
    `  ${comp.rightLabel} total: ${summary.rightTotal.toFixed(1)}/${comp.maxScore}`,
  );

  return summary;
}

// ── Task Definitions ────────────────────────────────────────────────────────

interface TaskDef {
  readonly name: string;
  readonly templatePath: string;
  readonly judgeDir: string;
  readonly dims: readonly string[];
  readonly maxScore: number;
  readonly comparisons: readonly {
    readonly leftLabel: string;
    readonly rightLabel: string;
    readonly leftPath: string;
    readonly rightPath: string;
    readonly tag: string;
  }[];
}

const DAYTRADER_DIMS = [
  "completeness",
  "actionability",
  "consistency",
  "coverageBreadth",
  "technicalDepth",
] as const;

const STAR_DIMS = [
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

const DEEPFRI_DIMS = [
  "completeness",
  "actionability",
  "consistency",
  "coverageBreadth",
  "technicalDepth",
] as const;

function buildTasks(): readonly TaskDef[] {
  const daytraderBase = join(__dirname, "daytrader");
  const starBase = join(__dirname, "star-pipeline");
  const deepfriBase = join(__dirname, "deepfri");

  return [
    {
      name: "DayTrader",
      templatePath: join(daytraderBase, "judge-prompt.md"),
      judgeDir: join(daytraderBase, "results", "judge"),
      dims: [...DAYTRADER_DIMS],
      maxScore: DAYTRADER_DIMS.length * 5,
      comparisons: [
        {
          leftLabel: "C3",
          rightLabel: "C3-holistic",
          leftPath: join(daytraderBase, "results", "c3", "merged-plan.md"),
          rightPath: join(
            daytraderBase,
            "results",
            "c3-holistic",
            "merged-plan.md",
          ),
          tag: "c3-vs-c3h",
        },
        {
          leftLabel: "C0",
          rightLabel: "C3-holistic",
          leftPath: join(daytraderBase, "results", "c0", "plan-baseline.md"),
          rightPath: join(
            daytraderBase,
            "results",
            "c3-holistic",
            "merged-plan.md",
          ),
          tag: "c0-vs-c3h",
        },
      ],
    },
    {
      name: "STAR",
      templatePath: join(starBase, "judge-prompt.md"),
      judgeDir: join(starBase, "results", "judge"),
      dims: [...STAR_DIMS],
      maxScore: STAR_DIMS.length * 5,
      comparisons: [
        {
          leftLabel: "C3",
          rightLabel: "C3-holistic",
          leftPath: join(starBase, "results", "c3", "merged-plan.md"),
          rightPath: join(
            starBase,
            "results",
            "c3-holistic",
            "merged-plan.md",
          ),
          tag: "c3-vs-c3h",
        },
        {
          leftLabel: "C0",
          rightLabel: "C3-holistic",
          leftPath: join(starBase, "results", "c0", "plan-baseline.md"),
          rightPath: join(
            starBase,
            "results",
            "c3-holistic",
            "merged-plan.md",
          ),
          tag: "c0-vs-c3h",
        },
      ],
    },
    {
      name: "DeepFRI",
      templatePath: join(deepfriBase, "judge-prompt.md"),
      judgeDir: join(deepfriBase, "results", "judge"),
      dims: [...DEEPFRI_DIMS],
      maxScore: DEEPFRI_DIMS.length * 5,
      comparisons: [
        {
          leftLabel: "C3",
          rightLabel: "C3-holistic",
          leftPath: join(deepfriBase, "results", "c3", "merged-plan.md"),
          rightPath: join(
            deepfriBase,
            "results",
            "c3-holistic",
            "merged-plan.md",
          ),
          tag: "c3-vs-c3h",
        },
        {
          leftLabel: "C0",
          rightLabel: "C3-holistic",
          leftPath: join(deepfriBase, "results", "c0", "plan-baseline.md"),
          rightPath: join(
            deepfriBase,
            "results",
            "c3-holistic",
            "merged-plan.md",
          ),
          tag: "c0-vs-c3h",
        },
      ],
    },
  ];
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const tasks = buildTasks();
  const allSummaries: { task: string; summaries: ComparisonSummary[] }[] = [];

  for (const task of tasks) {
    console.log(`\n${"#".repeat(70)}`);
    console.log(`# TASK: ${task.name}`);
    console.log("#".repeat(70));

    await mkdir(task.judgeDir, { recursive: true });
    const template = await readFile(task.templatePath, "utf-8");

    const summaries: ComparisonSummary[] = [];

    for (const comp of task.comparisons) {
      console.log(`\n${"#".repeat(60)}`);
      console.log(
        `# ${task.name}: ${comp.leftLabel} vs ${comp.rightLabel}`,
      );
      console.log("#".repeat(60));

      const summary = await runComparison(
        template,
        {
          ...comp,
          dims: task.dims,
          maxScore: task.maxScore,
        },
        task.judgeDir,
      );
      summaries.push({ ...summary, task: task.name });
    }

    allSummaries.push({ task: task.name, summaries });
  }

  // ── Print overall summary ──────────────────────────────────────────────────

  console.log(`\n${"=".repeat(70)}`);
  console.log("C3-HOLISTIC ABLATION: FULL SUMMARY");
  console.log("=".repeat(70));

  console.log(
    "\n  Task       | Comparison          | Left    | Right   | Delta  | Pref 1       | Pref 2       | Bias?",
  );
  console.log(
    "  -----------+---------------------+---------+---------+--------+--------------+--------------+------",
  );

  for (const { task, summaries } of allSummaries) {
    for (const s of summaries) {
      const delta = s.rightTotal - s.leftTotal;
      const sign = delta > 0 ? "+" : "";
      const compLabel =
        `${s.leftLabel} vs ${s.rightLabel}`.padEnd(19);
      const biasFlag = s.positionBias ? "YES" : "no";
      console.log(
        `  ${task.padEnd(10)} | ${compLabel} | ${s.leftTotal.toFixed(1).padStart(5)}/${s.maxScore} | ${s.rightTotal.toFixed(1).padStart(5)}/${s.maxScore} | ${(sign + delta.toFixed(1)).padStart(6)} | ${s.pref1.padEnd(12)} | ${s.pref2.padEnd(12)} | ${biasFlag}`,
      );
    }
  }

  console.log("\n" + "=".repeat(70));

  // Save overall summary JSON
  const summaryPath = join(__dirname, "holistic-ablation-results.json");
  await writeFile(
    summaryPath,
    JSON.stringify(allSummaries, null, 2) + "\n",
  );
  console.log(`\nResults saved to: ${summaryPath}`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
