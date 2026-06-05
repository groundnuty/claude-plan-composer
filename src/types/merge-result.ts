import type { TokenUsage } from "./plan.js";
import type { ComparisonTables, MergeRationale } from "./comparison-tables.js";
import type { IdeaCatalog } from "./idea-catalog.js";

export type ConflictClass =
  | "genuine-tradeoff"
  | "complementary"
  | "arbitrary-divergence";

export interface ComparisonEntry {
  readonly dimension: string;
  readonly winner: string;
  readonly classification: ConflictClass;
  readonly justification: string;
}

export type MergeStrategyName =
  | "simple"
  | "agent-teams"
  | "subagent-debate"
  | "preserve";

export interface MergeResult {
  readonly content: string;
  readonly comparison: readonly ComparisonEntry[];
  readonly strategy: MergeStrategyName;
  readonly metadata: MergeMetadata;
  /** Stage 1 output: per-dimension comparison tables (when mergeStages=2) */
  readonly comparisonTables?: ComparisonTables;
  /** Stage 2 output: per-disagreement resolution rationale (when mergeStages=2) */
  readonly rationale?: MergeRationale;
  /** Per-stage metadata breakdown: [analysis, judgment] (when mergeStages=2) */
  readonly stageMetadata?: readonly [MergeMetadata, MergeMetadata];
  /**
   * Preserved idea catalog (when strategy="preserve"). The distinct ideas
   * across all variants, kept divergent rather than merged into one plan.
   */
  readonly ideaCatalog?: IdeaCatalog;
}

export interface MergeMetadata {
  readonly model: string;
  readonly turns: number;
  readonly durationMs: number;
  readonly durationApiMs: number;
  readonly tokenUsage: TokenUsage;
  readonly costUsd: number;
  readonly stopReason: string | null;
  readonly sessionId: string;
  readonly sourcePlans: number;
  readonly teammateMetrics?: Record<string, TokenUsage>;
  readonly totalCostUsd: number;
}
