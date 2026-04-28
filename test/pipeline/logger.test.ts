import * as os from "node:os";
import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { NdjsonLogger } from "../../src/pipeline/logger.js";

const TMPDIR = process.env["TMPDIR"] ?? os.tmpdir();

describe("NdjsonLogger.bytesWritten", () => {
  let logPath: string;

  afterEach(async () => {
    if (logPath) await fs.rm(logPath, { force: true });
  });

  it("returns header bytes before any writes (header is auto-emitted)", () => {
    logPath = path.join(TMPDIR, `logger-test-${Date.now()}.ndjson`);
    const logger = new NdjsonLogger(logPath);
    // Constructor writes a tool_meta header, so bytesWritten > 0 even before .write()
    expect(logger.bytesWritten).toBeGreaterThan(0);
    logger.close();
  });

  it("returns bytes written after writes", async () => {
    logPath = path.join(TMPDIR, `logger-test-${Date.now()}.ndjson`);
    const logger = new NdjsonLogger(logPath);
    await logger.write({ type: "test", data: "hello" });
    expect(logger.bytesWritten).toBeGreaterThan(0);
    await logger.close();
  });
});
