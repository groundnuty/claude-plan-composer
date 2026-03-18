/**
 * G-Eval per-dimension scoring for C0, C4, and C5 merged plans.
 *
 * Scores 9 plans (3 tasks x 3 conditions) on 4 dimensions:
 *   coherence, consistency, relevance, specificity (1-5 each, /20 total).
 *
 * Reads existing C3 and C3-holistic scores from judge directories.
 * Writes full ablation table to geval-full-ablation-summary.md.
 */

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ── Paths ──────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Types ──────────────────────────────────────────────────────────────────

interface DimensionScore {
  readonly score: number;
  readonly justification: string;
}

interface ScoringResponse {
  readonly coherence: DimensionScore;
  readonly consistency: DimensionScore;
  readonly relevance: DimensionScore;
  readonly specificity: DimensionScore;
  readonly total: number;
}

interface ScoringResult {
  readonly task: string;
  readonly planLabel: string;
  readonly response: ScoringResponse;
  readonly rawText: string;
}

interface PlanDef {
  readonly label: string;
  readonly fileLabel: string;
  readonly path: string;
}

interface TaskDef {
  readonly name: string;
  readonly judgeDir: string;
  readonly plans: readonly PlanDef[];
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function extractJson<T>(text: string): T {
  const codeBlockMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const jsonStr = codeBlockMatch ? codeBlockMatch[1].trim() : text.trim();

  const start = jsonStr.indexOf("{");
  const end = jsonStr.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(`No JSON object found in response:\n${text.slice(0, 500)}`);
  }
  return JSON.parse(jsonStr.slice(start, end + 1)) as T;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

const MAX_RETRIES = 3;

async function runJudgeOnce(prompt: string): Promise<string> {
  let responseText = "";

  for await (const msg of query({
    prompt,
    options: {
      model: "claude-sonnet-4-20250514",
      maxTurns: 1,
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

async function runJudge(prompt: string, runLabel: string): Promise<string> {
  console.log(`\n--- Running ${runLabel} ---`);

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const responseText = await runJudgeOnce(prompt);
    if (responseText.length > 0) {
      console.log(`${runLabel} complete (attempt ${attempt}). Response length: ${responseText.length}`);
      return responseText;
    }
    console.log(`${runLabel} attempt ${attempt} returned empty response, retrying...`);
  }

  throw new Error(`${runLabel}: all ${MAX_RETRIES} attempts returned empty response`);
}

// ── G-Eval Prompt Builder ──────────────────────────────────────────────────

function buildScoringPrompt(plan: string): string {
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

// ── Run scoring for a single plan ──────────────────────────────────────────

async function runScoring(
  taskName: string,
  planLabel: string,
  planPath: string,
  judgeDir: string,
  fileLabel: string,
): Promise<ScoringResult> {
  const outputPath = join(judgeDir, `${fileLabel}-geval.json`);

  // Idempotency: reuse existing result if available
  if (await fileExists(outputPath)) {
    console.log(`  Scoring ${taskName} ${planLabel}: reusing existing ${outputPath}`);
    const existing = JSON.parse(await readFile(outputPath, "utf-8")) as ScoringResult;
    console.log(`  Scoring ${taskName} ${planLabel}: coherence=${existing.response.coherence.score} consistency=${existing.response.consistency.score} relevance=${existing.response.relevance.score} specificity=${existing.response.specificity.score} total=${existing.response.total}`);
    return existing;
  }

  const plan = await readFile(planPath, "utf-8");
  const prompt = buildScoringPrompt(plan);

  // Retry on both empty responses and JSON parse failures
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const rawText = await runJudge(prompt, `Scoring ${taskName} ${planLabel}`);
    try {
      const response = extractJson<ScoringResponse>(rawText);

      const result: ScoringResult = {
        task: taskName,
        planLabel,
        response,
        rawText,
      };

      await writeFile(outputPath, JSON.stringify(result, null, 2) + "\n");

      console.log(`  Scoring ${taskName} ${planLabel}: coherence=${response.coherence.score} consistency=${response.consistency.score} relevance=${response.relevance.score} specificity=${response.specificity.score} total=${response.total}`);
      return result;
    } catch (err) {
      console.log(`  Scoring ${taskName} ${planLabel}: attempt ${attempt} failed to parse JSON (response length: ${rawText.length}), retrying...`);
      if (attempt === MAX_RETRIES) throw err;
    }
  }

  throw new Error(`Scoring ${taskName} ${planLabel}: all retries exhausted`);
}

// ── Task Definitions ───────────────────────────────────────────────────────

function buildTasks(): readonly TaskDef[] {
  const daytraderBase = join(__dirname, "daytrader");
  const starBase = join(__dirname, "star-pipeline");
  const deepfriBase = join(__dirname, "deepfri");

  return [
    {
      name: "DayTrader",
      judgeDir: join(daytraderBase, "results", "judge"),
      plans: [
        {
          label: "C0",
          fileLabel: "c0",
          path: join(daytraderBase, "results", "c0", "plan-baseline.md"),
        },
        {
          label: "C4",
          fileLabel: "c4",
          path: join(daytraderBase, "results", "c4", "merged-plan.md"),
        },
        {
          label: "C5",
          fileLabel: "c5",
          path: join(daytraderBase, "results", "c5", "merged-plan.md"),
        },
      ],
    },
    {
      name: "STAR",
      judgeDir: join(starBase, "results", "judge"),
      plans: [
        {
          label: "C0",
          fileLabel: "c0",
          path: join(starBase, "results", "c0", "plan-baseline.md"),
        },
        {
          label: "C4",
          fileLabel: "c4",
          path: join(starBase, "results", "c4", "merged-plan.md"),
        },
        {
          label: "C5",
          fileLabel: "c5",
          path: join(starBase, "results", "c5", "merged-plan.md"),
        },
      ],
    },
    {
      name: "DeepFRI",
      judgeDir: join(deepfriBase, "results", "judge"),
      plans: [
        {
          label: "C0",
          fileLabel: "c0",
          path: join(deepfriBase, "results", "c0", "plan-baseline.md"),
        },
        {
          label: "C4",
          fileLabel: "c4",
          path: join(deepfriBase, "results", "c4", "merged-plan.md"),
        },
        {
          label: "C5",
          fileLabel: "c5",
          path: join(deepfriBase, "results", "c5", "merged-plan.md"),
        },
      ],
    },
  ];
}

// ── Summary Generation ─────────────────────────────────────────────────────

interface AblationRow {
  readonly task: string;
  readonly c0: number;
  readonly c3h: number;
  readonly c3: number;
  readonly c4: number;
  readonly c5: number;
}

async function loadExistingScore(
  judgeDir: string,
  fileLabel: string,
): Promise<ScoringResponse> {
  const path = join(judgeDir, `${fileLabel}-geval.json`);
  const data = JSON.parse(await readFile(path, "utf-8")) as ScoringResult;
  return data.response;
}

function generateAblationMarkdown(rows: readonly AblationRow[]): string {
  const lines: string[] = [];

  lines.push("## G-Eval Full Ablation (/20)");
  lines.push("");
  lines.push("Per-dimension scoring (coherence + consistency + relevance + specificity, 1-5 each).");
  lines.push("Judge: claude-sonnet-4-20250514, maxTurns=1, no tools.");
  lines.push("");
  lines.push("| Task | C0 | C3-holistic | C3 | C4 | C5 |");
  lines.push("|------|-----|------------|-----|-----|-----|");
  for (const r of rows) {
    lines.push(`| ${r.task} | ${r.c0} | ${r.c3h} | ${r.c3} | ${r.c4} | ${r.c5} |`);
  }
  lines.push("");

  // Compute averages
  const avg = (field: keyof Omit<AblationRow, "task">) =>
    (rows.reduce((sum, r) => sum + r[field], 0) / rows.length).toFixed(1);

  lines.push(`| **Mean** | ${avg("c0")} | ${avg("c3h")} | ${avg("c3")} | ${avg("c4")} | ${avg("c5")} |`);
  lines.push("");

  // Legend
  lines.push("### Condition Key");
  lines.push("");
  lines.push("| Condition | Description |");
  lines.push("|-----------|-------------|");
  lines.push("| C0 | Single-shot baseline (no lenses, no merge) |");
  lines.push("| C3-holistic | Multi-lens generate + holistic merge (no per-dimension decomposition) |");
  lines.push("| C3 | Multi-lens generate + per-dimension merge |");
  lines.push("| C4 | C3 + pre-merge quality gate |");
  lines.push("| C5 | C4 + post-merge verification + retention verification |");
  lines.push("");

  return lines.join("\n");
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const tasks = buildTasks();
  const newResults: Map<string, Map<string, ScoringResult>> = new Map();

  // Run scoring for C0, C4, C5 across all tasks (9 judge calls)
  for (const task of tasks) {
    console.log(`\n${"#".repeat(70)}`);
    console.log(`# TASK: ${task.name}`);
    console.log("#".repeat(70));

    await mkdir(task.judgeDir, { recursive: true });

    const taskResults = new Map<string, ScoringResult>();

    for (const plan of task.plans) {
      const result = await runScoring(
        task.name,
        plan.label,
        plan.path,
        task.judgeDir,
        plan.fileLabel,
      );
      taskResults.set(plan.label, result);
    }

    newResults.set(task.name, taskResults);
  }

  // Load existing C3 and C3-holistic scores
  console.log("\n--- Loading existing C3 and C3-holistic scores ---");

  const daytraderJudge = join(__dirname, "daytrader", "results", "judge");
  const starJudge = join(__dirname, "star-pipeline", "results", "judge");
  const deepfriJudge = join(__dirname, "deepfri", "results", "judge");

  const existingScores = {
    DayTrader: {
      c3: await loadExistingScore(daytraderJudge, "c3"),
      c3h: await loadExistingScore(daytraderJudge, "c3h"),
    },
    STAR: {
      c3: await loadExistingScore(starJudge, "c3"),
      c3h: await loadExistingScore(starJudge, "c3h"),
    },
    DeepFRI: {
      c3: await loadExistingScore(deepfriJudge, "c3"),
      c3h: await loadExistingScore(deepfriJudge, "c3h"),
    },
  };

  // Build ablation table rows
  const rows: AblationRow[] = [];
  for (const task of tasks) {
    const taskNew = newResults.get(task.name)!;
    const taskExisting = existingScores[task.name as keyof typeof existingScores];

    rows.push({
      task: task.name,
      c0: taskNew.get("C0")!.response.total,
      c3h: taskExisting.c3h.total,
      c3: taskExisting.c3.total,
      c4: taskNew.get("C4")!.response.total,
      c5: taskNew.get("C5")!.response.total,
    });
  }

  // Print summary table
  console.log(`\n${"=".repeat(70)}`);
  console.log("G-EVAL FULL ABLATION (/20)");
  console.log("=".repeat(70));
  console.log("\n  Task       | C0   | C3-h | C3   | C4   | C5");
  console.log("  -----------+------+------+------+------+------");
  for (const r of rows) {
    console.log(
      `  ${r.task.padEnd(10)} | ${String(r.c0).padStart(4)} | ${String(r.c3h).padStart(4)} | ${String(r.c3).padStart(4)} | ${String(r.c4).padStart(4)} | ${String(r.c5).padStart(4)}`,
    );
  }
  console.log("=".repeat(70));

  // Write summary markdown
  const summaryMd = generateAblationMarkdown(rows);
  const summaryPath = join(__dirname, "geval-full-ablation-summary.md");
  await writeFile(summaryPath, summaryMd + "\n");
  console.log(`\nSummary saved to: ${summaryPath}`);

  // Write raw results JSON
  const resultsJson = {
    timestamp: new Date().toISOString(),
    rows,
    newResults: Object.fromEntries(
      [...newResults.entries()].map(([task, results]) => [
        task,
        Object.fromEntries(
          [...results.entries()].map(([label, r]) => [label, r.response]),
        ),
      ]),
    ),
    existingScores,
  };
  const resultsPath = join(__dirname, "geval-full-ablation-results.json");
  await writeFile(resultsPath, JSON.stringify(resultsJson, null, 2) + "\n");
  console.log(`Results saved to: ${resultsPath}`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
