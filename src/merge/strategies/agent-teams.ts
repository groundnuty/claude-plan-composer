import * as fs from "node:fs/promises";
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  findSuccessResult,
  findLastSuccessResult,
  describeFailedResult,
} from "../../lib/sdk-helpers.js";
import type { MergeResult } from "../../types/merge-result.js";
import { extractMergeMetadata } from "../session.js";
import type { PlanSet } from "../../types/plan.js";
import type { MergeConfig } from "../../types/config.js";
import type { EvalResult } from "../../types/evaluation.js";
import { MergeError } from "../../types/errors.js";
import { NdjsonLogger } from "../../pipeline/logger.js";
import { SessionProgress } from "../../pipeline/progress.js";
import type { OnStatusMessage } from "../../monitor/types.js";
import type { MergeStrategy } from "../strategy.js";
import {
  buildTeamLeadPrompt,
  AGENT_TEAMS_SYSTEM_PROMPT,
} from "../prompt-builder.js";
import { buildPairwiseTeamLeadPrompt } from "../pairwise-team-lead.js";

export class AgentTeamsStrategy implements MergeStrategy {
  readonly name = "agent-teams" as const;

  async merge(
    plans: PlanSet,
    config: MergeConfig,
    mergePlanPath: string,
    evalResult?: EvalResult,
    onStatusMessage?: OnStatusMessage,
  ): Promise<MergeResult> {
    const prompt =
      config.comparisonMethod === "pairwise"
        ? buildPairwiseTeamLeadPrompt(plans, config, mergePlanPath, evalResult)
        : buildTeamLeadPrompt(plans, config, mergePlanPath, evalResult);
    const logPath = mergePlanPath.replace(/\.md$/, ".log");
    const phase = onStatusMessage?.currentPhase?.();
    const logger = new NdjsonLogger(logPath, phase);
    const messages: SDKMessage[] = [];
    const progress = new SessionProgress("merge:agent-teams");

    // Build the agent-teams SDK options once — used for both the primary
    // attempt and the retry. Inlined Record<string, unknown> would lose
    // type checks at the query() call site, so define it as a const.
    const sdkOptions = {
      title: `cpc:merge:agent-teams`,
      model: config.model,
      fallbackModel: config.fallbackModel,
      maxTurns: config.maxTurns,
      maxBudgetUsd: config.budgetUsd,
      effort: config.effort,
      taskBudget:
        config.taskBudgetTokens !== undefined
          ? { total: config.taskBudgetTokens }
          : undefined,
      // Stream per-teammate text deltas into the message stream so the
      // monitor can surface advocate activity in real time. Subagent
      // sessions are otherwise silent until they return their final
      // message.
      forwardSubagentText: true,
      includeHookEvents: true,
      // Teammates are spawned via the Agent tool (implicit team since Claude
      // Code 2.1.178); SendMessage handles inter-agent messaging. The
      // TeamCreate/TeamDelete tools were removed and are no longer listed.
      // (Task-management tools are always available to teammates regardless.)
      tools: ["Read", "Write", "Glob", "Grep", "Agent", "SendMessage"],
      permissionMode: "bypassPermissions" as const,
      allowDangerouslySkipPermissions: true,
      cwd: config.workDir || undefined,
      settingSources: config.settingSources,
      mcpServers:
        Object.keys(config.mcpServers).length > 0
          ? config.mcpServers
          : undefined,
      strictMcpConfig: config.strictMcp,
      systemPrompt: AGENT_TEAMS_SYSTEM_PROMPT,
      persistSession: false,
      env: {
        ...process.env,
        CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1",
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: "128000",
        CLAUDECODE: "",
      },
    };

    try {
      for await (const msg of query({ prompt, options: sdkOptions })) {
        messages.push(msg);
        progress.onMessage(msg);
        onStatusMessage?.(`merge-${this.name}`, msg);
        await logger.write(msg);
      }
    } finally {
      await logger.close();
    }

    if (!findSuccessResult(messages)) {
      throw new MergeError(
        `Agent-teams session did not produce a success result${describeFailedResult(messages)}`,
      );
    }

    let content: string;
    try {
      content = await fs.readFile(mergePlanPath, "utf-8");
    } catch {
      // First attempt produced a success result but didn't write the plan
      // file — retry once with the same options.
      console.warn(
        "Warning: agent-teams first attempt did not write plan. Retrying...",
      );
      const retryLogger = new NdjsonLogger(
        logPath.replace(/\.log$/, "-retry.log"),
        phase,
      );
      try {
        for await (const msg of query({ prompt, options: sdkOptions })) {
          messages.push(msg);
          progress.onMessage(msg);
          onStatusMessage?.(`merge-${this.name}-retry`, msg);
          await retryLogger.write(msg);
        }
      } finally {
        await retryLogger.close();
      }
      try {
        content = await fs.readFile(mergePlanPath, "utf-8");
      } catch {
        throw new MergeError(
          `Agent-teams session did not write the merged plan file at ${mergePlanPath} (failed after retry)`,
        );
      }
    }

    // Re-scan messages after the (possible) retry so metadata reflects
    // the most recent successful attempt rather than the first one.
    // Previously this used the first success result, which on retry meant
    // attributing cost/duration to the failed initial attempt.
    const finalResultMsg = findLastSuccessResult(messages);
    if (!finalResultMsg) {
      throw new MergeError(
        `Agent-teams session lost its success result after retry${describeFailedResult(messages)}`,
      );
    }

    const metadata = extractMergeMetadata(finalResultMsg, plans.plans.length);
    // Note: per-teammate metrics would require parsing team messages

    return {
      content,
      comparison: [],
      strategy: this.name,
      metadata,
    };
  }
}
