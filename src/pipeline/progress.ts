import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { isAssistant, isResult } from "../lib/sdk-helpers.js";

/** Lightweight progress tracker for long-running SDK sessions. */
export class SessionProgress {
  private readonly label: string;
  private readonly t0 = Date.now();
  private turns = 0;
  private toolCalls = 0;
  private lastLogAt = 0;

  constructor(label: string) {
    this.label = label;
    this.log("session started");
  }

  /** Call on each message from query(). Logs noteworthy events. */
  onMessage(msg: SDKMessage): void {
    if (isAssistant(msg)) {
      this.turns++;
      const content = msg.message?.content;
      if (Array.isArray(content)) {
        const toolNames: string[] = [];
        for (const block of content) {
          if (block.type === "tool_use" && typeof block.name === "string") {
            toolNames.push(block.name);
          }
        }
        if (toolNames.length > 0) {
          this.toolCalls += toolNames.length;
          this.log(`turn ${this.turns} → tools: ${toolNames.join(", ")}`);
          return;
        }
      }
      this.logThrottled(`turn ${this.turns} → generating text`);
    } else if (isResult(msg)) {
      const cost = msg.subtype === "success" ? msg.total_cost_usd : undefined;
      const costStr = typeof cost === "number" ? ` ($${cost.toFixed(4)})` : "";
      this.log(
        `done — ${this.turns} turns, ${this.toolCalls} tool calls${costStr}`,
      );
    }
  }

  private log(detail: string): void {
    const elapsed = ((Date.now() - this.t0) / 1000).toFixed(1);
    console.error(`[${elapsed}s] ${this.label}: ${detail}`);
    this.lastLogAt = Date.now();
  }

  /** Log at most once every 10s to avoid spam during long text generation. */
  private logThrottled(detail: string): void {
    if (Date.now() - this.lastLogAt > 10_000) {
      this.log(detail);
    }
  }
}
