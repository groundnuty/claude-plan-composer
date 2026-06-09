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
  getPlanUsage,
} from "../../src/lib/sdk-helpers.js";
import type { Query } from "@anthropic-ai/claude-agent-sdk";

const USAGE_METHOD =
  "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET";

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
    const messages: SDKMessage[] = [mkResult({ subtype: "error_max_turns" })];
    expect(findResultMessage(messages)?.subtype).toBe("error_max_turns");
  });

  it("returns undefined when no result messages are present", () => {
    expect(findSuccessResult([])).toBeUndefined();
    expect(findLastSuccessResult([])).toBeUndefined();
    expect(findResultMessage([])).toBeUndefined();
  });
});

describe("getPlanUsage (experimental, guarded)", () => {
  const fakeUsage = {
    session: { total_cost_usd: 0.12 },
    subscription_type: "max",
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 34, resets_at: "2026-06-09T14:00:00Z" },
    },
  };

  it("returns null when the SDK build lacks the experimental method", async () => {
    const q = {} as unknown as Query;
    expect(await getPlanUsage(q)).toBeNull();
  });

  it("returns the usage payload when the method resolves", async () => {
    const q = {
      [USAGE_METHOD]: async () => fakeUsage,
    } as unknown as Query;
    const r = await getPlanUsage(q);
    expect(r).toEqual(fakeUsage);
  });

  it("returns null (not throw) when the method rejects", async () => {
    const q = {
      [USAGE_METHOD]: async () => {
        throw new Error("session closed");
      },
    } as unknown as Query;
    expect(await getPlanUsage(q)).toBeNull();
  });

  it("returns null when the property is present but not a function", async () => {
    const q = { [USAGE_METHOD]: 42 } as unknown as Query;
    expect(await getPlanUsage(q)).toBeNull();
  });
});
