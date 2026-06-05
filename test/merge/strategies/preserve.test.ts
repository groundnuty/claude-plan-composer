/**
 * Unit tests for PreserveStrategy.merge() — happy path, structured-catalog
 * parsing, and error/degradation paths. The Agent SDK is mocked; fs writes go
 * to a per-test tmp dir so the test stages the artifacts the strategy reads back.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
  SDKMessage,
  SDKResultSuccess,
} from "@anthropic-ai/claude-agent-sdk";

import { PreserveStrategy } from "../../../src/merge/strategies/preserve.js";
import { MergeError } from "../../../src/types/errors.js";
import {
  makePlan,
  makePlanSet,
  makeDefaultMergeConfig,
} from "../../helpers/factories.js";

const mockQuery = vi.fn();
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: (args: unknown) => mockQuery(args),
}));

function scriptedQuery(messages: readonly SDKMessage[]) {
  return (async function* () {
    for (const m of messages) yield m;
  })();
}

function successResult(): SDKResultSuccess {
  return {
    type: "result",
    subtype: "success",
    duration_ms: 1234,
    duration_api_ms: 1000,
    is_error: false,
    num_turns: 6,
    result: "done",
    stop_reason: "end_turn",
    total_cost_usd: 0.5,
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
        costUSD: 0.5,
        webSearchRequests: 0,
        contextWindow: 200000,
      },
    },
    permission_denials: [],
    uuid: "result-uuid-1" as `${string}-${string}-${string}-${string}-${string}`,
    session_id: "sess-preserve-1",
  } as SDKResultSuccess;
}

function errorResult(): SDKMessage {
  return {
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    num_turns: 1,
    stop_reason: "error",
    terminal_reason: "max_turns",
  } as unknown as SDKMessage;
}

const VALID_CATALOG = {
  ideas: [
    {
      id: 1,
      title: "Reframe as a data-quality problem",
      idea: "Treat the dead-end as a symptom of noisy inputs; audit the dataset first.",
      sourceLenses: ["data-quality-lens", "measurement-lens"],
      bet: "The blocker is data noise, not the method.",
      validation: "Re-run on a hand-cleaned 100-sample subset; if metrics jump, confirmed.",
      risks: ["Cleaning may not scale"],
      relatedIdeaIds: [2],
    },
    {
      id: 2,
      title: "Reformulate the research question",
      idea: "The current question may be unanswerable as posed; narrow the scope.",
      sourceLenses: ["adversarial-lens"],
      bet: "A narrower question is tractable with existing tools.",
      validation: "Draft 3 narrower questions; check each against available data.",
      risks: ["Narrowing may reduce novelty"],
      relatedIdeaIds: [],
    },
  ],
  convergentThemes: [
    { theme: "Inputs are the suspect, not the algorithm", lenses: ["data-quality-lens", "measurement-lens"] },
  ],
  summary: "Two broad families of direction: fix the inputs, or change the question.",
};

const TMPDIR_ROOT = process.env["TMPDIR"] ?? os.tmpdir();
let runDir: string;

beforeEach(async () => {
  runDir = await fs.mkdtemp(path.join(TMPDIR_ROOT, "preserve-strategy-"));
  mockQuery.mockReset();
});

afterEach(async () => {
  await fs.rm(runDir, { recursive: true, force: true });
});

function plansFixture() {
  return makePlanSet([
    makePlan({ variant: { name: "data-quality-lens", guidance: "" }, content: "A".repeat(2000) }),
    makePlan({ variant: { name: "measurement-lens", guidance: "" }, content: "B".repeat(2000) }),
    makePlan({ variant: { name: "adversarial-lens", guidance: "" }, content: "C".repeat(2000) }),
  ]);
}

describe("PreserveStrategy.merge — happy path", () => {
  it("returns the catalog markdown as content and a parsed ideaCatalog", async () => {
    const plans = plansFixture();
    const config = makeDefaultMergeConfig({ strategy: "preserve" });
    const mdPath = path.join(runDir, "idea-catalog.md");
    const jsonPath = path.join(runDir, "idea-catalog.json");
    const md = "# Idea Catalog\n\nTwo families of direction.";
    await fs.writeFile(mdPath, md);
    await fs.writeFile(jsonPath, JSON.stringify(VALID_CATALOG));

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    const result = await new PreserveStrategy().merge(plans, config, mdPath);

    expect(result.strategy).toBe("preserve");
    expect(result.content).toBe(md);
    expect(result.comparison).toEqual([]);
    expect(result.metadata.sourcePlans).toBe(3);
    expect(result.metadata.sessionId).toBe("sess-preserve-1");
    expect(result.ideaCatalog).toBeDefined();
    expect(result.ideaCatalog!.ideas).toHaveLength(2);
    expect(result.ideaCatalog!.ideas[0]!.sourceLenses).toContain("data-quality-lens");
    expect(result.ideaCatalog!.convergentThemes).toHaveLength(1);
  });
});

describe("PreserveStrategy.merge — degradation", () => {
  it("still returns (ideaCatalog undefined) when the JSON is missing", async () => {
    const plans = plansFixture();
    const config = makeDefaultMergeConfig({ strategy: "preserve" });
    const mdPath = path.join(runDir, "idea-catalog.md");
    await fs.writeFile(mdPath, "# Idea Catalog\n\nMarkdown only.");
    // intentionally do NOT write idea-catalog.json

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    const result = await new PreserveStrategy().merge(plans, config, mdPath);
    expect(result.content).toContain("Markdown only");
    expect(result.ideaCatalog).toBeUndefined();
  });

  it("leaves ideaCatalog undefined when the JSON fails schema validation", async () => {
    const plans = plansFixture();
    const config = makeDefaultMergeConfig({ strategy: "preserve" });
    const mdPath = path.join(runDir, "idea-catalog.md");
    const jsonPath = path.join(runDir, "idea-catalog.json");
    await fs.writeFile(mdPath, "# Idea Catalog");
    await fs.writeFile(jsonPath, JSON.stringify({ ideas: "not-an-array" }));

    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    const result = await new PreserveStrategy().merge(plans, config, mdPath);
    expect(result.ideaCatalog).toBeUndefined();
    expect(result.content).toBe("# Idea Catalog");
  });
});

describe("PreserveStrategy.merge — error paths", () => {
  it("throws MergeError when no success result is produced", async () => {
    const plans = plansFixture();
    const config = makeDefaultMergeConfig({ strategy: "preserve" });
    const mdPath = path.join(runDir, "idea-catalog.md");

    mockQuery.mockReturnValue(scriptedQuery([errorResult()]));

    await expect(
      new PreserveStrategy().merge(plans, config, mdPath),
    ).rejects.toThrow(MergeError);
  });

  it("throws MergeError when the catalog markdown was not written", async () => {
    const plans = plansFixture();
    const config = makeDefaultMergeConfig({ strategy: "preserve" });
    const mdPath = path.join(runDir, "idea-catalog.md");
    // success result, but no file on disk
    mockQuery.mockReturnValue(scriptedQuery([successResult()]));

    await expect(
      new PreserveStrategy().merge(plans, config, mdPath),
    ).rejects.toThrow(/did not write the idea catalog/);
  });
});
