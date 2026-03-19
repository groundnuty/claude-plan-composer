/**
 * Descriptive diff analysis: C3-simple vs C3-teams merged plans.
 *
 * Classifies every content difference by type (adds detail, different approach,
 * adds reasoning, structural difference). Purely descriptive — no quality judgment.
 *
 * 2 Gemini API calls total (one per task: STAR, DayTrader).
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { GoogleGenAI } from "@google/genai";
import { loadEnvFile } from "../../src/evaluate/gemini-judge.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Resolve .env: try local project root first, then find main worktree root
import { existsSync, readFileSync } from "node:fs";

function resolveEnvFile(): void {
  const localRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const localEnv = join(localRoot, ".env");
  if (existsSync(localEnv)) {
    loadEnvFile(localEnv);
    return;
  }
  // In a git worktree, .git is a file pointing to the main repo's .git dir.
  const gitPath = join(localRoot, ".git");
  if (existsSync(gitPath)) {
    try {
      const gitContent = readFileSync(gitPath, "utf-8").trim();
      if (gitContent.startsWith("gitdir:")) {
        const gitDir = gitContent.replace("gitdir:", "").trim();
        // Navigate from .git/worktrees/<name> up to main repo root
        const mainRoot = join(gitDir, "..", "..", "..");
        const mainEnv = join(mainRoot, ".env");
        if (existsSync(mainEnv)) {
          loadEnvFile(mainEnv);
          return;
        }
      }
    } catch {
      // ignore parse errors
    }
  }
  // Last resort: CWD
  loadEnvFile();
}

resolveEnvFile();

// ── Paths ──────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(__dirname, "plan-diff");

const STAR_BASE = join(__dirname, "star-pipeline-opus");
const DAYTRADER_BASE = join(__dirname, "daytrader");

// ── Types ──────────────────────────────────────────────────────────────────

type DiffClassification =
  | "B_adds_detail"
  | "A_adds_detail"
  | "different_approach"
  | "B_adds_reasoning"
  | "A_adds_reasoning"
  | "structural_difference";

interface DiffEntry {
  readonly topic: string;
  readonly classification: DiffClassification;
  readonly planA_summary: string;
  readonly planB_summary: string;
}

interface DiffSummary {
  readonly B_adds_detail: number;
  readonly A_adds_detail: number;
  readonly different_approach: number;
  readonly B_adds_reasoning: number;
  readonly A_adds_reasoning: number;
  readonly structural_difference: number;
  readonly total_differences: number;
}

interface DiffResult {
  readonly differences: readonly DiffEntry[];
  readonly summary: DiffSummary;
  readonly patterns: string;
}

interface PairConfig {
  readonly label: string;
  readonly planAPath: string;
  readonly planBPath: string;
}

// ── Prompt ─────────────────────────────────────────────────────────────────

const DIFF_PROMPT_TEMPLATE = `Compare these two software engineering plans for the same task. Do NOT judge which is better. Your job is purely descriptive — list what is different.

Both plans were generated from the same 4 input variants. They differ only in how those variants were merged.

PLAN A (simple merge):
{PLAN_A}

PLAN B (multi-agent debate merge):
{PLAN_B}

List every specific content difference. For each, classify:
- "B_adds_detail": Plan B includes concrete detail that Plan A omits entirely
- "A_adds_detail": Plan A includes concrete detail that Plan B omits entirely
- "different_approach": Plans recommend different solutions for the same concern
- "B_adds_reasoning": Plan B includes justification/rationale that Plan A states without explanation
- "A_adds_reasoning": Plan A includes justification that Plan B omits
- "structural_difference": Same content, different organization or level of detail

Output JSON:
{
  "differences": [
    {
      "topic": "short description of what differs",
      "classification": "B_adds_detail|A_adds_detail|different_approach|B_adds_reasoning|A_adds_reasoning|structural_difference",
      "planA_summary": "what Plan A says about this topic",
      "planB_summary": "what Plan B says about this topic"
    }
  ],
  "summary": {
    "B_adds_detail": N,
    "A_adds_detail": N,
    "different_approach": N,
    "B_adds_reasoning": N,
    "A_adds_reasoning": N,
    "structural_difference": N,
    "total_differences": N
  },
  "patterns": "describe any recurring patterns in how the plans differ"
}`;

// ── Helpers ────────────────────────────────────────────────────────────────

function fillPrompt(planA: string, planB: string): string {
  return DIFF_PROMPT_TEMPLATE.replace("{PLAN_A}", planA).replace(
    "{PLAN_B}",
    planB,
  );
}

function extractJson(text: string): DiffResult {
  const codeBlockMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const captured = codeBlockMatch?.[1];
  const jsonStr = captured !== undefined ? captured.trim() : text.trim();

  const start = jsonStr.indexOf("{");
  const end = jsonStr.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(
      `No JSON object found in response:\n${text.slice(0, 500)}`,
    );
  }

  const parsed = JSON.parse(jsonStr.slice(start, end + 1));

  if (!parsed.differences || !parsed.summary) {
    throw new Error(
      `Response missing required fields (differences, summary):\n${JSON.stringify(parsed).slice(0, 500)}`,
    );
  }

  return parsed as DiffResult;
}

async function callGeminiWithRetry(
  prompt: string,
  maxAttempts: number = 3,
): Promise<DiffResult> {
  const apiKey =
    process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? "";
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY (or GOOGLE_API_KEY) environment variable is not set.",
    );
  }

  const ai = new GoogleGenAI({ apiKey });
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

      return extractJson(text);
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

// ── Pairs ──────────────────────────────────────────────────────────────────

function buildPairs(): readonly PairConfig[] {
  return [
    {
      label: "star",
      planAPath: join(STAR_BASE, "results", "c3", "merged-plan.md"),
      planBPath: join(STAR_BASE, "results", "c3-teams", "merged-plan.md"),
    },
    {
      label: "daytrader",
      planAPath: join(DAYTRADER_BASE, "results", "c3", "merged-plan.md"),
      planBPath: join(DAYTRADER_BASE, "results", "c3-teams", "merged-plan.md"),
    },
  ];
}

// ── Run one pair ───────────────────────────────────────────────────────────

async function runPair(
  pair: PairConfig,
): Promise<{ readonly label: string; readonly result: DiffResult }> {
  console.log(`\n${"=".repeat(60)}`);
  console.log(`Analyzing: ${pair.label} — C3-simple vs C3-teams`);
  console.log("=".repeat(60));

  const [planA, planB] = await Promise.all([
    readFile(pair.planAPath, "utf-8"),
    readFile(pair.planBPath, "utf-8"),
  ]);

  console.log(
    `  Plan A (simple): ${planA.length} chars | Plan B (teams): ${planB.length} chars`,
  );

  const prompt = fillPrompt(planA, planB);
  console.log(`  Calling Gemini 2.5 Pro...`);

  const result = await callGeminiWithRetry(prompt);

  console.log(`  Found ${result.summary.total_differences} differences:`);
  console.log(`    B_adds_detail:        ${result.summary.B_adds_detail}`);
  console.log(`    A_adds_detail:        ${result.summary.A_adds_detail}`);
  console.log(`    different_approach:    ${result.summary.different_approach}`);
  console.log(`    B_adds_reasoning:     ${result.summary.B_adds_reasoning}`);
  console.log(`    A_adds_reasoning:     ${result.summary.A_adds_reasoning}`);
  console.log(
    `    structural_difference: ${result.summary.structural_difference}`,
  );

  // Save result
  const outputPath = join(
    RESULTS_DIR,
    `${pair.label}-c3-simple-vs-c3-teams-diff.json`,
  );
  await writeFile(outputPath, JSON.stringify(result, null, 2) + "\n");
  console.log(`  Saved to: ${outputPath}`);

  return { label: pair.label, result };
}

// ── Summary generation ─────────────────────────────────────────────────────

function generatePatternsSummary(
  results: readonly { readonly label: string; readonly result: DiffResult }[],
): string {
  const starResult = results.find((r) => r.label === "star");
  const daytraderResult = results.find((r) => r.label === "daytrader");

  if (!starResult || !daytraderResult) {
    throw new Error("Missing results for star or daytrader");
  }

  const starS = starResult.result.summary;
  const dayS = daytraderResult.result.summary;

  const lines: string[] = [
    "# Plan Diff: C3-simple vs C3-teams",
    "",
    "Descriptive comparison of merged plans. Plan A = simple single-pass merge.",
    "Plan B = multi-agent debate merge (teams). NOT a quality judgment.",
    "",
    "## Summary Statistics",
    "",
    "| Category | STAR | DayTrader | Total |",
    "|----------|------|-----------|-------|",
    `| B adds detail (teams) | ${starS.B_adds_detail} | ${dayS.B_adds_detail} | ${starS.B_adds_detail + dayS.B_adds_detail} |`,
    `| A adds detail (simple) | ${starS.A_adds_detail} | ${dayS.A_adds_detail} | ${starS.A_adds_detail + dayS.A_adds_detail} |`,
    `| Different approach | ${starS.different_approach} | ${dayS.different_approach} | ${starS.different_approach + dayS.different_approach} |`,
    `| B adds reasoning | ${starS.B_adds_reasoning} | ${dayS.B_adds_reasoning} | ${starS.B_adds_reasoning + dayS.B_adds_reasoning} |`,
    `| A adds reasoning | ${starS.A_adds_reasoning} | ${dayS.A_adds_reasoning} | ${starS.A_adds_reasoning + dayS.A_adds_reasoning} |`,
    `| Structural difference | ${starS.structural_difference} | ${dayS.structural_difference} | ${starS.structural_difference + dayS.structural_difference} |`,
    `| **Total differences** | **${starS.total_differences}** | **${dayS.total_differences}** | **${starS.total_differences + dayS.total_differences}** |`,
    "",
    "## Recurring Patterns",
    "",
    `### STAR patterns`,
    "",
    starResult.result.patterns,
    "",
    `### DayTrader patterns`,
    "",
    daytraderResult.result.patterns,
    "",
    "## STAR Differences",
    "",
  ];

  for (const diff of starResult.result.differences) {
    lines.push(
      `### ${diff.topic}`,
      `**Classification:** ${diff.classification}`,
      `- **Plan A (simple):** ${diff.planA_summary}`,
      `- **Plan B (teams):** ${diff.planB_summary}`,
      "",
    );
  }

  lines.push("## DayTrader Differences", "");

  for (const diff of daytraderResult.result.differences) {
    lines.push(
      `### ${diff.topic}`,
      `**Classification:** ${diff.classification}`,
      `- **Plan A (simple):** ${diff.planA_summary}`,
      `- **Plan B (teams):** ${diff.planB_summary}`,
      "",
    );
  }

  return lines.join("\n");
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("Plan Diff Analysis: C3-simple vs C3-teams");
  console.log("==========================================\n");
  console.log("Descriptive comparison — NOT quality judgment.");
  console.log("2 Gemini API calls total.\n");

  await mkdir(RESULTS_DIR, { recursive: true });

  const pairs = buildPairs();
  const results: { readonly label: string; readonly result: DiffResult }[] = [];

  for (const pair of pairs) {
    const pairResult = await runPair(pair);
    results.push(pairResult);
  }

  // Generate and save summary
  const summary = generatePatternsSummary(results);
  const summaryPath = join(RESULTS_DIR, "patterns-summary.md");
  await writeFile(summaryPath, summary);
  console.log(`\nPatterns summary saved to: ${summaryPath}`);

  // Print summary to console
  console.log(`\n${"=".repeat(70)}`);
  console.log("PLAN DIFF SUMMARY");
  console.log("=".repeat(70));
  console.log(summary);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
