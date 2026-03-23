/**
 * DeepFRI v7 — Deliberation density measurement (zero API calls).
 *
 * Usage: npx tsx eval/experiments/deepfri-opus-v7/run-deliberation.ts
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { measureDeliberation } from "../../../src/evaluate/deliberation.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(__dirname, "results", "deliberation");
mkdirSync(RESULTS_DIR, { recursive: true });

const PLANS = [
  {
    id: "deepfri-v7-c0",
    condition: "C0",
    path: join(__dirname, "c0", "plan-baseline.md"),
  },
  {
    id: "deepfri-v7-c3-simple",
    condition: "C3-simple",
    path: join(__dirname, "c3-simple", "merged-plan.md"),
  },
  {
    id: "deepfri-v7-c3-full-harness",
    condition: "C3-full-harness",
    path: join(__dirname, "c3-full-harness", "merged-plan.md"),
  },
] as const;

interface PlanResult {
  readonly id: string;
  readonly condition: string;
  readonly wordCount: number;
  readonly totalMarkers: number;
  readonly densityPer1000: number;
  readonly byPattern: Record<string, number>;
}

const results: PlanResult[] = [];

for (const plan of PLANS) {
  const text = readFileSync(plan.path, "utf-8");
  const delib = measureDeliberation(text);
  results.push({
    id: plan.id,
    condition: plan.condition,
    wordCount: delib.wordCount,
    totalMarkers: delib.totalMarkers,
    densityPer1000: delib.densityPer1000,
    byPattern: delib.byPattern,
  });
  console.log(
    `${plan.id.padEnd(35)} ${String(delib.wordCount).padStart(6)} words  ${String(delib.totalMarkers).padStart(4)} markers  ${delib.densityPer1000.toFixed(1)}/1k`,
  );
}

// Save JSON
writeFileSync(
  join(RESULTS_DIR, "deliberation.json"),
  JSON.stringify(results, null, 2) + "\n",
);

// Generate markdown
const lines: string[] = [];
lines.push("# Deliberation Density — DeepFRI v7\n");
lines.push(
  "Zero-LLM metric: counts deliberation markers (trade-off, risk, alternative, etc.) per 1000 words.\n",
);

lines.push("| Plan | Words | Markers | Density/1k |");
lines.push("|------|-------|---------|------------|");
for (const r of results) {
  lines.push(
    `| ${r.id} | ${r.wordCount} | ${r.totalMarkers} | ${r.densityPer1000.toFixed(1)} |`,
  );
}
lines.push("");

// Category breakdown
const allCategories = [
  ...new Set(results.flatMap((r) => Object.keys(r.byPattern))),
].sort();
if (allCategories.length > 0) {
  lines.push("## Category Breakdown\n");
  lines.push(
    `| Category | ${results.map((r) => r.id).join(" | ")} |`,
  );
  lines.push(
    `|----------|${results.map(() => "------").join("|")}|`,
  );
  for (const cat of allCategories) {
    const vals = results.map((r) => String(r.byPattern[cat] ?? 0));
    lines.push(`| ${cat} | ${vals.join(" | ")} |`);
  }
}
lines.push("");

writeFileSync(
  join(RESULTS_DIR, "deliberation.md"),
  lines.join("\n") + "\n",
);
console.log(`\nSaved to ${RESULTS_DIR}/`);
