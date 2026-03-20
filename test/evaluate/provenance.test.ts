import { describe, it, expect } from "vitest";
import { measureProvenance } from "../../src/evaluate/provenance.js";

describe("measureProvenance", () => {
  it("counts 'because' correctly", () => {
    const result = measureProvenance("We chose X because it is fast. Also because it is cheap.");
    expect(result.byPattern.because).toBe(2);
  });

  it("handles empty text", () => {
    const result = measureProvenance("");
    expect(result.totalMarkers).toBe(0);
    expect(result.wordCount).toBe(0);
    expect(result.densityPer1000).toBe(0);
  });

  it("calculates density correctly", () => {
    // 10 words, 2 markers -> 200 per 1000
    const result = measureProvenance("because one two three four five six seven eight because");
    expect(result.totalMarkers).toBe(2);
    expect(result.wordCount).toBe(10);
    expect(result.densityPer1000).toBeCloseTo(200);
  });

  it("is case insensitive", () => {
    const result = measureProvenance("Because this. BECAUSE that. because here.");
    expect(result.byPattern.because).toBe(3);
  });

  it("uses word boundaries (no partial matches)", () => {
    const result = measureProvenance("abecause not matched");
    expect(result.byPattern.because).toBe(0);
  });

  it("counts multiple pattern types", () => {
    const result = measureProvenance("because of trade-off and rationale and alternative");
    expect(result.byPattern.because).toBe(1);
    expect(result.byPattern.trade_off).toBe(1);
    expect(result.byPattern.rationale).toBe(1);
    expect(result.byPattern.alternative).toBe(1);
    expect(result.totalMarkers).toBe(4);
  });

  it("matches trade-off with and without hyphen", () => {
    const result = measureProvenance("tradeoff and trade-off");
    expect(result.byPattern.trade_off).toBe(2);
  });

  it("matches alternative variants", () => {
    const result = measureProvenance("alternative alternatives alternatively");
    expect(result.byPattern.alternative).toBe(3);
  });
});
