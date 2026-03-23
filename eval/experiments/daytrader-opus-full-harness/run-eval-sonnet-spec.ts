/**
 * Retry: sonnet specificity CheckEval (failed due to JSON parse error).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluatePlanWithChecklist,
  type Checklist,
  type ChecklistResult,
} from "../../../src/evaluate/checkeval.js";
import { loadEnvFile } from "../../../src/evaluate/gemini-judge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = __dirname;
const RESULTS = path.join(BASE, "results");

function readFile(filePath: string): string {
  return fs.readFileSync(filePath, "utf-8");
}

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n");
}

function writeText(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text);
}

async function computeCheckEvalSummary(
  dir: string,
  checklist: Checklist,
): Promise<void> {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "summary.json");
  const results: ChecklistResult[] = files.map((f) =>
    JSON.parse(readFile(path.join(dir, f))),
  );

  const itemVotes: Record<number, { yes: number; total: number }> = {};
  for (const r of results) {
    for (const item of r.items) {
      const existing = itemVotes[item.id] ?? { yes: 0, total: 0 };
      itemVotes[item.id] = {
        yes: existing.yes + (item.answer === "YES" ? 1 : 0),
        total: existing.total + 1,
      };
    }
  }

  const majorityYes = Object.values(itemVotes).filter(
    (v) => v.yes > v.total / 2,
  ).length;
  const totalItems = Object.keys(itemVotes).length;

  const catVotes: Record<string, { yes: number; total: number }> = {};
  for (const ci of checklist.items) {
    const votes = itemVotes[ci.id];
    if (!votes) continue;
    const majority = votes.yes > votes.total / 2 ? 1 : 0;
    const existing = catVotes[ci.category] ?? { yes: 0, total: 0 };
    catVotes[ci.category] = {
      yes: existing.yes + majority,
      total: existing.total + 1,
    };
  }

  const summary = {
    plan: "daytrader-full-harness",
    majorityScore: majorityYes,
    totalItems,
    percentage: (majorityYes / totalItems) * 100,
    perJudge: Object.fromEntries(
      results.map((r) => {
        const shortName = r.judge
          .replace("claude-", "")
          .replace("-4-6", "")
          .replace("gemini-2.5-pro", "gemini")
          .replace("gpt-4o", "gpt4o");
        return [shortName, { score: r.score, total: r.total }];
      }),
    ),
    perCategory: catVotes,
  };

  writeJson(path.join(dir, "summary.json"), summary);

  const md = [
    "# Specificity CheckEval -- Full Harness",
    "",
    `Majority vote: **${majorityYes}/${totalItems}** (${((majorityYes / totalItems) * 100).toFixed(1)}%)`,
    "",
    "## Per-Judge Scores",
    "",
    "| Judge | Score | % |",
    "|-------|-------|-----|",
    ...results.map(
      (r) =>
        `| ${r.judge} | ${r.score}/${r.total} | ${r.percentage.toFixed(1)}% |`,
    ),
    "",
    "## Category Breakdown (Majority Vote)",
    "",
    "| Category | Score |",
    "|----------|-------|",
    ...Object.entries(catVotes)
      .sort()
      .map(([cat, v]) => `| ${cat} | ${v.yes}/${v.total} |`),
  ].join("\n");

  writeText(path.join(dir, "summary.md"), md + "\n");
  console.log(`  Majority: ${majorityYes}/${totalItems}`);
}

const fullHarnessPlan = readFile(path.join(BASE, "c3-teams", "merged-plan.md"));
const specificityChecklist: Checklist = JSON.parse(
  readFile(path.resolve(BASE, "../../checkeval/specificity/daytrader/checklist.json")),
);

async function main(): Promise<void> {
  loadEnvFile();

  const specDir = path.join(RESULTS, "specificity", "daytrader-full-harness");

  console.log("Running sonnet specificity CheckEval...");
  const result = await evaluatePlanWithChecklist(
    fullHarnessPlan,
    "daytrader-full-harness",
    specificityChecklist,
    "claude-sonnet-4-6",
  );
  writeJson(path.join(specDir, "sonnet.json"), result);
  console.log(`  -> ${result.score}/${result.total} (${result.percentage.toFixed(1)}%)`);

  // Recompute summary
  await computeCheckEvalSummary(specDir, specificityChecklist);

  console.log("Done!");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
