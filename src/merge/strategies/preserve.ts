import * as fs from "node:fs/promises";
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  findSuccessResult,
  describeFailedResult,
} from "../../lib/sdk-helpers.js";
import type { MergeResult } from "../../types/merge-result.js";
import { extractMergeMetadata } from "../session.js";
import type { PlanSet } from "../../types/plan.js";
import type { MergeConfig } from "../../types/config.js";
import type { EvalResult } from "../../types/evaluation.js";
import type { IdeaCatalog } from "../../types/idea-catalog.js";
import { IdeaCatalogSchema } from "../../types/idea-catalog.js";
import { MergeError } from "../../types/errors.js";
import { NdjsonLogger } from "../../pipeline/logger.js";
import { SessionProgress } from "../../pipeline/progress.js";
import type { OnStatusMessage } from "../../monitor/types.js";
import type { MergeStrategy } from "../strategy.js";
import { buildPreservePrompt } from "../prompt-builder.js";

/**
 * Preserve strategy — the inverse of merge.
 *
 * Instead of collapsing the N variant plans into one consensus plan, it runs a
 * single session that catalogs the DISTINCT ideas across all variants, keeping
 * divergent (even contradictory) directions side by side. Produces an idea
 * catalog (markdown + structured JSON) a downstream agent can pick from.
 *
 * Mechanically it mirrors SimpleStrategy's single-stage flow: one query()
 * session reads the plans and writes the output files via the Write tool; the
 * strategy reads them back, validates the JSON against IdeaCatalogSchema, and
 * returns a MergeResult whose `content` is the markdown catalog.
 */
export class PreserveStrategy implements MergeStrategy {
  readonly name = "preserve" as const;

  async merge(
    plans: PlanSet,
    config: MergeConfig,
    mergePlanPath: string,
    evalResult?: EvalResult,
    onStatusMessage?: OnStatusMessage,
  ): Promise<MergeResult> {
    // mergePlanPath is the run dir's idea-catalog.md (chosen by merge()).
    const catalogMdPath = mergePlanPath;
    const catalogJsonPath = mergePlanPath.replace(/\.md$/, ".json");

    const prompt = buildPreservePrompt(
      plans,
      config,
      catalogMdPath,
      catalogJsonPath,
      evalResult,
    );
    const logPath = mergePlanPath.replace(/\.md$/, ".log");
    const phase = onStatusMessage?.currentPhase?.();
    const logger = new NdjsonLogger(logPath, phase);

    const messages: SDKMessage[] = [];
    const progress = new SessionProgress("merge:preserve");

    try {
      for await (const msg of query({
        prompt,
        options: {
          title: `cpc:merge:preserve`,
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

    const resultMsg = findSuccessResult(messages);
    if (!resultMsg) {
      throw new MergeError(
        `Preserve session did not produce a success result${describeFailedResult(messages)}`,
      );
    }

    // Read the human-readable catalog (the MergeResult content contract).
    let content: string;
    try {
      content = await fs.readFile(catalogMdPath, "utf-8");
    } catch {
      throw new MergeError(
        `Preserve session did not write the idea catalog at ${catalogMdPath}`,
      );
    }

    // Read + validate the structured catalog. Best-effort: a missing or invalid
    // JSON file does not fail the run (the markdown catalog is the primary
    // deliverable), but a valid one is surfaced as typed `ideaCatalog`.
    let ideaCatalog: IdeaCatalog | undefined;
    try {
      const raw = await fs.readFile(catalogJsonPath, "utf-8");
      const parsed = IdeaCatalogSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        ideaCatalog = parsed.data;
      } else {
        console.warn(
          `Warning: idea-catalog.json failed schema validation: ${parsed.error.message}`,
        );
      }
    } catch {
      console.warn(
        `Warning: preserve session did not write a valid ${catalogJsonPath}`,
      );
    }

    const metadata = extractMergeMetadata(resultMsg, plans.plans.length);

    return {
      content,
      comparison: [],
      strategy: this.name,
      metadata,
      ideaCatalog,
    };
  }
}
