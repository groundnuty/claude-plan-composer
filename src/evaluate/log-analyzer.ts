/**
 * NDJSON session log analyzer — extracts metrics from generation/merge logs.
 * Pure file parsing, zero LLM cost.
 */

import * as fs from "node:fs/promises";

/** Aggregated metrics from a single NDJSON session log. */
export interface LogAnalysis {
  readonly totalTurns: number;
  readonly toolCalls: Readonly<Record<string, number>>;
  readonly filesRead: readonly string[];
  readonly webSearches: readonly string[];
  readonly tokenUsage: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheCreation: number;
  };
  readonly model: string;
  readonly durationMs: number;
  readonly costUsd: number;
}

/**
 * Parse a single NDJSON log line, returning null for malformed lines.
 * Exported for testing only.
 */
export function parseLine(line: string): Record<string, unknown> | null {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Extract tool call info from an assistant message content block. */
function processToolUseBlock(
  block: Record<string, unknown>,
  filesRead: Set<string>,
  webSearches: string[],
  toolCalls: Record<string, number>,
): void {
  const name = (block.name as string) ?? "unknown";
  toolCalls[name] = (toolCalls[name] ?? 0) + 1;

  const input = block.input as Record<string, unknown> | undefined;
  if (!input) return;

  if (name === "Read" && typeof input.file_path === "string") {
    filesRead.add(input.file_path);
  }
  if (name === "WebSearch" && typeof input.query === "string") {
    webSearches.push(input.query);
  }
}

/** Extract token totals from the result message's modelUsage map. */
function extractTokenUsage(modelUsage: Record<string, unknown>): {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
} {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheCreation = 0;

  for (const modelData of Object.values(modelUsage)) {
    const d = modelData as Record<string, number>;
    input += d.inputTokens ?? 0;
    output += d.outputTokens ?? 0;
    cacheRead += d.cacheReadInputTokens ?? 0;
    cacheCreation += d.cacheCreationInputTokens ?? 0;
  }

  return { input, output, cacheRead, cacheCreation };
}

/**
 * Analyze a NDJSON session log and return aggregated metrics.
 *
 * Reads the file line-by-line, extracting:
 * - Tool call frequency counts
 * - Unique file paths from Read tool calls
 * - Web search queries
 * - Token usage from the result message
 * - Model name, duration, and cost
 */
export async function analyzeSessionLog(
  logPath: string,
): Promise<LogAnalysis> {
  const content = await fs.readFile(logPath, "utf-8");
  const lines = content.split("\n").filter(Boolean);

  let totalTurns = 0;
  const toolCalls: Record<string, number> = {};
  const filesRead = new Set<string>();
  const webSearches: string[] = [];
  let tokenUsage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  let model = "unknown";
  let durationMs = 0;
  let costUsd = 0;

  for (const line of lines) {
    const msg = parseLine(line);
    if (!msg) continue;

    // Init message — extract model name
    if (msg.type === "system" && msg.subtype === "init") {
      model = (msg.model as string) ?? "unknown";
    }

    // Assistant messages — extract tool calls
    if (msg.type === "assistant") {
      const message = msg.message as Record<string, unknown> | undefined;
      const content = message?.content as Record<string, unknown>[] | undefined;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === "tool_use") {
            processToolUseBlock(block, filesRead, webSearches, toolCalls);
          }
        }
      }
    }

    // Result message — extract totals
    if (msg.type === "result") {
      totalTurns = (msg.num_turns as number) ?? totalTurns;
      durationMs = (msg.duration_ms as number) ?? durationMs;
      costUsd = (msg.total_cost_usd as number) ?? costUsd;

      const modelUsage = msg.modelUsage as Record<string, unknown> | undefined;
      if (modelUsage) {
        tokenUsage = extractTokenUsage(modelUsage);
      }
    }
  }

  return {
    totalTurns,
    toolCalls: { ...toolCalls },
    filesRead: [...filesRead].sort(),
    webSearches: [...webSearches],
    tokenUsage,
    model,
    durationMs,
    costUsd,
  };
}

/** Compute Jaccard similarity coefficient between two string arrays. */
export function jaccardOverlap(
  a: readonly string[],
  b: readonly string[],
): number {
  const setA = new Set(a);
  const setB = new Set(b);
  const intersection = [...setA].filter((x) => setB.has(x)).length;
  const union = new Set([...setA, ...setB]).size;
  return union > 0 ? intersection / union : 0;
}
