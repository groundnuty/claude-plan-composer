/**
 * Dependency graph extraction using Gemini judge.
 *
 * For each of 6 plans (C0, C3-simple, C3-teams for STAR and DayTrader),
 * asks Gemini to extract all implementation tasks and their dependencies.
 * Recomputes metrics from the extracted task list (never trusts self-reported
 * metrics from the LLM).
 *
 * 6 Gemini API calls total (one per plan, no pairwise comparison).
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { GoogleGenAI } from "@google/genai";
import { loadEnvFile } from "../../src/evaluate/gemini-judge.js";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

// ── .env loading (worktree-aware) ──────────────────────────────────────────

function findEnvFile(): string | undefined {
  const envCwd = resolve(process.cwd(), ".env");
  if (existsSync(envCwd)) return envCwd;

  try {
    const gitRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf-8",
    }).trim();
    const envGit = resolve(gitRoot, ".env");
    if (existsSync(envGit)) return envGit;
  } catch {
    // ignore
  }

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

// ── Types ──────────────────────────────────────────────────────────────────

interface TaskNode {
  readonly id: string;
  readonly name: string;
  readonly section: string;
  readonly depends_on: readonly string[];
}

interface GeminiTaskResponse {
  readonly tasks: readonly TaskNode[];
  readonly metrics?: Record<string, unknown>;
}

interface VerifiedMetrics {
  readonly totalTasks: number;
  readonly tasksWithExplicitDependencies: number;
  readonly orphanedTasks: number;
  readonly maxDependencyDepth: number;
  readonly dependencyCoverage: number;
  readonly orphanRate: number;
  readonly isValidDAG: boolean;
}

interface PlanResult {
  readonly label: string;
  readonly tasks: readonly TaskNode[];
  readonly metrics: VerifiedMetrics;
}

interface PlanSpec {
  readonly label: string;
  readonly path: string;
}

// ── Constants ──────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(__dirname, "dependency-graph");

const STAR_BASE = join(__dirname, "star-pipeline-opus");
const DAYTRADER_BASE = join(__dirname, "daytrader");

const PLANS: readonly PlanSpec[] = [
  {
    label: "star-c0",
    path: join(STAR_BASE, "results", "c0", "plan-baseline.md"),
  },
  {
    label: "star-c3-simple",
    path: join(STAR_BASE, "results", "c3", "merged-plan.md"),
  },
  {
    label: "star-c3-teams",
    path: join(STAR_BASE, "results", "c3-teams", "merged-plan.md"),
  },
  {
    label: "daytrader-c0",
    path: join(DAYTRADER_BASE, "results", "c0", "plan-baseline.md"),
  },
  {
    label: "daytrader-c3-simple",
    path: join(DAYTRADER_BASE, "results", "c3", "merged-plan.md"),
  },
  {
    label: "daytrader-c3-teams",
    path: join(DAYTRADER_BASE, "results", "c3-teams", "merged-plan.md"),
  },
];

const PROMPT_TEMPLATE = `Read this software engineering plan and extract all implementation tasks and their dependencies.

For each task: identify what must be done BEFORE it can start (its dependencies). Be thorough — include infrastructure setup, service deployment, data migration, configuration, and testing tasks.

PLAN:
{PLAN}

Output JSON:
{
  "tasks": [
    {"id": "T1", "name": "short task name", "section": "which plan section", "depends_on": []},
    {"id": "T2", "name": "short task name", "section": "which plan section", "depends_on": ["T1"]},
    {"id": "T3", "name": "short task name", "section": "which plan section", "depends_on": ["T1", "T2"]}
  ],
  "metrics": {
    "totalTasks": N,
    "tasksWithExplicitDependencies": N,
    "orphanedTasks": N,
    "maxDependencyDepth": N,
    "isValidDAG": true
  }
}

An "orphaned task" is one with NO dependencies AND no other task depends on it — completely isolated in the graph. Root tasks (no dependencies but others depend on them) are NOT orphaned.`;

// ── Gemini client ──────────────────────────────────────────────────────────

const apiKey =
  process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? "";
if (!apiKey) {
  console.error(
    "GEMINI_API_KEY (or GOOGLE_API_KEY) environment variable is not set.",
  );
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey });

// ── Helpers ────────────────────────────────────────────────────────────────

/** Extract JSON object from a response that may contain markdown fences */
function extractJsonFromText(text: string): GeminiTaskResponse {
  const codeBlockMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const captured = codeBlockMatch?.[1];
  const jsonStr = captured !== undefined ? captured.trim() : text.trim();

  const start = jsonStr.indexOf("{");
  const end = jsonStr.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(
      `No JSON object found in Gemini response:\n${text.slice(0, 500)}`,
    );
  }

  const parsed = JSON.parse(jsonStr.slice(start, end + 1));

  if (!Array.isArray(parsed.tasks)) {
    throw new Error(
      `Gemini response missing "tasks" array:\n${JSON.stringify(parsed).slice(0, 500)}`,
    );
  }

  return parsed as GeminiTaskResponse;
}

/** Check if a directed graph is a valid DAG (no cycles) using DFS */
function isDAG(tasks: readonly TaskNode[]): boolean {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;

  const colors = new Map<string, number>();
  for (const t of tasks) {
    colors.set(t.id, WHITE);
  }

  function dfs(nodeId: string): boolean {
    colors.set(nodeId, GRAY);
    const node = tasks.find((t) => t.id === nodeId);
    if (node) {
      for (const dep of node.depends_on) {
        const color = colors.get(dep);
        if (color === GRAY) return false; // back edge = cycle
        if (color === WHITE) {
          if (!dfs(dep)) return false;
        }
      }
    }
    colors.set(nodeId, BLACK);
    return true;
  }

  for (const t of tasks) {
    if (colors.get(t.id) === WHITE) {
      if (!dfs(t.id)) return false;
    }
  }

  return true;
}

/** Compute max depth by walking the DAG (longest path from any root) */
function computeMaxDepth(tasks: readonly TaskNode[]): number {
  const depthCache = new Map<string, number>();

  function getDepth(taskId: string): number {
    const cached = depthCache.get(taskId);
    if (cached !== undefined) return cached;

    const task = tasks.find((t) => t.id === taskId);
    if (!task || task.depends_on.length === 0) {
      depthCache.set(taskId, 0);
      return 0;
    }

    let maxParentDepth = 0;
    for (const dep of task.depends_on) {
      const parentDepth = getDepth(dep);
      if (parentDepth > maxParentDepth) {
        maxParentDepth = parentDepth;
      }
    }

    const depth = maxParentDepth + 1;
    depthCache.set(taskId, depth);
    return depth;
  }

  let maxDepth = 0;
  for (const t of tasks) {
    const depth = getDepth(t.id);
    if (depth > maxDepth) {
      maxDepth = depth;
    }
  }

  return maxDepth;
}

/** Recompute all metrics from the task list (never trust LLM self-reports) */
function computeMetrics(tasks: readonly TaskNode[]): VerifiedMetrics {
  const totalTasks = tasks.length;

  const tasksWithExplicitDependencies = tasks.filter(
    (t) => t.depends_on.length > 0,
  ).length;

  // Build set of all task IDs that are depended on by at least one other task
  const dependedOn = new Set<string>();
  for (const t of tasks) {
    for (const dep of t.depends_on) {
      dependedOn.add(dep);
    }
  }

  // Orphaned = no dependencies AND not depended on by anyone
  const orphanedTasks = tasks.filter(
    (t) => t.depends_on.length === 0 && !dependedOn.has(t.id),
  ).length;

  const validDAG = isDAG(tasks);
  const maxDependencyDepth = validDAG ? computeMaxDepth(tasks) : -1;

  const dependencyCoverage =
    totalTasks > 0 ? tasksWithExplicitDependencies / totalTasks : 0;
  const orphanRate = totalTasks > 0 ? orphanedTasks / totalTasks : 0;

  return {
    totalTasks,
    tasksWithExplicitDependencies,
    orphanedTasks,
    maxDependencyDepth,
    dependencyCoverage,
    orphanRate,
    isValidDAG: validDAG,
  };
}

/** Call Gemini with retry logic */
async function callGeminiWithRetry(
  prompt: string,
  maxAttempts: number = 3,
): Promise<GeminiTaskResponse> {
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: "gemini-2.5-pro",
        contents: prompt,
      });

      const text = response.text;
      if (!text) {
        throw new Error("Gemini returned an empty response");
      }

      return extractJsonFromText(text);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      console.warn(
        `  Attempt ${attempt}/${maxAttempts} failed: ${lastError.message}`,
      );
      if (attempt < maxAttempts) {
        const delayMs = attempt * 5000;
        console.log(`  Retrying in ${delayMs / 1000}s...`);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw lastError ?? new Error("All retry attempts failed");
}

// ── Process one plan ───────────────────────────────────────────────────────

async function processPlan(spec: PlanSpec): Promise<PlanResult> {
  console.log(`\n${"=".repeat(60)}`);
  console.log(`Processing: ${spec.label}`);
  console.log(`  Path: ${spec.path}`);
  console.log("=".repeat(60));

  const planText = await readFile(spec.path, "utf-8");
  console.log(`  Plan size: ${planText.length} characters`);

  const prompt = PROMPT_TEMPLATE.replace("{PLAN}", planText);
  console.log("  Calling Gemini 2.5 Pro...");

  const geminiResponse = await callGeminiWithRetry(prompt);
  console.log(
    `  Gemini returned ${geminiResponse.tasks.length} tasks`,
  );

  // Recompute metrics from the actual task list
  const metrics = computeMetrics(geminiResponse.tasks);

  console.log(`  Verified metrics:`);
  console.log(`    Total tasks:    ${metrics.totalTasks}`);
  console.log(`    With deps:      ${metrics.tasksWithExplicitDependencies}`);
  console.log(`    Orphaned:       ${metrics.orphanedTasks}`);
  console.log(
    `    Dep coverage:   ${(metrics.dependencyCoverage * 100).toFixed(1)}%`,
  );
  console.log(
    `    Orphan rate:    ${(metrics.orphanRate * 100).toFixed(1)}%`,
  );
  console.log(`    Max depth:      ${metrics.maxDependencyDepth}`);
  console.log(`    Valid DAG:      ${metrics.isValidDAG}`);

  // Save per-plan result
  const outputPath = join(RESULTS_DIR, `${spec.label}-deps.json`);
  const output = {
    label: spec.label,
    planPath: spec.path,
    tasks: geminiResponse.tasks,
    verifiedMetrics: metrics,
    geminiSelfReportedMetrics: geminiResponse.metrics ?? null,
  };
  await writeFile(outputPath, JSON.stringify(output, null, 2) + "\n");
  console.log(`  Saved: ${outputPath}`);

  return {
    label: spec.label,
    tasks: geminiResponse.tasks,
    metrics,
  };
}

// ── Comparison table ───────────────────────────────────────────────────────

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function generateComparisonTable(results: readonly PlanResult[]): string {
  const displayNames: Record<string, string> = {
    "star-c0": "STAR C0",
    "star-c3-simple": "STAR C3-simple",
    "star-c3-teams": "STAR C3-teams",
    "daytrader-c0": "DayTrader C0",
    "daytrader-c3-simple": "DayTrader C3-simple",
    "daytrader-c3-teams": "DayTrader C3-teams",
  };

  const lines: string[] = [
    "# Dependency Graph Analysis",
    "",
    "Extracted task dependency DAGs from 6 plans using Gemini 2.5 Pro.",
    "All metrics are recomputed from the extracted task list (not self-reported by the LLM).",
    "",
    "| Plan | Tasks | With Deps | Orphaned | Dep Coverage | Orphan Rate | Max Depth | Valid DAG |",
    "|------|-------|----------|----------|-------------|------------|-----------|-----------|",
  ];

  for (const r of results) {
    const m = r.metrics;
    const name = displayNames[r.label] ?? r.label;
    lines.push(
      `| ${name} | ${m.totalTasks} | ${m.tasksWithExplicitDependencies} | ${m.orphanedTasks} | ${formatPercent(m.dependencyCoverage)} | ${formatPercent(m.orphanRate)} | ${m.maxDependencyDepth} | ${m.isValidDAG ? "yes" : "NO" } |`,
    );
  }

  lines.push("");

  // Analysis: group by task (STAR, DayTrader)
  lines.push("## Analysis", "");

  for (const taskPrefix of ["star", "daytrader"]) {
    const taskLabel = taskPrefix === "star" ? "STAR" : "DayTrader";
    const c0 = results.find((r) => r.label === `${taskPrefix}-c0`);
    const c3simple = results.find(
      (r) => r.label === `${taskPrefix}-c3-simple`,
    );
    const c3teams = results.find(
      (r) => r.label === `${taskPrefix}-c3-teams`,
    );

    if (!c0 || !c3simple || !c3teams) continue;

    lines.push(`### ${taskLabel}`, "");

    // C0 vs C3-simple
    const depDelta1 =
      c3simple.metrics.dependencyCoverage - c0.metrics.dependencyCoverage;
    const orphanDelta1 = c3simple.metrics.orphanRate - c0.metrics.orphanRate;
    lines.push(
      `- **C0 vs C3-simple**: Dep coverage ${formatPercent(c0.metrics.dependencyCoverage)} -> ${formatPercent(c3simple.metrics.dependencyCoverage)} (${depDelta1 > 0 ? "+" : ""}${formatPercent(depDelta1)}), orphan rate ${formatPercent(c0.metrics.orphanRate)} -> ${formatPercent(c3simple.metrics.orphanRate)} (${orphanDelta1 > 0 ? "+" : ""}${formatPercent(orphanDelta1)})`,
    );

    // C3-simple vs C3-teams
    const depDelta2 =
      c3teams.metrics.dependencyCoverage -
      c3simple.metrics.dependencyCoverage;
    const orphanDelta2 =
      c3teams.metrics.orphanRate - c3simple.metrics.orphanRate;
    lines.push(
      `- **C3-simple vs C3-teams**: Dep coverage ${formatPercent(c3simple.metrics.dependencyCoverage)} -> ${formatPercent(c3teams.metrics.dependencyCoverage)} (${depDelta2 > 0 ? "+" : ""}${formatPercent(depDelta2)}), orphan rate ${formatPercent(c3simple.metrics.orphanRate)} -> ${formatPercent(c3teams.metrics.orphanRate)} (${orphanDelta2 > 0 ? "+" : ""}${formatPercent(orphanDelta2)})`,
    );

    // Task count and depth
    lines.push(
      `- **Task count**: C0=${c0.metrics.totalTasks}, C3-simple=${c3simple.metrics.totalTasks}, C3-teams=${c3teams.metrics.totalTasks}`,
    );
    lines.push(
      `- **Max depth**: C0=${c0.metrics.maxDependencyDepth}, C3-simple=${c3simple.metrics.maxDependencyDepth}, C3-teams=${c3teams.metrics.maxDependencyDepth}`,
    );
    lines.push("");
  }

  lines.push("## Interpretation", "");
  lines.push(
    "Higher dependency coverage + lower orphan rate = better integration quality.",
  );
  lines.push(
    "Deeper DAGs indicate more sequential dependency chains (more structured plans).",
  );
  lines.push(
    "More tasks indicates finer-grained decomposition of the implementation.",
  );
  lines.push("");

  return lines.join("\n");
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("Dependency Graph Extraction: Gemini 2.5 Pro");
  console.log("============================================\n");

  await mkdir(RESULTS_DIR, { recursive: true });

  const results: PlanResult[] = [];

  for (const spec of PLANS) {
    const result = await processPlan(spec);
    results.push(result);
  }

  // Print comparison table to console
  console.log(`\n${"=".repeat(70)}`);
  console.log("DEPENDENCY GRAPH ANALYSIS: RESULTS");
  console.log("=".repeat(70));
  console.log(
    "\nPlan                  | Tasks | Deps | Orphan | Dep Cov  | Orphan Rate | Depth | DAG",
  );
  console.log(
    "----------------------|-------|------|--------|----------|-------------|-------|----",
  );

  for (const r of results) {
    const m = r.metrics;
    const name = r.label.padEnd(22);
    console.log(
      `${name}| ${String(m.totalTasks).padStart(5)} | ${String(m.tasksWithExplicitDependencies).padStart(4)} | ${String(m.orphanedTasks).padStart(6)} | ${formatPercent(m.dependencyCoverage).padStart(8)} | ${formatPercent(m.orphanRate).padStart(11)} | ${String(m.maxDependencyDepth).padStart(5)} | ${m.isValidDAG ? "yes" : "NO "}`,
    );
  }

  // Generate and save comparison table
  const tableContent = generateComparisonTable(results);
  const tablePath = join(RESULTS_DIR, "comparison-table.md");
  await writeFile(tablePath, tableContent);
  console.log(`\nComparison table saved to: ${tablePath}`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
