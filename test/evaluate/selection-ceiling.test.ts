import { describe, it, expect } from "vitest";
import {
  computeRunDistribution,
  aggregateDistributions,
  formatDistributionTable,
} from "../../src/evaluate/selection-ceiling.js";
import type { MergeRationale } from "../../src/types/comparison-tables.js";
import type {
  RunDistribution,
  AggregateReport,
} from "../../src/evaluate/selection-ceiling.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Helper to build a minimal MergeRationale with the given classifications. */
function makeRationale(
  classifications: readonly (
    | "complementary"
    | "trade-off"
    | "arbitrary"
    | "uncontested"
  )[],
): MergeRationale {
  return {
    resolutions: classifications.map((c, i) => ({
      dimension: `dim-${i}`,
      topic: `topic-${i}`,
      classification: c,
      resolution: `resolution-${i}`,
      rationale: `rationale-${i}`,
    })),
    tradeoffs: [],
    retainedInsights: [],
    excludedInsights: [],
  };
}

// ---------------------------------------------------------------------------
// computeRunDistribution
// ---------------------------------------------------------------------------

describe("computeRunDistribution", () => {
  it("counts each classification type correctly", () => {
    const rationale = makeRationale([
      "complementary",
      "complementary",
      "trade-off",
      "arbitrary",
      "uncontested",
      "uncontested",
    ]);

    const result = computeRunDistribution("task-A", rationale);

    expect(result.taskName).toBe("task-A");
    expect(result.complementary).toBe(2);
    expect(result.tradeOff).toBe(1);
    expect(result.arbitrary).toBe(1);
    expect(result.uncontested).toBe(2);
    expect(result.total).toBe(6);
  });

  it("computes selection ceiling as (comp + arb + uncon) / total", () => {
    // 2 comp + 1 arb + 2 uncon = 5 selection, 1 trade-off, total 6
    const rationale = makeRationale([
      "complementary",
      "complementary",
      "trade-off",
      "arbitrary",
      "uncontested",
      "uncontested",
    ]);

    const result = computeRunDistribution("task-A", rationale);

    expect(result.selectionCeiling).toBeCloseTo(5 / 6);
  });

  it("computes synthesis requirement as tradeOff / total", () => {
    const rationale = makeRationale([
      "complementary",
      "complementary",
      "trade-off",
      "arbitrary",
      "uncontested",
      "uncontested",
    ]);

    const result = computeRunDistribution("task-A", rationale);

    expect(result.synthesisRequirement).toBeCloseTo(1 / 6);
  });

  it("returns all zeros for empty rationale", () => {
    const rationale = makeRationale([]);

    const result = computeRunDistribution("empty", rationale);

    expect(result.complementary).toBe(0);
    expect(result.tradeOff).toBe(0);
    expect(result.arbitrary).toBe(0);
    expect(result.uncontested).toBe(0);
    expect(result.total).toBe(0);
    expect(result.selectionCeiling).toBe(0);
    expect(result.synthesisRequirement).toBe(0);
  });

  it("returns ceiling of 1.0 when all disagreements are non-tradeoff", () => {
    const rationale = makeRationale([
      "complementary",
      "arbitrary",
      "uncontested",
    ]);

    const result = computeRunDistribution("no-tradeoff", rationale);

    expect(result.selectionCeiling).toBe(1.0);
    expect(result.synthesisRequirement).toBe(0);
  });

  it("returns ceiling of 0.0 when all disagreements are trade-off", () => {
    const rationale = makeRationale(["trade-off", "trade-off", "trade-off"]);

    const result = computeRunDistribution("all-tradeoff", rationale);

    expect(result.selectionCeiling).toBe(0);
    expect(result.synthesisRequirement).toBe(1.0);
  });

  it("handles single resolution", () => {
    const rationale = makeRationale(["complementary"]);

    const result = computeRunDistribution("single", rationale);

    expect(result.total).toBe(1);
    expect(result.complementary).toBe(1);
    expect(result.selectionCeiling).toBe(1.0);
  });
});

// ---------------------------------------------------------------------------
// aggregateDistributions
// ---------------------------------------------------------------------------

describe("aggregateDistributions", () => {
  it("sums counts across multiple runs", () => {
    const runs: readonly RunDistribution[] = [
      {
        taskName: "A",
        complementary: 2,
        tradeOff: 1,
        arbitrary: 1,
        uncontested: 0,
        total: 4,
        selectionCeiling: 3 / 4,
        synthesisRequirement: 1 / 4,
      },
      {
        taskName: "B",
        complementary: 0,
        tradeOff: 3,
        arbitrary: 0,
        uncontested: 1,
        total: 4,
        selectionCeiling: 1 / 4,
        synthesisRequirement: 3 / 4,
      },
    ];

    const agg = aggregateDistributions(runs);

    expect(agg.taskName).toBe("AGGREGATE");
    expect(agg.complementary).toBe(2);
    expect(agg.tradeOff).toBe(4);
    expect(agg.arbitrary).toBe(1);
    expect(agg.uncontested).toBe(1);
    expect(agg.total).toBe(8);
  });

  it("recomputes ratios from summed counts", () => {
    const runs: readonly RunDistribution[] = [
      {
        taskName: "A",
        complementary: 3,
        tradeOff: 1,
        arbitrary: 0,
        uncontested: 0,
        total: 4,
        selectionCeiling: 3 / 4,
        synthesisRequirement: 1 / 4,
      },
      {
        taskName: "B",
        complementary: 1,
        tradeOff: 1,
        arbitrary: 0,
        uncontested: 0,
        total: 2,
        selectionCeiling: 1 / 2,
        synthesisRequirement: 1 / 2,
      },
    ];

    const agg = aggregateDistributions(runs);

    // Aggregate: comp=4, tradeOff=2, arb=0, uncon=0, total=6
    expect(agg.selectionCeiling).toBeCloseTo(4 / 6);
    expect(agg.synthesisRequirement).toBeCloseTo(2 / 6);
  });

  it("handles empty runs array", () => {
    const agg = aggregateDistributions([]);

    expect(agg.total).toBe(0);
    expect(agg.selectionCeiling).toBe(0);
    expect(agg.synthesisRequirement).toBe(0);
  });

  it("handles single run", () => {
    const runs: readonly RunDistribution[] = [
      {
        taskName: "only",
        complementary: 5,
        tradeOff: 2,
        arbitrary: 1,
        uncontested: 0,
        total: 8,
        selectionCeiling: 6 / 8,
        synthesisRequirement: 2 / 8,
      },
    ];

    const agg = aggregateDistributions(runs);

    expect(agg.complementary).toBe(5);
    expect(agg.tradeOff).toBe(2);
    expect(agg.total).toBe(8);
    expect(agg.selectionCeiling).toBeCloseTo(6 / 8);
  });
});

// ---------------------------------------------------------------------------
// formatDistributionTable
// ---------------------------------------------------------------------------

describe("formatDistributionTable", () => {
  const sampleReport: AggregateReport = {
    runs: [
      {
        taskName: "genome-1k",
        complementary: 3,
        tradeOff: 1,
        arbitrary: 2,
        uncontested: 0,
        total: 6,
        selectionCeiling: 5 / 6,
        synthesisRequirement: 1 / 6,
      },
      {
        taskName: "protein-fold",
        complementary: 1,
        tradeOff: 4,
        arbitrary: 0,
        uncontested: 1,
        total: 6,
        selectionCeiling: 2 / 6,
        synthesisRequirement: 4 / 6,
      },
    ],
    aggregate: {
      taskName: "AGGREGATE",
      complementary: 4,
      tradeOff: 5,
      arbitrary: 2,
      uncontested: 1,
      total: 12,
      selectionCeiling: 7 / 12,
      synthesisRequirement: 5 / 12,
    },
  };

  it("produces a markdown table with header, rows, and aggregate", () => {
    const table = formatDistributionTable(sampleReport);
    const lines = table.split("\n");

    // Header + separator + 2 runs + separator + aggregate = 6 lines
    expect(lines).toHaveLength(6);
  });

  it("contains the header columns", () => {
    const table = formatDistributionTable(sampleReport);

    expect(table).toContain("Task");
    expect(table).toContain("Comp");
    expect(table).toContain("Trade-off");
    expect(table).toContain("Arb");
    expect(table).toContain("Uncon");
    expect(table).toContain("Total");
    expect(table).toContain("Ceiling");
    expect(table).toContain("Synth");
  });

  it("contains task names", () => {
    const table = formatDistributionTable(sampleReport);

    expect(table).toContain("genome-1k");
    expect(table).toContain("protein-fold");
    expect(table).toContain("AGGREGATE");
  });

  it("formats percentages with one decimal place", () => {
    const table = formatDistributionTable(sampleReport);

    // genome-1k ceiling: 5/6 = 83.3%
    expect(table).toContain("83.3%");
    // genome-1k synth: 1/6 = 16.7%
    expect(table).toContain("16.7%");
  });

  it("handles report with no runs", () => {
    const emptyReport: AggregateReport = {
      runs: [],
      aggregate: {
        taskName: "AGGREGATE",
        complementary: 0,
        tradeOff: 0,
        arbitrary: 0,
        uncontested: 0,
        total: 0,
        selectionCeiling: 0,
        synthesisRequirement: 0,
      },
    };

    const table = formatDistributionTable(emptyReport);
    const lines = table.split("\n");

    // Header + separator + separator + aggregate = 4 lines
    expect(lines).toHaveLength(4);
    expect(table).toContain("AGGREGATE");
  });
});
