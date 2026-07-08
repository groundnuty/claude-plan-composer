import * as fs from "node:fs/promises";
import * as readline from "node:readline/promises";
import {
  query,
  startup,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  findSuccessResult,
  findResultMessage,
  isAssistant,
  collectAssistantText,
} from "../lib/sdk-helpers.js";
import type { Plan, Variant, PlanMetadata } from "../types/plan.js";
import type { GenerateConfig } from "../types/config.js";
import {
  PlanExtractionError,
  VariantError,
  AllVariantsFailedError,
} from "../types/errors.js";
import { NdjsonLogger } from "../pipeline/logger.js";
import { SessionProgress } from "../pipeline/progress.js";
import type { OnStatusMessage } from "../monitor/types.js";
import type { VariantPrompt } from "./prompt-builder.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Extract a Plan from SDK messages and the file written by the Write tool */
export async function extractPlan(
  messages: readonly SDKMessage[],
  variant: Variant,
  planPath: string,
): Promise<Plan> {
  // Find the result message for metadata
  const resultMsg = findSuccessResult(messages);

  if (!resultMsg) {
    const errorMsg = findResultMessage(messages);
    throw new PlanExtractionError(
      variant.name,
      errorMsg && errorMsg.subtype !== "success"
        ? `Session ended with: ${errorMsg.subtype}`
        : "No result message found",
    );
  }

  // Read plan content from disk (Write tool writes to filesystem)
  let content: string | undefined;
  try {
    content = await fs.readFile(planPath, "utf-8");
  } catch {
    // Fallback: extract from last assistant message text content
    const lastAssistant = [...messages].reverse().find(isAssistant);
    if (lastAssistant) {
      const text = collectAssistantText(lastAssistant);
      if (text) content = text;
    }
  }

  if (!content) {
    throw new PlanExtractionError(
      variant.name,
      `No plan file found at ${planPath} and no text content in assistant messages. ` +
        "Ensure your prompt instructs the agent to use the Write tool to save output.",
    );
  }

  // Build metadata from result message
  const modelKeys = Object.keys(resultMsg.modelUsage ?? {});
  const firstModel = modelKeys[0] ?? "unknown";
  const modelUsage = resultMsg.modelUsage?.[firstModel];

  const metadata: PlanMetadata = {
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
  };

  return { variant, content, metadata };
}

/** Run a single variant session with NDJSON logging */
async function runVariantSession(
  vp: VariantPrompt,
  config: GenerateConfig,
  parentSignal?: AbortSignal,
  onStatusMessage?: OnStatusMessage,
): Promise<Plan> {
  const logPath = vp.planPath.replace(/\.md$/, ".log");
  const phase = onStatusMessage?.currentPhase?.();
  const logger = new NdjsonLogger(logPath, phase);

  const abortController = new AbortController();

  // Link to parent signal (for SIGINT/SIGTERM)
  if (parentSignal) {
    parentSignal.addEventListener("abort", () => abortController.abort(), {
      once: true,
    });
  }

  // Timeout
  const timeout = setTimeout(() => abortController.abort(), config.timeoutMs);

  const messages: SDKMessage[] = [];
  const progress = new SessionProgress(`generate:${vp.variant.name}`);

  try {
    for await (const msg of query({
      prompt: vp.fullPrompt,
      options: {
        title: `cpc:generate:${vp.variant.name}`,
        model: vp.variant.model ?? config.model,
        fallbackModel: config.fallbackModel,
        maxTurns: config.maxTurns,
        maxBudgetUsd: config.budgetUsd,
        effort: config.effort,
        taskBudget:
          config.taskBudgetTokens !== undefined
            ? { total: config.taskBudgetTokens }
            : undefined,
        // Surface hook lifecycle events (hook_started, hook_progress,
        // hook_response) in the stream. Lets the monitor show when
        // formatters/linters/validators are running and how long they take.
        includeHookEvents: true,
        tools: config.tools,
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        cwd: config.workDir || undefined,
        additionalDirectories:
          config.additionalDirs.length > 0 ? config.additionalDirs : undefined,
        systemPrompt: config.systemPrompt,
        settingSources: config.settingSources,
        mcpServers:
          Object.keys(config.mcpServers).length > 0
            ? config.mcpServers
            : undefined,
        strictMcpConfig: config.strictMcp,
        persistSession: false,
        abortController,
        env: {
          ...process.env,
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: "128000",
          CLAUDECODE: "",
        },
      },
    })) {
      messages.push(msg);
      progress.onMessage(msg);
      onStatusMessage?.(vp.variant.name, msg);
      await logger.write(msg);
    }

    return await extractPlan(messages, vp.variant, vp.planPath);
  } catch (err) {
    if (err instanceof PlanExtractionError) throw err;
    throw new VariantError(vp.variant.name, err);
  } finally {
    clearTimeout(timeout);
    await logger.close();
  }
}

/** Run all variant sessions in parallel with optional stagger */
export async function runParallelSessions(
  prompts: VariantPrompt[],
  config: GenerateConfig,
  parentSignal?: AbortSignal,
  onStatusMessage?: OnStatusMessage,
): Promise<Plan[]> {
  // Optionally pre-warm the SDK subprocess so the first variant doesn't
  // pay cold-start cost. The WarmQuery is immediately closed — we just
  // want the OS page cache primed for the upcoming query() spawns.
  if (config.prewarm) {
    try {
      const warm = await startup();
      warm.close();
    } catch {
      // startup() is best-effort; failures shouldn't abort the run.
    }
  }

  const results = await Promise.allSettled(
    prompts.map(async (vp, i) => {
      if (config.staggerMs > 0 && i > 0) {
        await delay(config.staggerMs * i);
      }
      return runVariantSession(vp, config, parentSignal, onStatusMessage);
    }),
  );

  // Log failures
  const failed = results.filter(
    (r): r is PromiseRejectedResult => r.status === "rejected",
  );
  for (const f of failed) {
    const err =
      f.reason instanceof VariantError
        ? f.reason
        : new VariantError("unknown", f.reason);
    console.error(`✗ ${err.variant}: ${err.message}`);
  }

  // Collect successes
  const succeeded = results
    .filter((r): r is PromiseFulfilledResult<Plan> => r.status === "fulfilled")
    .map((r) => r.value);

  if (succeeded.length === 0) {
    throw new AllVariantsFailedError(
      failed.map((f) =>
        f.reason instanceof VariantError
          ? f.reason
          : new VariantError("unknown", f.reason),
      ),
    );
  }

  console.log(`✓ ${succeeded.length}/${results.length} variants succeeded`);
  return succeeded;
}

/** Decision returned by the gate after a plan is generated. */
export type GateDecision = "next" | "stop" | "all";

/** Context passed to the gate for a just-completed plan. */
export interface GateContext {
  readonly plan: Plan;
  readonly index: number; // 0-based position in the FULL roster (resume-aware)
  readonly total: number; // full roster size (incl. lenses already done on resume)
  readonly remaining: number; // lenses still to generate in THIS run after this one
  readonly cumulativeCostUsd: number; // summed cost across this run so far
}

/**
 * Build the gate context for the i-th plan of a to-generate batch, counting
 * against the FULL roster so the display is correct on resume (e.g. "[2/4]"
 * when 1 lens was already done and 3 are being generated). Pure; exported for
 * testing.
 *
 * @param i           0-based index within this run's to-generate batch
 * @param batchLen    number of lenses being generated in this run
 * @param rosterOffset lenses already completed before this run (resume)
 * @param rosterTotal full roster size (rosterOffset + batchLen)
 */
export function gateContext(
  plan: Plan,
  i: number,
  batchLen: number,
  rosterOffset: number,
  rosterTotal: number,
  cumulativeCostUsd: number,
): GateContext {
  return {
    plan,
    index: rosterOffset + i,
    total: rosterTotal,
    remaining: batchLen - i - 1,
    cumulativeCostUsd,
  };
}

/** A gate function decides whether to continue after each plan. */
export type PlanGate = (ctx: GateContext) => Promise<GateDecision>;

/**
 * Map a raw gate answer to a decision. Empty/y/yes → next, n/no → stop,
 * a/all → all. Returns null for unrecognised input (caller re-prompts).
 * Pure and case/whitespace-insensitive; exported for testing.
 */
export function parseGateAnswer(raw: string): GateDecision | null {
  const a = raw.trim().toLowerCase();
  if (a === "" || a === "y" || a === "yes") return "next";
  if (a === "n" || a === "no") return "stop";
  if (a === "a" || a === "all") return "all";
  return null;
}

/**
 * Default gate: prints a one-line summary and prompts on an interactive
 * terminal for y (next) / n (stop) / a (finish the rest without prompting).
 * Assumes a TTY (the --sequential contract). Unrecognised input re-prompts;
 * EOF/closed stdin is treated as "stop" so a lost terminal can't hang forever.
 */
async function ttyGate(ctx: GateContext): Promise<GateDecision> {
  const sizeKb = (Buffer.byteLength(ctx.plan.content, "utf-8") / 1024).toFixed(
    1,
  );
  console.error(
    `\n✓ [${ctx.index + 1}/${ctx.total}] ${ctx.plan.variant.name} — ` +
      `${sizeKb} KB, $${ctx.plan.metadata.costUsd.toFixed(4)} ` +
      `(run total $${ctx.cumulativeCostUsd.toFixed(4)})`,
  );
  if (ctx.remaining === 0) return "next"; // nothing left to gate

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    for (;;) {
      const raw = await rl.question(
        `${ctx.remaining} lens(es) left. Continue? [y = next / n = stop / a = all remaining]: `,
      );
      const decision = parseGateAnswer(raw);
      if (decision) return decision;
      console.error(`  Unrecognised "${raw.trim()}" — enter y, n, or a.`);
    }
  } catch {
    // stdin closed / EOF — don't hang, stop cleanly (run is resumable).
    return "stop";
  } finally {
    rl.close();
  }
}

/**
 * Generate the given lens plans ONE AT A TIME (token pacing), gating after
 * each. Unlike sequential-diversity, sessions stay fully independent — this is
 * purely a schedule change. Returns the plans produced this run plus whether
 * the user (or a session failure) stopped early; either way, completed plans
 * are already on disk and the run is resumable.
 */
export async function runGatedSequentialSessions(
  prompts: VariantPrompt[],
  config: GenerateConfig,
  parentSignal?: AbortSignal,
  onStatusMessage?: OnStatusMessage,
  gate: PlanGate = ttyGate,
  /** Lenses already completed before this run (resume) — for the gate's [n/N] display. */
  rosterOffset = 0,
  /** Full roster size; defaults to this run's batch when not resuming. */
  rosterTotal = prompts.length,
): Promise<{ plans: Plan[]; stopped: boolean }> {
  const plans: Plan[] = [];
  let cumulativeCostUsd = 0;
  let gateSuppressed = false; // set once the user answers "all"

  for (let i = 0; i < prompts.length; i++) {
    const vp = prompts[i]!;
    let plan: Plan;
    try {
      plan = await runVariantSession(vp, config, parentSignal, onStatusMessage);
    } catch (err) {
      const ve =
        err instanceof VariantError ? err : new VariantError(vp.variant.name, err);
      console.error(`✗ ${ve.variant}: ${ve.message}`);
      console.error(
        "  Stopping. Completed plans are saved — resume with " +
          "`cpc generate --config <cfg> --resume` when ready.",
      );
      return { plans, stopped: true };
    }

    plans.push(plan);
    cumulativeCostUsd += plan.metadata.costUsd;

    const ctx = gateContext(
      plan,
      i,
      prompts.length,
      rosterOffset,
      rosterTotal,
      cumulativeCostUsd,
    );
    const remaining = ctx.remaining;
    if (gateSuppressed) continue;

    const decision = await gate(ctx);
    if (decision === "stop") {
      if (remaining > 0) {
        console.error(
          `\nStopped with ${remaining} lens(es) left. Resume with ` +
            "`cpc generate --config <cfg> --resume`.",
        );
      }
      return { plans, stopped: true };
    }
    if (decision === "all") gateSuppressed = true;
  }

  return { plans, stopped: false };
}

/** Run sessions sequentially for diversity (variant N+1 sees N's skeleton) */
export async function runSequentialSessions(
  prompts: VariantPrompt[],
  config: GenerateConfig,
  parentSignal?: AbortSignal,
  onStatusMessage?: OnStatusMessage,
): Promise<Plan[]> {
  if (prompts.length < 3) {
    console.warn(
      "Warning: sequential diversity requires >= 3 variants — falling back to parallel",
    );
    return runParallelSessions(prompts, config, parentSignal, onStatusMessage);
  }

  // Wave 1: first half in parallel
  const midpoint = Math.ceil(prompts.length / 2);
  const wave1Prompts = prompts.slice(0, midpoint);
  const wave1Plans = await runParallelSessions(
    wave1Prompts,
    config,
    parentSignal,
    onStatusMessage,
  );

  // Build skeleton from wave 1 (first 20 lines of each plan)
  const skeleton = wave1Plans
    .map(
      (p) =>
        `### ${p.variant.name}\n${p.content.split("\n").slice(0, 20).join("\n")}`,
    )
    .join("\n\n");

  // Wave 2: remaining variants with skeleton context
  const wave2Prompts = prompts.slice(midpoint).map((vp) => ({
    ...vp,
    fullPrompt: `${vp.fullPrompt}\n\n## Previous plans (skeleton — for structural diversity)\n${skeleton}\n\nProduce a plan that is STRUCTURALLY DIFFERENT from the above.`,
  }));

  const wave2Plans = await runParallelSessions(
    wave2Prompts,
    config,
    parentSignal,
    onStatusMessage,
  );

  return [...wave1Plans, ...wave2Plans];
}
