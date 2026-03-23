/**
 * Evaluation script for multi-round debate experiment (#334).
 *
 * Runs:
 * 1. Likert judges (Sonnet 4.6 + Opus, 2 runs each, 2 comparisons)
 * 2. Specificity CheckEval (35 items, 5 judges)
 * 3. Provenance + Deliberation density
 * 4. Summary generation with 4-way comparison table
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";
import OpenAI from "openai";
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
 * Custom evaluator for o3 — routes through OpenAI directly.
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

const multiroundPlan = readFile(path.join(BASE, "c3-teams", "merged-plan.md"));
const simpleQuestionsPlan = readFile(
  path.resolve(BASE, "../daytrader-opus-questions/c3/merged-plan.md"),
);
const fullHarnessPlan = readFile(
  path.resolve(BASE, "../daytrader-opus-full-harness/c3-teams/merged-plan.md"),
);

const judgePromptTemplate = readFile(
  path.resolve(BASE, "../daytrader-opus-questions/judge-prompt-10scale.md"),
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
      planA: multiroundPlan,
      planB: simpleQuestionsPlan,
      planALabel: "C3-multiround",
      planBLabel: "C3-simple-questions",
      filePrefix: "multiround-vs-simple",
    },
    {
      planA: multiroundPlan,
      planB: fullHarnessPlan,
      planALabel: "C3-multiround",
      planBLabel: "C3-full-harness",
      filePrefix: "multiround-vs-harness",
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

// ── 2. Specificity CheckEval ──────────────────────────────────────────

async function runSpecificityCheckEval(): Promise<void> {
  console.log("\n=== Specificity CheckEval (35 items, 5 judges) ===\n");

  const judges: { model: string; name: string; isO3?: boolean }[] = [
    { model: "claude-sonnet-4-6", name: "sonnet" },
    { model: "claude-opus-4-6", name: "opus" },
    { model: "gemini-2.5-pro", name: "gemini" },
    { model: "gpt-4o", name: "gpt4o" },
    { model: "o3", name: "o3", isO3: true },
  ];

  const outDir = path.join(RESULTS, "specificity", "daytrader-multiround");

  for (const judge of judges) {
    // Skip if already exists
    if (fs.existsSync(path.join(outDir, `${judge.name}.json`))) {
      console.log(`  [specificity] ${judge.name} already exists, skipping`);
      continue;
    }
    console.log(`  [specificity] ${judge.name}...`);
    try {
      const result = judge.isO3
        ? await evaluateWithO3(multiroundPlan, "daytrader-multiround", specificityChecklist)
        : await evaluatePlanWithChecklist(
            multiroundPlan,
            "daytrader-multiround",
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
  await computeCheckEvalSummary(outDir, specificityChecklist);
}

// ── CheckEval Summary ─────────────────────────────────────────────────

async function computeCheckEvalSummary(
  dir: string,
  checklist: Checklist,
): Promise<void> {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "summary.json");
  const results: ChecklistResult[] = files.map((f) =>
    JSON.parse(readFile(path.join(dir, f))),
  );

  if (results.length === 0) {
    console.log("  No specificity results to summarize.");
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
    plan: "daytrader-multiround",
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

  // Markdown summary
  const md = [
    "# Specificity CheckEval -- Multi-Round Debate",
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
  console.log(`  [specificity] Majority: ${majorityYes}/${totalItems}`);
}

// ── 3. Provenance + Deliberation ──────────────────────────────────────

function runProvenanceAndDeliberation(): void {
  console.log("\n=== Provenance + Deliberation ===\n");

  const prov = measureProvenance(multiroundPlan);
  writeJson(path.join(RESULTS, "provenance.json"), prov);
  console.log(`  Provenance: ${prov.densityPer1000.toFixed(2)}/1k (${prov.totalMarkers} markers, ${prov.wordCount} words)`);

  const delib = measureDeliberation(multiroundPlan);
  writeJson(path.join(RESULTS, "deliberation.json"), delib);
  console.log(`  Deliberation: ${delib.densityPer1000.toFixed(2)}/1k (${delib.totalMarkers} markers, ${delib.wordCount} words)`);
}

// ── 4. Debate Analysis ───────────────────────────────────────────────

function analyzeDebateLog(): void {
  console.log("\n=== Debate Log Analysis ===\n");

  // Check both log files (first attempt + retry). The retry log has the
  // actual multi-round debate since the first attempt often fails to write
  // the plan file.
  const logPaths = [
    path.join(BASE, "c3-teams", "merged-plan.log"),
    path.join(BASE, "c3-teams", "merged-plan-retry.log"),
  ];

  let totalSendMessage = 0;
  let totalTeamCreate = 0;
  let totalAssistant = 0;
  let totalLines = 0;
  const perLog: { log: string; sendMessage: number; teamCreate: number }[] = [];

  for (const logPath of logPaths) {
    if (!fs.existsSync(logPath)) continue;

    const logContent = readFile(logPath);
    const sendMessageByGrep = (logContent.match(/SendMessage/g) ?? []).length;
    const teamCreateByGrep = (logContent.match(/TeamCreate/g) ?? []).length;
    const lines = logContent.split("\n").filter(Boolean);

    let assistantCount = 0;
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (entry.type === "assistant") assistantCount++;
      } catch {
        // Ignore parse errors
      }
    }

    totalSendMessage += sendMessageByGrep;
    totalTeamCreate += teamCreateByGrep;
    totalAssistant += assistantCount;
    totalLines += lines.length;

    perLog.push({
      log: path.basename(logPath),
      sendMessage: sendMessageByGrep,
      teamCreate: teamCreateByGrep,
    });
  }

  if (perLog.length === 0) {
    console.log("  No NDJSON logs found, skipping analysis.");
    return;
  }

  const analysis = {
    totalLogLines: totalLines,
    sendMessageCount: totalSendMessage,
    teamCreateCount: totalTeamCreate,
    assistantMessages: totalAssistant,
    perLog,
  };

  const md = [
    "# Multi-Round Debate Analysis",
    "",
    `- Total log lines: ${analysis.totalLogLines}`,
    `- SendMessage calls: ${analysis.sendMessageCount} (across all sessions)`,
    `- TeamCreate calls: ${analysis.teamCreateCount}`,
    `- Assistant messages: ${analysis.assistantMessages}`,
    "",
    "## Per-Session Breakdown",
    "",
    "| Log | SendMessage | TeamCreate |",
    "|-----|-------------|------------|",
    ...perLog.map((l) => `| ${l.log} | ${l.sendMessage} | ${l.teamCreate} |`),
    "",
    "## Interpretation",
    "",
    analysis.sendMessageCount > 15
      ? `SendMessage count (${analysis.sendMessageCount}) is significantly above the single-round baseline (~15), confirming multi-round debate occurred.`
      : `WARNING: SendMessage count (${analysis.sendMessageCount}) is not much above single-round baseline (~15). Multi-round debate may not have triggered properly.`,
  ].join("\n");

  writeText(path.join(RESULTS, "debate-analysis.md"), md + "\n");
  writeJson(path.join(RESULTS, "debate-analysis.json"), analysis);
  console.log(`  SendMessage: ${analysis.sendMessageCount}, TeamCreate: ${analysis.teamCreateCount}`);
}

// ── 5. Summary ────────────────────────────────────────────────────────

function generateSummary(): void {
  console.log("\n=== Generating Summary ===\n");

  // Read all results
  const prov = JSON.parse(readFile(path.join(RESULTS, "provenance.json")));
  const delib = JSON.parse(readFile(path.join(RESULTS, "deliberation.json")));

  // Read debate analysis
  const debateAnalysisPath = path.join(RESULTS, "debate-analysis.json");
  const debateAnalysis = fs.existsSync(debateAnalysisPath)
    ? JSON.parse(readFile(debateAnalysisPath))
    : { sendMessageCount: "N/A" };

  // Read Likert results
  const likertDir = path.join(RESULTS, "judge");
  const allLikertFiles: string[] = [];
  for (const family of ["sonnet", "opus"]) {
    const famDir = path.join(likertDir, family);
    if (fs.existsSync(famDir)) {
      const famFiles = fs.readdirSync(famDir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => path.join(famDir, f));
      allLikertFiles.push(...famFiles);
    }
  }

  // Compute average Likert scores for multiround plan
  let multiroundTotal = 0;
  let multiroundCount = 0;

  for (const f of allLikertFiles) {
    const result = JSON.parse(readFile(f));
    const resp = result.response;
    if (result.planALabel === "C3-multiround") {
      multiroundTotal += sumDimensions(resp.planA);
      multiroundCount++;
    } else if (result.planBLabel === "C3-multiround") {
      multiroundTotal += sumDimensions(resp.planB);
      multiroundCount++;
    }
  }

  const avgLikert = multiroundCount > 0 ? multiroundTotal / multiroundCount : 0;

  // Read Specificity summary
  let specScore = "N/A";
  const specSummaryPath = path.join(
    RESULTS,
    "specificity",
    "daytrader-multiround",
    "summary.json",
  );
  if (fs.existsSync(specSummaryPath)) {
    const ss = JSON.parse(readFile(specSummaryPath));
    specScore = `${ss.majorityScore}/${ss.totalItems}`;
  }

  // Likert comparison formatting
  const vsSimpleFiles = allLikertFiles.filter((f) => f.includes("vs-simple"));
  const vsHarnessFiles = allLikertFiles.filter((f) => f.includes("vs-harness"));

  function formatLikertComparison(
    files: string[],
    labelA: string,
    labelB: string,
  ): string {
    if (files.length === 0) return "(no data)";

    const rows: string[] = [];
    for (const f of files) {
      const r = JSON.parse(readFile(f));
      const resp = r.response;
      const aScores = resp.planA;
      const bScores = resp.planB;
      const aTotal = sumDimensions(aScores);
      const bTotal = sumDimensions(bScores);
      const aLabel = r.planALabel;
      const bLabel = r.planBLabel;

      // Map back to original labels for consistent display
      const multiround = aLabel === "C3-multiround" ? aTotal : bTotal;
      const other = aLabel === "C3-multiround" ? bTotal : aTotal;
      const pref = resp.overallPreference;
      const prefLabel = pref === "A" ? aLabel : pref === "B" ? bLabel : "tie";

      rows.push(
        `| ${r.family} r${r.run} | ${multiround} | ${other} | ${multiround > other ? "+" : ""}${multiround - other} | ${prefLabel} |`,
      );
    }

    return [
      `| Judge | Multiround | ${labelB} | Delta | Preference |`,
      `|-------|-----------|${"-".repeat(labelB.length + 2)}|-------|------------|`,
      ...rows,
    ].join("\n");
  }

  const md = [
    "# DayTrader Multi-Round Debate -- Experiment Results (#334)",
    "",
    "## Experiment Overview",
    "",
    "- **Task**: DayTrader 7 Java EE monolith to microservices migration",
    "- **Model**: Claude Opus 4.6 (1M context)",
    "- **Lenses**: security, maintainability, reliability, performance (question-based from #323)",
    "- **Merge**: agent-teams, multi-round debate (7 rounds: 5 dimensions + 2)",
    "- **Config**: 9 deliverables, 7 constitution rules, 5 weighted dimensions",
    "- **Fix tested**: #332 (multi-round debate + constitution to teammates)",
    "",
    "## 4-Way Comparison",
    "",
    "| Config | Merge type | Rounds | Likert (avg) | Specificity /35 | Deliberation/1k | Messages |",
    "|--------|-----------|--------|--------------|----------------|----------------|----------|",
    "| #323 simple | simple | 1 | 82.8 | -- | 1.62 | N/A |",
    "| #325 generic teams | teams, 1 round | 1 | 78.3 | 22/35 | 0.49 | ~15 |",
    "| #328 full harness | teams, 1 round, rich config | 1 | 81.4 | 28/35 | 2.48 | ~15 |",
    `| **#334 multiround** | **teams, 7 rounds, rich config** | **7** | **${avgLikert.toFixed(1)}** | **${specScore}** | **${delib.densityPer1000.toFixed(2)}** | **${debateAnalysis.sendMessageCount}** |`,
    "",
    "## 1. Likert Judge Scores",
    "",
    "### Multiround vs C3-simple-questions (#323)",
    "",
    formatLikertComparison(vsSimpleFiles, "C3-multiround", "C3-simple-questions"),
    "",
    "### Multiround vs C3-full-harness (#328)",
    "",
    formatLikertComparison(vsHarnessFiles, "C3-multiround", "C3-full-harness"),
    "",
    "## 2. Specificity CheckEval (35 items, 5 judges)",
    "",
    `Majority: ${specScore}`,
    "",
    "## 3. Provenance Density",
    "",
    `- Markers: ${prov.totalMarkers}`,
    `- Words: ${prov.wordCount}`,
    `- Density: ${prov.densityPer1000.toFixed(2)}/1k words`,
    "",
    "## 4. Deliberation Density",
    "",
    `- Markers: ${delib.totalMarkers}`,
    `- Words: ${delib.wordCount}`,
    `- Density: ${delib.densityPer1000.toFixed(2)}/1k words`,
    "",
    "## 5. Debate Analysis",
    "",
    `- SendMessage calls: ${debateAnalysis.sendMessageCount}`,
    `- TeamCreate calls: ${debateAnalysis.teamCreateCount ?? "N/A"}`,
    "",
    "## Artifacts",
    "",
    "| Artifact | Path |",
    "|----------|------|",
    "| Multiround merged plan | `c3-teams/merged-plan.md` |",
    "| Pre-refine backup | `c3-teams/merged-plan-pre-refine.md` |",
    "| Critique | `c3-teams/merged-plan-critique.md` |",
    "| NDJSON log | `c3-teams/merged-plan.log` |",
    "| Merge config | `configs/merge-config.yaml` |",
    "| Likert judges | `results/judge/` |",
    "| Specificity CheckEval | `results/specificity/` |",
    "| Provenance | `results/provenance.json` |",
    "| Deliberation | `results/deliberation.json` |",
    "| Debate analysis | `results/debate-analysis.md` |",
  ].join("\n");

  writeText(path.join(RESULTS, "summary.md"), md + "\n");
  console.log("  Summary written to results/summary.md");
}

// ── Main ──────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  loadEnvFile();
  console.log("Starting multi-round debate evaluation (#334)...\n");

  // 3. Provenance + Deliberation (fast, no API calls)
  runProvenanceAndDeliberation();

  // 4. Debate log analysis (fast, no API calls)
  analyzeDebateLog();

  // 1. Likert judges (8 runs: 2 comparisons x 2 families x 2 runs)
  await runAllLikertJudges();

  // 2. Specificity CheckEval (35 items, 5 judges)
  await runSpecificityCheckEval();

  // 5. Summary
  generateSummary();

  console.log("\nDone!");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
