// Types
export type {
  Variant,
  Plan,
  PlanMetadata,
  TokenUsage,
  PlanSet,
  ConflictClass,
  ComparisonEntry,
  MergeResult,
  MergeMetadata,
  MergeStrategyName,
  CatalogIdea,
  ConvergentTheme,
  IdeaCatalog,
  DimensionScore,
  EvalResult,
  Gap,
  PlanScore,
  VerifyGateResult,
  VerifyResult,
  PipelineConfig,
  PipelineResult,
  DiversityResult,
  RetentionReport,
  InsightCheck,
  InsightStatus,
  ResolutionCheck,
} from "./types/index.js";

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
} from "./types/index.js";

// Config schemas (for runtime validation)
export {
  GenerateConfigSchema,
  MergeConfigSchema,
  VariantSchema,
  DimensionSchema,
  MergeStrategySchema,
} from "./types/config.js";
export type { GenerateConfig, MergeConfig } from "./types/config.js";

// Idea-catalog schemas (preserve strategy output, for runtime validation)
export {
  CatalogIdeaSchema,
  ConvergentThemeSchema,
  IdeaCatalogSchema,
} from "./types/idea-catalog.js";

// Lens catalog (ISO 25010 + ATAM grounded)
export {
  LensDefinitionSchema,
  LensCategorySchema,
  LENS_CATALOG,
  getLens,
  DEFAULT_LENS_IDS,
} from "./generate/lens-catalog.js";
export type { LensDefinition } from "./generate/lens-catalog.js";
export { resolveVariantGuidance } from "./generate/prompt-builder.js";

// Two-stage merge types (iCodeReviewer-inspired)
export {
  ExcerptSchema,
  ComparisonTablesSchema,
  DimensionTableSchema,
  MergeRationaleSchema,
} from "./types/comparison-tables.js";
export type {
  Excerpt,
  ComparisonTables,
  DimensionTable,
  MergeRationale,
} from "./types/comparison-tables.js";

// Formal merge types (EditFusion/BSM)
export {
  RecommendationSchema,
  DisagreementTypeSchema,
  DisagreementSchema,
  TypedResolutionSchema,
  DimensionAnalysisSchema,
  MergeFormalResultSchema,
} from "./types/merge-formal.js";

// Diversity types
export { DiversityResultSchema } from "./types/diversity.js";

// Retention report types (I12 Gate 5)
export {
  RetentionReportSchema,
  InsightStatusSchema,
  InsightCheckSchema,
  ResolutionCheckSchema,
} from "./types/retention-report.js";

export type {
  Recommendation,
  DisagreementType,
  Disagreement,
  TypedResolution,
  DimensionAnalysis,
  MergeFormalResult,
} from "./types/merge-formal.js";

// Pipeline utilities
export {
  writePlanSet,
  readPlanSet,
  writeMergeResult,
  writeEvalResult,
  readEvalResult,
  writeVerifyResult,
  writePreMortemResult,
  writeDiversityResult,
  readDiversityResult,
  writeRetentionReport,
  loadMcpConfig,
  resolveGenerateConfig,
  resolveMergeConfig,
  NdjsonLogger,
} from "./pipeline/index.js";

// Generate
export { generate } from "./generate/index.js";
export type { GenerateOptions } from "./generate/index.js";

// Merge
export { merge } from "./merge/index.js";
export type { MergeStrategy } from "./merge/index.js";

// Interactive merge
export {
  launchInteractiveMerge,
  writeInteractivePrompt,
  buildInteractiveArgs,
  buildInteractiveEnv,
} from "./merge/interactive.js";
export type { InteractiveMergeOptions } from "./merge/interactive.js";

// Evaluate
export { evaluate } from "./evaluate/index.js";
export type { EvaluateOptions } from "./evaluate/index.js";
export {
  computePairwiseJaccard,
  extractHeadings,
  computeJaccard,
} from "./evaluate/jaccard.js";
export type { JaccardResult, JaccardPair } from "./evaluate/jaccard.js";
export {
  computeShannonEntropy,
  extractOrderedWords,
  computeNormalizedEntropy,
} from "./evaluate/entropy.js";
export type { EntropyResult } from "./evaluate/entropy.js";
export { measureDiversity } from "./evaluate/diversity.js";

// Provenance markers
export { measureProvenance } from "./evaluate/provenance.js";
export type { ProvenanceResult } from "./evaluate/provenance.js";

// Deliberation density
export { measureDeliberation } from "./evaluate/deliberation.js";
export type { DeliberationResult } from "./evaluate/deliberation.js";

// Gemini cross-family judge
export {
  geminiJudge,
  fillJudgePrompt,
  extractJsonFromResponse,
  loadEnvFile,
} from "./evaluate/gemini-judge.js";
export type {
  GeminiJudgeResponse,
  GeminiDimensionScores,
  GeminiJudgeOptions,
} from "./evaluate/gemini-judge.js";

// GPT cross-family judge
export { gptJudge } from "./evaluate/gpt-judge.js";
export type {
  GptJudgeResponse,
  GptDimensionScores,
  GptJudgeOptions,
} from "./evaluate/gpt-judge.js";

// Multi-family judge
export {
  runMultiFamilyJudge,
  sumScores,
  computeAgreement,
  buildSummary,
} from "./evaluate/multi-family-judge.js";
export type {
  FamilyJudgeResult,
  MultiFamilyResult,
  MultiFamilyOptions,
} from "./evaluate/multi-family-judge.js";

// Selection ceiling (disagreement distribution)
export {
  computeRunDistribution,
  aggregateDistributions,
  formatDistributionTable,
  loadRationaleFromDir,
} from "./evaluate/selection-ceiling.js";
export type {
  RunDistribution,
  AggregateReport,
} from "./evaluate/selection-ceiling.js";

// Verify
export { verify } from "./verify/index.js";
export type { VerifyOptions } from "./verify/index.js";
export { runPreMortem, parsePreMortemResponse } from "./verify/pre-mortem.js";
export type {
  PreMortemResult,
  PreMortemScenario,
  PreMortemOptions,
} from "./verify/pre-mortem.js";

// Log analysis
export { analyzeSessionLog, jaccardOverlap } from "./evaluate/log-analyzer.js";
export type { LogAnalysis } from "./evaluate/log-analyzer.js";

// CheckEval binary checklist evaluation
export {
  generateChecklistItems,
  mergeChecklistItems,
  evaluatePlanWithChecklist,
  parseChecklistResponse,
  computeChecklistStats,
  CHECKLIST_CATEGORIES,
  GENERATION_PROMPT,
  MERGE_PROMPT,
  JUDGE_PROMPT_TEMPLATE,
} from "./evaluate/checkeval.js";
export type {
  ChecklistItem,
  Checklist,
  ChecklistAnswer,
  ChecklistResult,
  ChecklistStats,
} from "./evaluate/checkeval.js";

// Expert-form simulation evaluator (Tier 4)
export {
  buildChecklistJudgePrompt,
  buildPreferenceJudgePrompt,
  buildCritiqueJudgePrompt,
  parseChecklistVerdict,
  computeScores as computeExpertScores,
  runExpertFormEvaluation,
} from "./evaluate/expert-form-evaluator.js";
export type {
  ExpertFormInput,
  ExpertFormOutput,
  ChecklistVerdict,
  PreferenceAnswer,
  ExpertPlanScore,
  Verdict,
} from "./evaluate/expert-form-evaluator.js";

// Expert-form comparison (human vs LLM)
export {
  compareWithHuman,
  computeCohensKappa,
} from "./evaluate/expert-form-comparison.js";
export type {
  ItemAgreement,
  HumanVsLLMComparison,
  PreferenceAgreement,
} from "./evaluate/expert-form-comparison.js";

// Pipeline
export { runPipeline } from "./pipeline/run.js";
export type { RunOptions } from "./pipeline/run.js";
