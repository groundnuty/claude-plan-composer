/**
 * DeepFRI v7 — Provenance density measurement (zero API calls).
 *
 * Usage: npx tsx eval/experiments/deepfri-opus-v7/run-provenance.ts
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { measureProvenance } from "../../../src/evaluate/provenance.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(__dirname, "results", "provenance");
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
  const prov = measureProvenance(text);
  results.push({
    id: plan.id,
    condition: plan.condition,
    wordCount: prov.wordCount,
    totalMarkers: prov.totalMarkers,
    densityPer1000: prov.densityPer1000,
    byPattern: prov.byPattern,
  });
  console.log(
    `${plan.id.padEnd(35)} ${String(prov.wordCount).padStart(6)} words  ${String(prov.totalMarkers).padStart(4)} markers  ${prov.densityPer1000.toFixed(1)}/1k`,
  );
}

// Save JSON
writeFileSync(
  join(RESULTS_DIR, "provenance.json"),
  JSON.stringify(results, null, 2) + "\n",
);

// Generate markdown
const lines: string[] = [];
lines.push("# Provenance Density — DeepFRI v7\n");
lines.push(
  "Zero-LLM metric: counts decision-justification markers per 1000 words.\n",
);

lines.push("| Plan | Words | Markers | Density/1k |");
lines.push("|------|-------|---------|------------|");
for (const r of results) {
  lines.push(
    `| ${r.id} | ${r.wordCount} | ${r.totalMarkers} | ${r.densityPer1000.toFixed(1)} |`,
  );
}
lines.push("");

// Delta from C0
const c0 = results.find((r) => r.condition === "C0");
if (c0) {
  lines.push("## Deltas from C0\n");
  lines.push("| Plan | Density/1k | Delta |");
  lines.push("|------|-----------|-------|");
  for (const r of results) {
    const delta =
      r.condition === "C0"
        ? "baseline"
        : `+${(r.densityPer1000 - c0.densityPer1000).toFixed(1)}`;
    lines.push(`| ${r.id} | ${r.densityPer1000.toFixed(1)} | ${delta} |`);
  }
}
lines.push("");

writeFileSync(join(RESULTS_DIR, "provenance.md"), lines.join("\n") + "\n");
console.log(`\nSaved to ${RESULTS_DIR}/`);
