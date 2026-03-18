/**
 * Disagreement distribution and strategy compliance logging (I15).
 *
 * Pure functions for computing and formatting merge distribution metrics.
 * Called after the two-stage merge judgment session completes.
 *
 * @module distribution-logging
 */

import type { ComparisonTables, MergeRationale } from "../types/comparison-tables.js";

/** Disagreement counts by classification type. */
export interface DisagreementDistribution {
  readonly complementary: number;
  readonly "trade-off": number;
  readonly arbitrary: number;
  readonly uncontested: number;
}

/** Strategy compliance result. */
export interface StrategyCompliance {
  readonly matching: number;
  readonly total: number;
}

/**
 * Expected strategy for each classification type (I15 compliance mapping).
 *
 * | classification | expected strategyApplied |
 * |---|---|
 * | complementary | union |
 * | trade-off | synthesis |
 * | arbitrary | selection |
 * | uncontested | adopt |
 */
const EXPECTED_STRATEGY: Record<string, string> = {
  complementary: "union",
  "trade-off": "synthesis",
  arbitrary: "selection",
  uncontested: "adopt",
};

/** Count disagreements by classification type across all dimensions. */
export function computeDisagreementDistribution(
  tables: ComparisonTables,
): DisagreementDistribution {
  const counts: Record<string, number> = {
    complementary: 0,
    "trade-off": 0,
    arbitrary: 0,
    uncontested: 0,
  };

  for (const dim of tables.dimensions) {
    for (const d of dim.disagreements) {
      const cls = d.classification;
      if (cls in counts) {
        counts[cls] = (counts[cls] ?? 0) + 1;
      }
    }
  }

  return counts as unknown as DisagreementDistribution;
}

/** Count how many resolutions used the expected strategy for their classification. */
export function computeStrategyCompliance(
  rationale: MergeRationale,
): StrategyCompliance {
  const total = rationale.resolutions.length;
  let matching = 0;

  for (const res of rationale.resolutions) {
    const expected = EXPECTED_STRATEGY[res.classification];
    if (res.strategyApplied !== undefined && res.strategyApplied === expected) {
      matching++;
    }
  }

  return { matching, total };
}

/** Total disagreement count from a distribution. */
export function totalDisagreements(dist: DisagreementDistribution): number {
  return dist.complementary + dist["trade-off"] + dist.arbitrary + dist.uncontested;
}

/** Format disagreement distribution as a log message. */
export function formatDistributionLog(dist: DisagreementDistribution): string {
  return (
    `[merge:judgment] Disagreement distribution: ` +
    `complementary=${dist.complementary}, ` +
    `trade-off=${dist["trade-off"]}, ` +
    `arbitrary=${dist.arbitrary}, ` +
    `uncontested=${dist.uncontested}`
  );
}

/** Format strategy compliance as a log message. */
export function formatComplianceLog(matching: number, total: number): string {
  return `[merge:judgment] Strategy compliance: ${matching}/${total}`;
}
