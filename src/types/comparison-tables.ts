/**
 * LLM output schemas for two-stage merge (I11).
 *
 * These schemas define the structured intermediate representations produced
 * by the analysis stage (Session 1) and consumed by the judgment stage
 * (Session 2) of the two-stage merge pipeline.
 *
 * **ComparisonTables** — per-dimension analysis tables with disagreement
 * classification. Inspired by iCodeReviewer (Peng et al., ASE 2025) section 3.2:
 * separation of analysis prompts from determination prompts.
 *
 * **MergeRationale** — per-disagreement resolution decisions produced by the
 * judgment stage. Captures typed resolutions per I9 Definition 5
 * (disagreement taxonomy: complementary, trade-off, arbitrary, uncontested).
 *
 * These are intentionally simpler than the I9 formal types in `merge-formal.ts`.
 * I9's `DimensionAnalysisSchema` includes full `Recommendation` and
 * `TypedResolution` objects; these schemas capture the dimension-level analysis
 * that the judgment stage needs, not recommendation-level detail.
 *
 * @module comparison-tables
 */

import { z } from "zod";

// ---------------------------------------------------------------------------
// Stage 1 — Analysis output: ComparisonTables
// ---------------------------------------------------------------------------

/** Key points extracted from a single variant for a given dimension. */
export const VariantPointsSchema = z.object({
  variant: z.string(),
  points: z.array(z.string()),
});

export type VariantPoints = z.infer<typeof VariantPointsSchema>;

/**
 * A disagreement between variants on a specific topic within a dimension.
 *
 * Classification uses the I9 Definition 4 taxonomy (EditFusion Table 2):
 * - `complementary` — both positions can coexist (union resolution)
 * - `trade-off` — mutually exclusive with legitimate merit on both sides
 * - `arbitrary` — difference without substantive justification
 * - `uncontested` — only one variant addresses the topic
 */
export const DisagreementEntrySchema = z.object({
  topic: z.string().min(1),
  positions: z.array(
    z.object({
      variant: z.string(),
      position: z.string(),
    }),
  ),
  classification: z.enum([
    "complementary",
    "trade-off",
    "arbitrary",
    "uncontested",
  ]),
});

export type DisagreementEntry = z.infer<typeof DisagreementEntrySchema>;

/** A unique insight found in only one variant. */
export const UniqueInsightSchema = z.object({
  variant: z.string(),
  insight: z.string(),
});

export type UniqueInsight = z.infer<typeof UniqueInsightSchema>;

/** Verbatim excerpt from a source plan, selected by the analysis stage. */
export const ExcerptSchema = z.object({
  variant: z.string(),
  text: z.string(),
});

export type Excerpt = z.infer<typeof ExcerptSchema>;

/**
 * Per-dimension comparison table — the core analysis unit.
 *
 * Each dimension gets one table containing: key points per variant,
 * agreements, classified disagreements, unique insights, and the
 * strongest variant with justification.
 */
export const DimensionTableSchema = z.object({
  dimension: z.string().min(1),
  keyPoints: z.array(VariantPointsSchema),
  agreements: z.array(z.string()),
  disagreements: z.array(DisagreementEntrySchema),
  uniqueInsights: z.array(UniqueInsightSchema),
  excerpts: z.array(ExcerptSchema).default([]),
  strongest: z.object({
    variant: z.string(),
    justification: z.string(),
  }),
});

export type DimensionTable = z.infer<typeof DimensionTableSchema>;

/**
 * Complete comparison tables output from the analysis stage (Session 1).
 *
 * Contains one `DimensionTable` per configured dimension. Saved as
 * `comparison-tables.json` in the run directory as an auditable artifact.
 */
export const ComparisonTablesSchema = z.object({
  dimensions: z.array(DimensionTableSchema).readonly(),
});

export type ComparisonTables = z.infer<typeof ComparisonTablesSchema>;

// ---------------------------------------------------------------------------
// Stage 2 — Judgment output: MergeRationale
// ---------------------------------------------------------------------------

/**
 * A single disagreement resolution produced by the judgment stage.
 *
 * Maps to I9 Definition 5 (TypedResolution) at the dimension/topic level.
 */
export const ResolutionEntrySchema = z.object({
  dimension: z.string().min(1),
  topic: z.string().min(1),
  classification: z.enum([
    "complementary",
    "trade-off",
    "arbitrary",
    "uncontested",
  ]),
  resolution: z.string(),
  rationale: z.string(),
  strategyApplied: z
    .enum(["union", "synthesis", "selection", "adopt"])
    .optional(),
});

export type ResolutionEntry = z.infer<typeof ResolutionEntrySchema>;

/** A cross-dimension trade-off made explicit by the judgment stage. */
export const TradeoffEntrySchema = z.object({
  description: z.string(),
  dimensionsAffected: z.array(z.string()),
});

export type TradeoffEntry = z.infer<typeof TradeoffEntrySchema>;

/**
 * Complete merge rationale from the judgment stage (Session 2).
 *
 * Captures per-disagreement resolutions, cross-dimension trade-offs,
 * and insight retention/exclusion decisions. Saved as
 * `merge-rationale.json` in the run directory.
 *
 * Feeds into I12 (content retention verification) and I15 (per-type
 * strategy routing).
 */
export const MergeRationaleSchema = z.object({
  resolutions: z.array(ResolutionEntrySchema).readonly(),
  tradeoffs: z.array(TradeoffEntrySchema).readonly(),
  retainedInsights: z
    .array(
      z.object({
        insight: z.string(),
        source: z.string(),
      }),
    )
    .readonly(),
  excludedInsights: z
    .array(
      z.object({
        insight: z.string(),
        source: z.string(),
        reason: z.string(),
      }),
    )
    .readonly(),
});

export type MergeRationale = z.infer<typeof MergeRationaleSchema>;
