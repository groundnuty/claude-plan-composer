import { describe, it, expect } from "vitest";
import {
  InsightStatusSchema,
  InsightCheckSchema,
  ResolutionCheckSchema,
  RetentionReportSchema,
} from "../../src/types/retention-report.js";

// ---------------------------------------------------------------------------
// InsightStatusSchema
// ---------------------------------------------------------------------------

describe("InsightStatusSchema", () => {
  it("accepts 'retained'", () => {
    expect(InsightStatusSchema.parse("retained")).toBe("retained");
  });

  it("accepts 'lost'", () => {
    expect(InsightStatusSchema.parse("lost")).toBe("lost");
  });

  it("accepts 'transformed'", () => {
    expect(InsightStatusSchema.parse("transformed")).toBe("transformed");
  });

  it("rejects invalid status", () => {
    expect(() => InsightStatusSchema.parse("deleted")).toThrow();
  });
});

// ---------------------------------------------------------------------------
// InsightCheckSchema
// ---------------------------------------------------------------------------

describe("InsightCheckSchema", () => {
  const validRetained = {
    insight: "Consider supply chain attacks on dependencies",
    source: "security",
    status: "retained" as const,
    location: "Section 3.2",
  };

  const validLost = {
    insight: "Use bleeding-edge framework X",
    source: "performance",
    status: "lost" as const,
    severity: "minor" as const,
    explanation: "Tangential to project scope",
  };

  const validTransformed = {
    insight: "Deploy on bare metal for latency",
    source: "performance",
    status: "transformed" as const,
    location: "Section 4.1",
    explanation: "Reworded as container-optimized deployment",
  };

  it("accepts a retained insight with location", () => {
    const result = InsightCheckSchema.parse(validRetained);
    expect(result.insight).toBe("Consider supply chain attacks on dependencies");
    expect(result.source).toBe("security");
    expect(result.status).toBe("retained");
    expect(result.location).toBe("Section 3.2");
  });

  it("accepts a lost insight with severity", () => {
    const result = InsightCheckSchema.parse(validLost);
    expect(result.status).toBe("lost");
    expect(result.severity).toBe("minor");
  });

  it("accepts a transformed insight with explanation", () => {
    const result = InsightCheckSchema.parse(validTransformed);
    expect(result.status).toBe("transformed");
    expect(result.explanation).toContain("container-optimized");
  });

  it("accepts minimal fields (no optional)", () => {
    const result = InsightCheckSchema.parse({
      insight: "Some insight",
      source: "variant-a",
      status: "retained",
    });
    expect(result.location).toBeUndefined();
    expect(result.explanation).toBeUndefined();
    expect(result.severity).toBeUndefined();
  });

  it("accepts severity 'critical'", () => {
    const result = InsightCheckSchema.parse({
      ...validLost,
      severity: "critical",
    });
    expect(result.severity).toBe("critical");
  });

  it("rejects invalid severity", () => {
    expect(() =>
      InsightCheckSchema.parse({ ...validLost, severity: "high" }),
    ).toThrow();
  });

  it("rejects missing insight field", () => {
    expect(() =>
      InsightCheckSchema.parse({ source: "v1", status: "retained" }),
    ).toThrow();
  });

  it("rejects missing source field", () => {
    expect(() =>
      InsightCheckSchema.parse({ insight: "x", status: "retained" }),
    ).toThrow();
  });

  it("rejects missing status field", () => {
    expect(() =>
      InsightCheckSchema.parse({ insight: "x", source: "v1" }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// ResolutionCheckSchema
// ---------------------------------------------------------------------------

describe("ResolutionCheckSchema", () => {
  const valid = {
    dimension: "Architecture",
    topic: "service boundaries",
    classification: "complementary" as const,
    compliant: true,
    finding: "Both contributions are present in merged plan",
  };

  it("accepts a valid compliant resolution check", () => {
    const result = ResolutionCheckSchema.parse(valid);
    expect(result.dimension).toBe("Architecture");
    expect(result.topic).toBe("service boundaries");
    expect(result.classification).toBe("complementary");
    expect(result.compliant).toBe(true);
    expect(result.finding).toContain("Both contributions");
  });

  it("accepts non-compliant resolution check", () => {
    const result = ResolutionCheckSchema.parse({
      ...valid,
      compliant: false,
      finding: "Only one position included despite complementary classification",
    });
    expect(result.compliant).toBe(false);
  });

  it("accepts all 4 classification values", () => {
    for (const classification of [
      "complementary",
      "trade-off",
      "arbitrary",
      "uncontested",
    ]) {
      const result = ResolutionCheckSchema.parse({
        ...valid,
        classification,
      });
      expect(result.classification).toBe(classification);
    }
  });

  it("rejects invalid classification", () => {
    expect(() =>
      ResolutionCheckSchema.parse({ ...valid, classification: "unknown" }),
    ).toThrow();
  });

  it("rejects missing dimension", () => {
    const { dimension: _d, ...noDim } = valid;
    expect(() => ResolutionCheckSchema.parse(noDim)).toThrow();
  });

  it("rejects missing topic", () => {
    const { topic: _t, ...noTopic } = valid;
    expect(() => ResolutionCheckSchema.parse(noTopic)).toThrow();
  });

  it("rejects missing compliant", () => {
    const { compliant: _c, ...noCompliant } = valid;
    expect(() => ResolutionCheckSchema.parse(noCompliant)).toThrow();
  });

  it("rejects missing finding", () => {
    const { finding: _f, ...noFinding } = valid;
    expect(() => ResolutionCheckSchema.parse(noFinding)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// RetentionReportSchema
// ---------------------------------------------------------------------------

describe("RetentionReportSchema", () => {
  const validReport = {
    insights: [
      {
        insight: "Supply chain risk",
        source: "security",
        status: "retained" as const,
        location: "Section 5",
      },
      {
        insight: "Use framework X",
        source: "performance",
        status: "lost" as const,
        severity: "minor" as const,
        explanation: "Tangential",
      },
    ],
    resolutionChecks: [
      {
        dimension: "Architecture",
        topic: "service boundaries",
        classification: "complementary" as const,
        compliant: true,
        finding: "Both approaches present",
      },
    ],
    retentionRate: 0.5,
    minorityPreservationRate: 0.75,
    resolutionComplianceRate: 1.0,
    summary: "1 of 2 insights retained. All resolutions compliant.",
  };

  it("accepts a valid retention report", () => {
    const result = RetentionReportSchema.parse(validReport);
    expect(result.insights).toHaveLength(2);
    expect(result.resolutionChecks).toHaveLength(1);
    expect(result.retentionRate).toBe(0.5);
    expect(result.minorityPreservationRate).toBe(0.75);
    expect(result.resolutionComplianceRate).toBe(1.0);
    expect(result.summary).toContain("1 of 2");
  });

  it("accepts empty arrays for insights and resolutionChecks", () => {
    const result = RetentionReportSchema.parse({
      insights: [],
      resolutionChecks: [],
      retentionRate: 1.0,
      minorityPreservationRate: 1.0,
      resolutionComplianceRate: 1.0,
      summary: "No insights to check.",
    });
    expect(result.insights).toHaveLength(0);
    expect(result.resolutionChecks).toHaveLength(0);
  });

  it("accepts boundary rate values 0 and 1", () => {
    const result = RetentionReportSchema.parse({
      ...validReport,
      retentionRate: 0,
      minorityPreservationRate: 0,
      resolutionComplianceRate: 0,
    });
    expect(result.retentionRate).toBe(0);
    expect(result.minorityPreservationRate).toBe(0);
    expect(result.resolutionComplianceRate).toBe(0);
  });

  it("rejects retentionRate below 0", () => {
    expect(() =>
      RetentionReportSchema.parse({ ...validReport, retentionRate: -0.1 }),
    ).toThrow();
  });

  it("rejects retentionRate above 1", () => {
    expect(() =>
      RetentionReportSchema.parse({ ...validReport, retentionRate: 1.1 }),
    ).toThrow();
  });

  it("rejects minorityPreservationRate below 0", () => {
    expect(() =>
      RetentionReportSchema.parse({
        ...validReport,
        minorityPreservationRate: -0.5,
      }),
    ).toThrow();
  });

  it("rejects minorityPreservationRate above 1", () => {
    expect(() =>
      RetentionReportSchema.parse({
        ...validReport,
        minorityPreservationRate: 2.0,
      }),
    ).toThrow();
  });

  it("rejects resolutionComplianceRate below 0", () => {
    expect(() =>
      RetentionReportSchema.parse({
        ...validReport,
        resolutionComplianceRate: -1,
      }),
    ).toThrow();
  });

  it("rejects resolutionComplianceRate above 1", () => {
    expect(() =>
      RetentionReportSchema.parse({
        ...validReport,
        resolutionComplianceRate: 1.5,
      }),
    ).toThrow();
  });

  it("rejects missing insights field", () => {
    const { insights: _i, ...noInsights } = validReport;
    expect(() => RetentionReportSchema.parse(noInsights)).toThrow();
  });

  it("rejects missing resolutionChecks field", () => {
    const { resolutionChecks: _rc, ...noChecks } = validReport;
    expect(() => RetentionReportSchema.parse(noChecks)).toThrow();
  });

  it("rejects missing retentionRate field", () => {
    const { retentionRate: _rr, ...noRate } = validReport;
    expect(() => RetentionReportSchema.parse(noRate)).toThrow();
  });

  it("rejects missing summary field", () => {
    const { summary: _s, ...noSummary } = validReport;
    expect(() => RetentionReportSchema.parse(noSummary)).toThrow();
  });

  it("validates nested insight checks", () => {
    expect(() =>
      RetentionReportSchema.parse({
        ...validReport,
        insights: [
          { insight: "x", source: "v1", status: "invalid" },
        ],
      }),
    ).toThrow();
  });

  it("validates nested resolution checks", () => {
    expect(() =>
      RetentionReportSchema.parse({
        ...validReport,
        resolutionChecks: [
          {
            dimension: "X",
            topic: "Y",
            classification: "bad-type",
            compliant: true,
            finding: "Z",
          },
        ],
      }),
    ).toThrow();
  });
});
