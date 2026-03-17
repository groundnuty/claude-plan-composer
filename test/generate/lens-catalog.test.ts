import { describe, it, expect } from "vitest";
import {
  LensDefinitionSchema,
  LensCategorySchema,
  LENS_CATALOG,
  getLens,
  DEFAULT_LENS_IDS,
} from "../../src/generate/lens-catalog.js";

describe("LensCategorySchema", () => {
  it("accepts valid categories", () => {
    for (const cat of ["iso25010", "atam", "supplementary"]) {
      expect(LensCategorySchema.parse(cat)).toBe(cat);
    }
  });

  it("rejects invalid categories", () => {
    expect(() => LensCategorySchema.parse("unknown")).toThrow();
  });
});

describe("LensDefinitionSchema", () => {
  const valid = {
    id: "security",
    name: "Security Lens",
    category: "iso25010" as const,
    standardMapping: "ISO 25010 — Security",
    guidance: "Analyze from a security perspective.",
    defaultWeight: 1.0,
  };

  it("accepts a valid lens definition", () => {
    const result = LensDefinitionSchema.parse(valid);
    expect(result.id).toBe("security");
    expect(result.defaultWeight).toBe(1.0);
  });

  it("defaults weight to 1.0 when omitted", () => {
    const { defaultWeight: _, ...noWeight } = valid;
    const result = LensDefinitionSchema.parse(noWeight);
    expect(result.defaultWeight).toBe(1.0);
  });

  it("rejects empty id", () => {
    expect(() => LensDefinitionSchema.parse({ ...valid, id: "" })).toThrow();
  });

  it("rejects empty guidance", () => {
    expect(() => LensDefinitionSchema.parse({ ...valid, guidance: "" })).toThrow();
  });

  it("rejects negative weight", () => {
    expect(() => LensDefinitionSchema.parse({ ...valid, defaultWeight: -1 })).toThrow();
  });
});

describe("LENS_CATALOG", () => {
  it("contains exactly 12 lenses", () => {
    expect(LENS_CATALOG).toHaveLength(12);
  });

  it("has unique IDs", () => {
    const ids = LENS_CATALOG.map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("contains 8 ISO 25010 lenses", () => {
    const iso = LENS_CATALOG.filter((l) => l.category === "iso25010");
    expect(iso).toHaveLength(8);
  });

  it("contains 3 ATAM lenses", () => {
    const atam = LENS_CATALOG.filter((l) => l.category === "atam");
    expect(atam).toHaveLength(3);
  });

  it("contains 1 supplementary lens", () => {
    const supp = LENS_CATALOG.filter((l) => l.category === "supplementary");
    expect(supp).toHaveLength(1);
  });

  it("every lens has non-empty guidance", () => {
    for (const lens of LENS_CATALOG) {
      expect(lens.guidance.length).toBeGreaterThan(10);
    }
  });

  it("every lens validates against schema", () => {
    for (const lens of LENS_CATALOG) {
      expect(() => LensDefinitionSchema.parse(lens)).not.toThrow();
    }
  });
});

describe("getLens", () => {
  it("returns lens by ID", () => {
    const lens = getLens("security");
    expect(lens).toBeDefined();
    expect(lens!.name).toContain("Security");
  });

  it("returns undefined for unknown ID", () => {
    expect(getLens("nonexistent")).toBeUndefined();
  });
});

describe("DEFAULT_LENS_IDS", () => {
  it("contains exactly 4 IDs", () => {
    expect(DEFAULT_LENS_IDS).toHaveLength(4);
  });

  it("all default IDs exist in catalog", () => {
    for (const id of DEFAULT_LENS_IDS) {
      expect(getLens(id)).toBeDefined();
    }
  });

  it("includes the expected defaults", () => {
    expect(DEFAULT_LENS_IDS).toContain("security");
    expect(DEFAULT_LENS_IDS).toContain("maintainability");
    expect(DEFAULT_LENS_IDS).toContain("performance");
    expect(DEFAULT_LENS_IDS).toContain("critical-review");
  });
});
