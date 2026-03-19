/**
 * Cross-section consistency check using Gemini judge.
 *
 * Single-plan evaluation (not pairwise). Checks each of 6 plans for internal
 * contradictions -- places where one section promises, recommends, or assumes
 * something that another section contradicts or is incompatible with.
 *
 * 6 Gemini API calls (one per plan).
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { GoogleGenAI } from "@google/genai";
import { loadEnvFile } from "../../src/evaluate/gemini-judge.js";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

// ── .env loading (worktree-aware) ───────────────────────────────────────────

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
  console.warn("No .env file found -- relying on environment variables");
}

// ── Types ───────────────────────────────────────────────────────────────────

interface Contradiction {
  readonly section_a: string;
  readonly claim_a: string;
  readonly section_b: string;
  readonly claim_b: string;
  readonly severity: "critical" | "minor";
  readonly nature:
    | "direct_contradiction"
    | "incompatible_assumption"
    | "inconsistent_detail";
}

interface ConsistencyResult {
  readonly contradictions: readonly Contradiction[];
  readonly totalContradictions: number;
  readonly criticalContradictions: number;
  readonly summary: string;
}

interface PlanEntry {
  readonly label: string;
  readonly path: string;
}

// ── Constants ───────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(__dirname, "consistency-check");

const apiKey =
  process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? "";
if (!apiKey) {
  throw new Error(
    "GEMINI_API_KEY (or GOOGLE_API_KEY) environment variable is not set.",
  );
}

const ai = new GoogleGenAI({ apiKey });

const PLANS: readonly PlanEntry[] = [
  {
    label: "star-c0",
    path: join(
      __dirname,
      "star-pipeline-opus/results/c0/plan-baseline.md",
    ),
  },
  {
    label: "star-c3-simple",
    path: join(
      __dirname,
      "star-pipeline-opus/results/c3/merged-plan.md",
    ),
  },
  {
    label: "star-c3-teams",
    path: join(
      __dirname,
      "star-pipeline-opus/results/c3-teams/merged-plan.md",
    ),
  },
  {
    label: "daytrader-c0",
    path: join(__dirname, "daytrader/results/c0/plan-baseline.md"),
  },
  {
    label: "daytrader-c3-simple",
    path: join(__dirname, "daytrader/results/c3/merged-plan.md"),
  },
  {
    label: "daytrader-c3-teams",
    path: join(__dirname, "daytrader/results/c3-teams/merged-plan.md"),
  },
];

// ── Prompt ──────────────────────────────────────────────────────────────────

function buildPrompt(planContent: string): string {
  return `Read this software engineering plan carefully. Check for internal contradictions -- places where one section promises, recommends, or assumes something that another section contradicts or is incompatible with.

Examples of contradictions:
- Section A recommends synchronous communication, Section B assumes asynchronous messaging
- Section A specifies PostgreSQL, Section B describes MongoDB queries
- Section A says "zero downtime migration", Section C describes a maintenance window
- Section A recommends 4 microservices, Section D lists 6 services in the deployment plan

PLAN:
${planContent}

List ALL contradictions found. If none found, explicitly state "no contradictions found."

Output JSON:
{
  "contradictions": [
    {
      "section_a": "section name",
      "claim_a": "what section A says",
      "section_b": "section name",
      "claim_b": "what section B says that contradicts A",
      "severity": "critical|minor",
      "nature": "direct_contradiction|incompatible_assumption|inconsistent_detail"
    }
  ],
  "totalContradictions": N,
  "criticalContradictions": N,
  "summary": "one sentence overall assessment"
}`;
}

// ── JSON extraction ─────────────────────────────────────────────────────────

function extractJsonFromText(text: string): ConsistencyResult {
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

  // Validate required fields
  if (
    !Array.isArray(parsed.contradictions) ||
    typeof parsed.totalContradictions !== "number" ||
    typeof parsed.summary !== "string"
  ) {
    throw new Error(
      `Gemini response missing required fields:\n${JSON.stringify(parsed).slice(0, 500)}`,
    );
  }

  return {
    contradictions: parsed.contradictions,
    totalContradictions: parsed.totalContradictions,
    criticalContradictions: parsed.criticalContradictions ?? 0,
    summary: parsed.summary,
  };
}

// ── API call with retry ─────────────────────────────────────────────────────

async function checkConsistency(
  planContent: string,
  maxAttempts: number = 3,
): Promise<ConsistencyResult> {
  const prompt = buildPrompt(planContent);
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

// ── Summary generation ──────────────────────────────────────────────────────

interface PlanResult {
  readonly label: string;
  readonly result: ConsistencyResult;
}

function generateComparisonTable(
  results: readonly PlanResult[],
): string {
  const lines: string[] = [
    "# Cross-Section Consistency Check",
    "",
    "Each plan checked independently for internal contradictions using Gemini 2.5 Pro.",
    "Single-plan assessment (not pairwise comparison).",
    "",
    "## Results",
    "",
    "| Plan | Total Contradictions | Critical | Minor | Summary |",
    "|------|---------------------|----------|-------|---------|",
  ];

  for (const { label, result } of results) {
    const minor = result.totalContradictions - result.criticalContradictions;
    lines.push(
      `| ${label} | ${result.totalContradictions} | ${result.criticalContradictions} | ${minor} | ${result.summary} |`,
    );
  }

  lines.push("");

  // Group by task
  const starResults = results.filter((r) => r.label.startsWith("star-"));
  const dtResults = results.filter((r) =>
    r.label.startsWith("daytrader-"),
  );

  lines.push("## Analysis", "");

  // STAR comparison
  lines.push("### STAR Pipeline", "");
  for (const { label, result } of starResults) {
    lines.push(
      `- **${label}**: ${result.totalContradictions} contradictions (${result.criticalContradictions} critical)`,
    );
  }
  lines.push("");

  // DayTrader comparison
  lines.push("### DayTrader", "");
  for (const { label, result } of dtResults) {
    lines.push(
      `- **${label}**: ${result.totalContradictions} contradictions (${result.criticalContradictions} critical)`,
    );
  }
  lines.push("");

  // Cross-task summary
  lines.push("### Cross-task summary", "");

  const c0Results = results.filter((r) => r.label.endsWith("-c0"));
  const c3SimpleResults = results.filter((r) =>
    r.label.endsWith("-c3-simple"),
  );
  const c3TeamsResults = results.filter((r) =>
    r.label.endsWith("-c3-teams"),
  );

  const avgTotal = (rs: readonly PlanResult[]) =>
    rs.length > 0
      ? rs.reduce((s, r) => s + r.result.totalContradictions, 0) /
        rs.length
      : 0;
  const avgCritical = (rs: readonly PlanResult[]) =>
    rs.length > 0
      ? rs.reduce((s, r) => s + r.result.criticalContradictions, 0) /
        rs.length
      : 0;

  lines.push(
    `| Config | Avg Total | Avg Critical |`,
    `|--------|-----------|-------------|`,
    `| C0 (baseline) | ${avgTotal(c0Results).toFixed(1)} | ${avgCritical(c0Results).toFixed(1)} |`,
    `| C3-simple (merge) | ${avgTotal(c3SimpleResults).toFixed(1)} | ${avgCritical(c3SimpleResults).toFixed(1)} |`,
    `| C3-teams (debate) | ${avgTotal(c3TeamsResults).toFixed(1)} | ${avgCritical(c3TeamsResults).toFixed(1)} |`,
  );
  lines.push("");

  // Interpretation
  lines.push("## Interpretation", "");

  const c0Avg = avgTotal(c0Results);
  const c3SimpleAvg = avgTotal(c3SimpleResults);
  const c3TeamsAvg = avgTotal(c3TeamsResults);

  if (c3TeamsAvg < c3SimpleAvg && c3TeamsAvg < c0Avg) {
    lines.push(
      "C3-teams (debate merge) produces plans with **fewer internal contradictions** than both C0 baseline and C3-simple merge.",
      "This suggests the debate process during merge catches and resolves inconsistencies that single-pass merge misses.",
    );
  } else if (c3SimpleAvg < c0Avg && c3TeamsAvg < c0Avg) {
    lines.push(
      "Both C3 merge strategies produce fewer contradictions than C0 baseline,",
      "suggesting that multi-lens generation + merge improves internal consistency.",
    );
  } else if (c3TeamsAvg > c3SimpleAvg) {
    lines.push(
      "C3-teams has **more** contradictions than C3-simple.",
      "The debate process may introduce inconsistencies when synthesizing diverse viewpoints.",
    );
  } else {
    lines.push(
      "All configurations show similar numbers of contradictions.",
      "Internal consistency does not appear to differentiate the merge strategies.",
    );
  }

  lines.push("");
  return lines.join("\n");
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("Cross-Section Consistency Check: Gemini 2.5 Pro");
  console.log("================================================\n");

  await mkdir(RESULTS_DIR, { recursive: true });

  const results: PlanResult[] = [];

  for (const plan of PLANS) {
    console.log(`\n${"=".repeat(60)}`);
    console.log(`Checking: ${plan.label}`);
    console.log("=".repeat(60));

    const planContent = await readFile(plan.path, "utf-8");
    console.log(
      `  Plan length: ${planContent.length} chars, ${planContent.split("\n").length} lines`,
    );

    const result = await checkConsistency(planContent);

    // Save per-plan result
    const outputPath = join(
      RESULTS_DIR,
      `${plan.label}-consistency.json`,
    );
    await writeFile(outputPath, JSON.stringify(result, null, 2) + "\n");
    console.log(`  Saved: ${outputPath}`);

    console.log(
      `  Total: ${result.totalContradictions} | Critical: ${result.criticalContradictions} | ${result.summary}`,
    );

    results.push({ label: plan.label, result });
  }

  // Print console summary
  console.log(`\n${"=".repeat(70)}`);
  console.log("CONSISTENCY CHECK: RESULTS");
  console.log("=".repeat(70));
  console.log(
    "\n Plan                  | Total | Critical | Minor | Summary",
  );
  console.log(
    "-----------------------+-------+----------+-------+--------",
  );

  for (const { label, result } of results) {
    const minor = result.totalContradictions - result.criticalContradictions;
    console.log(
      ` ${label.padEnd(22)} | ${String(result.totalContradictions).padStart(5)} | ${String(result.criticalContradictions).padStart(8)} | ${String(minor).padStart(5)} | ${result.summary}`,
    );
  }

  // Generate and save comparison table
  const tableContent = generateComparisonTable(results);
  const tablePath = join(RESULTS_DIR, "comparison-table.md");
  await writeFile(tablePath, tableContent);
  console.log(`\nComparison table saved to: ${tablePath}`);

  // Also print the table
  console.log("\n" + tableContent);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
