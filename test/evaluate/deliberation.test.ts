import { describe, it, expect } from "vitest";
import { measureDeliberation } from "../../src/evaluate/deliberation.js";

describe("measureDeliberation", () => {
  it("returns zero for empty text", () => {
    const result = measureDeliberation("");
    expect(result.totalMarkers).toBe(0);
    expect(result.densityPer1000).toBe(0);
    expect(result.wordCount).toBe(0);
  });

  it("counts 'however' pattern", () => {
    const result = measureDeliberation("We chose X. However, Y is also viable.");
    expect(result.byPattern.however).toBe(1);
  });

  it("counts 'alternative' variants", () => {
    const text = "Consider these alternatives. Alternatively, use option B.";
    const result = measureDeliberation(text);
    expect(result.byPattern.alternative).toBe(2);
  });

  it("is case insensitive", () => {
    const result = measureDeliberation("HOWEVER this is important. However we proceed.");
    expect(result.byPattern.however).toBe(2);
  });

  it("counts 'vs' and 'vs.' variants", () => {
    const text = "Option A vs Option B. Also X vs. Y. Versus Z.";
    const result = measureDeliberation(text);
    expect(result.byPattern.versus).toBe(3);
  });

  it("counts multi-word patterns", () => {
    const text = "Instead of using X, we chose Y. Rather than Z, we preferred W. On the other hand, A works.";
    const result = measureDeliberation(text);
    expect(result.byPattern.instead_of).toBe(1);
    expect(result.byPattern.rather_than).toBe(1);
    expect(result.byPattern.on_the_other_hand).toBe(1);
  });

  it("counts trade-off pattern with hyphen variants", () => {
    const text = "This trade-off is acceptable. The tradeoff between X and Y.";
    const result = measureDeliberation(text);
    expect(result.byPattern.trade_off).toBe(2);
  });

  it("computes density per 1000 words", () => {
    // 10 words with 2 markers = 200/1k
    const text = "However we prefer this option. However the alternative is fine too.";
    const result = measureDeliberation(text);
    expect(result.densityPer1000).toBeGreaterThan(0);
    expect(result.densityPer1000).toBe((result.totalMarkers / result.wordCount) * 1000);
  });

  it("counts option variants", () => {
    const text = "Options include A and B. The optional parameter. This option is preferred.";
    const result = measureDeliberation(text);
    expect(result.byPattern.option).toBe(3);
  });

  it("counts recommend pattern", () => {
    const text = "We recommend using X. Also recommend Y.";
    const result = measureDeliberation(text);
    expect(result.byPattern.recommend).toBe(2);
  });

  it("counts prefer variants", () => {
    const text = "We preferred A. Preferable to B. Preferably use C.";
    const result = measureDeliberation(text);
    expect(result.byPattern.prefer).toBe(3);
  });

  it("totals all markers correctly", () => {
    const text = "However, we prefer A. The alternative is B, compared to C.";
    const result = measureDeliberation(text);
    const summed = Object.values(result.byPattern).reduce((a, b) => a + b, 0);
    expect(result.totalMarkers).toBe(summed);
  });
});
