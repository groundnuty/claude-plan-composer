/**
 * Structural metrics on all plans: word count, headings, lists, code, tables.
 * Zero API calls — pure text processing.
 */

import { readFileSync, writeFileSync } from "node:fs";

interface StructuralMetrics {
  readonly planId: string;
  readonly experiment: string;
  readonly condition: string;
  readonly path: string;
  readonly wordCount: number;
  readonly lineCount: number;
  readonly h1Count: number;
  readonly h2Count: number;
  readonly h3Count: number;
  readonly totalHeadings: number;
  readonly listItems: number;
  readonly codeBlocks: number;
  readonly tableRows: number;
  readonly avgWordsPerSection: number;
}

function measure(text: string): Omit<StructuralMetrics, "planId" | "experiment" | "condition" | "path"> {
  const lines = text.split("\n");
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  const lineCount = lines.length;
  const h1Count = lines.filter((l) => /^# /.test(l)).length;
  const h2Count = lines.filter((l) => /^## [^#]/.test(l)).length;
  const h3Count = lines.filter((l) => /^### /.test(l)).length;
  const totalHeadings = h1Count + h2Count + h3Count;
  const listItems = lines.filter((l) => /^\s*[-*] /.test(l) || /^\s*\d+\. /.test(l)).length;
  const codeBlocks = (text.match(/```/g) ?? []).length / 2;
  const tableRows = lines.filter((l) => /^\|/.test(l)).length;
  const avgWordsPerSection = totalHeadings > 0 ? Math.round(wordCount / totalHeadings) : wordCount;

  return { wordCount, lineCount, h1Count, h2Count, h3Count, totalHeadings, listItems, codeBlocks: Math.floor(codeBlocks), tableRows, avgWordsPerSection };
}

const PLANS = [
  { planId: "star-v3-c0", experiment: "STAR v3", condition: "C0", path: "eval/experiments/star-pipeline-opus-v3/c0/plan-baseline.md" },
  { planId: "star-v3-c3-simple", experiment: "STAR v3", condition: "C3-simple", path: "eval/experiments/star-pipeline-opus-v3/c3/merged-plan.md" },
  { planId: "star-v3-c3-teams", experiment: "STAR v3", condition: "C3-teams", path: "eval/experiments/star-pipeline-opus-v3/c3-teams/merged-plan.md" },
  { planId: "deepfri-v5-c0", experiment: "DeepFRI v5", condition: "C0", path: "eval/experiments/deepfri-opus-v5/results/c0/plan-baseline.md" },
  { planId: "deepfri-v5-c3-simple", experiment: "DeepFRI v5", condition: "C3-simple", path: "eval/experiments/deepfri-opus-v5/results/c3/merged-plan.md" },
  { planId: "deepfri-v5-c3-teams", experiment: "DeepFRI v5", condition: "C3-teams", path: "eval/experiments/deepfri-opus-v5/results/c3-teams/merged-plan.md" },
  { planId: "daytrader-v2-c0", experiment: "DayTrader v2", condition: "C0", path: "eval/experiments/daytrader-opus-v2/c0/plan-baseline.md" },
  { planId: "daytrader-v2-c3-simple", experiment: "DayTrader v2", condition: "C3-simple", path: "eval/experiments/daytrader-opus-v2/c3/merged-plan.md" },
  { planId: "daytrader-v2-c3-teams", experiment: "DayTrader v2", condition: "C3-teams", path: "eval/experiments/daytrader-opus-v2/c3-teams/merged-plan.md" },
  { planId: "deepfri-v6-c0", experiment: "DeepFRI v6", condition: "C0", path: "eval/experiments/deepfri-opus-v6/c0/plan-baseline.md" },
  { planId: "deepfri-v6-c3-simple", experiment: "DeepFRI v6", condition: "C3-simple", path: "eval/experiments/deepfri-opus-v6/c3/merged-plan.md" },
  { planId: "deepfri-v6-c3-teams", experiment: "DeepFRI v6", condition: "C3-teams", path: "eval/experiments/deepfri-opus-v6/c3-teams/merged-plan.md" },
  { planId: "daytrader-v3-c0", experiment: "DayTrader v3", condition: "C0", path: "eval/experiments/daytrader-opus-v3/c0/plan-baseline.md" },
  { planId: "daytrader-v3-c3-simple", experiment: "DayTrader v3", condition: "C3-simple", path: "eval/experiments/daytrader-opus-v3/c3/merged-plan.md" },
] as const;

const results: StructuralMetrics[] = [];

for (const plan of PLANS) {
  const text = readFileSync(plan.path, "utf-8");
  const metrics = measure(text);
  results.push({ ...plan, ...metrics });
  console.log(
    `${plan.planId.padEnd(28)} ${String(metrics.wordCount).padStart(6)} words  ${String(metrics.totalHeadings).padStart(3)} headings  ${String(metrics.listItems).padStart(4)} lists  ${String(metrics.codeBlocks).padStart(3)} code  ${String(metrics.tableRows).padStart(3)} tables`,
  );
}

writeFileSync("eval/structural-all-plans.json", JSON.stringify(results, null, 2) + "\n");

// Generate markdown
const lines: string[] = [];
lines.push("# Structural Metrics Across All Plans\n");
lines.push("Zero-LLM metric: word count, headings, list items, code blocks, tables.\n");

lines.push("## Per-Plan Results\n");
lines.push("| Experiment | Condition | Words | Headings | Lists | Code | Tables | Words/Section |");
lines.push("|-----------|-----------|-------|----------|-------|------|--------|--------------:|");
for (const r of results) {
  lines.push(`| ${r.experiment} | ${r.condition} | ${r.wordCount} | ${r.totalHeadings} | ${r.listItems} | ${r.codeBlocks} | ${r.tableRows} | ${r.avgWordsPerSection} |`);
}

// Cross-condition averages
lines.push("\n## Cross-Condition Averages\n");
const condGroups: Record<string, StructuralMetrics[]> = {};
for (const r of results) {
  condGroups[r.condition] = [...(condGroups[r.condition] ?? []), r];
}

const avg = (arr: readonly number[]): string => (arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(0);

lines.push("| Condition | Plans | Avg words | Avg headings | Avg lists | Avg code | Avg tables | Avg words/section |");
lines.push("|-----------|-------|----------|-------------|----------|---------|----------|-----------------:|");
for (const [cond, plans] of Object.entries(condGroups).sort()) {
  lines.push(`| ${cond} | ${plans.length} | ${avg(plans.map((p) => p.wordCount))} | ${avg(plans.map((p) => p.totalHeadings))} | ${avg(plans.map((p) => p.listItems))} | ${avg(plans.map((p) => p.codeBlocks))} | ${avg(plans.map((p) => p.tableRows))} | ${avg(plans.map((p) => p.avgWordsPerSection))} |`);
}

// C3/C0 ratios
lines.push("\n## C3/C0 Ratios (averaged across tasks)\n");
const c0Plans = results.filter((r) => r.condition === "C0");
const c3sPlans = results.filter((r) => r.condition === "C3-simple");
const c3tPlans = results.filter((r) => r.condition === "C3-teams");

const avgVal = (plans: readonly StructuralMetrics[], key: keyof StructuralMetrics): number => {
  const vals = plans.map((p) => p[key] as number);
  return vals.reduce((a, b) => a + b, 0) / vals.length;
};

const ratio = (num: number, den: number): string => den > 0 ? `${(num / den).toFixed(2)}×` : "—";

const metrics: readonly (keyof StructuralMetrics)[] = ["wordCount", "totalHeadings", "listItems", "codeBlocks", "tableRows"];
const metricNames: Record<string, string> = {
  wordCount: "Word count",
  totalHeadings: "Headings",
  listItems: "List items",
  codeBlocks: "Code blocks",
  tableRows: "Table rows",
};

lines.push("| Metric | C3-simple/C0 | C3-teams/C0 |");
lines.push("|--------|-------------|-------------|");
for (const m of metrics) {
  const c0Avg = avgVal(c0Plans, m);
  const c3sAvg = avgVal(c3sPlans, m);
  const c3tAvg = avgVal(c3tPlans, m);
  lines.push(`| ${metricNames[m] ?? m} | ${ratio(c3sAvg, c0Avg)} | ${ratio(c3tAvg, c0Avg)} |`);
}

// Knowledge effect
lines.push("\n## Does Knowledge Affect Structure?\n");
lines.push("| Task | Condition | No-knowledge words | With-knowledge words | Change |");
lines.push("|------|-----------|-------------------|---------------------|--------|");

const pairs = [
  { task: "DeepFRI", noKnow: "DeepFRI v5", withKnow: "DeepFRI v6" },
  { task: "DayTrader", noKnow: "DayTrader v2", withKnow: "DayTrader v3" },
];
for (const { task, noKnow, withKnow } of pairs) {
  for (const cond of ["C0", "C3-simple"]) {
    const nk = results.find((r) => r.experiment === noKnow && r.condition === cond);
    const wk = results.find((r) => r.experiment === withKnow && r.condition === cond);
    if (nk && wk) {
      const change = ((wk.wordCount - nk.wordCount) / nk.wordCount * 100).toFixed(0);
      lines.push(`| ${task} | ${cond} | ${nk.wordCount} | ${wk.wordCount} | ${Number(change) >= 0 ? "+" : ""}${change}% |`);
    }
  }
}

writeFileSync("eval/structural-all-plans.md", lines.join("\n") + "\n");
console.log("\nWrote eval/structural-all-plans.json");
console.log("Wrote eval/structural-all-plans.md");
