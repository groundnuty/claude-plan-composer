/**
 * Provenance + Deliberation metrics for teams merged plan.
 * Zero LLM cost (pure regex).
 *
 * Usage: devbox run -- npx tsx eval/experiments/daytrader-opus-questions/run-teams-metrics.ts
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { measureProvenance } from "../../../src/evaluate/provenance.js";
import { measureDeliberation } from "../../../src/evaluate/deliberation.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

async function main(): Promise<void> {
  const planPath = join(__dirname, "c3-teams", "merged-plan.md");
  const planText = await readFile(planPath, "utf-8");

  const resultsDir = join(__dirname, "results");
  await mkdir(resultsDir, { recursive: true });

  const provenance = measureProvenance(planText);
  const deliberation = measureDeliberation(planText);

  console.log("=== Provenance ===");
  console.log(`  Total markers: ${provenance.totalMarkers}`);
  console.log(`  Word count: ${provenance.wordCount}`);
  console.log(`  Density per 1000 words: ${provenance.densityPer1000.toFixed(2)}`);
  console.log(`  By pattern:`, provenance.byPattern);

  console.log("\n=== Deliberation ===");
  console.log(`  Total markers: ${deliberation.totalMarkers}`);
  console.log(`  Word count: ${deliberation.wordCount}`);
  console.log(`  Density per 1000 words: ${deliberation.densityPer1000.toFixed(2)}`);
  console.log(`  By pattern:`, deliberation.byPattern);

  await writeFile(
    join(resultsDir, "provenance-teams.json"),
    JSON.stringify(provenance, null, 2) + "\n",
  );
  await writeFile(
    join(resultsDir, "deliberation-teams.json"),
    JSON.stringify(deliberation, null, 2) + "\n",
  );

  console.log("\nSaved provenance-teams.json and deliberation-teams.json");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
