import { describe, it, expect } from "vitest";
import type {
  SDKMessage,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  describeFailedResult,
  findSuccessResult,
  findLastSuccessResult,
  findResultMessage,
} from "../../src/lib/sdk-helpers.js";

function mkResult(overrides: Partial<SDKResultMessage>): SDKMessage {
  return {
    type: "result",
    subtype: "error_max_turns",
    duration_ms: 1000,
    duration_api_ms: 800,
    is_error: true,
    num_turns: 10,
    result: "",
    stop_reason: null,
    total_cost_usd: 0.01,
    usage: {} as never,
    modelUsage: {},
    permission_denials: [],
    uuid: "00000000-0000-0000-0000-000000000000" as never,
    session_id: "test-session",
    ...overrides,
  } as SDKMessage;
}

describe("describeFailedResult", () => {
  it("returns empty string when no result message is present", () => {
    expect(describeFailedResult([])).toBe("");
  });

  it("returns empty string when error result carries no diagnostic fields", () => {
    const messages: SDKMessage[] = [
      mkResult({ subtype: undefined as never, terminal_reason: undefined }),
    ];
    expect(describeFailedResult(messages)).toBe("");
  });

  it("surfaces terminal_reason when present", () => {
    const messages: SDKMessage[] = [
      mkResult({ terminal_reason: "max_turns" as never }),
    ];
    const out = describeFailedResult(messages);
    expect(out).toContain("terminal_reason=max_turns");
    expect(out).toContain("subtype=error_max_turns");
  });

  it("surfaces stop_reason when terminal_reason is absent", () => {
    const messages: SDKMessage[] = [
      mkResult({ stop_reason: "tool_use", terminal_reason: undefined }),
    ];
    const out = describeFailedResult(messages);
    expect(out).toContain("stop_reason=tool_use");
    expect(out).not.toContain("terminal_reason=");
  });

  it("surfaces api_error_status as a number", () => {
    const messages: SDKMessage[] = [
      mkResult({
        api_error_status: 529,
        subtype: "error_during_execution",
      }),
    ];
    const out = describeFailedResult(messages);
    expect(out).toContain("api_error_status=529");
  });

  it("surfaces permission_denials count when nonzero", () => {
    const messages: SDKMessage[] = [
      mkResult({
        permission_denials: [
          { tool_name: "Bash", tool_use_id: "id1", tool_input: {} },
          { tool_name: "Bash", tool_use_id: "id2", tool_input: {} },
        ] as never,
      }),
    ];
    const out = describeFailedResult(messages);
    expect(out).toContain("denials=2");
  });

  it("omits denials when permission_denials is empty", () => {
    const messages: SDKMessage[] = [
      mkResult({ terminal_reason: "max_turns" as never }),
    ];
    expect(describeFailedResult(messages)).not.toContain("denials=");
  });

  it("composes multiple fields with comma separation", () => {
    const messages: SDKMessage[] = [
      mkResult({
        terminal_reason: "blocking_limit" as never,
        stop_reason: "end_turn",
        api_error_status: 429,
      }),
    ];
    const out = describeFailedResult(messages);
    // shape: " (terminal_reason=..., subtype=..., stop_reason=..., api_error_status=...)"
    expect(out.startsWith(" (")).toBe(true);
    expect(out.endsWith(")")).toBe(true);
    expect(out).toContain("terminal_reason=blocking_limit");
    expect(out).toContain("stop_reason=end_turn");
    expect(out).toContain("api_error_status=429");
    // Ensure parts are comma-separated
    expect(out.split(", ").length).toBeGreaterThanOrEqual(3);
  });
});

describe("findSuccessResult / findLastSuccessResult / findResultMessage", () => {
  it("findSuccessResult returns the first success", () => {
    const messages: SDKMessage[] = [
      mkResult({
        subtype: "success",
        is_error: false,
        session_id: "first",
      } as never),
      mkResult({
        subtype: "success",
        is_error: false,
        session_id: "second",
      } as never),
    ];
    expect(findSuccessResult(messages)?.session_id).toBe("first");
  });

  it("findLastSuccessResult returns the last success (retry semantics)", () => {
    const messages: SDKMessage[] = [
      mkResult({
        subtype: "success",
        is_error: false,
        session_id: "first",
      } as never),
      mkResult({
        subtype: "success",
        is_error: false,
        session_id: "second",
      } as never),
    ];
    expect(findLastSuccessResult(messages)?.session_id).toBe("second");
  });

  it("findResultMessage returns any result, success or error", () => {
    const messages: SDKMessage[] = [
      mkResult({ subtype: "error_max_turns" }),
    ];
    expect(findResultMessage(messages)?.subtype).toBe("error_max_turns");
  });

  it("returns undefined when no result messages are present", () => {
    expect(findSuccessResult([])).toBeUndefined();
    expect(findLastSuccessResult([])).toBeUndefined();
    expect(findResultMessage([])).toBeUndefined();
  });
});
