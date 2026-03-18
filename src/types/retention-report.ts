/**
 * Zod schemas for the content retention verification report (I12 Gate 5).
 *
 * Gate 5 checks whether specific insights from source plans survived the
 * merge by comparing the structured intermediate representation (comparison
 * tables from I11 Stage 1) against the merged plan output.
 *
 * Three metrics quantify retention quality:
 * - **retentionRate**: fraction of unique insights retained or transformed
 * - **minorityPreservationRate**: fraction of non-strongest-variant insights retained
 * - **resolutionComplianceRate**: fraction of disagreements resolved per claimed type
 *
 * @see iCodeReviewer (Peng et al., ASE 2025) section 3.3 — re-confirmation
 * @module retention-report
 */

import { z } from "zod";

/** Per-insight survival status after the merge */
export const InsightStatusSchema = z.enum(["retained", "lost", "transformed"]);

export type InsightStatus = z.infer<typeof InsightStatusSchema>;

/** Result of checking one unique insight against the merged plan */
export const InsightCheckSchema = z.object({
  insight: z.string(),
  source: z.string(),
  status: InsightStatusSchema,
  location: z.string().optional(),
  explanation: z.string().optional(),
  severity: z.enum(["critical", "minor"]).optional(),
});

export type InsightCheck = z.infer<typeof InsightCheckSchema>;

/** Result of checking one disagreement resolution for type compliance */
export const ResolutionCheckSchema = z.object({
  dimension: z.string(),
  topic: z.string(),
  classification: z.enum([
    "complementary",
    "trade-off",
    "arbitrary",
    "uncontested",
  ]),
  compliant: z.boolean(),
  finding: z.string(),
});

export type ResolutionCheck = z.infer<typeof ResolutionCheckSchema>;

/** Complete retention verification report produced by Gate 5 */
export const RetentionReportSchema = z.object({
  insights: z.array(InsightCheckSchema),
  resolutionChecks: z.array(ResolutionCheckSchema),
  retentionRate: z.number().min(0).max(1),
  minorityPreservationRate: z.number().min(0).max(1),
  resolutionComplianceRate: z.number().min(0).max(1),
  summary: z.string(),
});

export type RetentionReport = z.infer<typeof RetentionReportSchema>;
