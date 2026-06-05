import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as path from "node:path";

/**
 * Control-flow guard for the /cpc-verify dynamic workflow script.
 *
 * Dynamic workflows are executed by the Claude Code runtime, not by vitest, so
 * we can't run the real agents here. Instead we emulate the runtime's wrapper
 * (the script ends in a top-level `return`, which the runtime wraps in an async
 * function) and inject STUB implementations of the workflow globals
 * (agent / parallel / phase / log / args). This exercises the script's real
 * branching — parallel gate fan-out, the citation adversarial pass, the
 * no-citations auto-pass, and overall pass/fail aggregation — without any API
 * calls. It catches syntax errors and control-flow regressions in CI.
 */

const workflowPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../.claude/workflows/cpc-verify.js",
);

interface StubControls {
  hasCites: boolean;
  citeVerified: boolean;
}

interface RunResult {
  pass: boolean;
  gates: { gate: string; pass: boolean; findings: string }[];
  citationVerdicts: unknown[];
  summary: string;
}

/** Build a stub `agent()` that returns schema-shaped data based on label. */
function makeAgent(ctrl: StubControls) {
  return async (_prompt: string, opts: { label?: string } = {}) => {
    const label = opts.label ?? "";
    if (label.startsWith("gate:factual-extract")) {
      return ctrl.hasCites
        ? {
            hasFactualContent: true,
            claims: [
              { claim: "Smith et al., 2021", kind: "citation", location: "S1" },
              { claim: "uses Dijkstra", kind: "algorithm", location: "S2" },
            ],
            findings: "2 claims",
          }
        : { hasFactualContent: false, claims: [], findings: "none" };
    }
    if (label.startsWith("gate:")) {
      return {
        gate: label.split(":")[1]!.toUpperCase(),
        pass: true,
        findings: "ok",
      };
    }
    if (label.startsWith("cite:")) {
      return {
        claim: "x",
        verified: ctrl.citeVerified,
        confidence: "high",
        evidence: "found",
      };
    }
    return "wrote files";
  };
}

async function runWorkflow(ctrl: StubControls): Promise<RunResult> {
  const raw = readFileSync(workflowPath, "utf8");
  // Emulate the runtime wrapper: drop the ESM export, wrap the body (which ends
  // in a top-level `return`) in an async IIFE.
  const body = raw.replace("export const meta", "const meta");
  const fn = new Function(
    "agent",
    "parallel",
    "pipeline",
    "phase",
    "log",
    "args",
    `return (async () => {\n${body}\n})();`,
  );
  const parallel = (thunks: (() => Promise<unknown>)[]) =>
    Promise.all(thunks.map((t) => t()));
  const pipeline = async () => {
    throw new Error("pipeline not used by cpc-verify");
  };
  return (await fn(
    makeAgent(ctrl),
    parallel,
    pipeline,
    () => {},
    () => {},
    "run-dir",
  )) as RunResult;
}

describe("/cpc-verify workflow control flow", () => {
  it("returns four gates with the expected names", async () => {
    const r = await runWorkflow({ hasCites: false, citeVerified: true });
    expect(r.gates.map((g) => g.gate)).toEqual([
      "CONSISTENCY",
      "COMPLETENESS",
      "ACTIONABILITY",
      "FACTUAL_ACCURACY",
    ]);
  });

  it("overall PASS when all gates pass and all citations verify", async () => {
    const r = await runWorkflow({ hasCites: true, citeVerified: true });
    expect(r.pass).toBe(true);
    expect(r.citationVerdicts).toHaveLength(2);
    expect(r.gates.find((g) => g.gate === "FACTUAL_ACCURACY")!.pass).toBe(true);
  });

  it("overall FAIL when any citation is refuted", async () => {
    const r = await runWorkflow({ hasCites: true, citeVerified: false });
    expect(r.pass).toBe(false);
    const factual = r.gates.find((g) => g.gate === "FACTUAL_ACCURACY")!;
    expect(factual.pass).toBe(false);
    expect(factual.findings).toMatch(/could not be verified/);
  });

  it("FACTUAL_ACCURACY auto-passes when there are no checkable claims", async () => {
    const r = await runWorkflow({ hasCites: false, citeVerified: true });
    const factual = r.gates.find((g) => g.gate === "FACTUAL_ACCURACY")!;
    expect(factual.pass).toBe(true);
    expect(r.citationVerdicts).toHaveLength(0);
    expect(factual.findings).toMatch(/No citations/);
  });
});
