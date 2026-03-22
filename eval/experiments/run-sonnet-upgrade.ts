/**
 * Sonnet 4.6 upgrade — 42 evaluations across 4 groups.
 *
 * Group 1: Likert 10-dim (12 runs) — STAR v3, DeepFRI v5, DayTrader v2
 * Group 2: Generic CheckEval (9 runs) — 30-item checklist
 * Group 3: Task-specific CheckEval (9 runs) — per-task checklists
 * Group 4: Knowledge experiments (12 runs) — DeepFRI v6, DayTrader v3
 *
 * All evaluations use model ID "claude-sonnet-4-6".
 * Results saved alongside old Sonnet 4 results (never overwritten).
 *
 * Usage: npx tsx eval/experiments/run-sonnet-upgrade.ts
 */

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { loadEnvFile } from "../../src/evaluate/gemini-judge.js";
import {
  JUDGE_PROMPT_TEMPLATE,
  parseChecklistResponse,
  type Checklist,
  type ChecklistResult,
  type ChecklistAnswer,
} from "../../src/evaluate/checkeval.js";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");
const MODEL_ID = "claude-sonnet-4-6";
const FAMILY_DIR_NAME = "sonnet-4-6";
const FILE_NAME = "sonnet-4-6.json";
const MAX_RETRIES = 3;

// ── Helpers ──────────────────────────────────────────────────────────────

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function collectAgentText(prompt: string): Promise<string> {
  let text = "";
  for await (const msg of query({
    prompt,
    options: {
      model: MODEL_ID,
      maxTurns: 3,
      tools: [],
      permissionMode: "bypassPermissions" as const,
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
      (msg as Record<string, unknown>).message !== undefined
    ) {
      const message = (msg as Record<string, unknown>).message as {
        readonly content?: readonly { readonly type: string; readonly text?: string }[];
      };
      const blocks = (message.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("\n");
      if (blocks) text += blocks;
    }
  }
  if (text.length === 0) {
    throw new Error(`Agent SDK (${MODEL_ID}) returned an empty response`);
  }
  return text;
}

// ── Likert types and helpers ─────────────────────────────────────────────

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
  readonly family: string;
  readonly planALabel: string;
  readonly planBLabel: string;
  readonly response: JudgeResponse;
}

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

// ── Likert judge ─────────────────────────────────────────────────────────

async function runLikertJudge(
  planA: string,
  planB: string,
  template: string,
  label: string,
): Promise<JudgeResponse> {
  const prompt = template.replace("{PLAN_A}", planA).replace("{PLAN_B}", planB);
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    console.log(`  [sonnet-4-6] ${label} attempt ${attempt}...`);
    const raw = await collectAgentText(prompt);
    try {
      const parsed = extractJson<JudgeResponse>(raw);
      if (Object.keys(parsed.planA).length >= 10) {
        console.log(`  [sonnet-4-6] ${label} done.`);
        return parsed;
      }
      console.log(
        `  [sonnet-4-6] Only ${Object.keys(parsed.planA).length} dims, retrying...`,
      );
    } catch {
      console.log(`  [sonnet-4-6] JSON parse failed, retrying...`);
    }
  }
  throw new Error(`Sonnet-4-6 ${label}: all ${MAX_RETRIES} attempts failed`);
}

// ── Likert comparison config ─────────────────────────────────────────────

interface LikertComparison {
  readonly tag: string;
  readonly leftLabel: string;
  readonly rightLabel: string;
  readonly leftPath: string;
  readonly rightPath: string;
}

interface LikertTask {
  readonly name: string;
  readonly templatePath: string;
  readonly outputDir: string;
  readonly comparisons: readonly LikertComparison[];
}

interface LikertCompResult {
  readonly leftTotal: number;
  readonly rightTotal: number;
  readonly pref1: string;
  readonly pref2: string;
  readonly positionBias: boolean;
  readonly leftAvg: DimensionScores;
  readonly rightAvg: DimensionScores;
}

async function runLikertComparison(
  template: string,
  outputDir: string,
  comp: LikertComparison,
): Promise<LikertCompResult> {
  const familyDir = join(outputDir, FAMILY_DIR_NAME);
  await mkdir(familyDir, { recursive: true });

  const run1Path = join(familyDir, `judge-${comp.tag}-run1.json`);
  const run2Path = join(familyDir, `judge-${comp.tag}-run2.json`);

  let result1: JudgeResult;
  let result2: JudgeResult;

  if ((await fileExists(run1Path)) && (await fileExists(run2Path))) {
    console.log(`  [sonnet-4-6] Reusing ${comp.tag}`);
    result1 = JSON.parse(await readFile(run1Path, "utf-8")) as JudgeResult;
    result2 = JSON.parse(await readFile(run2Path, "utf-8")) as JudgeResult;
  } else {
    const [leftPlan, rightPlan] = await Promise.all([
      readFile(comp.leftPath, "utf-8"),
      readFile(comp.rightPath, "utf-8"),
    ]);

    const resp1 = await runLikertJudge(
      leftPlan,
      rightPlan,
      template,
      `${comp.tag} Run1 (${comp.leftLabel}=A)`,
    );
    result1 = {
      run: 1,
      family: FAMILY_DIR_NAME,
      planALabel: comp.leftLabel,
      planBLabel: comp.rightLabel,
      response: resp1,
    };
    await writeFile(run1Path, JSON.stringify(result1, null, 2) + "\n");

    const resp2 = await runLikertJudge(
      rightPlan,
      leftPlan,
      template,
      `${comp.tag} Run2 (${comp.rightLabel}=A)`,
    );
    result2 = {
      run: 2,
      family: FAMILY_DIR_NAME,
      planALabel: comp.rightLabel,
      planBLabel: comp.leftLabel,
      response: resp2,
    };
    await writeFile(run2Path, JSON.stringify(result2, null, 2) + "\n");
  }

  const leftAvg = avgScores(result1.response.planA, result2.response.planB);
  const rightAvg = avgScores(result1.response.planB, result2.response.planA);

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

  return {
    leftTotal: dimTotal(leftAvg),
    rightTotal: dimTotal(rightAvg),
    pref1,
    pref2,
    positionBias: pref1 !== pref2,
    leftAvg,
    rightAvg,
  };
}

// ── CheckEval runner ─────────────────────────────────────────────────────

interface CheckEvalTask {
  readonly planId: string;
  readonly planPath: string;
  readonly outputDir: string;
  readonly checklist: Checklist;
}

async function runCheckEval(task: CheckEvalTask): Promise<ChecklistResult> {
  const resultPath = join(task.outputDir, FILE_NAME);

  if (await fileExists(resultPath)) {
    console.log(`  [sonnet-4-6] Reusing ${task.planId}`);
    return JSON.parse(await readFile(resultPath, "utf-8")) as ChecklistResult;
  }

  await mkdir(task.outputDir, { recursive: true });

  const planText = await readFile(task.planPath, "utf-8");
  const checklistText = task.checklist.items
    .map((i) => `${i.id}. [${i.category}] ${i.question}`)
    .join("\n");

  const prompt = JUDGE_PROMPT_TEMPLATE
    .replace("{CHECKLIST}", checklistText)
    .replace("{PLAN}", planText);

  let responseText: string;
  let items: ChecklistAnswer[];

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    console.log(`  [sonnet-4-6] ${task.planId} attempt ${attempt}...`);
    try {
      responseText = await collectAgentText(prompt);
      items = parseChecklistResponse(responseText, task.checklist.totalItems);
      break;
    } catch (err) {
      if (attempt === MAX_RETRIES) {
        throw new Error(
          `CheckEval ${task.planId}: all ${MAX_RETRIES} attempts failed: ${String(err)}`,
        );
      }
      console.log(`  [sonnet-4-6] ${task.planId} parse failed, retrying...`);
    }
  }

  const score = items!.filter((i) => i.answer === "YES").length;
  const result: ChecklistResult = {
    plan: task.planId,
    judge: MODEL_ID,
    items: items!,
    score,
    total: task.checklist.totalItems,
    percentage: Number(((score / task.checklist.totalItems) * 100).toFixed(1)),
  };

  await writeFile(resultPath, JSON.stringify(result, null, 2) + "\n");
  console.log(
    `  [sonnet-4-6] ${task.planId}: ${result.score}/${result.total} (${result.percentage}%)`,
  );
  return result;
}

// ── Main ─────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  loadEnvFile();

  const expDir = __dirname;
  let completedCount = 0;

  // Load checklists
  const genericChecklist: Checklist = JSON.parse(
    await readFile(join(REPO_ROOT, "eval/checkeval/checklist.json"), "utf-8"),
  ) as Checklist;
  const starChecklist: Checklist = JSON.parse(
    await readFile(
      join(REPO_ROOT, "eval/checkeval/task-specific/star/checklist.json"),
      "utf-8",
    ),
  ) as Checklist;
  const deepfriChecklist: Checklist = JSON.parse(
    await readFile(
      join(REPO_ROOT, "eval/checkeval/task-specific/deepfri/checklist.json"),
      "utf-8",
    ),
  ) as Checklist;
  const daytraderChecklist: Checklist = JSON.parse(
    await readFile(
      join(REPO_ROOT, "eval/checkeval/task-specific/daytrader/checklist.json"),
      "utf-8",
    ),
  ) as Checklist;

  console.log("Loaded checklists:");
  console.log(`  Generic: ${genericChecklist.totalItems} items`);
  console.log(`  STAR: ${starChecklist.totalItems} items`);
  console.log(`  DeepFRI: ${deepfriChecklist.totalItems} items`);
  console.log(`  DayTrader: ${daytraderChecklist.totalItems} items`);

  // ================================================================
  // GROUP 1: Likert 10-dim (12 runs)
  // ================================================================
  console.log("\n" + "=".repeat(60));
  console.log("  GROUP 1: Likert 10-dim (12 runs)");
  console.log("=".repeat(60));

  const likertTasks: readonly LikertTask[] = [
    {
      name: "STAR v3",
      templatePath: join(expDir, "star-pipeline-opus-v3/judge-prompt-10scale.md"),
      outputDir: join(expDir, "star-pipeline-opus-v3/results/judge-10scale"),
      comparisons: [
        {
          tag: "c0-vs-c3",
          leftLabel: "C0",
          rightLabel: "C3-simple",
          leftPath: join(expDir, "star-pipeline-opus-v3/c0/plan-baseline.md"),
          rightPath: join(expDir, "star-pipeline-opus-v3/c3/merged-plan.md"),
        },
        {
          tag: "c3-simple-vs-c3-teams",
          leftLabel: "C3-simple",
          rightLabel: "C3-teams",
          leftPath: join(expDir, "star-pipeline-opus-v3/c3/merged-plan.md"),
          rightPath: join(expDir, "star-pipeline-opus-v3/c3-teams/merged-plan.md"),
        },
      ],
    },
    {
      name: "DeepFRI v5",
      templatePath: join(expDir, "deepfri-opus-v5/judge-prompt-10scale.md"),
      outputDir: join(expDir, "deepfri-opus-v5/results/judge-10scale"),
      comparisons: [
        {
          tag: "c0-vs-c3",
          leftLabel: "C0",
          rightLabel: "C3-simple",
          leftPath: join(expDir, "deepfri-opus-v5/results/c0/plan-baseline.md"),
          rightPath: join(expDir, "deepfri-opus-v5/results/c3/merged-plan.md"),
        },
        {
          tag: "c3-simple-vs-c3-teams",
          leftLabel: "C3-simple",
          rightLabel: "C3-teams",
          leftPath: join(expDir, "deepfri-opus-v5/results/c3/merged-plan.md"),
          rightPath: join(expDir, "deepfri-opus-v5/results/c3-teams/merged-plan.md"),
        },
      ],
    },
    {
      name: "DayTrader v2",
      templatePath: join(expDir, "daytrader-opus-v2/judge-prompt-10scale.md"),
      outputDir: join(expDir, "daytrader-opus-v2/results/judge-10scale"),
      comparisons: [
        {
          tag: "c0-vs-c3-simple",
          leftLabel: "C0",
          rightLabel: "C3-simple",
          leftPath: join(expDir, "daytrader-opus-v2/c0/plan-baseline.md"),
          rightPath: join(expDir, "daytrader-opus-v2/c3/merged-plan.md"),
        },
        {
          tag: "c3-simple-vs-c3-teams",
          leftLabel: "C3-simple",
          rightLabel: "C3-teams",
          leftPath: join(expDir, "daytrader-opus-v2/c3/merged-plan.md"),
          rightPath: join(expDir, "daytrader-opus-v2/c3-teams/merged-plan.md"),
        },
      ],
    },
  ];

  for (const task of likertTasks) {
    console.log(`\n--- ${task.name} ---`);
    const template = await readFile(task.templatePath, "utf-8");

    for (const comp of task.comparisons) {
      console.log(`\n  ${comp.leftLabel} vs ${comp.rightLabel}`);
      const result = await runLikertComparison(template, task.outputDir, comp);
      const delta = result.rightTotal - result.leftTotal;
      console.log(
        `  Result: ${comp.leftLabel}=${result.leftTotal.toFixed(1)} ${comp.rightLabel}=${result.rightTotal.toFixed(1)} delta=${delta > 0 ? "+" : ""}${delta.toFixed(1)} bias=${result.positionBias ? "YES" : "no"}`,
      );
      completedCount += 2; // 2 runs per comparison
    }
  }

  // ================================================================
  // GROUP 2: Generic CheckEval (9 runs)
  // ================================================================
  console.log("\n" + "=".repeat(60));
  console.log("  GROUP 2: Generic CheckEval (9 runs)");
  console.log("=".repeat(60));

  const genericCheckEvalTasks: readonly CheckEvalTask[] = [
    {
      planId: "star-c0",
      planPath: join(expDir, "star-pipeline-opus-v3/c0/plan-baseline.md"),
      outputDir: join(REPO_ROOT, "eval/checkeval/results/star-c0"),
      checklist: genericChecklist,
    },
    {
      planId: "star-c3-simple",
      planPath: join(expDir, "star-pipeline-opus-v3/c3/merged-plan.md"),
      outputDir: join(REPO_ROOT, "eval/checkeval/results/star-c3-simple"),
      checklist: genericChecklist,
    },
    {
      planId: "star-c3-teams",
      planPath: join(expDir, "star-pipeline-opus-v3/c3-teams/merged-plan.md"),
      outputDir: join(REPO_ROOT, "eval/checkeval/results/star-c3-teams"),
      checklist: genericChecklist,
    },
    {
      planId: "deepfri-c0",
      planPath: join(expDir, "deepfri-opus-v5/results/c0/plan-baseline.md"),
      outputDir: join(REPO_ROOT, "eval/checkeval/results/deepfri-c0"),
      checklist: genericChecklist,
    },
    {
      planId: "deepfri-c3-simple",
      planPath: join(expDir, "deepfri-opus-v5/results/c3/merged-plan.md"),
      outputDir: join(REPO_ROOT, "eval/checkeval/results/deepfri-c3-simple"),
      checklist: genericChecklist,
    },
    {
      planId: "deepfri-c3-teams",
      planPath: join(expDir, "deepfri-opus-v5/results/c3-teams/merged-plan.md"),
      outputDir: join(REPO_ROOT, "eval/checkeval/results/deepfri-c3-teams"),
      checklist: genericChecklist,
    },
    {
      planId: "daytrader-c0",
      planPath: join(expDir, "daytrader-opus-v2/c0/plan-baseline.md"),
      outputDir: join(REPO_ROOT, "eval/checkeval/results/daytrader-c0"),
      checklist: genericChecklist,
    },
    {
      planId: "daytrader-c3-simple",
      planPath: join(expDir, "daytrader-opus-v2/c3/merged-plan.md"),
      outputDir: join(REPO_ROOT, "eval/checkeval/results/daytrader-c3-simple"),
      checklist: genericChecklist,
    },
    {
      planId: "daytrader-c3-teams",
      planPath: join(expDir, "daytrader-opus-v2/c3-teams/merged-plan.md"),
      outputDir: join(REPO_ROOT, "eval/checkeval/results/daytrader-c3-teams"),
      checklist: genericChecklist,
    },
  ];

  for (const task of genericCheckEvalTasks) {
    await runCheckEval(task);
    completedCount++;
  }

  // ================================================================
  // GROUP 3: Task-specific CheckEval (9 runs)
  // ================================================================
  console.log("\n" + "=".repeat(60));
  console.log("  GROUP 3: Task-specific CheckEval (9 runs)");
  console.log("=".repeat(60));

  const taskSpecificDir = join(REPO_ROOT, "eval/checkeval/task-specific");

  const taskSpecificCheckEvalTasks: readonly CheckEvalTask[] = [
    // STAR (57 items)
    {
      planId: "star-c0",
      planPath: join(expDir, "star-pipeline-opus-v3/c0/plan-baseline.md"),
      outputDir: join(taskSpecificDir, "star/results/star-c0"),
      checklist: starChecklist,
    },
    {
      planId: "star-c3-simple",
      planPath: join(expDir, "star-pipeline-opus-v3/c3/merged-plan.md"),
      outputDir: join(taskSpecificDir, "star/results/star-c3-simple"),
      checklist: starChecklist,
    },
    {
      planId: "star-c3-teams",
      planPath: join(expDir, "star-pipeline-opus-v3/c3-teams/merged-plan.md"),
      outputDir: join(taskSpecificDir, "star/results/star-c3-teams"),
      checklist: starChecklist,
    },
    // DeepFRI (50 items)
    {
      planId: "deepfri-c0",
      planPath: join(expDir, "deepfri-opus-v5/results/c0/plan-baseline.md"),
      outputDir: join(taskSpecificDir, "deepfri/results/deepfri-c0"),
      checklist: deepfriChecklist,
    },
    {
      planId: "deepfri-c3-simple",
      planPath: join(expDir, "deepfri-opus-v5/results/c3/merged-plan.md"),
      outputDir: join(taskSpecificDir, "deepfri/results/deepfri-c3-simple"),
      checklist: deepfriChecklist,
    },
    {
      planId: "deepfri-c3-teams",
      planPath: join(expDir, "deepfri-opus-v5/results/c3-teams/merged-plan.md"),
      outputDir: join(taskSpecificDir, "deepfri/results/deepfri-c3-teams"),
      checklist: deepfriChecklist,
    },
    // DayTrader (58 items)
    {
      planId: "daytrader-c0",
      planPath: join(expDir, "daytrader-opus-v2/c0/plan-baseline.md"),
      outputDir: join(taskSpecificDir, "daytrader/results/daytrader-c0"),
      checklist: daytraderChecklist,
    },
    {
      planId: "daytrader-c3-simple",
      planPath: join(expDir, "daytrader-opus-v2/c3/merged-plan.md"),
      outputDir: join(taskSpecificDir, "daytrader/results/daytrader-c3-simple"),
      checklist: daytraderChecklist,
    },
    {
      planId: "daytrader-c3-teams",
      planPath: join(expDir, "daytrader-opus-v2/c3-teams/merged-plan.md"),
      outputDir: join(taskSpecificDir, "daytrader/results/daytrader-c3-teams"),
      checklist: daytraderChecklist,
    },
  ];

  for (const task of taskSpecificCheckEvalTasks) {
    await runCheckEval(task);
    completedCount++;
  }

  // ================================================================
  // GROUP 4: Knowledge experiments (12 runs)
  // ================================================================
  console.log("\n" + "=".repeat(60));
  console.log("  GROUP 4: Knowledge experiments (12 runs)");
  console.log("=".repeat(60));

  // 4a: Likert (4 runs)
  console.log("\n--- Group 4a: Likert ---");

  const knowledgeLikertTasks: readonly LikertTask[] = [
    {
      name: "DeepFRI v6",
      templatePath: join(expDir, "deepfri-opus-v6/judge-prompt-10scale.md"),
      outputDir: join(expDir, "deepfri-opus-v6/results/judge"),
      comparisons: [
        {
          tag: "c0-vs-c3",
          leftLabel: "C0",
          rightLabel: "C3-simple",
          leftPath: join(expDir, "deepfri-opus-v6/c0/plan-baseline.md"),
          rightPath: join(expDir, "deepfri-opus-v6/c3/merged-plan.md"),
        },
      ],
    },
    {
      name: "DayTrader v3",
      templatePath: join(expDir, "daytrader-opus-v3/judge-prompt-10scale.md"),
      outputDir: join(expDir, "daytrader-opus-v3/results/judge"),
      comparisons: [
        {
          tag: "c0-vs-c3",
          leftLabel: "C0",
          rightLabel: "C3-simple",
          leftPath: join(expDir, "daytrader-opus-v3/c0/plan-baseline.md"),
          rightPath: join(expDir, "daytrader-opus-v3/c3/merged-plan.md"),
        },
      ],
    },
  ];

  for (const task of knowledgeLikertTasks) {
    console.log(`\n--- ${task.name} ---`);
    const template = await readFile(task.templatePath, "utf-8");

    for (const comp of task.comparisons) {
      console.log(`\n  ${comp.leftLabel} vs ${comp.rightLabel}`);
      const result = await runLikertComparison(template, task.outputDir, comp);
      const delta = result.rightTotal - result.leftTotal;
      console.log(
        `  Result: ${comp.leftLabel}=${result.leftTotal.toFixed(1)} ${comp.rightLabel}=${result.rightTotal.toFixed(1)} delta=${delta > 0 ? "+" : ""}${delta.toFixed(1)} bias=${result.positionBias ? "YES" : "no"}`,
      );
      completedCount += 2;
    }
  }

  // 4b: Generic CheckEval (4 runs)
  console.log("\n--- Group 4b: Generic CheckEval ---");

  const knowledgeGenericTasks: readonly CheckEvalTask[] = [
    {
      planId: "deepfri-v6-c0",
      planPath: join(expDir, "deepfri-opus-v6/c0/plan-baseline.md"),
      outputDir: join(expDir, "deepfri-opus-v6/results/checkeval/deepfri-v6-c0"),
      checklist: genericChecklist,
    },
    {
      planId: "deepfri-v6-c3-simple",
      planPath: join(expDir, "deepfri-opus-v6/c3/merged-plan.md"),
      outputDir: join(expDir, "deepfri-opus-v6/results/checkeval/deepfri-v6-c3-simple"),
      checklist: genericChecklist,
    },
    {
      planId: "daytrader-c0-v3",
      planPath: join(expDir, "daytrader-opus-v3/c0/plan-baseline.md"),
      outputDir: join(expDir, "daytrader-opus-v3/results/checkeval/daytrader-c0-v3"),
      checklist: genericChecklist,
    },
    {
      planId: "daytrader-c3-v3",
      planPath: join(expDir, "daytrader-opus-v3/c3/merged-plan.md"),
      outputDir: join(expDir, "daytrader-opus-v3/results/checkeval/daytrader-c3-v3"),
      checklist: genericChecklist,
    },
  ];

  for (const task of knowledgeGenericTasks) {
    await runCheckEval(task);
    completedCount++;
  }

  // 4c: Task-specific CheckEval (4 runs)
  console.log("\n--- Group 4c: Task-specific CheckEval ---");

  const knowledgeTaskSpecificTasks: readonly CheckEvalTask[] = [
    {
      planId: "deepfri-v6-c0",
      planPath: join(expDir, "deepfri-opus-v6/c0/plan-baseline.md"),
      outputDir: join(taskSpecificDir, "deepfri/results/deepfri-v6-c0"),
      checklist: deepfriChecklist,
    },
    {
      planId: "deepfri-v6-c3-simple",
      planPath: join(expDir, "deepfri-opus-v6/c3/merged-plan.md"),
      outputDir: join(taskSpecificDir, "deepfri/results/deepfri-v6-c3-simple"),
      checklist: deepfriChecklist,
    },
    {
      planId: "daytrader-c0-v3",
      planPath: join(expDir, "daytrader-opus-v3/c0/plan-baseline.md"),
      outputDir: join(taskSpecificDir, "daytrader/results/daytrader-c0-v3"),
      checklist: daytraderChecklist,
    },
    {
      planId: "daytrader-c3-v3",
      planPath: join(expDir, "daytrader-opus-v3/c3/merged-plan.md"),
      outputDir: join(taskSpecificDir, "daytrader/results/daytrader-c3-v3"),
      checklist: daytraderChecklist,
    },
  ];

  for (const task of knowledgeTaskSpecificTasks) {
    await runCheckEval(task);
    completedCount++;
  }

  console.log(`\n${"=".repeat(60)}`);
  console.log(`  ALL DONE: ${completedCount} evaluations completed`);
  console.log("=".repeat(60));
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
