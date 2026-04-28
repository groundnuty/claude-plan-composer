import * as fs from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { MergeResult, MergeMetadata } from "../../types/merge-result.js";
import type { PlanSet } from "../../types/plan.js";
import type { MergeConfig } from "../../types/config.js";
import type { EvalResult } from "../../types/evaluation.js";
import { MergeError } from "../../types/errors.js";
import { NdjsonLogger } from "../../pipeline/logger.js";
import { SessionProgress } from "../../pipeline/progress.js";
import type { OnStatusMessage } from "../../monitor/types.js";
import type { MergeStrategy } from "../strategy.js";
import { buildTeamLeadPrompt, AGENT_TEAMS_SYSTEM_PROMPT } from "../prompt-builder.js";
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
    const prompt = config.comparisonMethod === "pairwise"
      ? buildPairwiseTeamLeadPrompt(plans, config, mergePlanPath, evalResult)
      : buildTeamLeadPrompt(plans, config, mergePlanPath, evalResult);
    const logPath = mergePlanPath.replace(/\.md$/, ".log");
    const phase = onStatusMessage?.currentPhase?.();
    const logger = new NdjsonLogger(logPath, phase);
    const messages: unknown[] = [];
    const progress = new SessionProgress("merge:agent-teams");

    try {
      for await (const msg of query({
        prompt,
        options: {
          model: config.model,
          maxTurns: config.maxTurns,
          maxBudgetUsd: config.budgetUsd,
          tools: [
            "Read",
            "Write",
            "Glob",
            "Grep",
            "Agent",
            "TeamCreate",
            "SendMessage",
            "TeamDelete",
          ],
          permissionMode: "bypassPermissions",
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
        `Agent-teams session did not produce a success result${detail}`,
      );
    }

    let content: string;
    try {
      content = await fs.readFile(mergePlanPath, "utf-8");
    } catch {
      // First attempt failed — retry once
      console.warn("Warning: agent-teams first attempt did not write plan. Retrying...");
      const retryLogger = new NdjsonLogger(logPath.replace(/\.log$/, "-retry.log"), phase);
      try {
        for await (const msg of query({
          prompt,
          options: {
            model: config.model,
            maxTurns: config.maxTurns,
            maxBudgetUsd: config.budgetUsd,
            tools: [
              "Read",
              "Write",
              "Glob",
              "Grep",
              "Agent",
              "TeamCreate",
              "SendMessage",
              "TeamDelete",
            ],
            permissionMode: "bypassPermissions",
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
          },
        })) {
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
      // Note: per-teammate metrics would require parsing team messages
    };

    return {
      content,
      comparison: [],
      strategy: this.name,
      metadata,
    };
  }
}
