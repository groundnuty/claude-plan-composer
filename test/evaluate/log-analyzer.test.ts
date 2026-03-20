import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  analyzeSessionLog,
  jaccardOverlap,
  parseLine,
} from "../../src/evaluate/log-analyzer.js";

const tmpDir = path.resolve(
  process.env.TMPDIR || "/tmp",
  `cpc-log-test-${Date.now()}`,
);

beforeEach(() => fs.mkdirSync(tmpDir, { recursive: true }));
afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function writeLog(name: string, lines: object[]): string {
  const logPath = path.join(tmpDir, name);
  fs.writeFileSync(logPath, lines.map((l) => JSON.stringify(l)).join("\n"));
  return logPath;
}

// ---------------------------------------------------------------------------
// parseLine
// ---------------------------------------------------------------------------

describe("parseLine", () => {
  it("parses valid JSON", () => {
    const result = parseLine('{"type":"system"}');
    expect(result).toEqual({ type: "system" });
  });

  it("returns null for malformed JSON", () => {
    expect(parseLine("not json")).toBeNull();
    expect(parseLine("{broken")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// analyzeSessionLog
// ---------------------------------------------------------------------------

describe("analyzeSessionLog", () => {
  it("extracts model from init message", async () => {
    const logPath = writeLog("init.log", [
      { type: "system", subtype: "init", model: "claude-opus-4-6" },
      { type: "result", num_turns: 0 },
    ]);
    const result = await analyzeSessionLog(logPath);
    expect(result.model).toBe("claude-opus-4-6");
  });

  it("extracts tool call counts", async () => {
    const logPath = writeLog("tools.log", [
      { type: "system", subtype: "init", model: "opus" },
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              name: "Read",
              input: { file_path: "/tmp/a.py" },
            },
          ],
        },
      },
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              name: "Read",
              input: { file_path: "/tmp/b.py" },
            },
            {
              type: "tool_use",
              name: "Glob",
              input: { pattern: "*.py" },
            },
          ],
        },
      },
      {
        type: "result",
        num_turns: 3,
        total_cost_usd: 0.5,
        duration_ms: 10000,
      },
    ]);
    const result = await analyzeSessionLog(logPath);
    expect(result.toolCalls.Read).toBe(2);
    expect(result.toolCalls.Glob).toBe(1);
    expect(result.totalTurns).toBe(3);
    expect(result.model).toBe("opus");
    expect(result.costUsd).toBe(0.5);
    expect(result.durationMs).toBe(10000);
  });

  it("extracts unique file paths from Read calls", async () => {
    const logPath = writeLog("reads.log", [
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              name: "Read",
              input: { file_path: "/a.py" },
            },
            {
              type: "tool_use",
              name: "Read",
              input: { file_path: "/b.py" },
            },
            {
              type: "tool_use",
              name: "Read",
              input: { file_path: "/a.py" },
            },
          ],
        },
      },
      { type: "result", num_turns: 1 },
    ]);
    const result = await analyzeSessionLog(logPath);
    expect(result.filesRead).toEqual(["/a.py", "/b.py"]);
  });

  it("extracts web search queries", async () => {
    const logPath = writeLog("search.log", [
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              name: "WebSearch",
              input: { query: "STAR aligner memory" },
            },
          ],
        },
      },
      { type: "result", num_turns: 1 },
    ]);
    const result = await analyzeSessionLog(logPath);
    expect(result.webSearches).toEqual(["STAR aligner memory"]);
  });

  it("extracts token usage from modelUsage", async () => {
    const logPath = writeLog("tokens.log", [
      {
        type: "result",
        num_turns: 5,
        total_cost_usd: 1.23,
        duration_ms: 60000,
        modelUsage: {
          "claude-opus-4-6": {
            inputTokens: 10000,
            outputTokens: 5000,
            cacheReadInputTokens: 20000,
            cacheCreationInputTokens: 8000,
          },
        },
      },
    ]);
    const result = await analyzeSessionLog(logPath);
    expect(result.tokenUsage).toEqual({
      input: 10000,
      output: 5000,
      cacheRead: 20000,
      cacheCreation: 8000,
    });
  });

  it("aggregates tokens across multiple models", async () => {
    const logPath = writeLog("multi-model.log", [
      {
        type: "result",
        num_turns: 5,
        modelUsage: {
          "claude-opus-4-6": {
            inputTokens: 100,
            outputTokens: 50,
            cacheReadInputTokens: 200,
            cacheCreationInputTokens: 80,
          },
          "claude-haiku-4-5": {
            inputTokens: 30,
            outputTokens: 20,
            cacheReadInputTokens: 10,
            cacheCreationInputTokens: 5,
          },
        },
      },
    ]);
    const result = await analyzeSessionLog(logPath);
    expect(result.tokenUsage.input).toBe(130);
    expect(result.tokenUsage.output).toBe(70);
    expect(result.tokenUsage.cacheRead).toBe(210);
    expect(result.tokenUsage.cacheCreation).toBe(85);
  });

  it("handles empty log file", async () => {
    const logPath = writeLog("empty.log", []);
    const result = await analyzeSessionLog(logPath);
    expect(result.totalTurns).toBe(0);
    expect(result.filesRead).toEqual([]);
    expect(result.webSearches).toEqual([]);
    expect(result.model).toBe("unknown");
    expect(result.costUsd).toBe(0);
  });

  it("skips non-tool_use content blocks", async () => {
    const logPath = writeLog("text-blocks.log", [
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Let me check the files." },
            { type: "thinking", thinking: "internal reasoning" },
            {
              type: "tool_use",
              name: "Glob",
              input: { pattern: "*.ts" },
            },
          ],
        },
      },
      { type: "result", num_turns: 1 },
    ]);
    const result = await analyzeSessionLog(logPath);
    expect(Object.keys(result.toolCalls)).toEqual(["Glob"]);
    expect(result.toolCalls.Glob).toBe(1);
  });

  it("skips malformed lines gracefully", async () => {
    const logPath = path.join(tmpDir, "malformed.log");
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", model: "opus" }),
      "this is not json {{{",
      JSON.stringify({ type: "result", num_turns: 2 }),
    ].join("\n");
    fs.writeFileSync(logPath, lines);

    const result = await analyzeSessionLog(logPath);
    expect(result.model).toBe("opus");
    expect(result.totalTurns).toBe(2);
  });

  it("handles assistant message without content array", async () => {
    const logPath = writeLog("no-content.log", [
      { type: "assistant", message: {} },
      { type: "assistant", message: { content: null } },
      { type: "result", num_turns: 1 },
    ]);
    const result = await analyzeSessionLog(logPath);
    expect(result.totalTurns).toBe(1);
    expect(Object.keys(result.toolCalls)).toHaveLength(0);
  });

  it("returns immutable toolCalls (not shared reference)", async () => {
    const logPath = writeLog("immutable.log", [
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "Read", input: { file_path: "/x" } },
          ],
        },
      },
      { type: "result", num_turns: 1 },
    ]);
    const result = await analyzeSessionLog(logPath);
    // Mutating the returned object should not affect a second call
    (result.toolCalls as Record<string, number>).Read = 999;
    const result2 = await analyzeSessionLog(logPath);
    expect(result2.toolCalls.Read).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// jaccardOverlap
// ---------------------------------------------------------------------------

describe("jaccardOverlap", () => {
  it("computes overlap correctly", () => {
    expect(jaccardOverlap(["a", "b", "c"], ["b", "c", "d"])).toBeCloseTo(0.5);
  });

  it("returns 1 for identical sets", () => {
    expect(jaccardOverlap(["a", "b"], ["a", "b"])).toBe(1);
  });

  it("returns 0 for disjoint sets", () => {
    expect(jaccardOverlap(["a"], ["b"])).toBe(0);
  });

  it("returns 0 for empty sets", () => {
    expect(jaccardOverlap([], [])).toBe(0);
  });

  it("handles one empty set", () => {
    expect(jaccardOverlap(["a", "b"], [])).toBe(0);
  });

  it("ignores duplicates within a single array", () => {
    expect(jaccardOverlap(["a", "a", "b"], ["a", "b"])).toBe(1);
  });
});
