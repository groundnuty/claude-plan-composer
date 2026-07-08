import * as os from "node:os";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  parseGateAnswer,
  gateContext,
} from "../../src/generate/session-runner.js";
import {
  loadExistingPlan,
  findLatestRunDir,
} from "../../src/generate/index.js";
import { GenerateConfigSchema } from "../../src/types/config.js";
import type { Plan, Variant } from "../../src/types/plan.js";

// ---------------------------------------------------------------------------
// parseGateAnswer — pure input mapping for the sequential gate
// ---------------------------------------------------------------------------

describe("parseGateAnswer", () => {
  it("maps continue answers to 'next'", () => {
    for (const a of ["", "y", "Y", "yes", "  YES  "]) {
      expect(parseGateAnswer(a)).toBe("next");
    }
  });
  it("maps stop answers to 'stop'", () => {
    for (const a of ["n", "N", "no", " No "]) {
      expect(parseGateAnswer(a)).toBe("stop");
    }
  });
  it("maps all-remaining answers to 'all'", () => {
    for (const a of ["a", "A", "all", " ALL "]) {
      expect(parseGateAnswer(a)).toBe("all");
    }
  });
  it("returns null for unrecognised input (caller re-prompts)", () => {
    for (const a of ["maybe", "x", "yep", "1"]) {
      expect(parseGateAnswer(a)).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// gateContext — roster-aware [n/N] counting (correct on resume)
// ---------------------------------------------------------------------------

describe("gateContext", () => {
  const plan = {
    variant: { name: "x", guidance: "" },
    content: "c",
    metadata: {} as Plan["metadata"],
  } as Plan;

  it("fresh run: index/total count the batch as the full roster", () => {
    // batch of 4, none done before → first lens is [1/4], 3 left
    const c0 = gateContext(plan, 0, 4, 0, 4, 0);
    expect(c0.index).toBe(0); // display index+1 = 1
    expect(c0.total).toBe(4);
    expect(c0.remaining).toBe(3);
    const c3 = gateContext(plan, 3, 4, 0, 4, 0);
    expect(c3.index).toBe(3); // [4/4]
    expect(c3.remaining).toBe(0);
  });

  it("resume: already-done lenses count toward [n/N] (the reported bug)", () => {
    // 1 lens already done, 3 being generated (batch=3, offset=1, total=4).
    // First generated lens must read [2/4] with 2 left — not [1/3].
    const c0 = gateContext(plan, 0, 3, 1, 4, 8.24);
    expect(c0.index).toBe(1); // index+1 = 2 → "[2/4]"
    expect(c0.total).toBe(4);
    expect(c0.remaining).toBe(2);
    // last of the batch → [4/4], 0 left
    const c2 = gateContext(plan, 2, 3, 1, 4, 20);
    expect(c2.index).toBe(3);
    expect(c2.total).toBe(4);
    expect(c2.remaining).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// sequential config field
// ---------------------------------------------------------------------------

describe("GenerateConfig.sequential", () => {
  it("defaults to false", () => {
    const cfg = GenerateConfigSchema.parse({});
    expect(cfg.sequential).toBe(false);
  });
  it("parses when set true", () => {
    const cfg = GenerateConfigSchema.parse({ sequential: true });
    expect(cfg.sequential).toBe(true);
  });
  it("coexists with per-variant promptFile (no incompatibility)", () => {
    const cfg = GenerateConfigSchema.parse({
      sequential: true,
      variants: [{ name: "a", promptFile: "/x/a.md" }],
    });
    expect(cfg.sequential).toBe(true);
    expect(cfg.variants[0]!.promptFile).toBe("/x/a.md");
  });
});

// ---------------------------------------------------------------------------
// resume helpers — filesystem (no API)
// ---------------------------------------------------------------------------

describe("loadExistingPlan", () => {
  let dir: string;
  const variant: Variant = { name: "security", guidance: "" };

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "seq-load-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("returns null when the plan file is missing", async () => {
    expect(await loadExistingPlan(dir, variant, 100)).toBeNull();
  });

  it("returns null when the plan is smaller than minOutputBytes", async () => {
    await fs.writeFile(path.join(dir, "plan-security.md"), "tiny");
    expect(await loadExistingPlan(dir, variant, 100)).toBeNull();
  });

  it("returns a Plan when present and large enough", async () => {
    const content = "x".repeat(200);
    await fs.writeFile(path.join(dir, "plan-security.md"), content);
    const plan = await loadExistingPlan(dir, variant, 100);
    expect(plan).not.toBeNull();
    expect(plan!.variant.name).toBe("security");
    expect(plan!.content).toBe(content);
    // no meta.json → zeroed metadata
    expect(plan!.metadata.costUsd).toBe(0);
  });

  it("reads sibling meta.json when present", async () => {
    await fs.writeFile(path.join(dir, "plan-security.md"), "y".repeat(200));
    await fs.writeFile(
      path.join(dir, "plan-security.meta.json"),
      JSON.stringify({
        model: "claude-fable-5",
        turns: 7,
        durationMs: 1,
        durationApiMs: 1,
        tokenUsage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          costUsd: 0.42,
        },
        costUsd: 0.42,
        stopReason: null,
        sessionId: "s",
      }),
    );
    const plan = await loadExistingPlan(dir, variant, 100);
    expect(plan!.metadata.model).toBe("claude-fable-5");
    expect(plan!.metadata.costUsd).toBe(0.42);
  });
});

describe("findLatestRunDir", () => {
  let base: string;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), "seq-latest-"));
  });
  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  it("returns undefined when no run dir has plan-*.md", async () => {
    await fs.mkdir(path.join(base, "empty"), { recursive: true });
    expect(await findLatestRunDir(base)).toBeUndefined();
  });

  it("finds a nested run dir containing a plan file", async () => {
    const run = path.join(base, "multi-abc", "20260101-000000");
    await fs.mkdir(run, { recursive: true });
    await fs.writeFile(path.join(run, "plan-x.md"), "content");
    expect(await findLatestRunDir(base)).toBe(run);
  });

  it("picks the most recently modified run dir among several", async () => {
    const older = path.join(base, "run-older");
    const newer = path.join(base, "run-newer");
    await fs.mkdir(older, { recursive: true });
    await fs.writeFile(path.join(older, "plan-a.md"), "a");
    await fs.mkdir(newer, { recursive: true });
    await fs.writeFile(path.join(newer, "plan-b.md"), "b");
    // Force `newer` to have a strictly later mtime than `older`.
    const t0 = new Date(Date.now() - 60_000);
    await fs.utimes(older, t0, t0);
    const latest = await findLatestRunDir(base);
    expect(latest).toBe(newer);
  });
});
