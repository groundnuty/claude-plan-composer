export type {
  Variant,
  Plan,
  PlanMetadata,
  TokenUsage,
  PlanSet,
} from "./plan.js";
export type {
  ConflictClass,
  ComparisonEntry,
  MergeResult,
  MergeMetadata,
  MergeStrategyName,
} from "./merge-result.js";
export type {
  CatalogIdea,
  ConvergentTheme,
  IdeaCatalog,
} from "./idea-catalog.js";
export {
  CatalogIdeaSchema,
  ConvergentThemeSchema,
  IdeaCatalogSchema,
} from "./idea-catalog.js";
export type {
  Recommendation,
  DisagreementType,
  Disagreement,
  TypedResolution,
  DimensionAnalysis,
  MergeFormalResult,
} from "./merge-formal.js";
export type {
  DimensionScore,
  EvalResult,
  Gap,
  PlanScore,
  VerifyGateResult,
  VerifyResult,
} from "./evaluation.js";
export type { PipelineConfig, PipelineResult } from "./pipeline.js";
export type { DiversityResult } from "./diversity.js";
export type {
  RetentionReport,
  InsightCheck,
  InsightStatus,
  ResolutionCheck,
} from "./retention-report.js";
export {
  CpcError,
  ConfigValidationError,
  PlanExtractionError,
  VariantError,
  MergeError,
  AllVariantsFailedError,
  IncompatibleFlagsError,
  MissingBasePromptError,
  PlanTooSmallError,
  LensGenerationError,
  EvalParseError,
  VerifyParseError,
} from "./errors.js";
