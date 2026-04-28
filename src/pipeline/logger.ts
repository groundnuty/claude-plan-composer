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

/** NDJSON logger that handles backpressure for SDK message streams */
export class NdjsonLogger {
  private readonly stream: WriteStream;
  private _bytesWritten = 0;

  constructor(logPath: string, phase?: PhaseEvent) {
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
    const line = JSON.stringify(msg) + "\n";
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
