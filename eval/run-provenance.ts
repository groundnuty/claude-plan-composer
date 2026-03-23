/**
 * Measure provenance density on all current plans.
 * Zero API calls — pure regex grep.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { measureProvenance } from "../src/evaluate/provenance.js";

const PLANS = [
  // STAR v3
  { id: "star-v3-c0", experiment: "STAR v3", condition: "C0", path: "eval/experiments/star-pipeline-opus-v3/c0/plan-baseline.md" },
  { id: "star-v3-c3-simple", experiment: "STAR v3", condition: "C3-simple", path: "eval/experiments/star-pipeline-opus-v3/c3/merged-plan.md" },
  { id: "star-v3-c3-teams", experiment: "STAR v3", condition: "C3-teams", path: "eval/experiments/star-pipeline-opus-v3/c3-teams/merged-plan.md" },
  // DeepFRI v5
  { id: "deepfri-v5-c0", experiment: "DeepFRI v5", condition: "C0", path: "eval/experiments/deepfri-opus-v5/results/c0/plan-baseline.md" },
  { id: "deepfri-v5-c3-simple", experiment: "DeepFRI v5", condition: "C3-simple", path: "eval/experiments/deepfri-opus-v5/results/c3/merged-plan.md" },
  { id: "deepfri-v5-c3-teams", experiment: "DeepFRI v5", condition: "C3-teams", path: "eval/experiments/deepfri-opus-v5/results/c3-teams/merged-plan.md" },
  // DayTrader v2
  { id: "daytrader-v2-c0", experiment: "DayTrader v2", condition: "C0", path: "eval/experiments/daytrader-opus-v2/c0/plan-baseline.md" },
  { id: "daytrader-v2-c3-simple", experiment: "DayTrader v2", condition: "C3-simple", path: "eval/experiments/daytrader-opus-v2/c3/merged-plan.md" },
  { id: "daytrader-v2-c3-teams", experiment: "DayTrader v2", condition: "C3-teams", path: "eval/experiments/daytrader-opus-v2/c3-teams/merged-plan.md" },
  // DeepFRI v6 (with knowledge)
  { id: "deepfri-v6-c0", experiment: "DeepFRI v6", condition: "C0", path: "eval/experiments/deepfri-opus-v6/c0/plan-baseline.md" },
  { id: "deepfri-v6-c3-simple", experiment: "DeepFRI v6", condition: "C3-simple", path: "eval/experiments/deepfri-opus-v6/c3/merged-plan.md" },
  { id: "deepfri-v6-c3-teams", experiment: "DeepFRI v6", condition: "C3-teams", path: "eval/experiments/deepfri-opus-v6/c3-teams/merged-plan.md" },
  // DayTrader v3 (with knowledge)
  { id: "daytrader-v3-c0", experiment: "DayTrader v3", condition: "C0", path: "eval/experiments/daytrader-opus-v3/c0/plan-baseline.md" },
  { id: "daytrader-v3-c3-simple", experiment: "DayTrader v3", condition: "C3-simple", path: "eval/experiments/daytrader-opus-v3/c3/merged-plan.md" },
] as const;

interface PlanResult {
  readonly id: string;
  readonly experiment: string;
  readonly condition: string;
  readonly path: string;
  readonly wordCount: number;
  readonly totalMarkers: number;
  readonly densityPer1000: number;
  readonly byPattern: Record<string, number>;
}

const results: PlanResult[] = [];

for (const plan of PLANS) {
  const text = readFileSync(plan.path, "utf-8");
  const prov = measureProvenance(text);
  results.push({
    ...plan,
    wordCount: prov.wordCount,
    totalMarkers: prov.totalMarkers,
    densityPer1000: prov.densityPer1000,
    byPattern: prov.byPattern,
  });
  console.log(
    `${plan.id.padEnd(28)} ${String(prov.wordCount).padStart(6)} words  ${String(prov.totalMarkers).padStart(4)} markers  ${prov.densityPer1000.toFixed(1)}/1k`,
  );
}

// Save JSON
writeFileSync("eval/provenance-all-plans.json", JSON.stringify(results, null, 2) + "\n");

// Generate markdown
const lines: string[] = [];
lines.push("# Provenance Density Across All Plans\n");
lines.push("Zero-LLM metric: counts decision-justification markers (because, since, trade-off, rationale, etc.) per 1000 words.\n");

// Per-plan table
lines.push("## Per-Plan Results\n");
lines.push("| Experiment | Condition | Words | Markers | Density/1k |");
lines.push("|-----------|-----------|-------|---------|------------|");
for (const r of results) {
  lines.push(`| ${r.experiment} | ${r.condition} | ${r.wordCount} | ${r.totalMarkers} | ${r.densityPer1000.toFixed(1)} |`);
}

// Cross-condition averages
lines.push("\n## Cross-Condition Averages\n");
const conditionGroups: Record<string, number[]> = {};
for (const r of results) {
  const key = r.condition;
  const arr = conditionGroups[key] ?? [];
  conditionGroups[key] = [...arr, r.densityPer1000];
}

lines.push("| Condition | Plans | Avg density/1k | vs C0 |");
lines.push("|-----------|-------|---------------|-------|");
const c0Avg = (conditionGroups["C0"] ?? []).reduce((a, b) => a + b, 0) / (conditionGroups["C0"]?.length ?? 1);
for (const [cond, vals] of Object.entries(conditionGroups).sort()) {
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  const delta = cond === "C0" ? "baseline" : `+${(avg - c0Avg).toFixed(1)}`;
  lines.push(`| ${cond} | ${vals.length} | ${avg.toFixed(1)} | ${delta} |`);
}

// Teams vs simple per task (only tasks with both)
lines.push("\n## Teams vs Simple Ratio\n");
lines.push("| Task | Simple density | Teams density | Ratio |");
lines.push("|------|--------------|--------------|-------|");

const experiments = [...new Set(results.map((r) => r.experiment))];
for (const exp of experiments) {
  const simple = results.find((r) => r.experiment === exp && r.condition === "C3-simple");
  const teams = results.find((r) => r.experiment === exp && r.condition === "C3-teams");
  if (simple && teams) {
    const ratio = teams.densityPer1000 / simple.densityPer1000;
    lines.push(`| ${exp} | ${simple.densityPer1000.toFixed(1)} | ${teams.densityPer1000.toFixed(1)} | ${ratio.toFixed(2)}× |`);
  }
}

// Top patterns
lines.push("\n## Top Patterns (averaged across all plans)\n");
const patternTotals: Record<string, Record<string, number[]>> = {};
for (const r of results) {
  for (const [pat, count] of Object.entries(r.byPattern)) {
    const condMap = patternTotals[pat] ?? {};
    const arr = condMap[r.condition] ?? [];
    condMap[r.condition] = [...arr, count];
    patternTotals[pat] = condMap;
  }
}

lines.push("| Pattern | C0 avg | C3-simple avg | C3-teams avg |");
lines.push("|---------|--------|-------------|-------------|");
const sortedPatterns = Object.entries(patternTotals)
  .map(([pat, condMap]) => {
    const avgAll = Object.values(condMap).flat().reduce((a, b) => a + b, 0) / Object.values(condMap).flat().length;
    return { pat, condMap, avgAll };
  })
  .sort((a, b) => b.avgAll - a.avgAll)
  .slice(0, 10);

for (const { pat, condMap } of sortedPatterns) {
  const avg = (vals: number[] | undefined): string => {
    if (!vals || vals.length === 0) return "—";
    return (vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(1);
  };
  lines.push(`| ${pat} | ${avg(condMap["C0"])} | ${avg(condMap["C3-simple"])} | ${avg(condMap["C3-teams"])} |`);
}

writeFileSync("eval/provenance-all-plans.md", lines.join("\n") + "\n");
console.log("\nWrote eval/provenance-all-plans.json");
console.log("Wrote eval/provenance-all-plans.md");
