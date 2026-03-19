/**
 * Execution-suitability Gemini judge for C3-simple vs C3-teams.
 *
 * Uses a custom prompt that focuses on how well a plan serves as an
 * execution specification for an autonomous AI coding agent, rather than
 * generic document quality.
 *
 * 2 comparisons x 2 position-randomized runs = 4 Gemini API calls.
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import {
  geminiJudge,
  loadEnvFile,
  type GeminiJudgeResponse,
} from "../../src/evaluate/gemini-judge.js";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

// Load .env — worktrees may not have .env, so find the main repo root
function findEnvFile(): string | undefined {
  const envCwd = resolve(process.cwd(), ".env");
  if (existsSync(envCwd)) return envCwd;

  // git worktree toplevel is the worktree root, not the main repo root
  try {
    const gitRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf-8",
    }).trim();
    const envGit = resolve(gitRoot, ".env");
    if (existsSync(envGit)) return envGit;
  } catch {
    // ignore
  }

  // git-common-dir points to main repo's .git — parent is the main repo root
  try {
    const commonDir = execFileSync(
      "git",
      ["rev-parse", "--git-common-dir"],
      { encoding: "utf-8" },
    ).trim();
    const mainRoot = resolve(commonDir, "..");
    const envMain = resolve(mainRoot, ".env");
    if (existsSync(envMain)) return envMain;
  } catch {
    // ignore
  }

  return undefined;
}

const envPath = findEnvFile();
if (envPath) {
  console.log(`Loading .env from: ${envPath}`);
  loadEnvFile(envPath);
} else {
  console.warn("No .env file found — relying on environment variables");
}

// -- Paths ------------------------------------------------------------------

const __dirname = dirname(fileURLToPath(import.meta.url));
const STAR_BASE = join(__dirname, "star-pipeline-opus");
const DAYTRADER_BASE = join(__dirname, "daytrader");

// -- Exec-suitability prompt ------------------------------------------------

const EXEC_SUITABILITY_PROMPT = `You are evaluating two software engineering plans. These plans will be given to an autonomous AI coding agent (Claude Code) to implement. The agent will read the plan and execute it step by step.

Evaluate which plan is a better **execution specification** — not which is a better document to read, but which would lead to more successful autonomous implementation.

## Plan A
{PLAN_A}

## Plan B
{PLAN_B}

## Evaluation Dimensions (score each 1-5)

1. **Step clarity**: Are implementation steps explicit and unambiguous? Could an agent follow them without interpretation?
2. **Decision completeness**: Are all design decisions made, or are some left open for the implementer to figure out?
3. **Sequencing**: Are steps ordered in a logical implementation sequence with clear dependencies?
4. **Acceptance criteria**: Does each section define what "done" looks like? Can an agent verify its own work?
5. **Technical precision**: Are technology choices, configurations, and parameters specified concretely (not vaguely)?

## Output (JSON)

{
  "planA": {
    "stepClarity": <1-5>,
    "decisionCompleteness": <1-5>,
    "sequencing": <1-5>,
    "acceptanceCriteria": <1-5>,
    "technicalPrecision": <1-5>
  },
  "planB": {
    "stepClarity": <1-5>,
    "decisionCompleteness": <1-5>,
    "sequencing": <1-5>,
    "acceptanceCriteria": <1-5>,
    "technicalPrecision": <1-5>
  },
  "overallPreference": "A" | "B" | "tie",
  "reasoning": "<which plan would lead to more successful agent execution and why>"
}`;

// -- Types ------------------------------------------------------------------

interface DimensionScores {
  readonly [key: string]: number;
}

interface Comparison {
  readonly id: number;
  readonly task: string;
  readonly leftLabel: string;
  readonly rightLabel: string;
  readonly leftPath: string;
  readonly rightPath: string;
  readonly outputDir: string;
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

interface GenericRunData {
  readonly run: number;
  readonly planALabel: string;
  readonly planBLabel: string;
  readonly response: {
    readonly planA: DimensionScores;
    readonly planB: DimensionScores;
    readonly overallPreference: "A" | "B" | "tie";
    readonly reasoning: string;
  };
}

interface GenericResult {
  readonly task: string;
  readonly leftLabel: string;
  readonly rightLabel: string;
  readonly leftTotal: number;
  readonly rightTotal: number;
  readonly maxScore: number;
  readonly positionBias: boolean;
}

// -- Helpers ----------------------------------------------------------------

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

// -- Comparisons ------------------------------------------------------------

function buildComparisons(): readonly Comparison[] {
  const starJudgeDir = join(STAR_BASE, "results", "gemini-judge");
  const daytraderJudgeDir = join(DAYTRADER_BASE, "results", "gemini-judge");

  return [
    {
      id: 1,
      task: "STAR opus",
      leftLabel: "C3-simple",
      rightLabel: "C3-teams",
      leftPath: join(STAR_BASE, "results", "c3", "merged-plan.md"),
      rightPath: join(STAR_BASE, "results", "c3-teams", "merged-plan.md"),
      outputDir: starJudgeDir,
    },
    {
      id: 2,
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
      outputDir: daytraderJudgeDir,
    },
  ];
}

// -- Run one comparison -----------------------------------------------------

async function runComparison(
  comp: Comparison,
): Promise<ComparisonResult> {
  console.log(`\n${"=".repeat(60)}`);
  console.log(
    `[${comp.id}/2] ${comp.task}: ${comp.leftLabel} vs ${comp.rightLabel}`,
  );
  console.log("=".repeat(60));

  await mkdir(comp.outputDir, { recursive: true });

  const [leftPlan, rightPlan] = await Promise.all([
    readFile(comp.leftPath, "utf-8"),
    readFile(comp.rightPath, "utf-8"),
  ]);

  // Run 1: left=A, right=B
  console.log(
    `  Run 1: ${comp.leftLabel}=A, ${comp.rightLabel}=B`,
  );
  const response1 = await callGeminiWithRetry(
    leftPlan,
    rightPlan,
    EXEC_SUITABILITY_PROMPT,
  );
  const result1: RunResult = {
    run: 1,
    planALabel: comp.leftLabel,
    planBLabel: comp.rightLabel,
    response: response1,
  };
  await writeFile(
    join(
      comp.outputDir,
      "exec-suitability-c3-simple-vs-c3-teams-run1.json",
    ),
    JSON.stringify(result1, null, 2) + "\n",
  );
  console.log(
    `  Run 1 done. Pref: ${response1.overallPreference} | A=${sumScores(response1.planA)} B=${sumScores(response1.planB)}`,
  );

  // Run 2: right=A, left=B (position swap)
  console.log(
    `  Run 2: ${comp.rightLabel}=A, ${comp.leftLabel}=B`,
  );
  const response2 = await callGeminiWithRetry(
    rightPlan,
    leftPlan,
    EXEC_SUITABILITY_PROMPT,
  );
  const result2: RunResult = {
    run: 2,
    planALabel: comp.rightLabel,
    planBLabel: comp.leftLabel,
    response: response2,
  };
  await writeFile(
    join(
      comp.outputDir,
      "exec-suitability-c3-simple-vs-c3-teams-run2.json",
    ),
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

  console.log(
    `  Normalized: ${comp.leftLabel}=${leftTotal.toFixed(1)}/25, ${comp.rightLabel}=${rightTotal.toFixed(1)}/25`,
  );
  console.log(
    `  Pref 1: ${pref1} | Pref 2: ${pref2} | Bias: ${pref1 !== pref2 ? "YES" : "no"}`,
  );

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

// -- Load generic results ---------------------------------------------------

async function loadGenericResult(
  task: string,
  run1Path: string,
  run2Path: string,
): Promise<GenericResult> {
  const run1: GenericRunData = JSON.parse(await readFile(run1Path, "utf-8"));
  const run2: GenericRunData = JSON.parse(await readFile(run2Path, "utf-8"));

  // Run 1: A=left (C3-simple), B=right (C3-teams)
  const leftRun1 = run1.response.planA;
  const rightRun1 = run1.response.planB;
  // Run 2: A=right (C3-teams), B=left (C3-simple)
  const rightRun2 = run2.response.planA;
  const leftRun2 = run2.response.planB;

  const leftAvg = avgTwoScores(leftRun1, leftRun2);
  const rightAvg = avgTwoScores(rightRun1, rightRun2);

  const leftTotal = sumScores(leftAvg);
  const rightTotal = sumScores(rightAvg);

  const maxScore = sumScores(leftRun1) > 30 ? 50 : 25;

  const pref1 = normalizePreference(
    run1.response.overallPreference,
    true,
    "C3-simple",
    "C3-teams",
  );
  const pref2 = normalizePreference(
    run2.response.overallPreference,
    false,
    "C3-simple",
    "C3-teams",
  );

  return {
    task,
    leftLabel: "C3-simple",
    rightLabel: "C3-teams",
    leftTotal,
    rightTotal,
    maxScore,
    positionBias: pref1 !== pref2,
  };
}

// -- Summary generation -----------------------------------------------------

function generateSummary(
  execResults: readonly ComparisonResult[],
  genericResults: readonly GenericResult[],
): string {
  const lines: string[] = [
    "# Execution-Suitability Judge: C3-simple vs C3-teams",
    "",
    "Compares generic quality judging vs execution-suitability judging using Gemini 2.5 Pro.",
    "All comparisons use position-randomized pairwise judging (2 runs per comparison, positions swapped).",
    "",
  ];

  // Generic prompt results
  lines.push("## Generic prompt results (from #175 Gemini cross-judge)", "");
  lines.push(
    "| Task | C3-simple | C3-teams | Delta | Bias? |",
    "|------|----------|----------|-------|-------|",
  );
  for (const g of genericResults) {
    const delta = g.rightTotal - g.leftTotal;
    const sign = delta > 0 ? "+" : "";
    lines.push(
      `| ${g.task} | ${g.leftTotal.toFixed(1)}/${g.maxScore} | ${g.rightTotal.toFixed(1)}/${g.maxScore} | ${sign}${delta.toFixed(1)} | ${g.positionBias ? "YES" : "no"} |`,
    );
  }
  lines.push("");

  // Exec-suitability prompt results
  lines.push("## Execution-suitability prompt results (this experiment)", "");
  lines.push(
    "| Task | C3-simple | C3-teams | Delta | Bias? |",
    "|------|----------|----------|-------|-------|",
  );
  for (const r of execResults) {
    const delta = r.rightTotal - r.leftTotal;
    const sign = delta > 0 ? "+" : "";
    lines.push(
      `| ${r.comparison.task} | ${r.leftTotal.toFixed(1)}/25 | ${r.rightTotal.toFixed(1)}/25 | ${sign}${delta.toFixed(1)} | ${r.positionBias ? "YES" : "no"} |`,
    );
  }
  lines.push("");

  // Per-dimension breakdown
  lines.push("## Per-dimension breakdown", "");
  for (const r of execResults) {
    lines.push(`### ${r.comparison.task}`, "");
    lines.push("| Dimension | C3-simple | C3-teams | Delta |");
    lines.push("|-----------|----------|----------|-------|");

    const dims = new Set([
      ...Object.keys(r.leftAvg),
      ...Object.keys(r.rightAvg),
    ]);
    for (const dim of dims) {
      const left = r.leftAvg[dim] ?? 0;
      const right = r.rightAvg[dim] ?? 0;
      const delta = right - left;
      const sign = delta > 0 ? "+" : "";
      lines.push(
        `| ${dim} | ${left.toFixed(1)}/5 | ${right.toFixed(1)}/5 | ${sign}${delta.toFixed(1)} |`,
      );
    }
    const totalDelta = r.rightTotal - r.leftTotal;
    const totalSign = totalDelta > 0 ? "+" : "";
    lines.push(
      `| **Total** | **${r.leftTotal.toFixed(1)}/25** | **${r.rightTotal.toFixed(1)}/25** | **${totalSign}${totalDelta.toFixed(1)}** |`,
    );
    lines.push("");
  }

  // Interpretation
  lines.push("## Interpretation", "");

  const starExec = execResults.find((r) => r.comparison.task === "STAR opus");
  const dtExec = execResults.find((r) => r.comparison.task === "DayTrader");
  const starGeneric = genericResults.find((g) => g.task === "STAR opus");
  const dtGeneric = genericResults.find((g) => g.task === "DayTrader");

  if (starExec && dtExec && starGeneric && dtGeneric) {
    const starExecDelta = starExec.rightTotal - starExec.leftTotal;
    const dtExecDelta = dtExec.rightTotal - dtExec.leftTotal;
    const starGenDelta = starGeneric.rightTotal - starGeneric.leftTotal;
    const dtGenDelta = dtGeneric.rightTotal - dtGeneric.leftTotal;

    const teamsWinsExec = starExecDelta > 0.5 || dtExecDelta > 0.5;
    const teamsWinsGeneric = starGenDelta > 0.5 || dtGenDelta > 0.5;

    if (teamsWinsExec && !teamsWinsGeneric) {
      lines.push(
        "The execution-suitability prompt reveals differences that the generic quality prompt misses.",
        "This suggests the quality difference between C3-simple and C3-teams is **real but dimension-specific** --",
        "teams-generated plans are better execution specs even when they appear equivalent as documents.",
      );
    } else if (teamsWinsExec && teamsWinsGeneric) {
      lines.push(
        "Both prompts favor C3-teams, but the execution-suitability prompt may show stronger separation.",
        "The teams strategy produces plans that are both better documents and better execution specs.",
      );
    } else if (!teamsWinsExec) {
      lines.push(
        "Even with an execution-focused prompt, the two merge strategies appear equivalent.",
        "The quality difference between C3-simple and C3-teams may require **full execution** to detect --",
        "static judging (even with targeted prompts) cannot distinguish them.",
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

// -- Main -------------------------------------------------------------------

async function main(): Promise<void> {
  console.log("Execution-suitability judge: Gemini 2.5 Pro");
  console.log("============================================\n");

  // Load generic results for comparison
  console.log("Loading generic judge results for comparison...");
  const genericResults = await Promise.all([
    loadGenericResult(
      "STAR opus",
      join(
        STAR_BASE,
        "results",
        "gemini-judge",
        "c3-simple-vs-c3-teams-run1.json",
      ),
      join(
        STAR_BASE,
        "results",
        "gemini-judge",
        "c3-simple-vs-c3-teams-run2.json",
      ),
    ),
    loadGenericResult(
      "DayTrader",
      join(
        DAYTRADER_BASE,
        "results",
        "gemini-judge",
        "c3-simple-vs-c3-teams-run1.json",
      ),
      join(
        DAYTRADER_BASE,
        "results",
        "gemini-judge",
        "c3-simple-vs-c3-teams-run2.json",
      ),
    ),
  ]);

  for (const g of genericResults) {
    console.log(
      `  ${g.task}: ${g.leftLabel}=${g.leftTotal.toFixed(1)}/${g.maxScore}, ${g.rightLabel}=${g.rightTotal.toFixed(1)}/${g.maxScore}`,
    );
  }

  // Run exec-suitability comparisons
  const comparisons = buildComparisons();
  const execResults: ComparisonResult[] = [];

  for (const comp of comparisons) {
    const result = await runComparison(comp);
    execResults.push(result);
  }

  // Print final summary
  console.log(`\n${"=".repeat(70)}`);
  console.log("EXEC-SUITABILITY JUDGE: RESULTS");
  console.log("=".repeat(70));
  console.log(
    "\n# | Task       | C3-simple | C3-teams | Delta  | Bias?",
  );
  console.log(
    "--+------------+-----------+----------+--------+------",
  );

  for (const r of execResults) {
    const delta = r.rightTotal - r.leftTotal;
    const sign = delta > 0 ? "+" : "";
    console.log(
      `${String(r.comparison.id).padStart(2)} | ${r.comparison.task.padEnd(10)} | ${r.leftTotal.toFixed(1)}/25    | ${r.rightTotal.toFixed(1)}/25   | ${(sign + delta.toFixed(1)).padStart(6)} | ${r.positionBias ? "YES" : "no"}`,
    );
  }

  // Generate and save summary
  const summaryContent = generateSummary(execResults, genericResults);
  const summaryPath = join(__dirname, "exec-suitability-judge-summary.md");
  await writeFile(summaryPath, summaryContent);
  console.log(`\nSummary saved to: ${summaryPath}`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
