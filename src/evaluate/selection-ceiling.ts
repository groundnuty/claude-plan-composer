/**
 * Selection ceiling aggregation utility.
 *
 * Reads `merge-rationale.json` files from completed pipeline runs and computes
 * the "selection ceiling" -- the percentage of disagreements resolvable by
 * union/selection (complementary + arbitrary + uncontested) vs those requiring
 * synthesis (trade-off).
 *
 * All functions are pure except `loadRationaleFromDir` which performs file I/O.
 *
 * @module selection-ceiling
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { MergeRationale } from "../types/comparison-tables.js";
import { MergeRationaleSchema } from "../types/comparison-tables.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Distribution counts for a single pipeline run. */
export interface RunDistribution {
  readonly taskName: string;
  readonly complementary: number;
  readonly tradeOff: number;
  readonly arbitrary: number;
  readonly uncontested: number;
  readonly total: number;
  /** (complementary + arbitrary + uncontested) / total */
  readonly selectionCeiling: number;
  /** tradeOff / total */
  readonly synthesisRequirement: number;
}

/** Aggregate report across multiple runs. */
export interface AggregateReport {
  readonly runs: readonly RunDistribution[];
  readonly aggregate: RunDistribution;
}

// ---------------------------------------------------------------------------
// Pure functions
// ---------------------------------------------------------------------------

/**
 * Count disagreement classifications in a merge rationale and compute
 * selection ceiling / synthesis requirement ratios.
 */
export function computeRunDistribution(
  taskName: string,
  rationale: MergeRationale,
): RunDistribution {
  let complementary = 0;
  let tradeOff = 0;
  let arbitrary = 0;
  let uncontested = 0;

  for (const entry of rationale.resolutions) {
    switch (entry.classification) {
      case "complementary":
        complementary++;
        break;
      case "trade-off":
        tradeOff++;
        break;
      case "arbitrary":
        arbitrary++;
        break;
      case "uncontested":
        uncontested++;
        break;
    }
  }

  const total = complementary + tradeOff + arbitrary + uncontested;
  const selectionCeiling =
    total > 0 ? (complementary + arbitrary + uncontested) / total : 0;
  const synthesisRequirement = total > 0 ? tradeOff / total : 0;

  return {
    taskName,
    complementary,
    tradeOff,
    arbitrary,
    uncontested,
    total,
    selectionCeiling,
    synthesisRequirement,
  };
}

/**
 * Sum counts across multiple runs and recompute aggregate ratios.
 */
export function aggregateDistributions(
  runs: readonly RunDistribution[],
): RunDistribution {
  let complementary = 0;
  let tradeOff = 0;
  let arbitrary = 0;
  let uncontested = 0;

  for (const run of runs) {
    complementary += run.complementary;
    tradeOff += run.tradeOff;
    arbitrary += run.arbitrary;
    uncontested += run.uncontested;
  }

  const total = complementary + tradeOff + arbitrary + uncontested;
  const selectionCeiling =
    total > 0 ? (complementary + arbitrary + uncontested) / total : 0;
  const synthesisRequirement = total > 0 ? tradeOff / total : 0;

  return {
    taskName: "AGGREGATE",
    complementary,
    tradeOff,
    arbitrary,
    uncontested,
    total,
    selectionCeiling,
    synthesisRequirement,
  };
}

/**
 * Format a report as a Markdown table suitable for terminal or file output.
 */
export function formatDistributionTable(report: AggregateReport): string {
  const header = [
    "| Task | Comp | Trade-off | Arb | Uncon | Total | Ceiling | Synth |",
    "|------|-----:|----------:|----:|------:|------:|--------:|------:|",
  ];

  const formatRow = (r: RunDistribution): string =>
    `| ${r.taskName} | ${r.complementary} | ${r.tradeOff} | ${r.arbitrary} | ${r.uncontested} | ${r.total} | ${pct(r.selectionCeiling)} | ${pct(r.synthesisRequirement)} |`;

  const rows = report.runs.map(formatRow);
  const separator = "|------|-----:|----------:|----:|------:|------:|--------:|------:|";
  const aggregateRow = formatRow(report.aggregate);

  return [...header, ...rows, separator, aggregateRow].join("\n");
}

/** Format a ratio as a percentage string, e.g. 0.75 -> "75.0%" */
function pct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

/**
 * Read and validate `merge-rationale.json` from a run directory.
 * Returns `undefined` if the file is missing or fails Zod validation.
 */
export async function loadRationaleFromDir(
  runDir: string,
): Promise<MergeRationale | undefined> {
  const filePath = path.join(runDir, "merge-rationale.json");
  try {
    const raw = await fs.readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    const result = MergeRationaleSchema.safeParse(parsed);
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}
