/**
 * Unit tests for AgentTeamsStrategy.merge() — happy path, retry semantics,
 * and the load-bearing "second success result wins metadata" assertion
 * (regression guard for the findLastSuccessResult fix).
 *
 * The Agent SDK is mocked — no real API calls. fs writes go to a per-test
 * tmp dir so we can stage / withhold the merged plan file the strategy
 * reads back.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
  SDKMessage,
  SDKResultSuccess,
} from "@anthropic-ai/claude-agent-sdk";

import { AgentTeamsStrategy } from "../../../src/merge/strategies/agent-teams.js";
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
    duration_ms: 1000,
    duration_api_ms: 800,
    is_error: false,
    num_turns: 5,
    result: "done",
    stop_reason: "end_turn",
    total_cost_usd: 0.5,
    usage: {
      input_tokens: 50,
      output_tokens: 100,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {
      "claude-opus-4": {
        inputTokens: 50,
        outputTokens: 100,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: 0.5,
        webSearchRequests: 0,
        contextWindow: 200000,
      },
    },
    permission_denials: [],
    uuid: "result-uuid" as `${string}-${string}-${string}-${string}-${string}`,
    session_id: "sess-agent-teams",
    ...overrides,
  } as SDKResultSuccess;
}

function errorResult(): SDKMessage {
  return {
    type: "result",
    subtype: "error_during_execution",
    duration_ms: 200,
    duration_api_ms: 100,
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
    errors: ["boom"],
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
  runDir = await fs.mkdtemp(path.join(TMPDIR_ROOT, "agent-teams-strategy-"));
  mockQuery.mockReset();
});

afterEach(async () => {
  await fs.rm(runDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

describe("AgentTeamsStrategy.merge — happy path", () => {
  it("returns MergeResult after a single successful SDK pass", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    await fs.writeFile(mergePlanPath, "# Agent-Teams Merged\n");

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    const result = await new AgentTeamsStrategy().merge(plans, config, mergePlanPath);

    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(result.content).toBe("# Agent-Teams Merged\n");
    expect(result.strategy).toBe("agent-teams");
    expect(result.metadata.sessionId).toBe("sess-agent-teams");
    expect(result.metadata.sourcePlans).toBe(2);
  });

  it("uses pairwise prompt when comparisonMethod=pairwise", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
      makePlan({ variant: { name: "gamma", guidance: "" }, content: "C".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig({ comparisonMethod: "pairwise" });
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    await fs.writeFile(mergePlanPath, "# Merged");

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    await new AgentTeamsStrategy().merge(plans, config, mergePlanPath);

    const queryArg = mockQuery.mock.calls[0]?.[0] as { prompt: string };
    expect(queryArg.prompt).toContain("Pair 1");
  });
});

// ---------------------------------------------------------------------------
// Error paths and retry semantics
// ---------------------------------------------------------------------------

describe("AgentTeamsStrategy.merge — error / retry paths", () => {
  it("throws MergeError when first attempt yields no success result", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");

    mockQuery.mockReturnValueOnce(scriptedQuery([errorResult()]));

    await expect(
      new AgentTeamsStrategy().merge(plans, config, mergePlanPath),
    ).rejects.toThrow(/did not produce a success result/);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it("retries once and succeeds when first attempt did not write the file", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");

    // First SDK call: success result but no file written.
    // Second SDK call: another success, file gets created by the test's
    // own mock side-effect (vitest fakes don't actually write — we write
    // ahead of the second yield via mockImplementationOnce).
    mockQuery.mockImplementationOnce(() =>
      scriptedQuery([
        successResult({ session_id: "sess-first", duration_ms: 500, num_turns: 2 }),
      ]),
    );
    mockQuery.mockImplementationOnce(() => {
      // Side-effect: simulate the retry session writing the plan file.
      void fs.writeFile(mergePlanPath, "# Retry Wrote\n");
      return scriptedQuery([
        successResult({ session_id: "sess-retry", duration_ms: 800, num_turns: 4 }),
      ]);
    });

    const result = await new AgentTeamsStrategy().merge(plans, config, mergePlanPath);

    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(result.content).toBe("# Retry Wrote\n");
  });

  it("CRITICAL: metadata after retry comes from the SECOND success result", async () => {
    // Regression guard: previously the strategy used findSuccessResult (first
    // match), which after a retry mis-attributed cost/duration to the failed
    // first attempt. The fix uses findLastSuccessResult so the retry's
    // session_id and metrics are what callers see.
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");

    mockQuery.mockImplementationOnce(() =>
      scriptedQuery([
        successResult({
          session_id: "sess-FIRST",
          duration_ms: 9999,
          duration_api_ms: 8888,
          num_turns: 99,
          total_cost_usd: 9.99,
          modelUsage: {
            "claude-FIRST-model": {
              inputTokens: 1,
              outputTokens: 1,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              costUSD: 9.99,
              webSearchRequests: 0,
              contextWindow: 200000,
            },
          },
        }),
      ]),
    );
    mockQuery.mockImplementationOnce(() => {
      void fs.writeFile(mergePlanPath, "# Retry Wrote\n");
      return scriptedQuery([
        successResult({
          session_id: "sess-SECOND",
          duration_ms: 111,
          duration_api_ms: 100,
          num_turns: 3,
          total_cost_usd: 0.11,
          modelUsage: {
            "claude-SECOND-model": {
              inputTokens: 22,
              outputTokens: 33,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              costUSD: 0.11,
              webSearchRequests: 0,
              contextWindow: 200000,
            },
          },
        }),
      ]);
    });

    const result = await new AgentTeamsStrategy().merge(plans, config, mergePlanPath);

    // The metadata MUST reflect the retry (second) result, not the first.
    expect(result.metadata.sessionId).toBe("sess-SECOND");
    expect(result.metadata.durationMs).toBe(111);
    expect(result.metadata.durationApiMs).toBe(100);
    expect(result.metadata.turns).toBe(3);
    expect(result.metadata.costUsd).toBeCloseTo(0.11);
    expect(result.metadata.model).toBe("claude-SECOND-model");
  });

  it("throws MergeError when retry also fails to write the file", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");

    mockQuery.mockReturnValueOnce(scriptedQuery([successResult()]));
    mockQuery.mockReturnValueOnce(scriptedQuery([successResult()]));

    await expect(
      new AgentTeamsStrategy().merge(plans, config, mergePlanPath),
    ).rejects.toThrow(/failed after retry/);
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });
});
