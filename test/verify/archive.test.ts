import * as os from "node:os";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { archivePriorVerifyOutputs } from "../../src/verify/archive.js";

const TMPDIR = process.env["TMPDIR"] ?? os.tmpdir();

describe("archivePriorVerifyOutputs", () => {
  let runDir: string;

  beforeEach(async () => {
    runDir = path.join(
      TMPDIR,
      `archive-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    await fs.mkdir(runDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(runDir, { recursive: true, force: true });
  });

  it("returns null and creates nothing when no prior verify outputs exist", async () => {
    const result = await archivePriorVerifyOutputs(runDir);
    expect(result).toBeNull();
    const entries = await fs.readdir(runDir);
    expect(entries).toHaveLength(0);
  });

  it("archives a verification-report.json into verify-iter-1 on first run", async () => {
    const reportPath = path.join(runDir, "verification-report.json");
    await fs.writeFile(
      reportPath,
      JSON.stringify({
        gates: [
          { gate: "consistency", pass: true, findings: [] },
          { gate: "completeness", pass: false, findings: ["missing X"] },
        ],
        pass: false,
        report: "1/2",
      }),
    );

    const archived = await archivePriorVerifyOutputs(runDir);
    expect(archived).toContain("verify-iter-1");

    // Original file is moved (gone from run dir)
    await expect(fs.access(reportPath)).rejects.toThrow();

    // Archived copy exists
    const archivedReport = path.join(archived!, "verification-report.json");
    await expect(fs.access(archivedReport)).resolves.toBeUndefined();

    // iter-meta.json captures the prior state
    const meta = JSON.parse(
      await fs.readFile(path.join(archived!, "iter-meta.json"), "utf-8"),
    ) as {
      iteration: number;
      priorVerifyPass: boolean | null;
      priorVerifyFailedGates: string[] | null;
    };
    expect(meta.iteration).toBe(1);
    expect(meta.priorVerifyPass).toBe(false);
    expect(meta.priorVerifyFailedGates).toEqual(["completeness"]);
  });

  it("snapshots merged-plan files alongside (copy, not move)", async () => {
    await fs.writeFile(path.join(runDir, "verification-report.json"), "{}");
    await fs.writeFile(
      path.join(runDir, "merged-plan.md"),
      "# the actual plan",
    );
    await fs.writeFile(
      path.join(runDir, "merged-plan-critique.md"),
      "---\ntotal_issues: 0\n---\n",
    );

    const archived = await archivePriorVerifyOutputs(runDir);
    expect(archived).not.toBeNull();

    // merged-plan.md is COPIED (still in run dir AND in archive)
    await expect(
      fs.access(path.join(runDir, "merged-plan.md")),
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(archived!, "merged-plan.md")),
    ).resolves.toBeUndefined();
    expect(
      await fs.readFile(path.join(archived!, "merged-plan.md"), "utf-8"),
    ).toBe("# the actual plan");

    // critique copied too
    await expect(
      fs.access(path.join(archived!, "merged-plan-critique.md")),
    ).resolves.toBeUndefined();
  });

  it("increments to verify-iter-2 when verify-iter-1 already exists", async () => {
    await fs.mkdir(path.join(runDir, "verify-iter-1"), { recursive: true });
    await fs.writeFile(path.join(runDir, "verification-report.json"), "{}");

    const archived = await archivePriorVerifyOutputs(runDir);
    expect(archived).toContain("verify-iter-2");
  });

  it("fills gaps and finds the highest existing iteration", async () => {
    // Existing iter-1 and iter-3 (gap at 2 — perhaps deleted manually)
    await fs.mkdir(path.join(runDir, "verify-iter-1"), { recursive: true });
    await fs.mkdir(path.join(runDir, "verify-iter-3"), { recursive: true });
    await fs.writeFile(path.join(runDir, "verification-report.json"), "{}");

    const archived = await archivePriorVerifyOutputs(runDir);
    expect(archived).toContain("verify-iter-4");
  });

  it("ignores unrelated directories matching similar patterns", async () => {
    await fs.mkdir(path.join(runDir, "verify-iter-extra"), { recursive: true });
    await fs.mkdir(path.join(runDir, "iter-1"), { recursive: true }); // missing 'verify-' prefix
    await fs.writeFile(path.join(runDir, "verification-report.json"), "{}");

    const archived = await archivePriorVerifyOutputs(runDir);
    expect(archived).toContain("verify-iter-1");
  });

  it("archives pre-mortem outputs alongside verify outputs", async () => {
    await fs.writeFile(path.join(runDir, "verification-report.json"), "{}");
    await fs.writeFile(
      path.join(runDir, "pre-mortem.md"),
      "# Pre-mortem findings",
    );
    await fs.writeFile(path.join(runDir, "pre-mortem.json"), "{}");

    const archived = await archivePriorVerifyOutputs(runDir);
    await expect(
      fs.access(path.join(archived!, "pre-mortem.md")),
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(archived!, "pre-mortem.json")),
    ).resolves.toBeUndefined();
    // moved out of run dir
    await expect(fs.access(path.join(runDir, "pre-mortem.md"))).rejects.toThrow();
  });

  it("archives session ndjson files too", async () => {
    await fs.writeFile(
      path.join(runDir, "verify-session.ndjson"),
      '{"type":"phase"}\n',
    );

    const archived = await archivePriorVerifyOutputs(runDir);
    expect(archived).toContain("verify-iter-1");
    await expect(
      fs.access(path.join(archived!, "verify-session.ndjson")),
    ).resolves.toBeUndefined();
  });
});
