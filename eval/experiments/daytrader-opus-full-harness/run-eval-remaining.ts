/**
 * Continuation script: runs remaining CheckEval judges that failed in first run.
 * - Generic CheckEval: gemini, gpt4o, o3
 * - Specificity CheckEval: all 5 judges
 * - Regenerate summaries
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import OpenAI from "openai";
import { GoogleGenAI } from "@google/genai";
import {
  evaluatePlanWithChecklist,
  parseChecklistResponse,
  JUDGE_PROMPT_TEMPLATE as CHECKEVAL_JUDGE_PROMPT,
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

async function evaluateWithO3(
  plan: string,
  planId: string,
  checklist: Checklist,
): Promise<ChecklistResult> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY not set");

  const checklistText = checklist.items
    .map((i) => `${i.id}. [${i.category}] ${i.question}`)
    .join("\n");

  const prompt = CHECKEVAL_JUDGE_PROMPT
    .replace("{CHECKLIST}", checklistText)
    .replace("{PLAN}", plan);

  const client = new OpenAI({ apiKey });
  const response = await client.chat.completions.create({
    model: "o3",
    messages: [{ role: "user", content: prompt }],
  });
  const responseText = response.choices[0]?.message?.content ?? "";
  if (!responseText) throw new Error("o3 returned an empty response");

  const items = parseChecklistResponse(responseText, checklist.totalItems);
  const score = items.filter((i) => i.answer === "YES").length;

  return {
    plan: planId,
    judge: "o3",
    items,
    score,
    total: checklist.totalItems,
    percentage: (score / checklist.totalItems) * 100,
  };
}

async function computeCheckEvalSummary(
  dir: string,
  checklist: Checklist,
  label: string,
): Promise<void> {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "summary.json");
  const results: ChecklistResult[] = files.map((f) =>
    JSON.parse(readFile(path.join(dir, f))),
  );

  if (results.length === 0) {
    console.log(`  No ${label} results to summarize.`);
    return;
  }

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
    `# ${label === "checkeval" ? "Generic" : "Specificity"} CheckEval -- Full Harness`,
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
  console.log(`  [${label}] Majority: ${majorityYes}/${totalItems}`);
}

const fullHarnessPlan = readFile(path.join(BASE, "c3-teams", "merged-plan.md"));
const genericChecklist: Checklist = JSON.parse(
  readFile(path.resolve(BASE, "../../checkeval/checklist.json")),
);
const specificityChecklist: Checklist = JSON.parse(
  readFile(path.resolve(BASE, "../../checkeval/specificity/daytrader/checklist.json")),
);

async function main(): Promise<void> {
  loadEnvFile();

  // Generic CheckEval: gemini, gpt4o, o3
  console.log("\n=== Generic CheckEval (remaining judges) ===\n");
  const genericDir = path.join(RESULTS, "checkeval", "daytrader-full-harness");

  for (const judge of [
    { model: "gemini-2.5-pro", name: "gemini", isO3: false },
    { model: "gpt-4o", name: "gpt4o", isO3: false },
    { model: "o3", name: "o3", isO3: true },
  ]) {
    // Skip if already exists
    if (fs.existsSync(path.join(genericDir, `${judge.name}.json`))) {
      console.log(`  [checkeval] ${judge.name} already exists, skipping`);
      continue;
    }
    console.log(`  [checkeval] ${judge.name}...`);
    try {
      const result = judge.isO3
        ? await evaluateWithO3(fullHarnessPlan, "daytrader-full-harness", genericChecklist)
        : await evaluatePlanWithChecklist(
            fullHarnessPlan,
            "daytrader-full-harness",
            genericChecklist,
            judge.model,
          );
      writeJson(path.join(genericDir, `${judge.name}.json`), result);
      console.log(`    -> ${result.score}/${result.total} (${result.percentage.toFixed(1)}%)`);
    } catch (err) {
      console.error(`    ERROR: ${judge.name}: ${err}`);
    }
  }

  await computeCheckEvalSummary(genericDir, genericChecklist, "checkeval");

  // Specificity CheckEval: all 5 judges
  console.log("\n=== Specificity CheckEval (5 judges) ===\n");
  const specDir = path.join(RESULTS, "specificity", "daytrader-full-harness");

  for (const judge of [
    { model: "claude-sonnet-4-6", name: "sonnet", isO3: false },
    { model: "claude-opus-4-6", name: "opus", isO3: false },
    { model: "gemini-2.5-pro", name: "gemini", isO3: false },
    { model: "gpt-4o", name: "gpt4o", isO3: false },
    { model: "o3", name: "o3", isO3: true },
  ]) {
    if (fs.existsSync(path.join(specDir, `${judge.name}.json`))) {
      console.log(`  [specificity] ${judge.name} already exists, skipping`);
      continue;
    }
    console.log(`  [specificity] ${judge.name}...`);
    try {
      const result = judge.isO3
        ? await evaluateWithO3(fullHarnessPlan, "daytrader-full-harness", specificityChecklist)
        : await evaluatePlanWithChecklist(
            fullHarnessPlan,
            "daytrader-full-harness",
            specificityChecklist,
            judge.model,
          );
      writeJson(path.join(specDir, `${judge.name}.json`), result);
      console.log(`    -> ${result.score}/${result.total} (${result.percentage.toFixed(1)}%)`);
    } catch (err) {
      console.error(`    ERROR: ${judge.name}: ${err}`);
    }
  }

  await computeCheckEvalSummary(specDir, specificityChecklist, "specificity");

  console.log("\nDone!");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
