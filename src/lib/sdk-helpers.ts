/**
 * Typed helpers for the Agent SDK message boundary.
 *
 * The SDK already exports a discriminated `SDKMessage` union with
 * `SDKResultSuccess` and `SDKAssistantMessage` variants, but most callers
 * have been narrowing via `(m: any) => m.type === "result"` followed by
 * `as any` field access. This module replaces those patterns with proper
 * type guards so the compiler can catch typos and refactors.
 */

import type {
  SDKMessage,
  SDKResultMessage,
  SDKResultSuccess,
  SDKAssistantMessage,
  Query,
  SDKControlGetUsageResponse,
} from "@anthropic-ai/claude-agent-sdk";

/** Re-export the SDK's usage-response type under a stable cpc name. */
export type PlanUsage = SDKControlGetUsageResponse;

/**
 * Best-effort read of session cost + plan rate-limit usage from a LIVE query.
 *
 * Wraps the SDK's experimental `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()`
 * control method (0.3.169+). Returns the structured usage (session cost,
 * subscription_type, rate-limit windows) or `null` when:
 *   - the installed SDK build doesn't expose the method,
 *   - the session is no longer live / the control request fails.
 *
 * The method name is deliberately unstable upstream, so this is the single
 * guarded choke point — if the API changes, only this function changes.
 * Must be called while the query stream is still active (mid-iteration),
 * not after the generator has completed.
 */
export async function getPlanUsage(query: Query): Promise<PlanUsage | null> {
  const method = (
    query as unknown as {
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: () => Promise<PlanUsage>;
    }
  ).usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
  if (typeof method !== "function") return null;
  try {
    return await method.call(query);
  } catch {
    return null;
  }
}

/** Type guard: is the message an `assistant` message? */
export function isAssistant(msg: SDKMessage): msg is SDKAssistantMessage {
  return msg.type === "assistant";
}

/** Type guard: is the message any `result` message (success or error)? */
export function isResult(msg: SDKMessage): msg is SDKResultMessage {
  return msg.type === "result";
}

/** Type guard: is the message a successful `result` message? */
export function isSuccessResult(msg: SDKMessage): msg is SDKResultSuccess {
  return msg.type === "result" && msg.subtype === "success";
}

/**
 * Find the first `result:success` message in a stream snapshot.
 * Returns undefined if the stream produced an error result or terminated
 * without a result message (e.g. abort).
 */
export function findSuccessResult(
  messages: readonly SDKMessage[],
): SDKResultSuccess | undefined {
  return messages.find(isSuccessResult);
}

/**
 * Find the LAST `result:success` message in a stream snapshot. Useful when
 * a strategy retries — the second success result is what callers want for
 * cost/duration accounting, not the first (which may have failed to write
 * its output file).
 */
export function findLastSuccessResult(
  messages: readonly SDKMessage[],
): SDKResultSuccess | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && isSuccessResult(m)) return m;
  }
  return undefined;
}

/**
 * Find the most recent `result` message of any subtype.
 * Useful when callers want to diagnose error/aborted runs by inspecting
 * `subtype`, `terminal_reason`, or `stop_reason`.
 */
export function findResultMessage(
  messages: readonly SDKMessage[],
): SDKResultMessage | undefined {
  return messages.find(isResult);
}

/**
 * Render a diagnostic suffix from an error result, exposing the SDK's
 * `terminal_reason`, `subtype`, `stop_reason`, `api_error_status`, and
 * permission-denial count for inclusion in MergeError/VerifyError
 * messages. Empty string when no result message is present (caller can
 * concatenate unconditionally).
 *
 * Each field is included only when present so the suffix stays short
 * for the common case (a single dominant failure reason).
 */
export function describeFailedResult(messages: readonly SDKMessage[]): string {
  const errorMsg = findResultMessage(messages);
  if (!errorMsg) return "";

  const parts: string[] = [];

  if (
    "terminal_reason" in errorMsg &&
    errorMsg.terminal_reason !== undefined &&
    errorMsg.terminal_reason !== null
  ) {
    parts.push(`terminal_reason=${String(errorMsg.terminal_reason)}`);
  }
  if (errorMsg.subtype) {
    parts.push(`subtype=${errorMsg.subtype}`);
  }
  if (
    "stop_reason" in errorMsg &&
    errorMsg.stop_reason !== undefined &&
    errorMsg.stop_reason !== null
  ) {
    parts.push(`stop_reason=${String(errorMsg.stop_reason)}`);
  }
  if (
    "api_error_status" in errorMsg &&
    typeof errorMsg.api_error_status === "number"
  ) {
    parts.push(`api_error_status=${errorMsg.api_error_status}`);
  }
  if (
    "permission_denials" in errorMsg &&
    Array.isArray(errorMsg.permission_denials) &&
    errorMsg.permission_denials.length > 0
  ) {
    parts.push(`denials=${errorMsg.permission_denials.length}`);
  }

  if (parts.length === 0) return "";
  return ` (${parts.join(", ")})`;
}

/**
 * Collect the concatenated text blocks from an assistant message.
 *
 * The SDK's assistant message has `.message.content`, an array of typed
 * content blocks (text, tool_use, thinking, citations, ...). This helper
 * picks the text blocks and joins them with newlines, matching the legacy
 * `(msg as any).message.content.filter((b: any) => b.type === "text")`
 * pattern that appears in multiple places in the codebase.
 *
 * Tool-use and thinking blocks are skipped — callers that need them
 * should narrow `msg.message.content` themselves.
 */
export function collectAssistantText(msg: SDKAssistantMessage): string {
  const content = msg.message?.content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

/**
 * Iterate any SDKMessage stream and accumulate all assistant text.
 * Convenience for callers that don't need the per-message granularity.
 */
export function collectStreamText(messages: readonly SDKMessage[]): string {
  return messages.filter(isAssistant).map(collectAssistantText).join("\n");
}
