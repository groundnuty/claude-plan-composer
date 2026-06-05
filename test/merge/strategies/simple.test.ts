/**
 * Unit tests for SimpleStrategy.merge() — happy path, error paths, two-stage
 * (mergeStages=2), and comparison-method dispatch (holistic vs pairwise).
 *
 * The Agent SDK is mocked via vi.mock to yield scripted SDKMessage sequences,
 * so no real API calls are made. fs writes go to a per-test tmp directory so
 * each scenario can stage the artifacts the strategy reads back from disk.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
  SDKMessage,
  SDKResultSuccess,
} from "@anthropic-ai/claude-agent-sdk";

import { SimpleStrategy } from "../../../src/merge/strategies/simple.js";
import { MergeError } from "../../../src/types/errors.js";
import type { ComparisonTables, MergeRationale } from "../../../src/types/comparison-tables.js";
import {
  makePlan,
  makePlanSet,
  makeDefaultMergeConfig,
} from "../../helpers/factories.js";

// ---------------------------------------------------------------------------
// SDK mock — `query()` returns whatever async iterable the test schedules.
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

// ---------------------------------------------------------------------------
// Helpers for constructing SDK messages.
// ---------------------------------------------------------------------------

function successResult(overrides: Partial<SDKResultSuccess> = {}): SDKResultSuccess {
  return {
    type: "result",
    subtype: "success",
    duration_ms: 1234,
    duration_api_ms: 1000,
    is_error: false,
    num_turns: 5,
    result: "done",
    stop_reason: "end_turn",
    total_cost_usd: 0.42,
    usage: {
      input_tokens: 100,
      output_tokens: 200,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {
      "claude-opus-4": {
        inputTokens: 100,
        outputTokens: 200,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: 0.42,
        webSearchRequests: 0,
        contextWindow: 200000,
      },
    },
    permission_denials: [],
    uuid: "result-uuid-1" as `${string}-${string}-${string}-${string}-${string}`,
    session_id: "sess-simple-1",
    ...overrides,
  } as SDKResultSuccess;
}

function errorResult(): SDKMessage {
  return {
    type: "result",
    subtype: "error_during_execution",
    duration_ms: 500,
    duration_api_ms: 400,
    is_error: true,
    num_turns: 1,
    stop_reason: "error",
    total_cost_usd: 0.01,
    usage: {
      input_tokens: 10,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {},
    permission_denials: [],
    errors: ["something exploded"],
    terminal_reason: "error" as never,
    uuid: "result-uuid-err" as `${string}-${string}-${string}-${string}-${string}`,
    session_id: "sess-simple-err",
  } as unknown as SDKMessage;
}

// ---------------------------------------------------------------------------
// tmp dir wiring — each test gets its own writable subdir for merged plans.
// ---------------------------------------------------------------------------

const TMPDIR_ROOT = process.env["TMPDIR"] ?? os.tmpdir();
let runDir: string;

beforeEach(async () => {
  runDir = await fs.mkdtemp(path.join(TMPDIR_ROOT, "simple-strategy-"));
  mockQuery.mockReset();
});

afterEach(async () => {
  await fs.rm(runDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Happy path (single-stage, holistic)
// ---------------------------------------------------------------------------

describe("SimpleStrategy.merge — happy path (single-stage holistic)", () => {
  it("returns MergeResult with content from disk and SDK metadata", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "Plan A content".repeat(80) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "Plan B content".repeat(80) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    const mergedContent = "# Merged Plan\n\nSynthesized content.";
    await fs.writeFile(mergePlanPath, mergedContent);

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    const result = await new SimpleStrategy().merge(plans, config, mergePlanPath);

    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(result.content).toBe(mergedContent);
    expect(result.strategy).toBe("simple");
    expect(result.metadata.model).toBe("claude-opus-4");
    expect(result.metadata.turns).toBe(5);
    expect(result.metadata.durationMs).toBe(1234);
    expect(result.metadata.sourcePlans).toBe(2);
    expect(result.metadata.sessionId).toBe("sess-simple-1");
  });

  it("forwards onStatusMessage for each message and the result", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    await fs.writeFile(mergePlanPath, "# Merged");

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    const onStatusMessage = vi.fn();
    await new SimpleStrategy().merge(plans, config, mergePlanPath, undefined, onStatusMessage);

    // At least one call (for the result message) — strategy may also log others
    expect(onStatusMessage).toHaveBeenCalled();
    const tags = onStatusMessage.mock.calls.map((c) => c[0] as string);
    expect(tags.some((t) => t === "merge-simple")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Error paths
// ---------------------------------------------------------------------------

describe("SimpleStrategy.merge — error paths", () => {
  it("throws MergeError when no success result is produced", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");

    mockQuery.mockReturnValue(scriptedQuery([errorResult()]));

    await expect(
      new SimpleStrategy().merge(plans, config, mergePlanPath),
    ).rejects.toThrow(MergeError);
    await expect(
      new SimpleStrategy().merge(plans, config, mergePlanPath),
    ).rejects.toThrow(/did not produce a success result/);
  });

  it("MergeError message includes terminal_reason / subtype diagnostic suffix", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");

    mockQuery.mockReturnValue(scriptedQuery([errorResult()]));

    try {
      await new SimpleStrategy().merge(plans, config, mergePlanPath);
      throw new Error("expected merge to reject");
    } catch (err) {
      expect(err).toBeInstanceOf(MergeError);
      expect((err as Error).message).toMatch(/terminal_reason=/);
      expect((err as Error).message).toMatch(/subtype=error_during_execution/);
    }
  });

  it("throws MergeError when success result is present but file is not written", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig();
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    // Note: file intentionally NOT created on disk.

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    await expect(
      new SimpleStrategy().merge(plans, config, mergePlanPath),
    ).rejects.toThrow(/did not write the merged plan file/);
  });
});

// ---------------------------------------------------------------------------
// Two-stage merge path (mergeStages: 2)
// ---------------------------------------------------------------------------

describe("SimpleStrategy.merge — two-stage (mergeStages: 2)", () => {
  function makeComparisonTables(): ComparisonTables {
    return {
      dimensions: [
        {
          dimension: "Approach and strategy",
          keyPoints: [
            { variant: "alpha", points: ["Microservices"] },
            { variant: "beta", points: ["Monolith"] },
          ],
          agreements: [],
          disagreements: [
            {
              topic: "Architecture style",
              positions: [
                { variant: "alpha", position: "Microservices" },
                { variant: "beta", position: "Monolith" },
              ],
              classification: "trade-off",
            },
          ],
          uniqueInsights: [],
          excerpts: [],
          strongest: { variant: "alpha", justification: "More flexible" },
        },
      ],
    };
  }

  function makeRationale(): MergeRationale {
    return {
      resolutions: [
        {
          dimension: "Approach and strategy",
          topic: "Architecture style",
          classification: "trade-off",
          resolution: "Hybrid",
          rationale: "Preserves both",
          strategyApplied: "synthesis",
        },
      ],
      tradeoffs: [],
      retainedInsights: [],
      excludedInsights: [],
    };
  }

  it("runs analysis then judgment and aggregates metadata", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig({ mergeStages: 2 });
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    const comparisonTablesPath = path.join(runDir, "comparison-tables.json");
    const rationalePath = path.join(runDir, "merge-rationale.json");

    await fs.writeFile(comparisonTablesPath, JSON.stringify(makeComparisonTables()));
    await fs.writeFile(mergePlanPath, "# Two-stage Merged");
    await fs.writeFile(rationalePath, JSON.stringify(makeRationale()));

    mockQuery
      .mockReturnValueOnce(
        scriptedQuery([
          successResult({
            duration_ms: 600,
            num_turns: 3,
            session_id: "sess-stage1",
          }),
        ]),
      )
      .mockReturnValueOnce(
        scriptedQuery([
          successResult({
            duration_ms: 900,
            num_turns: 4,
            session_id: "sess-stage2",
          }),
        ]),
      );

    const result = await new SimpleStrategy().merge(plans, config, mergePlanPath);

    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(result.content).toBe("# Two-stage Merged");
    expect(result.comparisonTables).toBeDefined();
    expect(result.comparisonTables?.dimensions[0]?.dimension).toBe("Approach and strategy");
    expect(result.rationale).toBeDefined();
    expect(result.rationale?.resolutions[0]?.strategyApplied).toBe("synthesis");
    expect(result.stageMetadata).toHaveLength(2);

    // Aggregate metadata: stage1 + stage2
    expect(result.metadata.turns).toBe(7); // 3 + 4
    expect(result.metadata.durationMs).toBe(1500); // 600 + 900
    // Judgment's sessionId carries through as the final sessionId
    expect(result.metadata.sessionId).toBe("sess-stage2");
  });

  it("throws when stage 1 (analysis) has no success result", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig({ mergeStages: 2 });
    const mergePlanPath = path.join(runDir, "merged-plan.md");

    mockQuery.mockReturnValueOnce(scriptedQuery([errorResult()]));

    await expect(
      new SimpleStrategy().merge(plans, config, mergePlanPath),
    ).rejects.toThrow(/Analysis session.*did not produce a success result/);
  });

  it("throws when comparison tables file is missing", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig({ mergeStages: 2 });
    const mergePlanPath = path.join(runDir, "merged-plan.md");

    // Note: comparison-tables.json intentionally NOT written.
    mockQuery.mockReturnValueOnce(scriptedQuery([successResult()]));

    await expect(
      new SimpleStrategy().merge(plans, config, mergePlanPath),
    ).rejects.toThrow(/did not write comparison tables/);
  });

  it("throws when judgment session does not write the merged plan", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig({ mergeStages: 2 });
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    const comparisonTablesPath = path.join(runDir, "comparison-tables.json");
    await fs.writeFile(comparisonTablesPath, JSON.stringify(makeComparisonTables()));
    // Judgment merge plan intentionally NOT written.

    mockQuery
      .mockReturnValueOnce(scriptedQuery([successResult()]))
      .mockReturnValueOnce(scriptedQuery([successResult()]));

    await expect(
      new SimpleStrategy().merge(plans, config, mergePlanPath),
    ).rejects.toThrow(/Judgment session did not write the merged plan/);
  });

  it("falls back to single-stage when holistic and mergeStages=2", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig({ mergeStages: 2, holistic: true });
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    await fs.writeFile(mergePlanPath, "# Single Stage Merged");

    mockQuery.mockReturnValueOnce(scriptedQuery([successResult()]));

    const result = await new SimpleStrategy().merge(plans, config, mergePlanPath);

    // Only ONE SDK call — two-stage was bypassed.
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(result.stageMetadata).toBeUndefined();
    expect(result.comparisonTables).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Comparison-method dispatch (holistic vs pairwise)
// ---------------------------------------------------------------------------

describe("SimpleStrategy.merge — comparison method dispatch", () => {
  it("holistic (default) sends a holistic prompt to the SDK", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig({ comparisonMethod: "holistic" });
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    await fs.writeFile(mergePlanPath, "# Merged");

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    await new SimpleStrategy().merge(plans, config, mergePlanPath);

    const queryArg = mockQuery.mock.calls[0]?.[0] as { prompt: string };
    expect(queryArg.prompt).toContain("ANALYSIS");
    expect(queryArg.prompt).not.toContain("PAIRWISE COMPARISONS");
    expect(queryArg.prompt).not.toContain("TOURNAMENT TALLY");
  });

  it("pairwise sends a pairwise prompt to the SDK", async () => {
    const plans = makePlanSet([
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "A".repeat(2000) }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "B".repeat(2000) }),
      makePlan({ variant: { name: "gamma", guidance: "" }, content: "C".repeat(2000) }),
    ]);
    const config = makeDefaultMergeConfig({ comparisonMethod: "pairwise" });
    const mergePlanPath = path.join(runDir, "merged-plan.md");
    await fs.writeFile(mergePlanPath, "# Merged");

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    await new SimpleStrategy().merge(plans, config, mergePlanPath);

    const queryArg = mockQuery.mock.calls[0]?.[0] as { prompt: string };
    expect(queryArg.prompt).toContain("PAIRWISE COMPARISONS");
    expect(queryArg.prompt).toContain("TOURNAMENT TALLY");
    expect(queryArg.prompt).toContain("alpha vs beta");
  });
});
