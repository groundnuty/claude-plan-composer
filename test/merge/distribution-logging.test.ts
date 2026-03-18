import { describe, it, expect } from "vitest";
import {
  computeDisagreementDistribution,
  computeStrategyCompliance,
  formatDistributionLog,
  formatComplianceLog,
} from "../../src/merge/distribution-logging.js";
import type {
  ComparisonTables,
  MergeRationale,
} from "../../src/types/comparison-tables.js";

// ---------------------------------------------------------------------------
// computeDisagreementDistribution
// ---------------------------------------------------------------------------

describe("computeDisagreementDistribution", () => {
  it("counts all 4 classification types", () => {
    const tables: ComparisonTables = {
      dimensions: [
        {
          dimension: "Approach",
          keyPoints: [],
          agreements: [],
          disagreements: [
            {
              topic: "A",
              positions: [],
              classification: "complementary",
            },
            {
              topic: "B",
              positions: [],
              classification: "complementary",
            },
            {
              topic: "C",
              positions: [],
              classification: "trade-off",
            },
          ],
          uniqueInsights: [],
          strongest: { variant: "v1", justification: "x" },
        },
        {
          dimension: "Risk",
          keyPoints: [],
          agreements: [],
          disagreements: [
            {
              topic: "D",
              positions: [],
              classification: "arbitrary",
            },
            {
              topic: "E",
              positions: [],
              classification: "uncontested",
            },
          ],
          uniqueInsights: [],
          strongest: { variant: "v2", justification: "y" },
        },
      ],
    };

    const dist = computeDisagreementDistribution(tables);
    expect(dist).toEqual({
      complementary: 2,
      "trade-off": 1,
      arbitrary: 1,
      uncontested: 1,
    });
  });

  it("returns all zeros when no disagreements exist", () => {
    const tables: ComparisonTables = {
      dimensions: [
        {
          dimension: "Approach",
          keyPoints: [],
          agreements: ["all agree"],
          disagreements: [],
          uniqueInsights: [],
          strongest: { variant: "v1", justification: "x" },
        },
      ],
    };

    const dist = computeDisagreementDistribution(tables);
    expect(dist).toEqual({
      complementary: 0,
      "trade-off": 0,
      arbitrary: 0,
      uncontested: 0,
    });
  });

  it("returns all zeros for empty dimensions array", () => {
    const tables: ComparisonTables = { dimensions: [] };
    const dist = computeDisagreementDistribution(tables);
    expect(dist).toEqual({
      complementary: 0,
      "trade-off": 0,
      arbitrary: 0,
      uncontested: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// computeStrategyCompliance
// ---------------------------------------------------------------------------

describe("computeStrategyCompliance", () => {
  it("counts matching strategy-to-classification pairs", () => {
    const rationale: MergeRationale = {
      resolutions: [
        {
          dimension: "A",
          topic: "T1",
          classification: "complementary",
          resolution: "merged both",
          rationale: "because",
          strategyApplied: "union",
        },
        {
          dimension: "A",
          topic: "T2",
          classification: "trade-off",
          resolution: "synthesized",
          rationale: "because",
          strategyApplied: "synthesis",
        },
        {
          dimension: "B",
          topic: "T3",
          classification: "arbitrary",
          resolution: "picked one",
          rationale: "because",
          strategyApplied: "adopt", // wrong — should be selection
        },
      ],
      tradeoffs: [],
      retainedInsights: [],
      excludedInsights: [],
    };

    const result = computeStrategyCompliance(rationale);
    expect(result).toEqual({ matching: 2, total: 3 });
  });

  it("handles resolutions without strategyApplied (not counted as matching)", () => {
    const rationale: MergeRationale = {
      resolutions: [
        {
          dimension: "A",
          topic: "T1",
          classification: "complementary",
          resolution: "merged",
          rationale: "because",
          // no strategyApplied
        },
      ],
      tradeoffs: [],
      retainedInsights: [],
      excludedInsights: [],
    };

    const result = computeStrategyCompliance(rationale);
    expect(result).toEqual({ matching: 0, total: 1 });
  });

  it("returns zero totals for empty resolutions", () => {
    const rationale: MergeRationale = {
      resolutions: [],
      tradeoffs: [],
      retainedInsights: [],
      excludedInsights: [],
    };

    const result = computeStrategyCompliance(rationale);
    expect(result).toEqual({ matching: 0, total: 0 });
  });
});

// ---------------------------------------------------------------------------
// formatDistributionLog
// ---------------------------------------------------------------------------

describe("formatDistributionLog", () => {
  it("formats distribution with all types", () => {
    const dist = {
      complementary: 4,
      "trade-off": 2,
      arbitrary: 1,
      uncontested: 1,
    };
    const msg = formatDistributionLog(dist);
    expect(msg).toBe(
      "[merge:judgment] Disagreement distribution: complementary=4, trade-off=2, arbitrary=1, uncontested=1",
    );
  });

  it("includes zero counts", () => {
    const dist = {
      complementary: 3,
      "trade-off": 0,
      arbitrary: 0,
      uncontested: 0,
    };
    const msg = formatDistributionLog(dist);
    expect(msg).toContain("trade-off=0");
  });
});

// ---------------------------------------------------------------------------
// formatComplianceLog
// ---------------------------------------------------------------------------

describe("formatComplianceLog", () => {
  it("formats compliance as N/M", () => {
    const msg = formatComplianceLog(7, 8);
    expect(msg).toBe("[merge:judgment] Strategy compliance: 7/8");
  });
});
