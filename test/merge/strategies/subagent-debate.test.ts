/**
 * Unit tests for SubagentDebateStrategy.merge() — happy path, error path,
 * and the per-plan advocate AgentDefinition construction that's the
 * distinctive feature of this strategy.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
  AgentDefinition,
  SDKMessage,
  SDKResultSuccess,
} from "@anthropic-ai/claude-agent-sdk";

import { SubagentDebateStrategy } from "../../../src/merge/strategies/subagent-debate.js";
import { MergeError } from "../../../src/types/errors.js";
import {
  makePlan,
  makePlanSet,
  makeDefaultMergeConfig,
} from "../../helpers/factories.js";

// ---------------------------------------------------------------------------
// SDK mock
// ---------------------------------------------------------------------------

const mockQuery = vi.fn();

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: (args: unknown) => mockQuery(args),
}));

function scriptedQuery(messages: readonly SDKMessage[]) {
  return (async function* () {
    for (const m of messages) yield m;
  })();
}

function successResult(overrides: Partial<SDKResultSuccess> = {}): SDKResultSuccess {
  return {
    type: "result",
    subtype: "success",
    duration_ms: 1100,
    duration_api_ms: 900,
    is_error: false,
    num_turns: 6,
    result: "done",
    stop_reason: "end_turn",
    total_cost_usd: 0.7,
    usage: {
      input_tokens: 70,
      output_tokens: 140,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {
      "claude-opus-4": {
        inputTokens: 70,
        outputTokens: 140,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: 0.7,
        webSearchRequests: 0,
        contextWindow: 200000,
      },
    },
    permission_denials: [],
    uuid: "result-uuid" as `${string}-${string}-${string}-${string}-${string}`,
    session_id: "sess-subagent-debate",
    ...overrides,
  } as SDKResultSuccess;
}

function errorResult(): SDKMessage {
  return {
    type: "result",
    subtype: "error_during_execution",
    duration_ms: 100,
    duration_api_ms: 50,
    is_error: true,
    num_turns: 1,
    stop_reason: "error",
    total_cost_usd: 0.01,
    usage: {
      input_tokens: 5,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {},
    permission_denials: [],
    errors: ["nope"],
    terminal_reason: "error" as never,
    uuid: "err-uuid" as `${string}-${string}-${string}-${string}-${string}`,
    session_id: "sess-err",
  } as unknown as SDKMessage;
}

// ---------------------------------------------------------------------------
// tmp dir wiring
// ---------------------------------------------------------------------------

const TMPDIR_ROOT = process.env["TMPDIR"] ?? os.tmpdir();
let runDir: string;

beforeEach(async () => {
  runDir = await fs.mkdtemp(path.join(TMPDIR_ROOT, "subagent-debate-strategy-"));
  mockQuery.mockReset();
});

afterEach(async () => {
  await fs.rm(runDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

describe("SubagentDebateStrategy.merge — happy path", () => {
  it("returns MergeResult with content from disk", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "security", guidance: "" }, content: "Security plan".repeat(100) }),
      makePlan({ variant: { name: "performance", guidance: "" }, content: "Perf plan".repeat(100) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    const mergedContent = "# Debated Merge\n\nResult after debate.";
    await fs.writeFile(mergePlanPath, mergedContent);

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    const result = await new SubagentDebateStrategy().merge(plans, config, mergePlanPath);

    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(result.content).toBe(mergedContent);
    expect(result.strategy).toBe("subagent-debate");
    expect(result.metadata.sessionId).toBe("sess-subagent-debate");
  });
});

// ---------------------------------------------------------------------------
// Error path
// ---------------------------------------------------------------------------

describe("SubagentDebateStrategy.merge — error path", () => {
  it("throws MergeError when no success result is produced", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "security", guidance: "" }, content: "S".repeat(2000) }),
      makePlan({ variant: { name: "performance", guidance: "" }, content: "P".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");

    mockQuery.mockReturnValue(scriptedQuery([errorResult()]));

    await expect(
      new SubagentDebateStrategy().merge(plans, config, mergePlanPath),
    ).rejects.toThrow(MergeError);
    await expect(
      new SubagentDebateStrategy().merge(plans, config, mergePlanPath),
    ).rejects.toThrow(/did not produce a success result/);
  });

  it("throws MergeError when success result is present but file is missing", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "security", guidance: "" }, content: "S".repeat(2000) }),
      makePlan({ variant: { name: "performance", guidance: "" }, content: "P".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    // Note: file intentionally NOT written.

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    await expect(
      new SubagentDebateStrategy().merge(plans, config, mergePlanPath),
    ).rejects.toThrow(/did not write the merged plan file/);
  });
});

// ---------------------------------------------------------------------------
// AgentDefinition construction (the distinctive feature)
// ---------------------------------------------------------------------------

describe("SubagentDebateStrategy.merge — advocate AgentDefinitions", () => {
  it("constructs one advocate per plan with name + dimensions in the prompt", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "security", guidance: "" }, content: "Sec plan".repeat(200) }),
      makePlan({ variant: { name: "performance", guidance: "" }, content: "Perf plan".repeat(200) }),
      makePlan({ variant: { name: "maintainability", guidance: "" }, content: "Maint plan".repeat(200) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    await fs.writeFile(mergePlanPath, "# Merged");

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    await new SubagentDebateStrategy().merge(plans, config, mergePlanPath);

    const queryArg = mockQuery.mock.calls[0]?.[0] as {
      options: { agents: Record<string, AgentDefinition> };
    };
    const agents = queryArg.options.agents;

    // One advocate per plan, keyed as `advocate-<name>`
    expect(Object.keys(agents)).toEqual([
      "advocate-security",
      "advocate-performance",
      "advocate-maintainability",
    ]);

    for (const planName of ["security", "performance", "maintainability"]) {
      const def = agents[`advocate-${planName}`];
      expect(def).toBeDefined();
      // Description references the plan name
      expect(def!.description).toContain(planName);
      // Prompt names the plan being advocated for
      expect(def!.prompt).toContain(planName);
      // Each dimension from config appears in the advocate's prompt
      for (const d of config.dimensions) {
        const name = typeof d === "string" ? d : d.name;
        expect(def!.prompt).toContain(name);
      }
    }
  });

  it("each advocate has read-only research tools (Read, Grep, Glob)", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    await fs.writeFile(mergePlanPath, "# Merged");

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    await new SubagentDebateStrategy().merge(plans, config, mergePlanPath);

    const queryArg = mockQuery.mock.calls[0]?.[0] as {
      options: { agents: Record<string, AgentDefinition> };
    };
    const advocateAlpha = queryArg.options.agents["advocate-alpha"];
    expect(advocateAlpha).toBeDefined();
    // Tool set: research-only, no Write
    expect(advocateAlpha!.tools).toEqual(["Read", "Grep", "Glob"]);
  });

  it("each advocate prompt mentions OTHER plans (not just its own)", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
      makePlan({ variant: { name: "gamma", guidance: "" }, content: "C".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    await fs.writeFile(mergePlanPath, "# Merged");

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    await new SubagentDebateStrategy().merge(plans, config, mergePlanPath);

    const queryArg = mockQuery.mock.calls[0]?.[0] as {
      options: { agents: Record<string, AgentDefinition> };
    };

    // alpha's advocate must list beta and gamma as competing plans
    const alphaPrompt = queryArg.options.agents["advocate-alpha"]?.prompt ?? "";
    expect(alphaPrompt).toContain("- beta");
    expect(alphaPrompt).toContain("- gamma");
    // and must NOT list itself in the "other plans" section
    expect(alphaPrompt).not.toContain("- alpha");
  });

  it("lead prompt is built and passed to query()", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    await fs.writeFile(mergePlanPath, "# Merged");

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    await new SubagentDebateStrategy().merge(plans, config, mergePlanPath);

    const queryArg = mockQuery.mock.calls[0]?.[0] as { prompt: string };
    expect(queryArg.prompt).toContain("lead analyst");
    expect(queryArg.prompt).toContain("advocate subagents");
    expect(queryArg.prompt).toContain(mergePlanPath);
  });
});
