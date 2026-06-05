import type { DiversityResult } from "./diversity.js";
import type { PlanSet } from "./plan.js";
import type { MergeResult } from "./merge-result.js";
import type { GenerateConfig, MergeConfig } from "./config.js";
import type { EvalResult, VerifyResult } from "./evaluation.js";

export interface PipelineConfig {
  readonly generate: GenerateConfig;
  readonly merge: MergeConfig;
}

/**
 * Lightweight pre-mortem result shape — kept here (rather than imported
 * from verify/pre-mortem) so the pipeline types module stays free of
 * runtime dependencies. The full PreMortemResult lives in
 * src/verify/pre-mortem.ts.
 */
export interface PipelinePreMortem {
  readonly scenarios: readonly {
    readonly failure: string;
    readonly section: string;
    readonly mitigation: string;
  }[];
  readonly markdown: string;
}

export interface PipelineResult {
  readonly planSet: PlanSet;
  readonly mergeResult: MergeResult;
  readonly evalResult?: EvalResult;
  readonly verifyResult?: VerifyResult;
  readonly diversityResult?: DiversityResult;
  readonly preMortemResult?: PipelinePreMortem;
}
