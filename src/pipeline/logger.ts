import { createWriteStream, type WriteStream } from "node:fs";
import {
  VERSION,
  GIT_COMMIT,
  GIT_DESCRIBE,
  GIT_DIRTY,
  BUILD_DATE,
} from "../generated/version.js";

export interface PhaseEvent {
  readonly name: string;
  readonly ordinal: number;
}

/** Optional projection applied to every message before serialization. */
export type LogRedactor = (msg: unknown) => unknown;

export interface NdjsonLoggerOptions {
  readonly phase?: PhaseEvent;
  /**
   * Project each message before serialization (e.g. strip assistant text or
   * embedded plan content for privacy). The header and phase event lines are
   * NOT redacted — they only carry tool metadata. Default: identity.
   */
  readonly redact?: LogRedactor;
}

/** NDJSON logger that handles backpressure for SDK message streams */
export class NdjsonLogger {
  private readonly stream: WriteStream;
  private readonly redact: LogRedactor;
  private _bytesWritten = 0;

  /**
   * @param logPath  Path to write NDJSON output
   * @param opts     Optional phase event for the header and a redactor
   *                 callback. For backward compatibility, a bare PhaseEvent
   *                 is also accepted as the second argument.
   */
  constructor(logPath: string, opts?: PhaseEvent | NdjsonLoggerOptions) {
    const normalized: NdjsonLoggerOptions =
      opts && "name" in opts && "ordinal" in opts
        ? { phase: opts }
        : (opts ?? {});
    const phase = normalized.phase;
    this.redact = normalized.redact ?? ((m) => m);
    this.stream = createWriteStream(logPath);
    // Header — record producing tool version + git state + run start time.
    // Always the first line so log archaeology survives compaction or
    // partial reads.
    const header =
      JSON.stringify({
        type: "tool_meta",
        tool: "cpc",
        version: VERSION,
        git_commit: GIT_COMMIT,
        git_describe: GIT_DESCRIBE,
        git_dirty: GIT_DIRTY,
        build_date: BUILD_DATE,
        run_started: new Date().toISOString(),
      }) + "\n";
    this._bytesWritten += Buffer.byteLength(header, "utf8");
    this.stream.write(header);
    if (phase) {
      const line =
        JSON.stringify({
          type: "phase",
          name: phase.name,
          ordinal: phase.ordinal,
        }) + "\n";
      this._bytesWritten += Buffer.byteLength(line, "utf8");
      this.stream.write(line);
    }
  }

  /** Write a message as an NDJSON line, awaiting drain if needed */
  async write(msg: unknown): Promise<void> {
    const projected = this.redact(msg);
    const line = JSON.stringify(projected) + "\n";
    this._bytesWritten += Buffer.byteLength(line, "utf8");
    const ok = this.stream.write(line);
    if (!ok) {
      await new Promise<void>((resolve) => this.stream.once("drain", resolve));
    }
  }

  /** Number of bytes written to the log file so far */
  get bytesWritten(): number {
    return this._bytesWritten;
  }

  /** Close the stream and wait for it to finish */
  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.stream.end(resolve));
  }
}
