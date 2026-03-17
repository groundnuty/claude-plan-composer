import { z } from "zod";

/**
 * Lens category: ISO/IEC 25010:2023 quality characteristics,
 * ATAM stakeholder viewpoints, or supplementary perspectives.
 */
export const LensCategorySchema = z.enum(["iso25010", "atam", "supplementary"]);

export type LensCategory = z.infer<typeof LensCategorySchema>;

/**
 * A single analytical lens definition grounded in a software quality standard.
 *
 * Each lens provides a `guidance` prompt suffix that directs the LLM
 * to analyze from that particular quality perspective.
 */
export const LensDefinitionSchema = z.object({
  /** Kebab-case identifier (e.g., "security", "maintainability") */
  id: z.string().min(1),
  /** Human-readable display name */
  name: z.string().min(1),
  /** Which standard family this lens belongs to */
  category: LensCategorySchema,
  /** Citation mapping (e.g., "ISO 25010 — Security") */
  standardMapping: z.string().min(1),
  /** 2-3 sentence prompt suffix directing LLM analysis */
  guidance: z.string().min(1),
  /** Relative weight for scoring (default 1.0) */
  defaultWeight: z.number().nonnegative().default(1.0),
});

export type LensDefinition = z.infer<typeof LensDefinitionSchema>;

/**
 * Catalog of 12 analytical lenses grounded in ISO/IEC 25010:2023
 * and the Architecture Tradeoff Analysis Method (ATAM).
 *
 * - 8 lenses map to ISO/IEC 25010:2023 product quality characteristics
 * - 3 lenses map to ATAM stakeholder viewpoints
 * - 1 supplementary adversarial lens for critical review
 *
 * @see ISO/IEC 25010:2023 — Systems and software quality models
 * @see Kazman et al., "Architecture Tradeoff Analysis Method" (SEI/CMU)
 */
export const LENS_CATALOG: readonly LensDefinition[] = [
  // ── ISO/IEC 25010:2023 Quality Characteristics ─────────────────────

  /** @see ISO 25010 — Functional Suitability */
  {
    id: "functional-suitability",
    name: "Functional Suitability",
    category: "iso25010",
    standardMapping: "ISO 25010 — Functional Suitability",
    guidance:
      "Evaluate whether the plan delivers feature completeness, functional correctness, " +
      "and appropriateness relative to stated requirements. Identify any gaps between " +
      "what is specified and what the user actually needs.",
    defaultWeight: 1.0,
  },

  /** @see ISO 25010 — Reliability */
  {
    id: "reliability",
    name: "Reliability",
    category: "iso25010",
    standardMapping: "ISO 25010 — Reliability",
    guidance:
      "Analyze the plan through the lens of fault tolerance, recoverability, and " +
      "availability. Identify single points of failure, missing error-handling strategies, " +
      "and opportunities to improve system resilience under adverse conditions.",
    defaultWeight: 1.0,
  },

  /** @see ISO 25010 — Security */
  {
    id: "security",
    name: "Security",
    category: "iso25010",
    standardMapping: "ISO 25010 — Security",
    guidance:
      "Scrutinize the plan for confidentiality, integrity, authentication, and " +
      "accountability concerns. Flag any attack surfaces, missing access controls, " +
      "or data-protection gaps that could lead to breaches or compliance failures.",
    defaultWeight: 1.0,
  },

  /** @see ISO 25010 — Maintainability */
  {
    id: "maintainability",
    name: "Maintainability",
    category: "iso25010",
    standardMapping: "ISO 25010 — Maintainability",
    guidance:
      "Assess the plan for modularity, reusability, analyzability, and testability. " +
      "Identify tightly coupled components, unclear boundaries, or decisions that " +
      "will make future changes disproportionately expensive.",
    defaultWeight: 1.0,
  },

  /** @see ISO 25010 — Performance Efficiency */
  {
    id: "performance",
    name: "Performance Efficiency",
    category: "iso25010",
    standardMapping: "ISO 25010 — Performance Efficiency",
    guidance:
      "Evaluate the plan for time behavior, resource utilization, and capacity under " +
      "expected and peak loads. Identify potential bottlenecks, missing benchmarks, " +
      "and scalability ceilings that could degrade user experience.",
    defaultWeight: 1.0,
  },

  /** @see ISO 25010 — Compatibility */
  {
    id: "compatibility",
    name: "Compatibility",
    category: "iso25010",
    standardMapping: "ISO 25010 — Compatibility",
    guidance:
      "Analyze the plan for co-existence with other systems and interoperability " +
      "with external services, data formats, and protocols. Identify integration " +
      "risks and missing interface contracts.",
    defaultWeight: 1.0,
  },

  /** @see ISO 25010 — Usability */
  {
    id: "usability",
    name: "Usability",
    category: "iso25010",
    standardMapping: "ISO 25010 — Usability",
    guidance:
      "Evaluate the plan from a learnability, operability, and error-protection " +
      "perspective. Consider how easily new users can adopt the solution and how " +
      "effectively the design prevents or recovers from user mistakes.",
    defaultWeight: 1.0,
  },

  /** @see ISO 25010 — Portability */
  {
    id: "portability",
    name: "Portability",
    category: "iso25010",
    standardMapping: "ISO 25010 — Portability",
    guidance:
      "Assess the plan for adaptability across environments, ease of installation, " +
      "and replaceability of components. Identify hard-coded assumptions, platform " +
      "dependencies, and vendor lock-in risks.",
    defaultWeight: 1.0,
  },

  // ── ATAM Stakeholder Viewpoints ────────────────────────────────────

  /** @see ATAM — Business/Stakeholder Quality Attribute Scenarios */
  {
    id: "stakeholder-impact",
    name: "Stakeholder Impact",
    category: "atam",
    standardMapping: "ATAM — Business Qualities & Stakeholder Scenarios",
    guidance:
      "Evaluate the plan from a business-value and organizational-constraint perspective. " +
      "Consider ROI, alignment with strategic goals, and whether the proposed effort " +
      "is proportionate to the expected impact on stakeholders.",
    defaultWeight: 1.0,
  },

  /** @see ATAM — Operational Quality Attributes */
  {
    id: "operational",
    name: "Operational Readiness",
    category: "atam",
    standardMapping: "ATAM — Operational Quality Attributes",
    guidance:
      "Analyze the plan for deployment strategy, monitoring, observability, and " +
      "incident-response readiness. Identify missing runbooks, alerting gaps, and " +
      "operational blind spots that would hinder production support.",
    defaultWeight: 1.0,
  },

  /** @see ATAM — End-User Quality Attribute Scenarios */
  {
    id: "end-user-experience",
    name: "End-User Experience",
    category: "atam",
    standardMapping: "ATAM — End-User Quality Attribute Scenarios",
    guidance:
      "Evaluate the plan through the eyes of end users. Consider user workflows, " +
      "accessibility, error recovery, and whether the solution addresses real user " +
      "pain points rather than purely technical concerns.",
    defaultWeight: 1.0,
  },

  // ── Supplementary ──────────────────────────────────────────────────

  {
    id: "critical-review",
    name: "Critical Review",
    category: "supplementary",
    standardMapping: "Adversarial Analysis — Devil's Advocate",
    guidance:
      "Act as a devil's advocate. Challenge every assumption in the plan, surface " +
      "hidden risks, and identify the weakest arguments. Look for confirmation bias, " +
      "missing alternatives, and reasons the proposed approach might fail.",
    defaultWeight: 1.0,
  },
] as const satisfies readonly LensDefinition[];

/** Index for O(1) lookup by lens ID */
const lensIndex = new Map<string, LensDefinition>(
  LENS_CATALOG.map((lens) => [lens.id, lens]),
);

/** Look up a lens definition by its kebab-case ID. Returns undefined if not found. */
export function getLens(id: string): LensDefinition | undefined {
  return lensIndex.get(id);
}

/**
 * Default lens IDs used when no variants are specified in config.
 * These four provide a balanced quality analysis:
 * security + maintainability + performance (ISO 25010) + critical-review (adversarial).
 */
export const DEFAULT_LENS_IDS: readonly string[] = [
  "security",
  "maintainability",
  "performance",
  "critical-review",
] as const;
