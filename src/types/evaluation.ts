/** Types for Phase C — evaluate + verify */

import type { JaccardResult } from "../evaluate/jaccard.js";
import type { RetentionReport } from "./retention-report.js";

export interface DimensionScore {
  readonly dimension: string;
  readonly pass?: boolean; // binary mode
  readonly score?: number; // likert mode (1-5)
  readonly critique: string;
}

export interface Gap {
  readonly dimension: string;
  readonly description: string;
}

export interface PlanScore {
  readonly variantName: string;
  readonly dimensions: readonly DimensionScore[];
}

export interface EvalResult {
  readonly scores: readonly DimensionScore[];
  readonly summary: string;
  readonly planScores: readonly PlanScore[];
  readonly gaps: readonly Gap[];
  readonly convergence: number;
  readonly jaccard?: JaccardResult;
}

export interface VerifyGateResult {
  readonly gate:
    | "consistency"
    | "completeness"
    | "actionability"
    | "factual_accuracy"
    | "content_retention";
  readonly pass: boolean;
  readonly findings: readonly string[];
}

export interface VerifyResult {
  readonly gates: readonly VerifyGateResult[];
  readonly pass: boolean;
  readonly report: string;
  /** Content retention report from Gate 5 (only when comparisonTables available) */
  readonly retentionReport?: RetentionReport;
  /** Gate 5 result entry (only when comparisonTables available) */
  readonly retentionGate?: VerifyGateResult;
}
