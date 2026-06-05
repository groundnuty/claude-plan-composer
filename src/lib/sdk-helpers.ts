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
} from "@anthropic-ai/claude-agent-sdk";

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
 * `terminal_reason` and `subtype` for inclusion in MergeError/VerifyError
 * messages. Empty string when no result message is present (caller can
 * concatenate unconditionally).
 */
export function describeFailedResult(messages: readonly SDKMessage[]): string {
  const errorMsg = findResultMessage(messages);
  if (!errorMsg) return "";
  const reason =
    "terminal_reason" in errorMsg && errorMsg.terminal_reason !== undefined
      ? errorMsg.terminal_reason
      : undefined;
  if (!reason) return "";
  return ` (terminal_reason=${reason}, subtype=${errorMsg.subtype ?? "unknown"})`;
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
