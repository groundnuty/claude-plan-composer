/**
 * Measure diversity of lens plans across all experiments.
 * Zero API calls — pure Jaccard + entropy computation.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { measureDiversity } from "../src/evaluate/diversity.js";
import { computePairwiseJaccard } from "../src/evaluate/jaccard.js";
import type { Plan } from "../src/types/plan.js";

interface ExperimentConfig {
  readonly name: string;
  readonly lensDir: string;
  readonly lenses: readonly string[];
}

const EXPERIMENTS: readonly ExperimentConfig[] = [
  {
    name: "STAR v3",
    lensDir: "eval/experiments/star-pipeline-opus-v3/c3",
    lenses: ["security", "maintainability", "performance", "critical-review"],
  },
  {
    name: "DeepFRI v5",
    lensDir: "eval/experiments/deepfri-opus-v5/results/c3",
    lenses: ["security", "maintainability", "performance", "critical-review"],
  },
  {
    name: "DayTrader v2",
    lensDir: "eval/experiments/daytrader-opus-v2/c3",
    lenses: ["security", "maintainability", "performance", "critical-review"],
  },
  {
    name: "DeepFRI v6",
    lensDir: "eval/experiments/deepfri-opus-v6/c3",
    lenses: ["security", "maintainability", "performance", "critical-review"],
  },
  {
    name: "DayTrader v3",
    lensDir: "eval/experiments/daytrader-opus-v3/c3",
    lenses: ["security", "maintainability", "performance", "critical-review"],
  },
];

function makePlan(name: string, content: string): Plan {
  return {
    variant: { name, guidance: "" },
    content,
    metadata: {
      model: "opus",
      turns: 0,
      durationMs: 0,
      durationApiMs: 0,
      tokenUsage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costUsd: 0 },
      costUsd: 0,
      stopReason: null,
      sessionId: "",
    },
  };
}

interface ExperimentResult {
  readonly name: string;
  readonly compositeScore: number;
  readonly jaccardDistance: number;
  readonly normalizedEntropy: number;
  readonly pairDistances: readonly { pair: string; distance: number }[];
}

const results: ExperimentResult[] = [];

for (const exp of EXPERIMENTS) {
  const plans: Plan[] = [];
  for (const lens of exp.lenses) {
    const path = `${exp.lensDir}/plan-${lens}.md`;
    const content = readFileSync(path, "utf-8");
    plans.push(makePlan(lens, content));
  }

  const diversity = measureDiversity(plans, 0.5);
  const jaccard = computePairwiseJaccard(plans);

  const pairDistances: { pair: string; distance: number }[] = [];
  for (const p of jaccard.pairs) {
    pairDistances.push({
      pair: `${p.a} vs ${p.b}`,
      distance: Number((1 - p.similarity).toFixed(3)),
    });
  }

  results.push({
    name: exp.name,
    compositeScore: diversity.compositeScore,
    jaccardDistance: diversity.jaccardDistance,
    normalizedEntropy: diversity.normalizedEntropy,
    pairDistances,
  });

  console.log(
    `${exp.name.padEnd(16)} composite=${diversity.compositeScore.toFixed(2)}  jaccard=${diversity.jaccardDistance.toFixed(2)}  entropy=${diversity.normalizedEntropy.toFixed(2)}`,
  );
}

// Save JSON
writeFileSync("eval/diversity-all-experiments.json", JSON.stringify(results, null, 2) + "\n");

// Generate markdown
const lines: string[] = [];
lines.push("# Diversity Scores Across All Experiments\n");
lines.push("Zero-LLM metric: Jaccard distance (heading structure) + n-gram entropy (vocabulary).\n");

lines.push("## Summary\n");
lines.push("| Experiment | Composite | Jaccard | Entropy |");
lines.push("|-----------|-----------|---------|---------|");
for (const r of results) {
  lines.push(`| ${r.name} | ${r.compositeScore.toFixed(2)} | ${r.jaccardDistance.toFixed(2)} | ${r.normalizedEntropy.toFixed(2)} |`);
}

// Per-pair distances
lines.push("\n## Per-Pair Jaccard Distances\n");
const pairNames = results[0]?.pairDistances.map((p) => p.pair) ?? [];
lines.push(`| Pair | ${results.map((r) => r.name).join(" | ")} |`);
lines.push(`|------|${results.map(() => "------").join("|")}|`);
for (let i = 0; i < pairNames.length; i++) {
  const vals = results.map((r) => r.pairDistances[i]?.distance.toFixed(2) ?? "—");
  lines.push(`| ${pairNames[i]} | ${vals.join(" | ")} |`);
}

// Knowledge effect
lines.push("\n## Does Knowledge Affect Diversity?\n");
lines.push("| Task | Without knowledge | With knowledge | Change |");
lines.push("|------|------------------|---------------|--------|");

const deepfriV5 = results.find((r) => r.name === "DeepFRI v5");
const deepfriV6 = results.find((r) => r.name === "DeepFRI v6");
if (deepfriV5 && deepfriV6) {
  const delta = (deepfriV6.compositeScore - deepfriV5.compositeScore).toFixed(2);
  lines.push(`| DeepFRI | ${deepfriV5.compositeScore.toFixed(2)} (v5) | ${deepfriV6.compositeScore.toFixed(2)} (v6) | ${Number(delta) >= 0 ? "+" : ""}${delta} |`);
}

const dtV2 = results.find((r) => r.name === "DayTrader v2");
const dtV3 = results.find((r) => r.name === "DayTrader v3");
if (dtV2 && dtV3) {
  const delta = (dtV3.compositeScore - dtV2.compositeScore).toFixed(2);
  lines.push(`| DayTrader | ${dtV2.compositeScore.toFixed(2)} (v2) | ${dtV3.compositeScore.toFixed(2)} (v3) | ${Number(delta) >= 0 ? "+" : ""}${delta} |`);
}

writeFileSync("eval/diversity-all-experiments.md", lines.join("\n") + "\n");
console.log("\nWrote eval/diversity-all-experiments.json");
console.log("Wrote eval/diversity-all-experiments.md");
