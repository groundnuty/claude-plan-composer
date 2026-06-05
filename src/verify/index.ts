import { query } from "@anthropic-ai/claude-agent-sdk";
import type { PlanSet } from "../types/plan.js";
import type { MergeResult } from "../types/merge-result.js";
import type { VerifyGateResult, VerifyResult } from "../types/evaluation.js";
import type { RetentionReport } from "../types/retention-report.js";
import type { OnStatusMessage } from "../monitor/types.js";
import type { SourcePlanRef } from "./prompt-builder.js";
import {
  buildVerifyPrompt,
  buildRetentionVerifyPrompt,
} from "./prompt-builder.js";
import { parseVerifyResponse, parseRetentionResponse } from "./gates.js";
import { NdjsonLogger } from "../pipeline/logger.js";
import type { PhaseEvent } from "../pipeline/logger.js";
import { SessionProgress } from "../pipeline/progress.js";
import { writeRetentionReport } from "../pipeline/io.js";
import { SONNET_DEFAULT } from "../types/models.js";

/** Default model for verification sessions — sonnet for quality assessment */
export const DEFAULT_VERIFY_MODEL = SONNET_DEFAULT;

import type { EffortLevel } from "../types/config.js";

export interface VerifyOptions {
  readonly model?: string;
  /**
   * Reasoning effort for the verify session. Default 'high' (verify
   * is quality-critical). Callers can pass `MergeConfig.verifyEffort`
   * or override per-invocation.
   */
  readonly effort?: EffortLevel;
  readonly signal?: AbortSignal;
  readonly onStatusMessage?: OnStatusMessage;
}

/** Collect assistant text from an Agent SDK message stream */
function collectAssistantText(msg: any): string {
  if (msg.type === "assistant" && "message" in msg && msg.message?.content) {
    const textBlocks: string = msg.message.content
      .filter((b: any) => b.type === "text")
      .map((b: any) => b.text as string)
      .join("\n");
    return textBlocks || "";
  }
  return "";
}

/**
 * Run an LLM verification session over a MergeResult against its source PlanSet.
 *
 * Checks the merged plan against four quality gates: CONSISTENCY, COMPLETENESS,
 * ACTIONABILITY, and FACTUAL_ACCURACY. When `mergeResult.comparisonTables` is
 * defined (two-stage merge), also runs Gate 5: CONTENT_RETENTION in a separate
 * LLM session. Returns a structured VerifyResult with per-gate results and an
 * overall pass/fail determination.
 */
export async function verify(
  mergeResult: MergeResult,
  planSet: PlanSet,
  options: VerifyOptions = {},
): Promise<VerifyResult> {
  const model = options.model ?? DEFAULT_VERIFY_MODEL;
  const effort = options.effort ?? "high";

  const sourcePlans: readonly SourcePlanRef[] = planSet.plans.map((plan) => ({
    name: plan.variant.name,
    content: plan.content,
  }));

  const prompt = buildVerifyPrompt(mergeResult.content, sourcePlans);

  const phase = options.onStatusMessage?.currentPhase?.();
  const logger = new NdjsonLogger(
    `${planSet.runDir}/verify-session.ndjson`,
    phase,
  );

  const abortController = new AbortController();
  if (options.signal) {
    options.signal.addEventListener("abort", () => abortController.abort(), {
      once: true,
    });
  }

  let responseText = "";
  const progress = new SessionProgress("verify");

  try {
    for await (const msg of query({
      prompt,
      options: {
        title: "cpc:verify:gates",
        model,
        maxTurns: 10,
        effort,
        tools: ["WebSearch"],
        permissionMode: "bypassPermissions" as const,
        allowDangerouslySkipPermissions: true,
        settingSources: [],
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
      options.onStatusMessage?.("verify", msg);
      await logger.write(msg);
      responseText += collectAssistantText(msg);
    }
  } finally {
    await logger.close();
  }

  const baseResult = parseVerifyResponse(responseText);

  // Gate 5: Content Retention (only when comparison tables available)
  if (mergeResult.comparisonTables) {
    const { retentionReport, retentionGate } = await runRetentionGate(
      mergeResult,
      sourcePlans,
      planSet.runDir,
      model,
      effort,
      options,
      phase,
    );

    return {
      ...baseResult,
      retentionReport,
      retentionGate,
    };
  }

  return baseResult;
}

/**
 * Run Gate 5 (content retention) in a separate LLM session.
 *
 * Per Huang et al. (ICLR 2024), self-correction without external feedback
 * doesn't work — verification must run in a separate session from the merge.
 */
async function runRetentionGate(
  mergeResult: MergeResult,
  sourcePlans: readonly SourcePlanRef[],
  runDir: string,
  model: string,
  effort: EffortLevel,
  options: VerifyOptions,
  phase: PhaseEvent | undefined,
): Promise<{
  readonly retentionReport: RetentionReport;
  readonly retentionGate: VerifyGateResult;
}> {
  const retentionPrompt = buildRetentionVerifyPrompt(
    mergeResult.comparisonTables!,
    mergeResult.content,
    sourcePlans,
    mergeResult.rationale,
  );

  const retentionLogger = new NdjsonLogger(
    `${runDir}/retention-verify-session.ndjson`,
    phase,
  );

  const retentionAbortController = new AbortController();
  if (options.signal) {
    options.signal.addEventListener(
      "abort",
      () => retentionAbortController.abort(),
      { once: true },
    );
  }

  let retentionText = "";
  const retentionProgress = new SessionProgress("retention-verify");

  try {
    for await (const msg of query({
      prompt: retentionPrompt,
      options: {
        title: "cpc:verify:retention",
        model,
        maxTurns: 5,
        effort,
        permissionMode: "bypassPermissions" as const,
        allowDangerouslySkipPermissions: true,
        settingSources: [],
        persistSession: false,
        abortController: retentionAbortController,
        env: {
          ...process.env,
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16000",
          CLAUDECODE: "",
        },
      },
    })) {
      retentionProgress.onMessage(msg);
      options.onStatusMessage?.("verify", msg);
      await retentionLogger.write(msg);
      retentionText += collectAssistantText(msg);
    }
  } finally {
    await retentionLogger.close();
  }

  const retentionReport = parseRetentionResponse(retentionText);

  // Write retention report to disk
  await writeRetentionReport(retentionReport, runDir);

  // Determine pass: retention rate >= 0.7 as a reasonable threshold
  const pass = retentionReport.retentionRate >= 0.7;

  const findings: readonly string[] = [
    `Retention rate: ${(retentionReport.retentionRate * 100).toFixed(1)}%`,
    `Minority preservation rate: ${(retentionReport.minorityPreservationRate * 100).toFixed(1)}%`,
    `Resolution compliance rate: ${(retentionReport.resolutionComplianceRate * 100).toFixed(1)}%`,
    retentionReport.summary,
  ];

  const retentionGate: VerifyGateResult = {
    gate: "content_retention",
    pass,
    findings,
  };

  return { retentionReport, retentionGate };
}
