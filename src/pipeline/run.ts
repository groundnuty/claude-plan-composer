import { generate } from "../generate/index.js";
import type { GenerateOptions } from "../generate/index.js";
import { merge } from "../merge/index.js";
import { evaluate } from "../evaluate/index.js";
import type { EvaluateOptions } from "../evaluate/index.js";
import { verify } from "../verify/index.js";
import type { VerifyOptions } from "../verify/index.js";
import { runPreMortem } from "../verify/pre-mortem.js";
import type {
  PreMortemOptions,
  PreMortemResult,
} from "../verify/pre-mortem.js";
import { archivePriorVerifyOutputs } from "../verify/archive.js";
import {
  writePlanSet,
  writeMergeResult,
  writeEvalResult,
  writeVerifyResult,
  writeDiversityResult,
  writePreMortemResult,
} from "./io.js";
import { measureDiversity } from "../evaluate/diversity.js";
import type { OnStatusMessage } from "../monitor/types.js";
import { NdjsonLogger } from "./logger.js";
import type { GenerateConfig, MergeConfig } from "../types/config.js";
import type { PipelineResult } from "../types/pipeline.js";

export interface RunOptions {
  readonly generateOptions: GenerateOptions;
  readonly evaluateOptions?: EvaluateOptions;
  readonly verifyOptions?: VerifyOptions;
  /** Pre-mortem options (only consulted when both `verify` and `preMortem` are true). */
  readonly preMortemOptions?: PreMortemOptions;
  readonly skipEval?: boolean;
  readonly verify?: boolean;
  /**
   * Run pre-mortem failure-scenario analysis after a successful verify.
   * Implies `verify: true` semantically — set both to enable.
   */
  readonly preMortem?: boolean;
  /**
   * Archive any prior verify/pre-mortem outputs into `verify-iter-N/`
   * before running the new verify. Default: true when `verify` is set.
   * No-op on the first run.
   */
  readonly archivePriorOutputs?: boolean;
  readonly signal?: AbortSignal;
  readonly onStatusMessage?: OnStatusMessage;
}

/**
 * Run the full pipeline: generate → evaluate → merge → verify.
 */
export async function runPipeline(
  genConfig: GenerateConfig,
  mergeConfig: MergeConfig,
  options: RunOptions,
): Promise<PipelineResult> {
  // Step 1: Generate plans
  const planSet = await generate(genConfig, {
    ...options.generateOptions,
    signal: options.signal,
  });

  // Step 2: Persist generated plans
  await writePlanSet(planSet, planSet.runDir);

  // Step 3: Measure diversity (always runs, even with skipEval)
  const diversityResult = measureDiversity(
    planSet.plans,
    genConfig.diversityThreshold,
  );
  await writeDiversityResult(diversityResult, planSet.runDir);

  // Log diversity metrics to NDJSON (spec: { type: "diversity", ...result })
  const diversityLogger = new NdjsonLogger(
    `${planSet.runDir}/diversity.ndjson`,
  );
  await diversityLogger.write({ type: "diversity", ...diversityResult });
  await diversityLogger.close();

  if (diversityResult.warning) {
    options.onStatusMessage?.("diversity", {
      type: "diversity_warning",
      message: diversityResult.warning,
    });
  }

  // Step 4: Evaluate plans (optional — skipped when skipEval is true)
  let evalResult = undefined;
  if (!options.skipEval) {
    evalResult = await evaluate(planSet, mergeConfig, {
      // mergeConfig.evalEffort is the default; explicit evaluateOptions.effort
      // overrides it (callers can dial up per-invocation).
      effort: mergeConfig.evalEffort,
      ...options.evaluateOptions,
      signal: options.signal,
    });
    await writeEvalResult(evalResult, planSet.runDir);
  }

  // Step 5: Merge plans (pass evalResult for eval-informed merging)
  const mergeResult = await merge(planSet, mergeConfig, { evalResult });

  // Step 6: Persist merge result
  await writeMergeResult(mergeResult, planSet.runDir);

  // Step 7: Verify merged plan (optional — enabled when verify flag is set).
  // The verify gates (consistency/completeness/actionability) assume a single
  // converged plan; they are meaningless against a preserve idea-catalog, which
  // is intentionally divergent. Skip verify for the preserve strategy.
  let verifyResult = undefined;
  let preMortemResult: PreMortemResult | undefined = undefined;
  if (options.verify && mergeResult.strategy === "preserve") {
    options.onStatusMessage?.("verify", {
      type: "skipped",
      reason:
        "verify is not applicable to the preserve strategy (idea catalog)",
    });
  } else if (options.verify) {
    // Archive prior verify/pre-mortem outputs into verify-iter-N/ so a
    // second `cpc run --verify` doesn't clobber the first iteration's
    // outputs. No-op on the first run. Opt out via archivePriorOutputs=false.
    if (options.archivePriorOutputs !== false) {
      const archived = await archivePriorVerifyOutputs(planSet.runDir);
      if (archived !== null) {
        options.onStatusMessage?.("verify", {
          type: "archive",
          path: archived,
        });
      }
    }

    verifyResult = await verify(mergeResult, planSet, {
      // mergeConfig.verifyEffort is the default; explicit verifyOptions.effort
      // overrides it (callers can downgrade for cheaper post-merge sanity checks).
      effort: mergeConfig.verifyEffort,
      ...options.verifyOptions,
      signal: options.signal,
    });
    await writeVerifyResult(verifyResult, planSet.runDir);

    // Pre-mortem failure-scenario analysis runs only when both --verify
    // and --pre-mortem are set. Reuses verifyOptions.model unless
    // preMortemOptions override it.
    if (options.preMortem) {
      const pmOpts: PreMortemOptions = {
        model: options.preMortemOptions?.model ?? options.verifyOptions?.model,
        effort:
          options.preMortemOptions?.effort ??
          options.verifyOptions?.effort ??
          mergeConfig.verifyEffort,
        signal: options.signal,
        onStatusMessage: options.onStatusMessage,
        ...options.preMortemOptions,
      };
      preMortemResult = await runPreMortem(
        mergeResult.content,
        planSet.runDir,
        pmOpts,
      );
      await writePreMortemResult(preMortemResult, planSet.runDir);
    }
  }

  return {
    planSet,
    mergeResult,
    evalResult,
    verifyResult,
    diversityResult,
    preMortemResult,
  };
}
