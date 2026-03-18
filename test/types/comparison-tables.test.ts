import { describe, it, expect } from "vitest";
import {
  VariantPointsSchema,
  DisagreementEntrySchema,
  UniqueInsightSchema,
  ExcerptSchema,
  DimensionTableSchema,
  ComparisonTablesSchema,
  ResolutionEntrySchema,
  TradeoffEntrySchema,
  MergeRationaleSchema,
} from "../../src/types/comparison-tables.js";

// ---------------------------------------------------------------------------
// VariantPointsSchema
// ---------------------------------------------------------------------------

describe("VariantPointsSchema", () => {
  it("accepts valid variant with points", () => {
    const result = VariantPointsSchema.parse({
      variant: "security",
      points: ["Use TLS 1.3", "Enable HSTS"],
    });
    expect(result.variant).toBe("security");
    expect(result.points).toEqual(["Use TLS 1.3", "Enable HSTS"]);
  });

  it("accepts empty points array", () => {
    const result = VariantPointsSchema.parse({
      variant: "performance",
      points: [],
    });
    expect(result.points).toHaveLength(0);
  });

  it("rejects missing variant", () => {
    expect(() => VariantPointsSchema.parse({ points: ["x"] })).toThrow();
  });

  it("rejects missing points", () => {
    expect(() => VariantPointsSchema.parse({ variant: "v1" })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// DisagreementEntrySchema
// ---------------------------------------------------------------------------

describe("DisagreementEntrySchema", () => {
  const valid = {
    topic: "caching strategy",
    positions: [
      { variant: "performance", position: "use Redis" },
      { variant: "maintainability", position: "use in-memory cache" },
    ],
    classification: "trade-off" as const,
  };

  it("accepts a valid disagreement entry", () => {
    const result = DisagreementEntrySchema.parse(valid);
    expect(result.topic).toBe("caching strategy");
    expect(result.positions).toHaveLength(2);
    expect(result.classification).toBe("trade-off");
  });

  it("accepts all 4 classification values", () => {
    for (const classification of [
      "complementary",
      "trade-off",
      "arbitrary",
      "uncontested",
    ]) {
      const result = DisagreementEntrySchema.parse({
        ...valid,
        classification,
      });
      expect(result.classification).toBe(classification);
    }
  });

  it("rejects invalid classification", () => {
    expect(() =>
      DisagreementEntrySchema.parse({ ...valid, classification: "unknown" }),
    ).toThrow();
  });

  it("rejects empty topic", () => {
    expect(() =>
      DisagreementEntrySchema.parse({ ...valid, topic: "" }),
    ).toThrow();
  });

  it("accepts empty positions array", () => {
    const result = DisagreementEntrySchema.parse({
      ...valid,
      positions: [],
    });
    expect(result.positions).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// UniqueInsightSchema
// ---------------------------------------------------------------------------

describe("UniqueInsightSchema", () => {
  it("accepts valid unique insight", () => {
    const result = UniqueInsightSchema.parse({
      variant: "security",
      insight: "Consider supply chain attacks on dependencies",
    });
    expect(result.variant).toBe("security");
    expect(result.insight).toBe("Consider supply chain attacks on dependencies");
  });

  it("rejects missing variant", () => {
    expect(() =>
      UniqueInsightSchema.parse({ insight: "some insight" }),
    ).toThrow();
  });

  it("rejects missing insight", () => {
    expect(() =>
      UniqueInsightSchema.parse({ variant: "v1" }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// ExcerptSchema
// ---------------------------------------------------------------------------

describe("ExcerptSchema", () => {
  it("accepts a valid excerpt", () => {
    const result = ExcerptSchema.parse({
      variant: "security",
      text: "We recommend TLS 1.3 across all internal services to prevent lateral movement.",
    });
    expect(result.variant).toBe("security");
    expect(result.text).toContain("TLS 1.3");
  });

  it("rejects missing variant", () => {
    expect(() =>
      ExcerptSchema.parse({ text: "some text" }),
    ).toThrow();
  });

  it("rejects missing text", () => {
    expect(() =>
      ExcerptSchema.parse({ variant: "v1" }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// DimensionTableSchema
// ---------------------------------------------------------------------------

describe("DimensionTableSchema", () => {
  const validDimensionTable = {
    dimension: "Architecture and structure",
    keyPoints: [
      { variant: "security", points: ["Use microservices"] },
      { variant: "performance", points: ["Use monolith for lower latency"] },
    ],
    agreements: ["Both recommend containerization"],
    disagreements: [
      {
        topic: "service architecture",
        positions: [
          { variant: "security", position: "microservices for isolation" },
          { variant: "performance", position: "monolith for latency" },
        ],
        classification: "trade-off" as const,
      },
    ],
    uniqueInsights: [
      { variant: "security", insight: "Consider blast radius" },
    ],
    strongest: {
      variant: "security",
      justification: "More thorough architecture analysis",
    },
  };

  it("accepts a valid dimension table", () => {
    const result = DimensionTableSchema.parse(validDimensionTable);
    expect(result.dimension).toBe("Architecture and structure");
    expect(result.keyPoints).toHaveLength(2);
    expect(result.agreements).toHaveLength(1);
    expect(result.disagreements).toHaveLength(1);
    expect(result.uniqueInsights).toHaveLength(1);
    expect(result.strongest.variant).toBe("security");
  });

  it("rejects empty dimension name", () => {
    expect(() =>
      DimensionTableSchema.parse({ ...validDimensionTable, dimension: "" }),
    ).toThrow();
  });

  it("accepts empty arrays for all array fields", () => {
    const result = DimensionTableSchema.parse({
      dimension: "Risk assessment",
      keyPoints: [],
      agreements: [],
      disagreements: [],
      uniqueInsights: [],
      strongest: { variant: "v1", justification: "only variant" },
    });
    expect(result.keyPoints).toHaveLength(0);
    expect(result.agreements).toHaveLength(0);
    expect(result.disagreements).toHaveLength(0);
    expect(result.uniqueInsights).toHaveLength(0);
  });

  it("defaults excerpts to empty array when omitted (backward compat)", () => {
    const result = DimensionTableSchema.parse(validDimensionTable);
    expect(result.excerpts).toEqual([]);
  });

  it("accepts explicitly provided excerpts", () => {
    const result = DimensionTableSchema.parse({
      ...validDimensionTable,
      excerpts: [
        { variant: "security", text: "We recommend microservices for blast-radius isolation." },
        { variant: "performance", text: "Monolith reduces network hops for lower latency." },
      ],
    });
    expect(result.excerpts).toHaveLength(2);
    expect(result.excerpts[0].variant).toBe("security");
    expect(result.excerpts[1].text).toContain("Monolith");
  });

  it("rejects missing strongest field", () => {
    const { strongest: _s, ...noStrongest } = validDimensionTable;
    expect(() => DimensionTableSchema.parse(noStrongest)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// ComparisonTablesSchema
// ---------------------------------------------------------------------------

describe("ComparisonTablesSchema", () => {
  it("accepts valid comparison tables with multiple dimensions", () => {
    const result = ComparisonTablesSchema.parse({
      dimensions: [
        {
          dimension: "Architecture",
          keyPoints: [{ variant: "v1", points: ["microservices"] }],
          agreements: ["containerization"],
          disagreements: [],
          uniqueInsights: [],
          strongest: { variant: "v1", justification: "thorough" },
        },
        {
          dimension: "Security",
          keyPoints: [{ variant: "v2", points: ["TLS 1.3"] }],
          agreements: ["encryption at rest"],
          disagreements: [
            {
              topic: "auth method",
              positions: [
                { variant: "v1", position: "OAuth" },
                { variant: "v2", position: "API keys" },
              ],
              classification: "arbitrary" as const,
            },
          ],
          uniqueInsights: [
            { variant: "v2", insight: "supply chain risk" },
          ],
          strongest: { variant: "v2", justification: "deeper analysis" },
        },
      ],
    });
    expect(result.dimensions).toHaveLength(2);
    expect(result.dimensions[0].dimension).toBe("Architecture");
    expect(result.dimensions[1].dimension).toBe("Security");
  });

  it("accepts empty dimensions array", () => {
    const result = ComparisonTablesSchema.parse({ dimensions: [] });
    expect(result.dimensions).toHaveLength(0);
  });

  it("rejects missing dimensions field", () => {
    expect(() => ComparisonTablesSchema.parse({})).toThrow();
  });
});

// ---------------------------------------------------------------------------
// ResolutionEntrySchema
// ---------------------------------------------------------------------------

describe("ResolutionEntrySchema", () => {
  const valid = {
    dimension: "Architecture",
    topic: "service boundaries",
    classification: "complementary" as const,
    resolution: "Combine both: microservices for user-facing, monolith for internal",
    rationale: "Achieves isolation without sacrificing internal latency",
  };

  it("accepts a valid resolution entry", () => {
    const result = ResolutionEntrySchema.parse(valid);
    expect(result.dimension).toBe("Architecture");
    expect(result.topic).toBe("service boundaries");
    expect(result.classification).toBe("complementary");
    expect(result.resolution).toContain("Combine both");
    expect(result.rationale).toContain("isolation");
  });

  it("accepts all 4 classification values", () => {
    for (const classification of [
      "complementary",
      "trade-off",
      "arbitrary",
      "uncontested",
    ]) {
      const result = ResolutionEntrySchema.parse({
        ...valid,
        classification,
      });
      expect(result.classification).toBe(classification);
    }
  });

  it("rejects empty dimension", () => {
    expect(() =>
      ResolutionEntrySchema.parse({ ...valid, dimension: "" }),
    ).toThrow();
  });

  it("rejects empty topic", () => {
    expect(() =>
      ResolutionEntrySchema.parse({ ...valid, topic: "" }),
    ).toThrow();
  });

  it("rejects missing rationale", () => {
    const { rationale: _r, ...noRationale } = valid;
    expect(() => ResolutionEntrySchema.parse(noRationale)).toThrow();
  });

  it("accepts all 4 strategyApplied values", () => {
    for (const strategy of ["union", "synthesis", "selection", "adopt"]) {
      const result = ResolutionEntrySchema.parse({
        ...valid,
        strategyApplied: strategy,
      });
      expect(result.strategyApplied).toBe(strategy);
    }
  });

  it("rejects invalid strategyApplied value", () => {
    expect(() =>
      ResolutionEntrySchema.parse({ ...valid, strategyApplied: "merge" }),
    ).toThrow();
  });

  it("accepts undefined strategyApplied (optional for backward compat)", () => {
    const result = ResolutionEntrySchema.parse(valid);
    expect(result.strategyApplied).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// TradeoffEntrySchema
// ---------------------------------------------------------------------------

describe("TradeoffEntrySchema", () => {
  it("accepts a valid tradeoff entry", () => {
    const result = TradeoffEntrySchema.parse({
      description: "Accept higher latency for stronger isolation",
      dimensionsAffected: ["Architecture", "Performance"],
    });
    expect(result.description).toBe(
      "Accept higher latency for stronger isolation",
    );
    expect(result.dimensionsAffected).toEqual(["Architecture", "Performance"]);
  });

  it("accepts empty dimensionsAffected array", () => {
    const result = TradeoffEntrySchema.parse({
      description: "Minor tradeoff",
      dimensionsAffected: [],
    });
    expect(result.dimensionsAffected).toHaveLength(0);
  });

  it("rejects missing description", () => {
    expect(() =>
      TradeoffEntrySchema.parse({ dimensionsAffected: ["x"] }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// MergeRationaleSchema
// ---------------------------------------------------------------------------

describe("MergeRationaleSchema", () => {
  const validRationale = {
    resolutions: [
      {
        dimension: "Architecture",
        topic: "service boundaries",
        classification: "complementary" as const,
        resolution: "Combine both approaches",
        rationale: "Best of both worlds",
      },
    ],
    tradeoffs: [
      {
        description: "Accept higher latency for isolation",
        dimensionsAffected: ["Architecture", "Performance"],
      },
    ],
    retainedInsights: [
      { insight: "Supply chain risk", source: "security" },
    ],
    excludedInsights: [
      {
        insight: "Use bleeding-edge framework",
        source: "performance",
        reason: "Too risky for production",
      },
    ],
  };

  it("accepts a valid merge rationale with all fields populated", () => {
    const result = MergeRationaleSchema.parse(validRationale);
    expect(result.resolutions).toHaveLength(1);
    expect(result.tradeoffs).toHaveLength(1);
    expect(result.retainedInsights).toHaveLength(1);
    expect(result.excludedInsights).toHaveLength(1);
  });

  it("accepts empty arrays for all fields", () => {
    const result = MergeRationaleSchema.parse({
      resolutions: [],
      tradeoffs: [],
      retainedInsights: [],
      excludedInsights: [],
    });
    expect(result.resolutions).toHaveLength(0);
    expect(result.tradeoffs).toHaveLength(0);
    expect(result.retainedInsights).toHaveLength(0);
    expect(result.excludedInsights).toHaveLength(0);
  });

  it("rejects missing resolutions field", () => {
    const { resolutions: _r, ...noResolutions } = validRationale;
    expect(() => MergeRationaleSchema.parse(noResolutions)).toThrow();
  });

  it("rejects missing tradeoffs field", () => {
    const { tradeoffs: _t, ...noTradeoffs } = validRationale;
    expect(() => MergeRationaleSchema.parse(noTradeoffs)).toThrow();
  });

  it("rejects missing retainedInsights field", () => {
    const { retainedInsights: _ri, ...noRetained } = validRationale;
    expect(() => MergeRationaleSchema.parse(noRetained)).toThrow();
  });

  it("rejects missing excludedInsights field", () => {
    const { excludedInsights: _ei, ...noExcluded } = validRationale;
    expect(() => MergeRationaleSchema.parse(noExcluded)).toThrow();
  });

  it("validates nested resolution entry classifications", () => {
    expect(() =>
      MergeRationaleSchema.parse({
        ...validRationale,
        resolutions: [
          {
            dimension: "X",
            topic: "Y",
            classification: "invalid",
            resolution: "Z",
            rationale: "W",
          },
        ],
      }),
    ).toThrow();
  });
});
