/**
 * Unit tests for the runPipeline() orchestrator.
 *
 * The four phase modules (generate, evaluate, merge, verify) and the
 * helpers they call (pre-mortem, archive, NdjsonLogger, IO writers) are
 * mocked via vi.mock. The tests assert that runPipeline composes them in
 * the right order, threads results between phases, and honors the
 * skipEval / verify / preMortem flags.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

import { runPipeline } from "../../src/pipeline/run.js";
import type { PlanSet } from "../../src/types/plan.js";
import type { MergeResult } from "../../src/types/merge-result.js";
import type { EvalResult, VerifyResult } from "../../src/types/evaluation.js";
import type { DiversityResult } from "../../src/types/diversity.js";
import type { PreMortemResult } from "../../src/verify/pre-mortem.js";
import {
  GenerateConfigSchema,
  MergeConfigSchema,
} from "../../src/types/config.js";
import { makePlan } from "../helpers/factories.js";

// ---------------------------------------------------------------------------
// Mocks — one per dependency runPipeline imports from.
// ---------------------------------------------------------------------------

const mockGenerate = vi.fn();
const mockEvaluate = vi.fn();
const mockMerge = vi.fn();
const mockVerify = vi.fn();
const mockRunPreMortem = vi.fn();
const mockArchivePriorVerifyOutputs = vi.fn();
const mockMeasureDiversity = vi.fn();

const mockWritePlanSet = vi.fn();
const mockWriteMergeResult = vi.fn();
const mockWriteEvalResult = vi.fn();
const mockWriteVerifyResult = vi.fn();
const mockWriteDiversityResult = vi.fn();
const mockWritePreMortemResult = vi.fn();

vi.mock("../../src/generate/index.js", () => ({
  generate: (...args: unknown[]) => mockGenerate(...args),
}));
vi.mock("../../src/evaluate/index.js", () => ({
  evaluate: (...args: unknown[]) => mockEvaluate(...args),
}));
vi.mock("../../src/merge/index.js", () => ({
  merge: (...args: unknown[]) => mockMerge(...args),
}));
vi.mock("../../src/verify/index.js", () => ({
  verify: (...args: unknown[]) => mockVerify(...args),
}));
vi.mock("../../src/verify/pre-mortem.js", () => ({
  runPreMortem: (...args: unknown[]) => mockRunPreMortem(...args),
}));
vi.mock("../../src/verify/archive.js", () => ({
  archivePriorVerifyOutputs: (...args: unknown[]) =>
    mockArchivePriorVerifyOutputs(...args),
}));
vi.mock("../../src/evaluate/diversity.js", () => ({
  measureDiversity: (...args: unknown[]) => mockMeasureDiversity(...args),
}));
vi.mock("../../src/pipeline/io.js", () => ({
  writePlanSet: (...args: unknown[]) => mockWritePlanSet(...args),
  writeMergeResult: (...args: unknown[]) => mockWriteMergeResult(...args),
  writeEvalResult: (...args: unknown[]) => mockWriteEvalResult(...args),
  writeVerifyResult: (...args: unknown[]) => mockWriteVerifyResult(...args),
  writeDiversityResult: (...args: unknown[]) =>
    mockWriteDiversityResult(...args),
  writePreMortemResult: (...args: unknown[]) =>
    mockWritePreMortemResult(...args),
}));

// NdjsonLogger is constructed inline in run.ts — replace it with a no-op
// class so tests don't write files. The class must be defined inside the
// factory because vi.mock is hoisted above all top-level statements.
vi.mock("../../src/pipeline/logger.js", () => {
  class StubNdjsonLogger {
    bytesWritten = 0;
    async write(): Promise<void> {}
    async close(): Promise<void> {}
  }
  return { NdjsonLogger: StubNdjsonLogger };
});

// ---------------------------------------------------------------------------
// Fixtures — minimal shapes that satisfy the runPipeline return contract.
// ---------------------------------------------------------------------------

function makeFixturePlanSet(): PlanSet {
  return {
    plans: [
      makePlan({ variant: { name: "alpha", guidance: "" }, content: "alpha" }),
      makePlan({ variant: { name: "beta", guidance: "" }, content: "beta" }),
    ],
    timestamp: "2026-03-10T12:00:00Z",
    runDir: "/tmp/fixture-run",
  };
}

function makeFixtureMergeResult(): MergeResult {
  return {
    content: "# Merged\nMerged plan content.",
    comparison: [],
    strategy: "simple",
    metadata: {
      model: "opus",
      turns: 4,
      durationMs: 1234,
      durationApiMs: 1000,
      tokenUsage: {
        inputTokens: 10,
        outputTokens: 20,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUsd: 0.05,
      },
      costUsd: 0.05,
      stopReason: "end_turn",
      sessionId: "sess-merge",
      sourcePlans: 2,
      totalCostUsd: 0.05,
    },
  };
}

function makeFixtureEvalResult(): EvalResult {
  return {
    scores: [{ dimension: "approach", pass: true, critique: "ok" }],
    summary: "looks good",
    planScores: [],
    gaps: [],
    convergence: 0.9,
  };
}

function makeFixtureVerifyResult(): VerifyResult {
  return {
    gates: [
      { gate: "consistency", pass: true, findings: ["no contradictions"] },
    ],
    pass: true,
    report: "all gates pass",
  };
}

function makeFixtureDiversityResult(): DiversityResult {
  return {
    jaccardDistance: 0.5,
    shannonEntropy: { perNgram: {}, mean: 1.0 },
    normalizedEntropy: 0.5,
    compositeScore: 0.5,
  };
}

function makeFixturePreMortemResult(): PreMortemResult {
  return {
    scenarios: [
      {
        failure: "X went wrong",
        section: "§2.1",
        mitigation: "Add safety net",
      },
    ],
    markdown: "# Pre-Mortem\n\n## Scenario 1\n...",
  };
}

// ---------------------------------------------------------------------------
// Default mock setup — runPipeline reaches generate → diversity → (eval) →
// merge → (verify) → (pre-mortem). Each test can override what it needs.
// ---------------------------------------------------------------------------

beforeEach(() => {
  mockGenerate.mockReset();
  mockEvaluate.mockReset();
  mockMerge.mockReset();
  mockVerify.mockReset();
  mockRunPreMortem.mockReset();
  mockArchivePriorVerifyOutputs.mockReset();
  mockMeasureDiversity.mockReset();
  mockWritePlanSet.mockReset();
  mockWriteMergeResult.mockReset();
  mockWriteEvalResult.mockReset();
  mockWriteVerifyResult.mockReset();
  mockWriteDiversityResult.mockReset();
  mockWritePreMortemResult.mockReset();

  mockGenerate.mockResolvedValue(makeFixturePlanSet());
  mockEvaluate.mockResolvedValue(makeFixtureEvalResult());
  mockMerge.mockResolvedValue(makeFixtureMergeResult());
  mockVerify.mockResolvedValue(makeFixtureVerifyResult());
  mockRunPreMortem.mockResolvedValue(makeFixturePreMortemResult());
  mockArchivePriorVerifyOutputs.mockResolvedValue(null);
  mockMeasureDiversity.mockReturnValue(makeFixtureDiversityResult());

  mockWritePlanSet.mockResolvedValue(undefined);
  mockWriteMergeResult.mockResolvedValue(undefined);
  mockWriteEvalResult.mockResolvedValue(undefined);
  mockWriteVerifyResult.mockResolvedValue(undefined);
  mockWriteDiversityResult.mockResolvedValue(undefined);
  mockWritePreMortemResult.mockResolvedValue(undefined);
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runPipeline — skipEval flag", () => {
  it("skipEval: true → evaluate is NOT called, generate + merge ARE", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});

    const result = await runPipeline(genConfig, mergeConfig, {
      generateOptions: {},
      skipEval: true,
    });

    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(mockEvaluate).not.toHaveBeenCalled();
    expect(mockMerge).toHaveBeenCalledTimes(1);
    expect(result.evalResult).toBeUndefined();

    // writeEvalResult should NOT be called when eval was skipped
    expect(mockWriteEvalResult).not.toHaveBeenCalled();
  });

  it("skipEval: false (default) → evaluate IS called and threads into merge", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});
    const evalFixture = makeFixtureEvalResult();
    mockEvaluate.mockResolvedValueOnce(evalFixture);

    const result = await runPipeline(genConfig, mergeConfig, {
      generateOptions: {},
    });

    expect(mockEvaluate).toHaveBeenCalledTimes(1);
    expect(result.evalResult).toEqual(evalFixture);

    // merge receives evalResult in options
    const mergeArgs = mockMerge.mock.calls[0];
    expect(mergeArgs?.[2]).toEqual({ evalResult: evalFixture });

    // writeEvalResult was called with the evalResult and the planSet's runDir
    expect(mockWriteEvalResult).toHaveBeenCalledTimes(1);
    expect(mockWriteEvalResult).toHaveBeenCalledWith(
      evalFixture,
      "/tmp/fixture-run",
    );
  });
});

describe("runPipeline — verify flag", () => {
  it("verify: true → verify runs and writeVerifyResult is called", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});
    const verifyFixture = makeFixtureVerifyResult();
    mockVerify.mockResolvedValueOnce(verifyFixture);

    const result = await runPipeline(genConfig, mergeConfig, {
      generateOptions: {},
      verify: true,
    });

    expect(mockVerify).toHaveBeenCalledTimes(1);
    expect(result.verifyResult).toEqual(verifyFixture);

    expect(mockWriteVerifyResult).toHaveBeenCalledTimes(1);
    expect(mockWriteVerifyResult).toHaveBeenCalledWith(
      verifyFixture,
      "/tmp/fixture-run",
    );
  });

  it("verify: false (default) → verify is NOT called and result is undefined", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});

    const result = await runPipeline(genConfig, mergeConfig, {
      generateOptions: {},
    });

    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockWriteVerifyResult).not.toHaveBeenCalled();
    expect(result.verifyResult).toBeUndefined();
  });

  it("verify: true with archivePriorOutputs default → archives prior verify outputs", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});

    await runPipeline(genConfig, mergeConfig, {
      generateOptions: {},
      verify: true,
    });

    expect(mockArchivePriorVerifyOutputs).toHaveBeenCalledTimes(1);
    expect(mockArchivePriorVerifyOutputs).toHaveBeenCalledWith(
      "/tmp/fixture-run",
    );
  });

  it("verify: true with archivePriorOutputs: false → does NOT call archive", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});

    await runPipeline(genConfig, mergeConfig, {
      generateOptions: {},
      verify: true,
      archivePriorOutputs: false,
    });

    expect(mockArchivePriorVerifyOutputs).not.toHaveBeenCalled();
  });

  it("verify: true and archive returns a path → onStatusMessage gets archive event", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});
    mockArchivePriorVerifyOutputs.mockResolvedValueOnce(
      "/tmp/fixture-run/verify-iter-1",
    );
    const onStatusMessage = vi.fn();

    await runPipeline(genConfig, mergeConfig, {
      generateOptions: {},
      verify: true,
      onStatusMessage,
    });

    const archiveEvents = onStatusMessage.mock.calls.filter(
      (c) =>
        typeof c[1] === "object" &&
        c[1] !== null &&
        (c[1] as Record<string, unknown>)["type"] === "archive",
    );
    expect(archiveEvents.length).toBe(1);
    expect((archiveEvents[0]?.[1] as Record<string, unknown>)["path"]).toBe(
      "/tmp/fixture-run/verify-iter-1",
    );
  });
});

describe("runPipeline — pre-mortem flag", () => {
  it("verify: true && preMortem: true → runPreMortem runs after verify", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});
    const pmFixture = makeFixturePreMortemResult();
    mockRunPreMortem.mockResolvedValueOnce(pmFixture);

    const result = await runPipeline(genConfig, mergeConfig, {
      generateOptions: {},
      verify: true,
      preMortem: true,
    });

    expect(mockVerify).toHaveBeenCalledTimes(1);
    expect(mockRunPreMortem).toHaveBeenCalledTimes(1);
    expect(result.preMortemResult).toEqual(pmFixture);

    // Pre-mortem was given the merged content + runDir
    const pmArgs = mockRunPreMortem.mock.calls[0];
    expect(pmArgs?.[0]).toBe("# Merged\nMerged plan content.");
    expect(pmArgs?.[1]).toBe("/tmp/fixture-run");

    expect(mockWritePreMortemResult).toHaveBeenCalledTimes(1);
    expect(mockWritePreMortemResult).toHaveBeenCalledWith(
      pmFixture,
      "/tmp/fixture-run",
    );
  });

  it("verify: true && preMortem: false → runPreMortem does NOT run", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});

    const result = await runPipeline(genConfig, mergeConfig, {
      generateOptions: {},
      verify: true,
      preMortem: false,
    });

    expect(mockRunPreMortem).not.toHaveBeenCalled();
    expect(mockWritePreMortemResult).not.toHaveBeenCalled();
    expect(result.preMortemResult).toBeUndefined();
  });

  it("verify: false && preMortem: true → pre-mortem does NOT run (verify gates it)", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});

    const result = await runPipeline(genConfig, mergeConfig, {
      generateOptions: {},
      verify: false,
      preMortem: true,
    });

    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockRunPreMortem).not.toHaveBeenCalled();
    expect(result.verifyResult).toBeUndefined();
    expect(result.preMortemResult).toBeUndefined();
  });

  it("preMortemOptions.model overrides verifyOptions.model", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});

    await runPipeline(genConfig, mergeConfig, {
      generateOptions: {},
      verify: true,
      preMortem: true,
      verifyOptions: { model: "verify-model" },
      preMortemOptions: { model: "pm-model" },
    });

    const pmArgs = mockRunPreMortem.mock.calls[0];
    // Third arg is the options bag
    const pmOpts = pmArgs?.[2] as { model: string };
    expect(pmOpts.model).toBe("pm-model");
  });
});

describe("runPipeline — IO writers called with correct args", () => {
  it("writePlanSet is called with (planSet, planSet.runDir)", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});
    const planSet = makeFixturePlanSet();
    mockGenerate.mockResolvedValueOnce(planSet);

    await runPipeline(genConfig, mergeConfig, { generateOptions: {} });

    expect(mockWritePlanSet).toHaveBeenCalledTimes(1);
    expect(mockWritePlanSet).toHaveBeenCalledWith(planSet, planSet.runDir);
  });

  it("writeMergeResult is called with (mergeResult, planSet.runDir)", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});
    const mergeResult = makeFixtureMergeResult();
    mockMerge.mockResolvedValueOnce(mergeResult);

    await runPipeline(genConfig, mergeConfig, { generateOptions: {} });

    expect(mockWriteMergeResult).toHaveBeenCalledTimes(1);
    expect(mockWriteMergeResult).toHaveBeenCalledWith(
      mergeResult,
      "/tmp/fixture-run",
    );
  });

  it("writeDiversityResult is called with the diversity result", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});
    const diversityResult = makeFixtureDiversityResult();
    mockMeasureDiversity.mockReturnValueOnce(diversityResult);

    const result = await runPipeline(genConfig, mergeConfig, {
      generateOptions: {},
    });

    expect(mockMeasureDiversity).toHaveBeenCalledTimes(1);
    expect(mockWriteDiversityResult).toHaveBeenCalledTimes(1);
    expect(mockWriteDiversityResult).toHaveBeenCalledWith(
      diversityResult,
      "/tmp/fixture-run",
    );
    expect(result.diversityResult).toEqual(diversityResult);
  });

  it("diversity warning is forwarded via onStatusMessage", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});
    mockMeasureDiversity.mockReturnValueOnce({
      ...makeFixtureDiversityResult(),
      warning: "plans are too similar",
    });
    const onStatusMessage = vi.fn();

    await runPipeline(genConfig, mergeConfig, {
      generateOptions: {},
      onStatusMessage,
    });

    const diversityWarnings = onStatusMessage.mock.calls.filter(
      (c) =>
        typeof c[1] === "object" &&
        c[1] !== null &&
        (c[1] as Record<string, unknown>)["type"] === "diversity_warning",
    );
    expect(diversityWarnings.length).toBe(1);
    expect(
      (diversityWarnings[0]?.[1] as Record<string, unknown>)["message"],
    ).toBe("plans are too similar");
  });
});

describe("runPipeline — phase ordering", () => {
  it("calls generate → writePlanSet → measureDiversity → evaluate → merge in order", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});

    // Track invocation order
    const calls: string[] = [];
    mockGenerate.mockImplementationOnce(async () => {
      calls.push("generate");
      return makeFixturePlanSet();
    });
    mockWritePlanSet.mockImplementationOnce(async () => {
      calls.push("writePlanSet");
    });
    mockMeasureDiversity.mockImplementationOnce(() => {
      calls.push("measureDiversity");
      return makeFixtureDiversityResult();
    });
    mockEvaluate.mockImplementationOnce(async () => {
      calls.push("evaluate");
      return makeFixtureEvalResult();
    });
    mockMerge.mockImplementationOnce(async () => {
      calls.push("merge");
      return makeFixtureMergeResult();
    });

    await runPipeline(genConfig, mergeConfig, { generateOptions: {} });

    expect(calls).toEqual([
      "generate",
      "writePlanSet",
      "measureDiversity",
      "evaluate",
      "merge",
    ]);
  });

  it("returns a PipelineResult with planSet, mergeResult, diversityResult populated", async () => {
    const genConfig = GenerateConfigSchema.parse({});
    const mergeConfig = MergeConfigSchema.parse({});

    const result = await runPipeline(genConfig, mergeConfig, {
      generateOptions: {},
      skipEval: true,
    });

    expect(result.planSet).toBeDefined();
    expect(result.mergeResult).toBeDefined();
    expect(result.diversityResult).toBeDefined();
    expect(result.evalResult).toBeUndefined();
    expect(result.verifyResult).toBeUndefined();
    expect(result.preMortemResult).toBeUndefined();
  });
});
