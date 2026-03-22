/**
 * Recompute CheckEval majority votes using Sonnet 4.6 instead of old Sonnet.
 * Reads: sonnet-4-6.json, opus.json, gemini.json, gpt4o.json, o3.json
 * Zero API calls — purely local recomputation.
 */

import { readFile, writeFile, access } from "node:fs/promises";
import { join } from "node:path";

interface ChecklistAnswer {
  readonly id: number;
  readonly answer: "YES" | "NO";
  readonly justification: string;
}

interface ChecklistResult {
  readonly plan: string;
  readonly judge: string;
  readonly items: readonly ChecklistAnswer[];
  readonly score: number;
  readonly total: number;
  readonly percentage: number;
}

async function fileExists(p: string): Promise<boolean> {
  try { await access(p); return true; } catch { return false; }
}

async function loadResult(path: string): Promise<ChecklistResult | null> {
  if (!(await fileExists(path))) return null;
  return JSON.parse(await readFile(path, "utf-8")) as ChecklistResult;
}

interface MajorityResult {
  readonly planId: string;
  readonly yesCount: number;
  readonly total: number;
  readonly percentage: number;
  readonly perJudge: Record<string, number>;
}

function computeMajority(
  planId: string,
  results: readonly ChecklistResult[],
  total: number,
): MajorityResult {
  const perJudge: Record<string, number> = {};
  for (const r of results) {
    perJudge[r.judge] = r.score;
  }

  let yesCount = 0;
  for (let id = 1; id <= total; id++) {
    let yesVotes = 0;
    for (const r of results) {
      const item = r.items.find((i) => i.id === id);
      if (item?.answer === "YES") yesVotes++;
    }
    if (yesVotes >= 3) yesCount++;
  }

  return {
    planId,
    yesCount,
    total,
    percentage: Number(((yesCount / total) * 100).toFixed(1)),
    perJudge,
  };
}

const JUDGES = ["sonnet-4-6", "opus", "gemini", "gpt4o", "o3"] as const;

async function loadPlanResults(
  dirs: readonly string[],
  planId: string,
): Promise<readonly ChecklistResult[]> {
  const results: ChecklistResult[] = [];
  for (const j of JUDGES) {
    for (const dir of dirs) {
      const path = join(dir, planId, `${j}.json`);
      const r = await loadResult(path);
      if (r) {
        results.push(r);
        break; // found in this dir, skip other dirs for this judge
      }
    }
  }
  return results;
}

// ── Generic CheckEval ────────────────────────────────────────────────────

// Generic CheckEval results are split across two locations:
// - STAR + DeepFRI: eval/checkeval/results/
// - DayTrader: eval/experiments/daytrader-opus-v2/results/checkeval/
// Sonnet 4.6 results may be in eval/checkeval/results/ for all
const GENERIC_DIRS = [
  "eval/checkeval/results",
  "eval/experiments/daytrader-opus-v2/results/checkeval",
  "eval/experiments/deepfri-opus-v6/results/checkeval",
] as const;
const GENERIC_PLANS = [
  "star-c0", "star-c3-simple", "star-c3-teams",
  "deepfri-c0", "deepfri-c3-simple", "deepfri-c3-teams",
  "daytrader-c0", "daytrader-c3-simple", "daytrader-c3-teams",
] as const;

// Old majority votes (from existing summary)
const OLD_MAJORITY: Record<string, number> = {
  "star-c0": 19, "star-c3-simple": 25, "star-c3-teams": 26,
  "deepfri-c0": 14, "deepfri-c3-simple": 20, "deepfri-c3-teams": 19,
  "daytrader-c0": 12, "daytrader-c3-simple": 16, "daytrader-c3-teams": 18,
};

// ── Task-specific CheckEval ──────────────────────────────────────────────

interface TaskSpecConfig {
  readonly name: string;
  readonly dir: string;
  readonly plans: readonly string[];
  readonly total: number;
  readonly oldMajority: Record<string, number>;
}

const TASK_SPECIFIC: readonly TaskSpecConfig[] = [
  {
    name: "STAR",
    dir: "eval/checkeval/task-specific/star/results",
    plans: ["star-c0", "star-c3-simple", "star-c3-teams"],
    total: 57,
    oldMajority: { "star-c0": 50, "star-c3-simple": 57, "star-c3-teams": 57 },
  },
  {
    name: "DeepFRI",
    dir: "eval/checkeval/task-specific/deepfri/results",
    plans: ["deepfri-c0", "deepfri-c3-simple", "deepfri-c3-teams"],
    total: 50,
    oldMajority: { "deepfri-c0": 41, "deepfri-c3-simple": 44, "deepfri-c3-teams": 47 },
  },
  {
    name: "DayTrader",
    dir: "eval/checkeval/task-specific/daytrader/results",
    plans: ["daytrader-c0", "daytrader-c3-simple", "daytrader-c3-teams"],
    total: 58,
    oldMajority: { "daytrader-c0": 47, "daytrader-c3-simple": 52, "daytrader-c3-teams": 54 },
  },
];

async function main(): Promise<void> {
  const lines: string[] = [];
  lines.push("# CheckEval Majority Votes — Sonnet 4.6 Upgrade Impact\n");
  lines.push("Judges: sonnet-4-6, opus, gemini, gpt4o, o3\n");

  // ── Generic CheckEval ──────────────────────────────────────────────
  lines.push("## 1. Generic CheckEval (30 items)\n");
  lines.push("### Per-Plan Comparison\n");
  lines.push("| Plan | Old Majority (Sonnet 4) | New Majority (Sonnet 4.6) | Change |");
  lines.push("|------|------------------------|--------------------------|--------|");

  const genericResults: Record<string, MajorityResult> = {};

  for (const planId of GENERIC_PLANS) {
    const results = await loadPlanResults(GENERIC_DIRS, planId);
    if (results.length === 0) {
      console.warn(`No results for ${planId}`);
      continue;
    }
    const majority = computeMajority(planId, results, 30);
    genericResults[planId] = majority;

    const old = OLD_MAJORITY[planId] ?? 0;
    const oldPct = ((old / 30) * 100).toFixed(1);
    const diff = majority.yesCount - old;
    const diffStr = diff > 0 ? `+${diff}` : `${diff}`;
    lines.push(
      `| ${planId} | ${old}/30 (${oldPct}%) | ${majority.yesCount}/30 (${majority.percentage}%) | ${diffStr} |`,
    );
  }

  // Raw per-judge — match by judge field substring
  lines.push("\n### Raw Per-Judge Scores\n");
  lines.push("| Plan | Sonnet 4.6 | Opus | Gemini | GPT-4o | o3 |");
  lines.push("|------|-----------|------|--------|--------|-----|");
  for (const planId of GENERIC_PLANS) {
    const results = await loadPlanResults(GENERIC_DIRS, planId);
    const findScore = (keyword: string): string => {
      const r = results.find((r) => r.judge.includes(keyword));
      return r ? String(r.score) : "—";
    };
    lines.push(`| ${planId} | ${findScore("sonnet-4-6")} | ${findScore("opus")} | ${findScore("gemini")} | ${findScore("gpt-4o")} | ${findScore("o3")} |`);
  }

  // Cross-task
  lines.push("\n### Cross-Task Headline\n");
  lines.push("| Task | Old C3>C0 gap | New C3>C0 gap | Change |");
  lines.push("|------|-------------|-------------|--------|");

  const tasks = [
    { name: "STAR", c0: "star-c0", c3s: "star-c3-simple", c3t: "star-c3-teams" },
    { name: "DeepFRI", c0: "deepfri-c0", c3s: "deepfri-c3-simple", c3t: "deepfri-c3-teams" },
    { name: "DayTrader", c0: "daytrader-c0", c3s: "daytrader-c3-simple", c3t: "daytrader-c3-teams" },
  ];

  let oldGapSum = 0;
  let newGapSum = 0;
  for (const t of tasks) {
    const oldC0 = OLD_MAJORITY[t.c0] ?? 0;
    const oldC3 = OLD_MAJORITY[t.c3s] ?? 0;
    const oldGap = ((oldC3 - oldC0) / 30 * 100).toFixed(1);

    const newC0 = genericResults[t.c0]?.yesCount ?? 0;
    const newC3 = genericResults[t.c3s]?.yesCount ?? 0;
    const newGap = ((newC3 - newC0) / 30 * 100).toFixed(1);

    const change = (Number(newGap) - Number(oldGap)).toFixed(1);
    lines.push(`| ${t.name} | +${oldGap}pp | +${newGap}pp | ${Number(change) >= 0 ? "+" : ""}${change}pp |`);
    oldGapSum += Number(oldGap);
    newGapSum += Number(newGap);
  }
  const avgOld = (oldGapSum / 3).toFixed(1);
  const avgNew = (newGapSum / 3).toFixed(1);
  lines.push(`| **Average** | **+${avgOld}pp** | **+${avgNew}pp** | **${(Number(avgNew) - Number(avgOld)).toFixed(1)}pp** |`);

  // ── Task-specific CheckEval ────────────────────────────────────────
  lines.push("\n## 2. Task-Specific CheckEval\n");

  for (const task of TASK_SPECIFIC) {
    lines.push(`### ${task.name} (${task.total} items)\n`);
    lines.push("| Plan | Old Majority | New Majority | Change |");
    lines.push("|------|-------------|-------------|--------|");

    for (const planId of task.plans) {
      const results = await loadPlanResults([task.dir], planId);
      const majority = computeMajority(planId, results, task.total);

      const old = task.oldMajority[planId] ?? 0;
      const oldPct = ((old / task.total) * 100).toFixed(1);
      const diff = majority.yesCount - old;
      const diffStr = diff > 0 ? `+${diff}` : `${diff}`;
      lines.push(
        `| ${planId} | ${old}/${task.total} (${oldPct}%) | ${majority.yesCount}/${task.total} (${majority.percentage}%) | ${diffStr} |`,
      );
    }
    lines.push("");
  }

  // ── Inter-judge agreement ──────────────────────────────────────────
  lines.push("## 3. Inter-Judge Agreement (Generic, with Sonnet 4.6)\n");

  let unanimous = 0;
  let fourOf5 = 0;
  let threeOf5 = 0;
  let total = 0;

  for (const planId of GENERIC_PLANS) {
    const results = await loadPlanResults(GENERIC_DIRS, planId);
    for (let id = 1; id <= 30; id++) {
      const answers = results
        .map((r) => r.items.find((i) => i.id === id)?.answer)
        .filter((a): a is "YES" | "NO" => a !== undefined);
      if (answers.length === 0) continue;
      total++;
      const yesCount = answers.filter((a) => a === "YES").length;
      const noCount = answers.length - yesCount;
      if (yesCount === answers.length || noCount === answers.length) {
        unanimous++;
      } else if (yesCount >= 4 || noCount >= 4) {
        fourOf5++;
      } else {
        threeOf5++;
      }
    }
  }

  lines.push("| Agreement | Count | % |");
  lines.push("|-----------|-------|---|");
  lines.push(`| 5/5 (unanimous) | ${unanimous} | ${((unanimous / total) * 100).toFixed(1)}% |`);
  lines.push(`| 4/5 | ${fourOf5} | ${((fourOf5 / total) * 100).toFixed(1)}% |`);
  lines.push(`| 3/5 | ${threeOf5} | ${((threeOf5 / total) * 100).toFixed(1)}% |`);
  lines.push(`| **Total** | **${total}** | |`);
  lines.push("");

  const md = lines.join("\n") + "\n";
  await writeFile("eval/checkeval/results/sonnet-upgrade-impact.md", md);
  console.log("Wrote eval/checkeval/results/sonnet-upgrade-impact.md");

  // Also write summary-sonnet46.md for generic
  await writeFile("eval/checkeval/results/summary-sonnet46.md", md);
  console.log("Wrote eval/checkeval/results/summary-sonnet46.md");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
