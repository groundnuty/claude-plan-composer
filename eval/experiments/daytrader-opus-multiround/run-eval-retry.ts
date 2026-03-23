/**
 * Retry script: re-runs failed CheckEval judges + recomputes debate analysis
 * and summary. Skips already-completed judges.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import OpenAI from "openai";
import {
  evaluatePlanWithChecklist,
  parseChecklistResponse,
  JUDGE_PROMPT_TEMPLATE as CHECKEVAL_JUDGE_PROMPT,
  type Checklist,
  type ChecklistResult,
} from "../../../src/evaluate/checkeval.js";
import { measureProvenance } from "../../../src/evaluate/provenance.js";
import { measureDeliberation } from "../../../src/evaluate/deliberation.js";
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

function sumDimensions(scores: Record<string, number>): number {
  return Object.values(scores).reduce((a, b) => a + b, 0);
}

async function computeCheckEvalSummary(
  dir: string,
  checklist: Checklist,
): Promise<void> {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "summary.json");
  const results: ChecklistResult[] = files.map((f) =>
    JSON.parse(readFile(path.join(dir, f))),
  );

  if (results.length === 0) {
    console.log("  No results to summarize.");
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
  console.log(`  Majority: ${majorityYes}/${totalItems}`);
}

const multiroundPlan = readFile(path.join(BASE, "c3-teams", "merged-plan.md"));
const specificityChecklist: Checklist = JSON.parse(
  readFile(path.resolve(BASE, "../../checkeval/specificity/daytrader/checklist.json")),
);

// ── Debate analysis (corrected — reads both logs) ─────────────────────

function analyzeDebateLog(): void {
  console.log("\n=== Debate Log Analysis ===\n");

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

// ── Provenance + Deliberation ─────────────────────────────────────────

function runProvenanceAndDeliberation(): void {
  console.log("\n=== Provenance + Deliberation ===\n");

  const prov = measureProvenance(multiroundPlan);
  writeJson(path.join(RESULTS, "provenance.json"), prov);
  console.log(`  Provenance: ${prov.densityPer1000.toFixed(2)}/1k (${prov.totalMarkers} markers, ${prov.wordCount} words)`);

  const delib = measureDeliberation(multiroundPlan);
  writeJson(path.join(RESULTS, "deliberation.json"), delib);
  console.log(`  Deliberation: ${delib.densityPer1000.toFixed(2)}/1k (${delib.totalMarkers} markers, ${delib.wordCount} words)`);
}

// ── Summary ──────────────────────────────────────────────────────────

function generateSummary(): void {
  console.log("\n=== Generating Summary ===\n");

  const prov = JSON.parse(readFile(path.join(RESULTS, "provenance.json")));
  const delib = JSON.parse(readFile(path.join(RESULTS, "deliberation.json")));

  const debateAnalysisPath = path.join(RESULTS, "debate-analysis.json");
  const debateAnalysis = fs.existsSync(debateAnalysisPath)
    ? JSON.parse(readFile(debateAnalysisPath))
    : { sendMessageCount: "N/A", teamCreateCount: "N/A" };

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

  const vsSimpleFiles = allLikertFiles.filter((f) => f.includes("vs-simple"));
  const vsHarnessFiles = allLikertFiles.filter((f) => f.includes("vs-harness"));

  function formatLikertComparison(
    files: string[],
    labelB: string,
  ): string {
    if (files.length === 0) return "(no data)";

    const rows: string[] = [];
    for (const f of files) {
      const r = JSON.parse(readFile(f));
      const resp = r.response;
      const aTotal = sumDimensions(resp.planA);
      const bTotal = sumDimensions(resp.planB);
      const aLabel = r.planALabel;
      const bLabel = r.planBLabel;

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
    formatLikertComparison(vsSimpleFiles, "C3-simple-questions"),
    "",
    "### Multiround vs C3-full-harness (#328)",
    "",
    formatLikertComparison(vsHarnessFiles, "C3-full-harness"),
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
    `- TeamCreate calls: ${debateAnalysis.teamCreateCount}`,
    "",
    debateAnalysis.perLog
      ? [
          "### Per-Session",
          "",
          "| Log | SendMessage | TeamCreate |",
          "|-----|-------------|------------|",
          ...debateAnalysis.perLog.map((l: { log: string; sendMessage: number; teamCreate: number }) =>
            `| ${l.log} | ${l.sendMessage} | ${l.teamCreate} |`
          ),
        ].join("\n")
      : "",
    "",
    "## Artifacts",
    "",
    "| Artifact | Path |",
    "|----------|------|",
    "| Multiround merged plan | `c3-teams/merged-plan.md` |",
    "| Pre-refine backup | `c3-teams/merged-plan-pre-refine.md` |",
    "| Critique | `c3-teams/merged-plan-critique.md` |",
    "| Refinement changelog | `c3-teams/merged-plan-refinement.md` |",
    "| NDJSON log (first attempt) | `c3-teams/merged-plan.log` |",
    "| NDJSON log (retry/debate) | `c3-teams/merged-plan-retry.log` |",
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

  // Recompute debate analysis (corrected to read both logs)
  analyzeDebateLog();

  // Recompute provenance + deliberation
  runProvenanceAndDeliberation();

  // Retry failed CheckEval judges
  console.log("\n=== Specificity CheckEval (retry failed judges) ===\n");
  const specDir = path.join(RESULTS, "specificity", "daytrader-multiround");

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
        ? await evaluateWithO3(multiroundPlan, "daytrader-multiround", specificityChecklist)
        : await evaluatePlanWithChecklist(
            multiroundPlan,
            "daytrader-multiround",
            specificityChecklist,
            judge.model,
          );
      writeJson(path.join(specDir, `${judge.name}.json`), result);
      console.log(`    -> ${result.score}/${result.total} (${result.percentage.toFixed(1)}%)`);
    } catch (err) {
      console.error(`    ERROR: ${judge.name}: ${err}`);
    }
  }

  await computeCheckEvalSummary(specDir, specificityChecklist);

  // Regenerate summary
  generateSummary();

  console.log("\nDone!");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
