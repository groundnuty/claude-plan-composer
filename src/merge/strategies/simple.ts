import * as fs from "node:fs/promises";
import * as path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { MergeResult, MergeMetadata } from "../../types/merge-result.js";
import type { PlanSet } from "../../types/plan.js";
import type { TokenUsage } from "../../types/plan.js";
import type { MergeConfig } from "../../types/config.js";
import type { EvalResult } from "../../types/evaluation.js";
import type { ComparisonTables, MergeRationale } from "../../types/comparison-tables.js";
import { ComparisonTablesSchema, MergeRationaleSchema } from "../../types/comparison-tables.js";
import { MergeError } from "../../types/errors.js";
import { NdjsonLogger } from "../../pipeline/logger.js";
import { SessionProgress } from "../../pipeline/progress.js";
import type { OnStatusMessage } from "../../monitor/types.js";
import type { MergeStrategy } from "../strategy.js";
import { buildMergePrompt, buildAnalysisPrompt, buildJudgmentPrompt } from "../prompt-builder.js";
import {
  computeDisagreementDistribution,
  computeStrategyCompliance,
  totalDisagreements,
  formatDistributionLog,
  formatComplianceLog,
} from "../distribution-logging.js";

export class SimpleStrategy implements MergeStrategy {
  readonly name = "simple" as const;

  async merge(
    plans: PlanSet,
    config: MergeConfig,
    mergePlanPath: string,
    evalResult?: EvalResult,
    onStatusMessage?: OnStatusMessage,
  ): Promise<MergeResult> {
    if (config.mergeStages === 2 && config.holistic) {
      console.error(
        "Warning: holistic mode incompatible with two-stage merge — falling back to single-stage",
      );
    } else if (config.mergeStages === 2) {
      return this.mergeTwoStage(plans, config, mergePlanPath, evalResult, onStatusMessage);
    }

    const prompt = buildMergePrompt(plans, config, mergePlanPath, evalResult);
    const logPath = mergePlanPath.replace(/\.md$/, ".log");
    const phase = onStatusMessage?.currentPhase?.();
    const logger = new NdjsonLogger(logPath, phase);

    const messages: unknown[] = [];
    const progress = new SessionProgress("merge:simple");

    try {
      for await (const msg of query({
        prompt,
        options: {
          model: config.model,
          maxTurns: config.maxTurns,
          maxBudgetUsd: config.budgetUsd,
          tools: ["Read", "Write", "Glob", "Grep"],
          permissionMode: "bypassPermissions",
          allowDangerouslySkipPermissions: true,
          cwd: config.workDir || undefined,
          settingSources: config.settingSources,
          mcpServers:
            Object.keys(config.mcpServers).length > 0
              ? config.mcpServers
              : undefined,
          strictMcpConfig: config.strictMcp,
          persistSession: false,
          systemPrompt: config.systemPrompt,
          env: {
            ...process.env,
            CLAUDE_CODE_MAX_OUTPUT_TOKENS: "128000",
            CLAUDECODE: "",
          },
        },
      })) {
        messages.push(msg);
        progress.onMessage(msg);
        onStatusMessage?.(`merge-${this.name}`, msg);
        await logger.write(msg);
      }
    } finally {
      await logger.close();
    }

    // Extract result
    const resultMsg = messages.find(
      (m: any) => m.type === "result" && m.subtype === "success",
    ) as any;

    if (!resultMsg) {
      const errorMsg = messages.find((m: any) => m.type === "result") as any;
      const reason = errorMsg?.terminal_reason;
      const subtype = errorMsg?.subtype;
      const detail = reason
        ? ` (terminal_reason=${reason}, subtype=${subtype ?? "unknown"})`
        : "";
      throw new MergeError(
        `Merge session did not produce a success result${detail}`,
      );
    }

    // Read merged plan from disk
    let content: string;
    try {
      content = await fs.readFile(mergePlanPath, "utf-8");
    } catch {
      throw new MergeError(
        `Merge session did not write the merged plan file at ${mergePlanPath}`,
      );
    }

    const modelKeys = Object.keys(resultMsg.modelUsage ?? {});
    const firstModel = modelKeys[0] ?? "unknown";
    const modelUsage = resultMsg.modelUsage?.[firstModel];

    const metadata: MergeMetadata = {
      model: firstModel,
      turns: resultMsg.num_turns ?? 0,
      durationMs: resultMsg.duration_ms ?? 0,
      durationApiMs: resultMsg.duration_api_ms ?? 0,
      tokenUsage: {
        inputTokens: modelUsage?.inputTokens ?? 0,
        outputTokens: modelUsage?.outputTokens ?? 0,
        cacheReadInputTokens: modelUsage?.cacheReadInputTokens ?? 0,
        cacheCreationInputTokens: modelUsage?.cacheCreationInputTokens ?? 0,
        costUsd: modelUsage?.costUSD ?? 0,
      },
      costUsd: resultMsg.total_cost_usd ?? 0,
      stopReason: resultMsg.stop_reason ?? null,
      sessionId: resultMsg.session_id ?? "",
      sourcePlans: plans.plans.length,
      totalCostUsd: resultMsg.total_cost_usd ?? 0,
    };

    return {
      content,
      comparison: [], // TODO: extract from content or separate JSON
      strategy: this.name,
      metadata,
    };
  }

  /**
   * Two-stage merge flow (I11): analysis session then judgment session.
   *
   * Session 1 (Analysis): extracts per-dimension comparison tables.
   * Session 2 (Judgment): consumes tables (NOT original plans), produces merged plan + rationale.
   */
  private async mergeTwoStage(
    plans: PlanSet,
    config: MergeConfig,
    mergePlanPath: string,
    evalResult?: EvalResult,
    onStatusMessage?: OnStatusMessage,
  ): Promise<MergeResult> {
    const runDir = path.dirname(mergePlanPath);
    const comparisonTablesPath = path.resolve(runDir, "comparison-tables.json");
    const rationaleOutputPath = path.resolve(runDir, "merge-rationale.json");

    const sdkOptions = {
      model: config.model,
      maxTurns: config.maxTurns,
      maxBudgetUsd: config.budgetUsd,
      tools: ["Read", "Write", "Glob", "Grep"],
      permissionMode: "bypassPermissions" as const,
      allowDangerouslySkipPermissions: true,
      cwd: config.workDir || undefined,
      settingSources: config.settingSources,
      mcpServers:
        Object.keys(config.mcpServers).length > 0
          ? config.mcpServers
          : undefined,
      strictMcpConfig: config.strictMcp,
      persistSession: false,
      systemPrompt: config.systemPrompt,
      env: {
        ...process.env,
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: "128000",
        CLAUDECODE: "",
      },
    };

    // -----------------------------------------------------------------------
    // Session 1: Analysis
    // -----------------------------------------------------------------------
    const analysisPrompt = buildAnalysisPrompt(plans, config, comparisonTablesPath, evalResult);
    const analysisLogPath = comparisonTablesPath.replace(/\.json$/, ".log");
    const analysisPhase = onStatusMessage?.currentPhase?.();
    const analysisLogger = new NdjsonLogger(analysisLogPath, analysisPhase);
    const analysisMessages: unknown[] = [];
    const analysisProgress = new SessionProgress("merge:simple:analysis");

    try {
      for await (const msg of query({
        prompt: analysisPrompt,
        options: sdkOptions,
      })) {
        analysisMessages.push(msg);
        analysisProgress.onMessage(msg);
        onStatusMessage?.(`merge-${this.name}:analysis`, msg);
        await analysisLogger.write(msg);
      }
    } finally {
      await analysisLogger.close();
    }

    const analysisResultMsg = analysisMessages.find(
      (m: any) => m.type === "result" && m.subtype === "success",
    ) as any;

    if (!analysisResultMsg) {
      const errorMsg = analysisMessages.find((m: any) => m.type === "result") as any;
      const reason = errorMsg?.terminal_reason;
      const subtype = errorMsg?.subtype;
      const detail = reason ? ` (terminal_reason=${reason}, subtype=${subtype ?? "unknown"})` : "";
      throw new MergeError(`Analysis session (Stage 1) did not produce a success result${detail}`);
    }

    // Read and validate comparison tables from disk
    let comparisonTablesRaw: string;
    try {
      comparisonTablesRaw = await fs.readFile(comparisonTablesPath, "utf-8");
    } catch {
      throw new MergeError(
        `Analysis session did not write comparison tables at ${comparisonTablesPath}`,
      );
    }

    let comparisonTables: ComparisonTables;
    try {
      const parsed = JSON.parse(comparisonTablesRaw);
      comparisonTables = ComparisonTablesSchema.parse(parsed);
    } catch (err) {
      throw new MergeError(
        `Invalid comparison tables JSON from analysis session: ${err instanceof Error ? err.message : String(err)}\nRaw content:\n${comparisonTablesRaw.slice(0, 2000)}`,
      );
    }

    // -----------------------------------------------------------------------
    // Session 2: Judgment
    // -----------------------------------------------------------------------
    const judgmentPrompt = buildJudgmentPrompt(comparisonTables, config, mergePlanPath, rationaleOutputPath);
    const judgmentLogPath = mergePlanPath.replace(/\.md$/, ".log");
    const judgmentPhase = onStatusMessage?.currentPhase?.();
    const judgmentLogger = new NdjsonLogger(judgmentLogPath, judgmentPhase);
    const judgmentMessages: unknown[] = [];
    const judgmentProgress = new SessionProgress("merge:simple:judgment");

    try {
      for await (const msg of query({
        prompt: judgmentPrompt,
        options: sdkOptions,
      })) {
        judgmentMessages.push(msg);
        judgmentProgress.onMessage(msg);
        onStatusMessage?.(`merge-${this.name}:judgment`, msg);
        await judgmentLogger.write(msg);
      }
    } finally {
      await judgmentLogger.close();
    }

    const judgmentResultMsg = judgmentMessages.find(
      (m: any) => m.type === "result" && m.subtype === "success",
    ) as any;

    if (!judgmentResultMsg) {
      const errorMsg = judgmentMessages.find((m: any) => m.type === "result") as any;
      const reason = errorMsg?.terminal_reason;
      const subtype = errorMsg?.subtype;
      const detail = reason ? ` (terminal_reason=${reason}, subtype=${subtype ?? "unknown"})` : "";
      throw new MergeError(`Judgment session (Stage 2) did not produce a success result${detail}`);
    }

    // Read merged plan from disk
    let content: string;
    try {
      content = await fs.readFile(mergePlanPath, "utf-8");
    } catch {
      throw new MergeError(
        `Judgment session did not write the merged plan file at ${mergePlanPath}`,
      );
    }

    // Best-effort read rationale (don't fail if missing)
    let rationale: MergeRationale | undefined;
    try {
      const rationaleRaw = await fs.readFile(rationaleOutputPath, "utf-8");
      const parsed = JSON.parse(rationaleRaw);
      rationale = MergeRationaleSchema.parse(parsed);
    } catch {
      // Rationale is best-effort — don't fail the merge if missing or invalid
    }

    // -----------------------------------------------------------------------
    // I15: Log disagreement distribution and strategy compliance
    // -----------------------------------------------------------------------
    const distribution = computeDisagreementDistribution(comparisonTables);
    if (totalDisagreements(distribution) > 0) {
      console.error(formatDistributionLog(distribution));
      if (rationale !== undefined) {
        const compliance = computeStrategyCompliance(rationale);
        console.error(formatComplianceLog(compliance.matching, compliance.total));
      }
    }

    // -----------------------------------------------------------------------
    // Aggregate metadata
    // -----------------------------------------------------------------------
    const analysisMetadata = extractMetadata(analysisResultMsg, plans.plans.length);
    const judgmentMetadata = extractMetadata(judgmentResultMsg, plans.plans.length);

    const aggregateTokenUsage: TokenUsage = {
      inputTokens: analysisMetadata.tokenUsage.inputTokens + judgmentMetadata.tokenUsage.inputTokens,
      outputTokens: analysisMetadata.tokenUsage.outputTokens + judgmentMetadata.tokenUsage.outputTokens,
      cacheReadInputTokens: analysisMetadata.tokenUsage.cacheReadInputTokens + judgmentMetadata.tokenUsage.cacheReadInputTokens,
      cacheCreationInputTokens: analysisMetadata.tokenUsage.cacheCreationInputTokens + judgmentMetadata.tokenUsage.cacheCreationInputTokens,
      costUsd: analysisMetadata.tokenUsage.costUsd + judgmentMetadata.tokenUsage.costUsd,
    };

    const metadata: MergeMetadata = {
      model: judgmentMetadata.model,
      turns: analysisMetadata.turns + judgmentMetadata.turns,
      durationMs: analysisMetadata.durationMs + judgmentMetadata.durationMs,
      durationApiMs: analysisMetadata.durationApiMs + judgmentMetadata.durationApiMs,
      tokenUsage: aggregateTokenUsage,
      costUsd: analysisMetadata.costUsd + judgmentMetadata.costUsd,
      stopReason: judgmentMetadata.stopReason,
      sessionId: judgmentMetadata.sessionId,
      sourcePlans: plans.plans.length,
      totalCostUsd: analysisMetadata.totalCostUsd + judgmentMetadata.totalCostUsd,
    };

    return {
      content,
      comparison: [],
      strategy: this.name,
      metadata,
      comparisonTables,
      rationale,
      stageMetadata: [analysisMetadata, judgmentMetadata] as const,
    };
  }
}

/** Extract MergeMetadata from a query result message */
function extractMetadata(resultMsg: any, sourcePlans: number): MergeMetadata {
  const modelKeys = Object.keys(resultMsg.modelUsage ?? {});
  const firstModel = modelKeys[0] ?? "unknown";
  const modelUsage = resultMsg.modelUsage?.[firstModel];

  return {
    model: firstModel,
    turns: resultMsg.num_turns ?? 0,
    durationMs: resultMsg.duration_ms ?? 0,
    durationApiMs: resultMsg.duration_api_ms ?? 0,
    tokenUsage: {
      inputTokens: modelUsage?.inputTokens ?? 0,
      outputTokens: modelUsage?.outputTokens ?? 0,
      cacheReadInputTokens: modelUsage?.cacheReadInputTokens ?? 0,
      cacheCreationInputTokens: modelUsage?.cacheCreationInputTokens ?? 0,
      costUsd: modelUsage?.costUSD ?? 0,
    },
    costUsd: resultMsg.total_cost_usd ?? 0,
    stopReason: resultMsg.stop_reason ?? null,
    sessionId: resultMsg.session_id ?? "",
    sourcePlans,
    totalCostUsd: resultMsg.total_cost_usd ?? 0,
  };
}
