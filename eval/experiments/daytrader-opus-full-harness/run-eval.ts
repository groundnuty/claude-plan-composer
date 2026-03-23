/**
 * Evaluation script for full-harness merge experiment.
 *
 * Runs:
 * 1. Likert judges (Sonnet 4.6 + Opus, 2 runs each, 2 comparisons)
 * 2. Generic CheckEval (30 items, 5 judges)
 * 3. Specificity CheckEval (35 items, 5 judges)
 * 4. Provenance + Deliberation density
 * 5. Summary generation
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";
import OpenAI from "openai";
import { GoogleGenAI } from "@google/genai";
import { measureProvenance } from "../../../src/evaluate/provenance.js";
import { measureDeliberation } from "../../../src/evaluate/deliberation.js";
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

// ── Helpers ────────────────────────────────────────────────────────────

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

async function collectAgentText(prompt: string, model: string): Promise<string> {
  let text = "";
  for await (const msg of query({
    prompt,
    options: {
      model,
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
  if (!text) throw new Error(`Agent SDK (${model}) returned empty`);
  return text;
}

function parseJudgeResponse(text: string): Record<string, unknown> {
  const fenceMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const stripped = fenceMatch?.[1]?.trim() ?? text.trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("No JSON in response");
  return JSON.parse(stripped.slice(start, end + 1));
}

function sumDimensions(scores: Record<string, number>): number {
  return Object.values(scores).reduce((a, b) => a + b, 0);
}

/**
 * Custom evaluator for o3 — routes through OpenAI since evaluatePlanWithChecklist
 * incorrectly falls through to Gemini for non-gpt/non-claude model names.
 */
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

// ── Paths ──────────────────────────────────────────────────────────────

const fullHarnessPlan = readFile(path.join(BASE, "c3-teams", "merged-plan.md"));
const simpleQuestionsPlan = readFile(
  path.resolve(BASE, "../daytrader-opus-questions/c3/merged-plan.md"),
);
const teamsQuestionsPlan = readFile(
  path.resolve(BASE, "../daytrader-opus-questions/c3-teams/merged-plan.md"),
);

const judgePromptTemplate = readFile(
  path.resolve(BASE, "../daytrader-opus-questions/judge-prompt-10scale.md"),
);

const genericChecklist: Checklist = JSON.parse(
  readFile(path.resolve(BASE, "../../checkeval/checklist.json")),
);
const specificityChecklist: Checklist = JSON.parse(
  readFile(path.resolve(BASE, "../../checkeval/specificity/daytrader/checklist.json")),
);

// ── 1. Likert Judges ──────────────────────────────────────────────────

interface JudgeResult {
  readonly run: number;
  readonly family: string;
  readonly planALabel: string;
  readonly planBLabel: string;
  readonly response: Record<string, unknown>;
}

async function runLikertJudge(
  planA: string,
  planB: string,
  planALabel: string,
  planBLabel: string,
  model: string,
  family: string,
  run: number,
): Promise<JudgeResult> {
  const prompt = judgePromptTemplate
    .replace("{PLAN_A}", planA)
    .replace("{PLAN_B}", planB);

  console.log(`  [likert] ${family} run${run}: ${planALabel} vs ${planBLabel}`);
  const text = await collectAgentText(prompt, model);
  const response = parseJudgeResponse(text);

  return { run, family, planALabel, planBLabel, response };
}

async function runAllLikertJudges(): Promise<void> {
  console.log("\n=== Likert Judges ===\n");

  const comparisons: {
    planA: string;
    planB: string;
    planALabel: string;
    planBLabel: string;
    filePrefix: string;
  }[] = [
    {
      planA: fullHarnessPlan,
      planB: simpleQuestionsPlan,
      planALabel: "C3-full-harness",
      planBLabel: "C3-simple-questions",
      filePrefix: "judge-full-harness-vs-simple-questions",
    },
    {
      planA: fullHarnessPlan,
      planB: teamsQuestionsPlan,
      planALabel: "C3-full-harness",
      planBLabel: "C3-generic-teams",
      filePrefix: "judge-full-harness-vs-generic-teams",
    },
  ];

  const families: { model: string; family: string }[] = [
    { model: "claude-sonnet-4-6", family: "sonnet" },
    { model: "claude-opus-4-6", family: "opus" },
  ];

  for (const comp of comparisons) {
    for (const fam of families) {
      for (const run of [1, 2]) {
        // Alternate plan order on run 2 to detect position bias
        const planA = run === 1 ? comp.planA : comp.planB;
        const planB = run === 1 ? comp.planB : comp.planA;
        const labelA = run === 1 ? comp.planALabel : comp.planBLabel;
        const labelB = run === 1 ? comp.planBLabel : comp.planALabel;

        const result = await runLikertJudge(
          planA,
          planB,
          labelA,
          labelB,
          fam.model,
          fam.family,
          run,
        );

        const outPath = path.join(
          RESULTS,
          "judge",
          fam.family,
          `${comp.filePrefix}-run${run}.json`,
        );
        writeJson(outPath, result);
        console.log(`    -> saved ${outPath}`);
      }
    }
  }
}

// ── 2. Generic CheckEval ──────────────────────────────────────────────

async function runGenericCheckEval(): Promise<void> {
  console.log("\n=== Generic CheckEval (30 items, 5 judges) ===\n");

  const judges: { model: string; name: string; isO3?: boolean }[] = [
    { model: "claude-sonnet-4-6", name: "sonnet" },
    { model: "claude-opus-4-6", name: "opus" },
    { model: "gemini-2.5-pro", name: "gemini" },
    { model: "gpt-4o", name: "gpt4o" },
    { model: "o3", name: "o3", isO3: true },
  ];

  const outDir = path.join(RESULTS, "checkeval", "daytrader-full-harness");

  for (const judge of judges) {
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
      writeJson(path.join(outDir, `${judge.name}.json`), result);
      console.log(`    -> ${result.score}/${result.total} (${result.percentage.toFixed(1)}%)`);
    } catch (err) {
      console.error(`    ERROR: ${judge.name}: ${err}`);
    }
  }

  // Compute majority vote summary
  await computeCheckEvalSummary(outDir, genericChecklist, "checkeval");
}

// ── 3. Specificity CheckEval ──────────────────────────────────────────

async function runSpecificityCheckEval(): Promise<void> {
  console.log("\n=== Specificity CheckEval (35 items, 5 judges) ===\n");

  const judges: { model: string; name: string; isO3?: boolean }[] = [
    { model: "claude-sonnet-4-6", name: "sonnet" },
    { model: "claude-opus-4-6", name: "opus" },
    { model: "gemini-2.5-pro", name: "gemini" },
    { model: "gpt-4o", name: "gpt4o" },
    { model: "o3", name: "o3", isO3: true },
  ];

  const outDir = path.join(RESULTS, "specificity", "daytrader-full-harness");

  for (const judge of judges) {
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
      writeJson(path.join(outDir, `${judge.name}.json`), result);
      console.log(`    -> ${result.score}/${result.total} (${result.percentage.toFixed(1)}%)`);
    } catch (err) {
      console.error(`    ERROR: ${judge.name}: ${err}`);
    }
  }

  // Compute majority vote summary
  await computeCheckEvalSummary(outDir, specificityChecklist, "specificity");
}

// ── CheckEval Summary ─────────────────────────────────────────────────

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

  // Majority vote per item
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

  // Per-category breakdown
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
      results.map((r) => [
        r.judge.replace("claude-", "").replace("-4-6", ""),
        { score: r.score, total: r.total },
      ]),
    ),
    perCategory: catVotes,
  };

  writeJson(path.join(dir, "summary.json"), summary);

  // Markdown summary
  const md = [
    `# ${label === "checkeval" ? "Generic" : "Specificity"} CheckEval — Full Harness`,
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

// ── 4. Provenance + Deliberation ──────────────────────────────────────

function runProvenanceAndDeliberation(): void {
  console.log("\n=== Provenance + Deliberation ===\n");

  const prov = measureProvenance(fullHarnessPlan);
  writeJson(path.join(RESULTS, "provenance.json"), prov);
  console.log(`  Provenance: ${prov.densityPer1000.toFixed(2)}/1k (${prov.totalMarkers} markers, ${prov.wordCount} words)`);

  const delib = measureDeliberation(fullHarnessPlan);
  writeJson(path.join(RESULTS, "deliberation.json"), delib);
  console.log(`  Deliberation: ${delib.densityPer1000.toFixed(2)}/1k (${delib.totalMarkers} markers, ${delib.wordCount} words)`);
}

// ── 5. Summary ────────────────────────────────────────────────────────

function generateSummary(): void {
  console.log("\n=== Generating Summary ===\n");

  // Read all results
  const prov = JSON.parse(readFile(path.join(RESULTS, "provenance.json")));
  const delib = JSON.parse(readFile(path.join(RESULTS, "deliberation.json")));

  // Read Likert results
  const likertDir = path.join(RESULTS, "judge");
  const likertFiles = [
    ...fs.readdirSync(path.join(likertDir, "sonnet")).map((f) => path.join(likertDir, "sonnet", f)),
    ...fs.readdirSync(path.join(likertDir, "opus")).map((f) => path.join(likertDir, "opus", f)),
  ].filter((f) => f.endsWith(".json"));

  // Compute average Likert scores for full-harness
  let fullHarnessTotal = 0;
  let fullHarnessCount = 0;

  for (const f of likertFiles) {
    const result = JSON.parse(readFile(f));
    const resp = result.response;
    // Find which plan label is the full harness
    if (result.planALabel === "C3-full-harness") {
      fullHarnessTotal += sumDimensions(resp.planA);
      fullHarnessCount++;
    } else if (result.planBLabel === "C3-full-harness") {
      fullHarnessTotal += sumDimensions(resp.planB);
      fullHarnessCount++;
    }
  }

  const avgLikert = fullHarnessCount > 0 ? fullHarnessTotal / fullHarnessCount : 0;

  // Read CheckEval summary
  let checkEvalScore = "N/A";
  const checkEvalSummaryPath = path.join(
    RESULTS,
    "checkeval",
    "daytrader-full-harness",
    "summary.json",
  );
  if (fs.existsSync(checkEvalSummaryPath)) {
    const cs = JSON.parse(readFile(checkEvalSummaryPath));
    checkEvalScore = `${cs.majorityScore}/${cs.totalItems}`;
  }

  // Read Specificity summary
  let specScore = "N/A";
  const specSummaryPath = path.join(
    RESULTS,
    "specificity",
    "daytrader-full-harness",
    "summary.json",
  );
  if (fs.existsSync(specSummaryPath)) {
    const ss = JSON.parse(readFile(specSummaryPath));
    specScore = `${ss.majorityScore}/${ss.totalItems}`;
  }

  // Likert comparison tables
  const vsSimpleFiles = likertFiles.filter((f) => f.includes("vs-simple"));
  const vsTeamsFiles = likertFiles.filter((f) => f.includes("vs-generic-teams"));

  function formatLikertComparison(files: string[], labelA: string, labelB: string): string {
    if (files.length === 0) return "(no data)";

    const rows: string[] = [];
    for (const f of files) {
      const r = JSON.parse(readFile(f));
      const family = r.family;
      const run = r.run;
      const aScores = r.response.planA;
      const bScores = r.response.planB;
      const aTotal = sumDimensions(aScores);
      const bTotal = sumDimensions(bScores);
      const aLabel = r.planALabel;
      const bLabel = r.planBLabel;

      // Map back to original labels for consistent display
      const harness = aLabel === "C3-full-harness" ? aTotal : bTotal;
      const other = aLabel === "C3-full-harness" ? bTotal : aTotal;
      const pref = r.response.overallPreference;
      const prefLabel = pref === "A" ? aLabel : pref === "B" ? bLabel : "tie";

      rows.push(
        `| ${family} r${run} | ${harness} | ${other} | ${harness > other ? "+" : ""}${harness - other} | ${prefLabel} |`,
      );
    }

    return [
      `| Judge | Full-harness | ${labelB} | Delta | Preference |`,
      `|-------|-------------|${"-".repeat(labelB.length + 2)}|-------|------------|`,
      ...rows,
    ].join("\n");
  }

  const md = [
    "# DayTrader Full Harness Merge -- Experiment Results",
    "",
    "## Experiment Overview",
    "",
    "- **Task**: DayTrader 7 Java EE monolith to microservices migration",
    "- **Model**: Claude Opus 4.6 (1M context)",
    "- **Lenses**: security, maintainability, reliability, performance (question-based)",
    "- **Merge**: agent-teams, pairwise comparison, 3 eval passes, 200 max turns",
    "- **Config**: 9 deliverables, 7 constitution rules, 5 weighted dimensions",
    "- **Cost**: $" + (JSON.parse(readFile(path.join(BASE, "c3-teams", "merge-result.json"))).metadata.costUsd?.toFixed(2) ?? "N/A"),
    "",
    "## 3-Way Comparison",
    "",
    "| Config | Strategy | Likert (avg) | CheckEval (5j) | Specificity | Provenance/1k | Deliberation/1k |",
    "|--------|----------|-------------|----------------|-------------|--------------|----------------|",
    `| #323 simple | simple | 82.8 | 21/30 | -- | 1.83 | 1.62 |`,
    `| #325 teams | agent-teams (generic) | 78.3 | -- | -- | 1.09 | 0.49 |`,
    `| **Full harness** | **agent-teams (full)** | **${avgLikert.toFixed(1)}** | **${checkEvalScore}** | **${specScore}** | **${prov.densityPer1000.toFixed(2)}** | **${delib.densityPer1000.toFixed(2)}** |`,
    "",
    "## 1. Likert Judge Scores",
    "",
    "### Full-harness vs C3-simple-questions",
    "",
    formatLikertComparison(vsSimpleFiles, "C3-full-harness", "C3-simple-questions"),
    "",
    "### Full-harness vs C3-generic-teams",
    "",
    formatLikertComparison(vsTeamsFiles, "C3-full-harness", "C3-generic-teams"),
    "",
    "## 2. Generic CheckEval",
    "",
    `Majority: ${checkEvalScore}`,
    "",
    "## 3. Specificity CheckEval",
    "",
    `Majority: ${specScore}`,
    "",
    "## 4. Provenance Density",
    "",
    `- Markers: ${prov.totalMarkers}`,
    `- Words: ${prov.wordCount}`,
    `- Density: ${prov.densityPer1000.toFixed(2)}/1k words`,
    "",
    "## 5. Deliberation Density",
    "",
    `- Markers: ${delib.totalMarkers}`,
    `- Words: ${delib.wordCount}`,
    `- Density: ${delib.densityPer1000.toFixed(2)}/1k words`,
    "",
    "## Artifacts",
    "",
    "| Artifact | Path |",
    "|----------|------|",
    "| Full-harness merged plan | `c3-teams/merged-plan.md` |",
    "| Pre-refine backup | `c3-teams/merged-plan-pre-refine.md` |",
    "| Critique | `c3-teams/merged-plan-critique.md` |",
    "| Merge config | `configs/merge-config.yaml` |",
    "| Likert judges | `results/judge/` |",
    "| Generic CheckEval | `results/checkeval/` |",
    "| Specificity CheckEval | `results/specificity/` |",
    "| Provenance | `results/provenance.json` |",
    "| Deliberation | `results/deliberation.json` |",
  ].join("\n");

  writeText(path.join(RESULTS, "summary.md"), md + "\n");
  console.log("  Summary written to results/summary.md");
}

// ── Main ──────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  loadEnvFile();
  console.log("Starting full-harness evaluation...\n");

  // 4. Provenance + Deliberation (fast, no API calls)
  runProvenanceAndDeliberation();

  // 1. Likert judges (8 runs: 2 comparisons x 2 families x 2 runs)
  await runAllLikertJudges();

  // 2. Generic CheckEval
  await runGenericCheckEval();

  // 3. Specificity CheckEval
  await runSpecificityCheckEval();

  // 5. Summary
  generateSummary();

  console.log("\nDone!");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
