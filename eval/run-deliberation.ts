/**
 * Measure deliberation density on all plans.
 * Zero API calls — pure regex.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { measureDeliberation } from "../src/evaluate/deliberation.js";
import { measureProvenance } from "../src/evaluate/provenance.js";

const PLANS = [
  { id: "star-v3-c0", experiment: "STAR v3", condition: "C0", path: "eval/experiments/star-pipeline-opus-v3/c0/plan-baseline.md" },
  { id: "star-v3-c3-simple", experiment: "STAR v3", condition: "C3-simple", path: "eval/experiments/star-pipeline-opus-v3/c3/merged-plan.md" },
  { id: "star-v3-c3-teams", experiment: "STAR v3", condition: "C3-teams", path: "eval/experiments/star-pipeline-opus-v3/c3-teams/merged-plan.md" },
  { id: "deepfri-v5-c0", experiment: "DeepFRI v5", condition: "C0", path: "eval/experiments/deepfri-opus-v5/results/c0/plan-baseline.md" },
  { id: "deepfri-v5-c3-simple", experiment: "DeepFRI v5", condition: "C3-simple", path: "eval/experiments/deepfri-opus-v5/results/c3/merged-plan.md" },
  { id: "deepfri-v5-c3-teams", experiment: "DeepFRI v5", condition: "C3-teams", path: "eval/experiments/deepfri-opus-v5/results/c3-teams/merged-plan.md" },
  { id: "daytrader-v2-c0", experiment: "DayTrader v2", condition: "C0", path: "eval/experiments/daytrader-opus-v2/c0/plan-baseline.md" },
  { id: "daytrader-v2-c3-simple", experiment: "DayTrader v2", condition: "C3-simple", path: "eval/experiments/daytrader-opus-v2/c3/merged-plan.md" },
  { id: "daytrader-v2-c3-teams", experiment: "DayTrader v2", condition: "C3-teams", path: "eval/experiments/daytrader-opus-v2/c3-teams/merged-plan.md" },
  { id: "deepfri-v6-c0", experiment: "DeepFRI v6", condition: "C0", path: "eval/experiments/deepfri-opus-v6/c0/plan-baseline.md" },
  { id: "deepfri-v6-c3-simple", experiment: "DeepFRI v6", condition: "C3-simple", path: "eval/experiments/deepfri-opus-v6/c3/merged-plan.md" },
  { id: "deepfri-v6-c3-teams", experiment: "DeepFRI v6", condition: "C3-teams", path: "eval/experiments/deepfri-opus-v6/c3-teams/merged-plan.md" },
  { id: "daytrader-v3-c0", experiment: "DayTrader v3", condition: "C0", path: "eval/experiments/daytrader-opus-v3/c0/plan-baseline.md" },
  { id: "daytrader-v3-c3-simple", experiment: "DayTrader v3", condition: "C3-simple", path: "eval/experiments/daytrader-opus-v3/c3/merged-plan.md" },
] as const;

interface Result {
  readonly id: string;
  readonly experiment: string;
  readonly condition: string;
  readonly wordCount: number;
  readonly deliberation: { totalMarkers: number; densityPer1000: number; byPattern: Record<string, number> };
  readonly provenance: { totalMarkers: number; densityPer1000: number };
}

const results: Result[] = [];

for (const plan of PLANS) {
  const text = readFileSync(plan.path, "utf-8");
  const delib = measureDeliberation(text);
  const prov = measureProvenance(text);
  results.push({
    id: plan.id,
    experiment: plan.experiment,
    condition: plan.condition,
    wordCount: delib.wordCount,
    deliberation: { totalMarkers: delib.totalMarkers, densityPer1000: delib.densityPer1000, byPattern: delib.byPattern },
    provenance: { totalMarkers: prov.totalMarkers, densityPer1000: prov.densityPer1000 },
  });
  console.log(
    `${plan.id.padEnd(28)} delib=${delib.densityPer1000.toFixed(1)}/1k  prov=${prov.densityPer1000.toFixed(1)}/1k  ratio=${prov.densityPer1000 > 0 ? (delib.densityPer1000 / prov.densityPer1000).toFixed(2) : "—"}`,
  );
}

writeFileSync("eval/deliberation-all-plans.json", JSON.stringify(results, null, 2) + "\n");

// Generate markdown
const lines: string[] = [];
lines.push("# Deliberation Density Across All Plans\n");
lines.push("Counts comparison, trade-off, and alternative-consideration language per 1000 words.\n");

lines.push("## Per-Plan Results\n");
lines.push("| Experiment | Condition | Words | Delib markers | Delib/1k | Prov/1k |");
lines.push("|-----------|-----------|-------|-------------|----------|---------|");
for (const r of results) {
  lines.push(`| ${r.experiment} | ${r.condition} | ${r.wordCount} | ${r.deliberation.totalMarkers} | ${r.deliberation.densityPer1000.toFixed(1)} | ${r.provenance.densityPer1000.toFixed(1)} |`);
}

// Cross-condition averages
lines.push("\n## Cross-Condition Averages\n");
const condGroups: Record<string, Result[]> = {};
for (const r of results) {
  condGroups[r.condition] = [...(condGroups[r.condition] ?? []), r];
}

const c0Avg = condGroups["C0"]
  ? condGroups["C0"].reduce((a, b) => a + b.deliberation.densityPer1000, 0) / condGroups["C0"].length
  : 0;

lines.push("| Condition | Plans | Avg delib/1k | vs C0 |");
lines.push("|-----------|-------|-------------|-------|");
for (const [cond, plans] of Object.entries(condGroups).sort()) {
  const avg = plans.reduce((a, b) => a + b.deliberation.densityPer1000, 0) / plans.length;
  const delta = cond === "C0" ? "baseline" : `+${(avg - c0Avg).toFixed(1)}`;
  lines.push(`| ${cond} | ${plans.length} | ${avg.toFixed(1)} | ${delta} |`);
}

// Teams vs simple per task
lines.push("\n## Teams vs Simple Ratio\n");
lines.push("| Task | Simple | Teams | Ratio |");
lines.push("|------|--------|-------|-------|");
const experiments = [...new Set(results.map((r) => r.experiment))];
for (const exp of experiments) {
  const simple = results.find((r) => r.experiment === exp && r.condition === "C3-simple");
  const teams = results.find((r) => r.experiment === exp && r.condition === "C3-teams");
  if (simple && teams) {
    const ratio = simple.deliberation.densityPer1000 > 0
      ? (teams.deliberation.densityPer1000 / simple.deliberation.densityPer1000).toFixed(2)
      : "—";
    lines.push(`| ${exp} | ${simple.deliberation.densityPer1000.toFixed(1)} | ${teams.deliberation.densityPer1000.toFixed(1)} | ${ratio}× |`);
  }
}

// Comparison with provenance
lines.push("\n## Comparison with Provenance Density\n");
lines.push("| Metric | C0 avg | Simple avg | Teams avg | Teams/Simple |");
lines.push("|--------|--------|-----------|----------|-------------|");
const provC0 = condGroups["C0"]?.reduce((a, b) => a + b.provenance.densityPer1000, 0) ?? 0;
const provSimple = condGroups["C3-simple"]?.reduce((a, b) => a + b.provenance.densityPer1000, 0) ?? 0;
const provTeams = condGroups["C3-teams"]?.reduce((a, b) => a + b.provenance.densityPer1000, 0) ?? 0;
const nC0 = condGroups["C0"]?.length ?? 1;
const nSimple = condGroups["C3-simple"]?.length ?? 1;
const nTeams = condGroups["C3-teams"]?.length ?? 1;
lines.push(`| Provenance | ${(provC0/nC0).toFixed(1)} | ${(provSimple/nSimple).toFixed(1)} | ${(provTeams/nTeams).toFixed(1)} | ${((provTeams/nTeams)/(provSimple/nSimple)).toFixed(2)}× |`);

const delibC0 = condGroups["C0"]?.reduce((a, b) => a + b.deliberation.densityPer1000, 0) ?? 0;
const delibSimple = condGroups["C3-simple"]?.reduce((a, b) => a + b.deliberation.densityPer1000, 0) ?? 0;
const delibTeams = condGroups["C3-teams"]?.reduce((a, b) => a + b.deliberation.densityPer1000, 0) ?? 0;
lines.push(`| Deliberation | ${(delibC0/nC0).toFixed(1)} | ${(delibSimple/nSimple).toFixed(1)} | ${(delibTeams/nTeams).toFixed(1)} | ${((delibTeams/nTeams)/(delibSimple/nSimple)).toFixed(2)}× |`);

// Top patterns
lines.push("\n## Top Deliberation Patterns\n");
const patternTotals: Record<string, Record<string, number[]>> = {};
for (const r of results) {
  for (const [pat, count] of Object.entries(r.deliberation.byPattern)) {
    const condMap = patternTotals[pat] ?? {};
    condMap[r.condition] = [...(condMap[r.condition] ?? []), count];
    patternTotals[pat] = condMap;
  }
}

lines.push("| Pattern | C0 avg | Simple avg | Teams avg |");
lines.push("|---------|--------|-----------|----------|");
const sorted = Object.entries(patternTotals)
  .map(([pat, condMap]) => {
    const allVals = Object.values(condMap).flat();
    return { pat, condMap, avg: allVals.reduce((a, b) => a + b, 0) / allVals.length };
  })
  .sort((a, b) => b.avg - a.avg)
  .slice(0, 12);

for (const { pat, condMap } of sorted) {
  const avg = (vals?: number[]): string => vals && vals.length > 0 ? (vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(1) : "—";
  lines.push(`| ${pat} | ${avg(condMap["C0"])} | ${avg(condMap["C3-simple"])} | ${avg(condMap["C3-teams"])} |`);
}

writeFileSync("eval/deliberation-all-plans.md", lines.join("\n") + "\n");
console.log("\nWrote eval/deliberation-all-plans.json");
console.log("Wrote eval/deliberation-all-plans.md");
