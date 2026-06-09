/**
 * Shared helpers for the merge strategies' Agent SDK sessions.
 *
 * Three strategies (simple, subagent-debate, agent-teams) and the
 * pairwise-team-lead helper all built `MergeMetadata` from the SDK's
 * `SDKResultSuccess` and constructed nearly-identical `query()` options
 * objects. This module centralizes both, leaving each strategy free to
 * focus on what's actually different about it (prompt shape, tool set,
 * env vars).
 */

import type { SDKResultSuccess } from "@anthropic-ai/claude-agent-sdk";
import type { MergeConfig } from "../types/config.js";
import type { MergeMetadata } from "../types/merge-result.js";

/**
 * Build `MergeMetadata` from a successful SDK result.
 *
 * Picks the first key from `modelUsage` as the canonical model — strategies
 * issue one query that uses one model family per session, so this matches
 * the prior per-strategy logic exactly.
 */
export function extractMergeMetadata(
  resultMsg: SDKResultSuccess,
  sourcePlanCount: number,
): MergeMetadata {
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
    sourcePlans: sourcePlanCount,
    totalCostUsd: resultMsg.total_cost_usd ?? 0,
  };
}

/**
 * Build the common Agent SDK query() options every merge strategy needs.
 *
 * Returns a partial options bag — callers add `tools`, `agents`, and any
 * strategy-specific env vars on top. The shape uses `Record<string, unknown>`
 * intentionally so the consuming `query()` call infers the SDK's own
 * `Options` type from the literal at the call site.
 */
export function buildBaseMergeSdkOptions(
  config: MergeConfig,
): Record<string, unknown> {
  return {
    title: `cpc:merge:${config.strategy}`,
    model: config.model,
    fallbackModel: config.fallbackModel,
    maxTurns: config.maxTurns,
    maxBudgetUsd: config.budgetUsd,
    effort: config.effort,
    taskBudget:
      config.taskBudgetTokens !== undefined
        ? { total: config.taskBudgetTokens }
        : undefined,
    includeHookEvents: true,
    permissionMode: "bypassPermissions" as const,
    allowDangerouslySkipPermissions: true,
    cwd: config.workDir || undefined,
    settingSources: config.settingSources,
    mcpServers:
      Object.keys(config.mcpServers).length > 0 ? config.mcpServers : undefined,
    strictMcpConfig: config.strictMcp,
    persistSession: false,
    systemPrompt: config.systemPrompt,
    env: {
      ...process.env,
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "128000",
      CLAUDECODE: "",
    },
  };
}
