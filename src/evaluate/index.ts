import { query } from "@anthropic-ai/claude-agent-sdk";
import type { PlanSet } from "../types/plan.js";
import type { MergeConfig } from "../types/config.js";
import type { EvalResult } from "../types/evaluation.js";
import type { OnStatusMessage } from "../monitor/types.js";
import { NdjsonLogger } from "../pipeline/logger.js";
import { SessionProgress } from "../pipeline/progress.js";
import { buildEvalPrompt } from "./prompt-builder.js";
import { parseEvalResponse, buildEvalResult } from "./scorer.js";
import { computePairwiseJaccard } from "./jaccard.js";
import { HAIKU_DEFAULT } from "../types/models.js";
import { isAssistant, collectAssistantText } from "../lib/sdk-helpers.js";

/** Default model for evaluation sessions — cheap haiku for cost efficiency */
export const DEFAULT_EVAL_MODEL = HAIKU_DEFAULT;

import type { EffortLevel } from "../types/config.js";

export interface EvaluateOptions {
  readonly model?: string;
  /**
   * Reasoning effort for the evaluate session. Overrides
   * `MergeConfig.evalEffort` when set. Default 'low' (judges are
   * cheap and don't need deep reasoning).
   */
  readonly effort?: EffortLevel;
  readonly signal?: AbortSignal;
  readonly onStatusMessage?: OnStatusMessage;
}

/**
 * Run an LLM evaluation session over a PlanSet and return structured EvalResult.
 *
 * Builds an eval prompt, runs a lightweight Claude session, parses the JSON
 * response, and aggregates dimension scores using the configured consensus method.
 */
export async function evaluate(
  planSet: PlanSet,
  config: MergeConfig,
  options: EvaluateOptions = {},
): Promise<EvalResult> {
  const model = options.model ?? DEFAULT_EVAL_MODEL;
  const effort = options.effort ?? config.evalEffort;
  const prompt = buildEvalPrompt(planSet.plans, config);

  const phase = options.onStatusMessage?.currentPhase?.();
  const logger = new NdjsonLogger(
    `${planSet.runDir}/eval-session.ndjson`,
    phase,
  );

  const abortController = new AbortController();
  if (options.signal) {
    options.signal.addEventListener("abort", () => abortController.abort(), {
      once: true,
    });
  }

  let responseText = "";
  const progress = new SessionProgress("evaluate");

  try {
    for await (const msg of query({
      prompt,
      options: {
        title: "cpc:evaluate",
        model,
        fallbackModel: config.fallbackModel,
        maxTurns: 3,
        effort,
        tools: [],
        permissionMode: "bypassPermissions" as const,
        allowDangerouslySkipPermissions: true,
        settingSources: config.settingSources,
        persistSession: false,
        abortController,
        env: {
          ...process.env,
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16000",
          CLAUDECODE: "",
        },
      },
    })) {
      progress.onMessage(msg);
      options.onStatusMessage?.("evaluate", msg);
      await logger.write(msg);

      // Collect text from assistant messages
      if (isAssistant(msg)) {
        const textBlocks = collectAssistantText(msg);
        if (textBlocks) {
          responseText += textBlocks;
        }
      }
    }
  } finally {
    await logger.close();
  }

  const jaccard = computePairwiseJaccard(planSet.plans);
  if (jaccard.warning) {
    console.warn(
      `Warning: ${jaccard.warning} (mean=${jaccard.mean.toFixed(3)})`,
    );
  }

  const rawResponse = parseEvalResponse(responseText);
  return { ...buildEvalResult(rawResponse, config.evalConsensus), jaccard };
}

// Entropy (extracted from test helpers in I2)
export {
  computeShannonEntropy,
  extractOrderedWords,
  computeNormalizedEntropy,
} from "./entropy.js";
export type { EntropyResult } from "./entropy.js";

// Diversity measurement
export { measureDiversity } from "./diversity.js";
