/**
 * Adversarial scenario testing with Gemini judge.
 *
 * Scores each of 6 plans against 5 domain-specific production failure
 * scenarios. Each plan is scored independently (not pairwise).
 *
 * Total: 30 Gemini API calls (6 plans x 5 scenarios).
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

type Verdict = "addressed" | "partial" | "not_addressed";

interface ScenarioResult {
  readonly id: number;
  readonly scenario: string;
  readonly verdict: Verdict;
  readonly evidence: string;
}

interface PlanScore {
  readonly addressed: number;
  readonly partial: number;
  readonly not_addressed: number;
  readonly total: number;
}

interface PlanResult {
  readonly plan: string;
  readonly scenarios: readonly ScenarioResult[];
  readonly score: PlanScore;
}

interface PlanConfig {
  readonly label: string;
  readonly path: string;
  readonly domain: "star" | "daytrader";
}

// ── Constants ──────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(__dirname, "adversarial-scenarios");

const GEMINI_MODEL = "gemini-2.5-pro";

const STAR_SCENARIOS: readonly string[] = [
  "The system receives 10x the expected number of SRA samples (72,500 instead of 7,250). Does this plan describe how to handle the scaling?",
  "A STAR alignment job runs out of memory mid-processing on a 30GB FASTQ file. Does the plan describe error recovery and retry logic?",
  "AWS spot instances get reclaimed during a batch run affecting 50 active alignment jobs. Does the plan handle spot interruption gracefully?",
  "The STAR genome index needs to be updated from Ensembl release 111 to 112. Does the plan describe index version management and migration?",
  "Network connectivity to NCBI SRA is intermittent, causing 20% of downloads to fail. Does the plan address download resilience and retry?",
];

const DAYTRADER_SCENARIOS: readonly string[] = [
  "The order processing service receives 10x normal trade volume during market open. Does the plan describe backpressure handling or rate limiting?",
  "The database serving the portfolio service fails completely. Does the plan describe failover, data recovery, or read replicas?",
  "A new regulatory requirement mandates immutable audit logging for all trade operations. Can the planned architecture accommodate this without major redesign?",
  "The COBOL settlement system misses its end-of-day batch window. Does the plan describe recovery or reconciliation procedures?",
  "A sixth microservice needs to be added to the system 3 months after initial deployment. Does the plan describe how to extend the architecture with new services?",
];

const STAR_BASE = join(__dirname, "star-pipeline-opus");
const DAYTRADER_BASE = join(__dirname, "daytrader");

const PLANS: readonly PlanConfig[] = [
  {
    label: "star-c0",
    path: join(STAR_BASE, "results", "c0", "plan-baseline.md"),
    domain: "star",
  },
  {
    label: "star-c3-simple",
    path: join(STAR_BASE, "results", "c3", "merged-plan.md"),
    domain: "star",
  },
  {
    label: "star-c3-teams",
    path: join(STAR_BASE, "results", "c3-teams", "merged-plan.md"),
    domain: "star",
  },
  {
    label: "daytrader-c0",
    path: join(DAYTRADER_BASE, "results", "c0", "plan-baseline.md"),
    domain: "daytrader",
  },
  {
    label: "daytrader-c3-simple",
    path: join(DAYTRADER_BASE, "results", "c3", "merged-plan.md"),
    domain: "daytrader",
  },
  {
    label: "daytrader-c3-teams",
    path: join(DAYTRADER_BASE, "results", "c3-teams", "merged-plan.md"),
    domain: "daytrader",
  },
];

// ── Helpers ────────────────────────────────────────────────────────────────

function buildPrompt(planText: string, scenario: string): string {
  return `Read this software engineering plan and answer ONE specific question about a production scenario.

PLAN:
${planText}

SCENARIO: ${scenario}

Does this plan address this scenario?

- "addressed": the plan explicitly describes how to handle this, with concrete details
- "partial": the plan mentions related concerns but doesn't specifically address this scenario
- "not_addressed": the plan does not address this at all

Output JSON:
{
  "verdict": "addressed|partial|not_addressed",
  "evidence": "exact quote or section reference from the plan that addresses this, or 'none found'"
}`;
}

function extractVerdictJson(text: string): {
  readonly verdict: Verdict;
  readonly evidence: string;
} {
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

  const rawVerdict = String(parsed.verdict ?? "").toLowerCase().trim();
  const validVerdicts: readonly Verdict[] = [
    "addressed",
    "partial",
    "not_addressed",
  ];
  const verdict: Verdict = validVerdicts.includes(rawVerdict as Verdict)
    ? (rawVerdict as Verdict)
    : "not_addressed";

  const evidence = String(parsed.evidence ?? "none found");

  return { verdict, evidence };
}

function verdictScore(verdict: Verdict): number {
  switch (verdict) {
    case "addressed":
      return 1.0;
    case "partial":
      return 0.5;
    case "not_addressed":
      return 0.0;
  }
}

function computePlanScore(scenarios: readonly ScenarioResult[]): PlanScore {
  const addressed = scenarios.filter(
    (s) => s.verdict === "addressed",
  ).length;
  const partial = scenarios.filter((s) => s.verdict === "partial").length;
  const notAddressed = scenarios.filter(
    (s) => s.verdict === "not_addressed",
  ).length;
  const total = scenarios.reduce(
    (sum, s) => sum + verdictScore(s.verdict),
    0,
  );
  return { addressed, partial, not_addressed: notAddressed, total };
}

function scenariosForDomain(
  domain: "star" | "daytrader",
): readonly string[] {
  return domain === "star" ? STAR_SCENARIOS : DAYTRADER_SCENARIOS;
}

// ── API call with retry ───────────────────────────────────────────────────

async function callGeminiScenario(
  ai: GoogleGenAI,
  planText: string,
  scenario: string,
  maxAttempts: number = 3,
): Promise<{ readonly verdict: Verdict; readonly evidence: string }> {
  const prompt = buildPrompt(planText, scenario);
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: GEMINI_MODEL,
        contents: prompt,
      });

      const text = response.text;
      if (!text) {
        throw new Error("Gemini returned an empty response");
      }

      return extractVerdictJson(text);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      console.warn(
        `    Attempt ${attempt}/${maxAttempts} failed: ${lastError.message}`,
      );
      if (attempt < maxAttempts) {
        const delayMs = attempt * 5000;
        console.log(`    Retrying in ${delayMs / 1000}s...`);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  throw lastError ?? new Error("All retry attempts failed");
}

// ── Process one plan ──────────────────────────────────────────────────────

async function processPlan(
  ai: GoogleGenAI,
  config: PlanConfig,
  planIndex: number,
  totalPlans: number,
): Promise<PlanResult> {
  console.log(`\n${"=".repeat(60)}`);
  console.log(`[${planIndex + 1}/${totalPlans}] ${config.label}`);
  console.log("=".repeat(60));

  const planText = await readFile(config.path, "utf-8");
  const scenarios = scenariosForDomain(config.domain);
  const results: ScenarioResult[] = [];

  for (let i = 0; i < scenarios.length; i++) {
    const scenario = scenarios[i];
    const shortDesc = scenario.slice(0, 60) + "...";
    console.log(`  Scenario ${i + 1}/5: ${shortDesc}`);

    const { verdict, evidence } = await callGeminiScenario(
      ai,
      planText,
      scenario,
    );
    console.log(`    -> ${verdict}`);

    results.push({
      id: i + 1,
      scenario,
      verdict,
      evidence,
    });
  }

  const score = computePlanScore(results);
  console.log(
    `  Score: ${score.total}/5 (${score.addressed}A ${score.partial}P ${score.not_addressed}N)`,
  );

  const planResult: PlanResult = {
    plan: config.label,
    scenarios: results,
    score,
  };

  // Save per-plan JSON
  await writeFile(
    join(RESULTS_DIR, `${config.label}.json`),
    JSON.stringify(planResult, null, 2) + "\n",
  );

  return planResult;
}

// ── Comparison table generation ───────────────────────────────────────────

const STAR_SCENARIO_SHORT_NAMES: readonly string[] = [
  "10x scaling",
  "OOM recovery",
  "Spot interruption",
  "Index version mgmt",
  "Download resilience",
];

const DAYTRADER_SCENARIO_SHORT_NAMES: readonly string[] = [
  "10x trade volume",
  "DB failover",
  "Audit logging",
  "COBOL batch miss",
  "New service extension",
];

function verdictEmoji(verdict: Verdict): string {
  switch (verdict) {
    case "addressed":
      return "addressed";
    case "partial":
      return "partial";
    case "not_addressed":
      return "not_addressed";
  }
}

function generateComparisonTable(allResults: readonly PlanResult[]): string {
  const starResults = allResults.filter((r) => r.plan.startsWith("star-"));
  const daytraderResults = allResults.filter((r) =>
    r.plan.startsWith("daytrader-"),
  );

  const lines: string[] = [
    "# Adversarial Scenario Testing",
    "",
    "Each plan scored independently against 5 domain-specific production failure scenarios.",
    "Verdicts: addressed (1.0), partial (0.5), not_addressed (0.0).",
    "Judge: Gemini 2.5 Pro. Total: 30 API calls.",
    "",
  ];

  // STAR table
  lines.push("## STAR Pipeline");
  lines.push("");

  const starC0 = starResults.find((r) => r.plan === "star-c0");
  const starC3Simple = starResults.find(
    (r) => r.plan === "star-c3-simple",
  );
  const starC3Teams = starResults.find(
    (r) => r.plan === "star-c3-teams",
  );

  lines.push("| Scenario | C0 | C3-simple | C3-teams |");
  lines.push("|----------|-----|----------|----------|");

  for (let i = 0; i < 5; i++) {
    const name = STAR_SCENARIO_SHORT_NAMES[i];
    const c0v = starC0 ? verdictEmoji(starC0.scenarios[i].verdict) : "?";
    const c3sv = starC3Simple
      ? verdictEmoji(starC3Simple.scenarios[i].verdict)
      : "?";
    const c3tv = starC3Teams
      ? verdictEmoji(starC3Teams.scenarios[i].verdict)
      : "?";
    lines.push(`| ${name} | ${c0v} | ${c3sv} | ${c3tv} |`);
  }

  const starC0Score = starC0?.score.total ?? 0;
  const starC3SimpleScore = starC3Simple?.score.total ?? 0;
  const starC3TeamsScore = starC3Teams?.score.total ?? 0;

  lines.push(
    `| **Score** (/5) | **${starC0Score.toFixed(1)}** | **${starC3SimpleScore.toFixed(1)}** | **${starC3TeamsScore.toFixed(1)}** |`,
  );
  lines.push("");

  // DayTrader table
  lines.push("## DayTrader");
  lines.push("");

  const dtC0 = daytraderResults.find((r) => r.plan === "daytrader-c0");
  const dtC3Simple = daytraderResults.find(
    (r) => r.plan === "daytrader-c3-simple",
  );
  const dtC3Teams = daytraderResults.find(
    (r) => r.plan === "daytrader-c3-teams",
  );

  lines.push("| Scenario | C0 | C3-simple | C3-teams |");
  lines.push("|----------|-----|----------|----------|");

  for (let i = 0; i < 5; i++) {
    const name = DAYTRADER_SCENARIO_SHORT_NAMES[i];
    const c0v = dtC0 ? verdictEmoji(dtC0.scenarios[i].verdict) : "?";
    const c3sv = dtC3Simple
      ? verdictEmoji(dtC3Simple.scenarios[i].verdict)
      : "?";
    const c3tv = dtC3Teams
      ? verdictEmoji(dtC3Teams.scenarios[i].verdict)
      : "?";
    lines.push(`| ${name} | ${c0v} | ${c3sv} | ${c3tv} |`);
  }

  const dtC0Score = dtC0?.score.total ?? 0;
  const dtC3SimpleScore = dtC3Simple?.score.total ?? 0;
  const dtC3TeamsScore = dtC3Teams?.score.total ?? 0;

  lines.push(
    `| **Score** (/5) | **${dtC0Score.toFixed(1)}** | **${dtC3SimpleScore.toFixed(1)}** | **${dtC3TeamsScore.toFixed(1)}** |`,
  );
  lines.push("");

  // Analysis section
  lines.push("## Analysis");
  lines.push("");

  // STAR analysis
  const starC3SimpleGain = starC3SimpleScore - starC0Score;
  const starC3TeamsGain = starC3TeamsScore - starC0Score;
  lines.push(
    `**STAR Pipeline**: C0=${starC0Score.toFixed(1)}, C3-simple=${starC3SimpleScore.toFixed(1)} (${starC3SimpleGain >= 0 ? "+" : ""}${starC3SimpleGain.toFixed(1)} vs C0), C3-teams=${starC3TeamsScore.toFixed(1)} (${starC3TeamsGain >= 0 ? "+" : ""}${starC3TeamsGain.toFixed(1)} vs C0).`,
  );

  // DayTrader analysis
  const dtC3SimpleGain = dtC3SimpleScore - dtC0Score;
  const dtC3TeamsGain = dtC3TeamsScore - dtC0Score;
  lines.push(
    `**DayTrader**: C0=${dtC0Score.toFixed(1)}, C3-simple=${dtC3SimpleScore.toFixed(1)} (${dtC3SimpleGain >= 0 ? "+" : ""}${dtC3SimpleGain.toFixed(1)} vs C0), C3-teams=${dtC3TeamsScore.toFixed(1)} (${dtC3TeamsGain >= 0 ? "+" : ""}${dtC3TeamsGain.toFixed(1)} vs C0).`,
  );
  lines.push("");

  // Differentiating scenarios
  lines.push("### Differentiating scenarios");
  lines.push("");

  // STAR differentiators
  if (starC0 && starC3Simple && starC3Teams) {
    for (let i = 0; i < 5; i++) {
      const verdicts = [
        starC0.scenarios[i].verdict,
        starC3Simple.scenarios[i].verdict,
        starC3Teams.scenarios[i].verdict,
      ];
      const allSame = verdicts.every((v) => v === verdicts[0]);
      if (!allSame) {
        lines.push(
          `- **STAR / ${STAR_SCENARIO_SHORT_NAMES[i]}**: C0=${verdicts[0]}, C3-simple=${verdicts[1]}, C3-teams=${verdicts[2]}`,
        );
      }
    }
  }

  // DayTrader differentiators
  if (dtC0 && dtC3Simple && dtC3Teams) {
    for (let i = 0; i < 5; i++) {
      const verdicts = [
        dtC0.scenarios[i].verdict,
        dtC3Simple.scenarios[i].verdict,
        dtC3Teams.scenarios[i].verdict,
      ];
      const allSame = verdicts.every((v) => v === verdicts[0]);
      if (!allSame) {
        lines.push(
          `- **DayTrader / ${DAYTRADER_SCENARIO_SHORT_NAMES[i]}**: C0=${verdicts[0]}, C3-simple=${verdicts[1]}, C3-teams=${verdicts[2]}`,
        );
      }
    }
  }

  lines.push("");

  // Overall finding
  const totalC0 = starC0Score + dtC0Score;
  const totalC3Simple = starC3SimpleScore + dtC3SimpleScore;
  const totalC3Teams = starC3TeamsScore + dtC3TeamsScore;

  lines.push("### Overall");
  lines.push("");
  lines.push(
    `Aggregate scores (out of 10): C0=${totalC0.toFixed(1)}, C3-simple=${totalC3Simple.toFixed(1)}, C3-teams=${totalC3Teams.toFixed(1)}.`,
  );

  if (totalC3Simple > totalC0 || totalC3Teams > totalC0) {
    lines.push(
      "Multi-lens plans (C3) address more adversarial production scenarios than single-lens baseline (C0).",
    );
  }
  if (totalC3Teams > totalC3Simple) {
    lines.push(
      "Teams-based merge (C3-teams) shows stronger adversarial coverage than simple merge (C3-simple).",
    );
  } else if (totalC3Simple > totalC3Teams) {
    lines.push(
      "Simple merge (C3-simple) shows stronger adversarial coverage than teams-based merge (C3-teams).",
    );
  } else if (totalC3Simple === totalC3Teams) {
    lines.push(
      "Simple merge and teams-based merge show equivalent adversarial coverage.",
    );
  }

  lines.push("");
  return lines.join("\n");
}

// ── Main ──────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("Adversarial Scenario Testing with Gemini Judge");
  console.log("===============================================\n");

  const apiKey =
    process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? "";
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY (or GOOGLE_API_KEY) environment variable is not set.",
    );
  }

  const ai = new GoogleGenAI({ apiKey });

  await mkdir(RESULTS_DIR, { recursive: true });

  const allResults: PlanResult[] = [];

  for (let i = 0; i < PLANS.length; i++) {
    const result = await processPlan(ai, PLANS[i], i, PLANS.length);
    allResults.push(result);
  }

  // Generate comparison table
  const comparisonTable = generateComparisonTable(allResults);
  await writeFile(
    join(RESULTS_DIR, "comparison-table.md"),
    comparisonTable,
  );
  console.log(
    `\nComparison table saved to: ${join(RESULTS_DIR, "comparison-table.md")}`,
  );

  // Print summary
  console.log(`\n${"=".repeat(70)}`);
  console.log("ADVERSARIAL SCENARIO TESTING: RESULTS");
  console.log("=".repeat(70));
  console.log(
    "\nPlan              | Addressed | Partial | Not Addressed | Score",
  );
  console.log(
    "------------------+-----------+---------+---------------+------",
  );

  for (const r of allResults) {
    console.log(
      `${r.plan.padEnd(18)}| ${String(r.score.addressed).padStart(9)} | ${String(r.score.partial).padStart(7)} | ${String(r.score.not_addressed).padStart(13)} | ${r.score.total.toFixed(1)}/5`,
    );
  }

  console.log("\n" + comparisonTable);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
