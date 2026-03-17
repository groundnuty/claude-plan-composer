# Phase C: Evaluate + Verify Implementation Plan

> **For agentic workers:** REQUIRED: Use superpowers:subagent-driven-development (if subagents available) or superpowers:executing-plans to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement pre-merge evaluation and post-merge verification phases, completing the full generate → evaluate → merge → verify pipeline.

**Architecture:** Two new modules (`src/evaluate/`, `src/verify/`) following the library-first pattern (pure async functions, no I/O). Each uses a cheap model session via `query()` to analyze plans. Evaluation scores plans per-dimension before merge (informing merge weighting). Verification runs 3 quality gates on the merged plan. Both integrate into `runPipeline()` and CLI.

**Tech Stack:** Agent SDK `query()`, Zod v4, Vitest, existing types/patterns from generate+merge phases.

---

## Chunk 1: Evaluation Module

### Task 1: Extend evaluation types

**Files:**
- Modify: `src/types/evaluation.ts`
- Test: `test/types/evaluation.test.ts`

- [ ] **Step 1: Write tests for new evaluation types**

```typescript
// test/types/evaluation.test.ts
import { describe, it, expect } from "vitest";
import type {
  DimensionScore,
  EvalResult,
  Gap,
  PlanScore,
  VerifyGateResult,
  VerifyResult,
} from "../../src/types/evaluation.js";

describe("evaluation types", () => {
  it("PlanScore holds per-plan dimension scores", () => {
    const ps: PlanScore = {
      variantName: "baseline",
      dimensions: [
        { dimension: "Approach", pass: true, critique: "Good" },
      ],
    };
    expect(ps.variantName).toBe("baseline");
    expect(ps.dimensions).toHaveLength(1);
  });

  it("EvalResult holds plan scores, gaps, and convergence", () => {
    const er: EvalResult = {
      planScores: [
        {
          variantName: "baseline",
          dimensions: [{ dimension: "Approach", pass: true, critique: "OK" }],
        },
      ],
      gaps: [{ dimension: "Risk", description: "No plan covers risk" }],
      convergence: 0.75,
      scores: [{ dimension: "Approach", pass: true, critique: "OK" }],
      summary: "Plans are solid",
    };
    expect(er.planScores).toHaveLength(1);
    expect(er.gaps).toHaveLength(1);
    expect(er.convergence).toBe(0.75);
  });

  it("VerifyGateResult has gate name, pass, and findings", () => {
    const gate: VerifyGateResult = {
      gate: "consistency",
      pass: false,
      findings: ["Section 3 contradicts section 5"],
    };
    expect(gate.pass).toBe(false);
  });

  it("VerifyResult holds gate results and overall pass", () => {
    const vr: VerifyResult = {
      gates: [
        { gate: "consistency", pass: true, findings: [] },
        { gate: "completeness", pass: false, findings: ["Lost risk section"] },
        { gate: "actionability", pass: true, findings: [] },
      ],
      pass: false,
      report: "Completeness gate failed",
    };
    expect(vr.pass).toBe(false);
    expect(vr.gates).toHaveLength(3);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `devbox run -- npx vitest run test/types/evaluation.test.ts`
Expected: FAIL — types don't exist yet (PlanScore, VerifyGateResult, VerifyResult)

- [ ] **Step 3: Extend evaluation.ts with new types**

```typescript
// src/types/evaluation.ts
/** Evaluation types for Phase C — evaluate + verify */

export interface DimensionScore {
  readonly dimension: string;
  readonly pass?: boolean;
  readonly score?: number;
  readonly critique: string;
}

/** Per-plan evaluation: scores for one variant across all dimensions */
export interface PlanScore {
  readonly variantName: string;
  readonly dimensions: readonly DimensionScore[];
}

/** Complete evaluation result with per-plan scores, gaps, and convergence */
export interface EvalResult {
  readonly planScores: readonly PlanScore[];
  readonly gaps: readonly Gap[];
  readonly convergence: number;
  /** Aggregated cross-plan scores (for merge prompt injection) */
  readonly scores: readonly DimensionScore[];
  readonly summary: string;
}

export interface Gap {
  readonly dimension: string;
  readonly description: string;
}

/** Single verification gate result */
export interface VerifyGateResult {
  readonly gate: "consistency" | "completeness" | "actionability";
  readonly pass: boolean;
  readonly findings: readonly string[];
}

/** Complete verification result */
export interface VerifyResult {
  readonly gates: readonly VerifyGateResult[];
  readonly pass: boolean;
  readonly report: string;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `devbox run -- npx vitest run test/types/evaluation.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/types/evaluation.ts test/types/evaluation.test.ts
git commit -m "feat: extend evaluation types with PlanScore, VerifyGateResult, VerifyResult"
```

---

### Task 2: Evaluation prompt builder

**Files:**
- Create: `src/evaluate/prompt-builder.ts`
- Test: `test/evaluate/prompt-builder.test.ts`

- [ ] **Step 1: Write tests for evaluation prompt builder**

```typescript
// test/evaluate/prompt-builder.test.ts
import { describe, it, expect } from "vitest";
import { buildEvalPrompt } from "../../src/evaluate/prompt-builder.js";
import type { Plan } from "../../src/types/plan.js";
import type { MergeConfig } from "../../src/types/config.js";

const makePlan = (name: string, content: string): Plan => ({
  variant: { name, guidance: "" },
  content,
  metadata: {
    model: "sonnet",
    turns: 1,
    durationMs: 1000,
    durationApiMs: 800,
    tokenUsage: {
      inputTokens: 100,
      outputTokens: 200,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      costUsd: 0.01,
    },
    costUsd: 0.01,
    stopReason: "end_turn",
    sessionId: "test",
  },
});

const makeConfig = (overrides?: Partial<MergeConfig>): MergeConfig => ({
  model: "sonnet",
  strategy: "simple",
  comparisonMethod: "holistic",
  dimensions: ["Approach", "Technical depth"],
  constitution: [],
  role: "",
  maxTurns: 30,
  timeoutMs: 600000,
  evalScoring: "binary",
  evalPasses: 1,
  evalConsensus: "median",
  ...overrides,
});

describe("buildEvalPrompt", () => {
  it("includes all plan contents wrapped in XML tags", () => {
    const plans = [makePlan("baseline", "# Plan A"), makePlan("depth", "# Plan B")];
    const prompt = buildEvalPrompt(plans, makeConfig());
    expect(prompt).toContain("<generated_plan");
    expect(prompt).toContain("# Plan A");
    expect(prompt).toContain("# Plan B");
  });

  it("lists all dimensions for scoring", () => {
    const plans = [makePlan("a", "plan a")];
    const prompt = buildEvalPrompt(plans, makeConfig());
    expect(prompt).toContain("Approach");
    expect(prompt).toContain("Technical depth");
  });

  it("requests binary scoring when evalScoring is binary", () => {
    const plans = [makePlan("a", "plan")];
    const prompt = buildEvalPrompt(plans, makeConfig({ evalScoring: "binary" }));
    expect(prompt).toContain("pass");
    expect(prompt).toMatch(/true|false/);
  });

  it("requests likert scoring when evalScoring is likert", () => {
    const plans = [makePlan("a", "plan")];
    const prompt = buildEvalPrompt(plans, makeConfig({ evalScoring: "likert" }));
    expect(prompt).toContain("score");
    expect(prompt).toContain("1-5");
  });

  it("requests JSON output format", () => {
    const plans = [makePlan("a", "plan")];
    const prompt = buildEvalPrompt(plans, makeConfig());
    expect(prompt).toContain("JSON");
    expect(prompt).toContain("planScores");
    expect(prompt).toContain("gaps");
  });

  it("requests convergence assessment", () => {
    const plans = [makePlan("a", "plan")];
    const prompt = buildEvalPrompt(plans, makeConfig());
    expect(prompt).toContain("convergence");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `devbox run -- npx vitest run test/evaluate/prompt-builder.test.ts`
Expected: FAIL — module doesn't exist

- [ ] **Step 3: Implement evaluation prompt builder**

```typescript
// src/evaluate/prompt-builder.ts
import { embedPlan } from "../merge/prompt-builder.js";
import type { Plan } from "../types/plan.js";
import type { MergeConfig } from "../types/config.js";

function formatScoringInstruction(mode: "binary" | "likert"): string {
  if (mode === "likert") {
    return `For each dimension, assign a score from 1-5:
  1 = not addressed, 2 = superficial, 3 = adequate, 4 = strong, 5 = exceptional
  Output: { "dimension": "...", "score": N, "critique": "..." }`;
  }
  return `For each dimension, assess pass or fail:
  pass = true if the plan adequately addresses this dimension
  pass = false if the plan fails to address or poorly addresses it
  Output: { "dimension": "...", "pass": true/false, "critique": "..." }`;
}

export function buildEvalPrompt(
  plans: readonly Plan[],
  config: MergeConfig,
): string {
  const embeddedPlans = plans.map((p) => embedPlan(p)).join("\n\n");

  const dimensions = config.dimensions.map((d) =>
    typeof d === "string" ? d : d.name,
  );
  const dimensionList = dimensions.map((d) => `- ${d}`).join("\n");

  const scoringInstruction = formatScoringInstruction(config.evalScoring);

  return `You are an expert plan evaluator. Analyze the following generated plans
and evaluate each one against the specified dimensions.

## Plans to evaluate

${embeddedPlans}

## Dimensions

${dimensionList}

## Scoring

${scoringInstruction}

## Instructions

1. For EACH plan, score it on EVERY dimension listed above.
2. Identify GAPS: dimensions where NO plan scores well (${config.evalScoring === "likert" ? "score <= 2" : "all plans fail"}).
3. Assess CONVERGENCE: how similar are the plans structurally?
   - 0.0 = completely different approaches
   - 0.5 = some shared structure, some differences
   - 1.0 = nearly identical plans

## Output

Respond with ONLY valid JSON (no markdown fences, no explanation):

{
  "planScores": [
    {
      "variantName": "<plan name>",
      "dimensions": [
        ${config.evalScoring === "likert" ? '{ "dimension": "...", "score": 1-5, "critique": "..." }' : '{ "dimension": "...", "pass": true/false, "critique": "..." }'}
      ]
    }
  ],
  "gaps": [
    { "dimension": "...", "description": "why no plan covers this well" }
  ],
  "convergence": 0.0-1.0,
  "summary": "2-3 sentence overall assessment"
}`;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `devbox run -- npx vitest run test/evaluate/prompt-builder.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/evaluate/prompt-builder.ts test/evaluate/prompt-builder.test.ts
git commit -m "feat: add evaluation prompt builder"
```

---

### Task 3: Evaluation response parser

**Files:**
- Create: `src/evaluate/scorer.ts`
- Test: `test/evaluate/scorer.test.ts`
- Reference: `test/fixtures/evaluation-binary.json`, `test/fixtures/evaluation-likert.json`

- [ ] **Step 1: Write tests for scorer**

```typescript
// test/evaluate/scorer.test.ts
import { describe, it, expect } from "vitest";
import { parseEvalResponse, aggregateScores } from "../../src/evaluate/scorer.js";

describe("parseEvalResponse", () => {
  it("parses valid binary eval JSON", () => {
    const json = JSON.stringify({
      planScores: [
        {
          variantName: "baseline",
          dimensions: [
            { dimension: "Approach", pass: true, critique: "Good" },
            { dimension: "Depth", pass: false, critique: "Shallow" },
          ],
        },
      ],
      gaps: [{ dimension: "Risk", description: "Not covered" }],
      convergence: 0.6,
      summary: "Decent plans",
    });
    const result = parseEvalResponse(json);
    expect(result.planScores).toHaveLength(1);
    expect(result.planScores[0].dimensions).toHaveLength(2);
    expect(result.gaps).toHaveLength(1);
    expect(result.convergence).toBe(0.6);
  });

  it("parses valid likert eval JSON", () => {
    const json = JSON.stringify({
      planScores: [
        {
          variantName: "depth",
          dimensions: [
            { dimension: "Approach", score: 4, critique: "Strong" },
          ],
        },
      ],
      gaps: [],
      convergence: 0.8,
      summary: "Good coverage",
    });
    const result = parseEvalResponse(json);
    expect(result.planScores[0].dimensions[0].score).toBe(4);
  });

  it("extracts JSON from markdown code fences", () => {
    const wrapped = '```json\n{"planScores":[],"gaps":[],"convergence":0.5,"summary":"ok"}\n```';
    const result = parseEvalResponse(wrapped);
    expect(result.convergence).toBe(0.5);
  });

  it("throws on invalid JSON", () => {
    expect(() => parseEvalResponse("not json")).toThrow();
  });

  it("throws on missing required fields", () => {
    expect(() => parseEvalResponse('{"planScores":[]}')).toThrow();
  });
});

describe("aggregateScores", () => {
  it("aggregates binary scores across plans using majority", () => {
    const planScores = [
      {
        variantName: "a",
        dimensions: [
          { dimension: "Approach", pass: true, critique: "good" },
        ],
      },
      {
        variantName: "b",
        dimensions: [
          { dimension: "Approach", pass: false, critique: "weak" },
        ],
      },
      {
        variantName: "c",
        dimensions: [
          { dimension: "Approach", pass: true, critique: "solid" },
        ],
      },
    ];
    const result = aggregateScores(planScores, "majority");
    expect(result).toHaveLength(1);
    expect(result[0].pass).toBe(true); // 2 out of 3 pass
  });

  it("aggregates likert scores using median", () => {
    const planScores = [
      {
        variantName: "a",
        dimensions: [{ dimension: "Depth", score: 3, critique: "" }],
      },
      {
        variantName: "b",
        dimensions: [{ dimension: "Depth", score: 5, critique: "" }],
      },
      {
        variantName: "c",
        dimensions: [{ dimension: "Depth", score: 1, critique: "" }],
      },
    ];
    const result = aggregateScores(planScores, "median");
    expect(result).toHaveLength(1);
    expect(result[0].score).toBe(3); // median of [1,3,5]
  });

  it("aggregates likert scores using min", () => {
    const planScores = [
      {
        variantName: "a",
        dimensions: [{ dimension: "Depth", score: 3, critique: "" }],
      },
      {
        variantName: "b",
        dimensions: [{ dimension: "Depth", score: 5, critique: "" }],
      },
    ];
    const result = aggregateScores(planScores, "min");
    expect(result[0].score).toBe(3);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `devbox run -- npx vitest run test/evaluate/scorer.test.ts`
Expected: FAIL — module doesn't exist

- [ ] **Step 3: Implement scorer**

```typescript
// src/evaluate/scorer.ts
import type { DimensionScore, PlanScore, EvalResult, Gap } from "../types/evaluation.js";

interface RawEvalResponse {
  readonly planScores: readonly PlanScore[];
  readonly gaps: readonly Gap[];
  readonly convergence: number;
  readonly summary: string;
}

function extractJson(text: string): string {
  const fenceMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  if (fenceMatch) return fenceMatch[1].trim();
  const braceMatch = text.match(/\{[\s\S]*\}/);
  if (braceMatch) return braceMatch[0];
  return text.trim();
}

export function parseEvalResponse(text: string): RawEvalResponse {
  const jsonStr = extractJson(text);
  const parsed: unknown = JSON.parse(jsonStr);

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("planScores" in parsed) ||
    !("gaps" in parsed) ||
    !("convergence" in parsed) ||
    !("summary" in parsed)
  ) {
    throw new Error(
      "Invalid eval response: missing required fields (planScores, gaps, convergence, summary)",
    );
  }

  return parsed as RawEvalResponse;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!;
}

export function aggregateScores(
  planScores: readonly PlanScore[],
  consensus: "median" | "majority" | "min",
): readonly DimensionScore[] {
  const dimensionMap = new Map<string, readonly DimensionScore[]>();

  for (const ps of planScores) {
    for (const ds of ps.dimensions) {
      const existing = dimensionMap.get(ds.dimension) ?? [];
      dimensionMap.set(ds.dimension, [...existing, ds]);
    }
  }

  const aggregated: DimensionScore[] = [];

  for (const [dimension, scores] of dimensionMap) {
    const isBinary = scores.some((s) => s.pass !== undefined);

    if (isBinary) {
      const passCount = scores.filter((s) => s.pass).length;
      const pass =
        consensus === "min"
          ? passCount === scores.length
          : passCount > scores.length / 2;
      aggregated.push({
        dimension,
        pass,
        critique: scores.map((s) => s.critique).join("; "),
      });
    } else {
      const values = scores.map((s) => s.score ?? 0);
      const score =
        consensus === "min"
          ? Math.min(...values)
          : consensus === "median"
            ? median(values)
            : Math.round(
                values.reduce((a, b) => a + b, 0) / values.length,
              );
      aggregated.push({
        dimension,
        score,
        critique: scores.map((s) => s.critique).join("; "),
      });
    }
  }

  return aggregated;
}

export function buildEvalResult(
  response: RawEvalResponse,
  consensus: "median" | "majority" | "min",
): EvalResult {
  return {
    planScores: response.planScores,
    gaps: response.gaps,
    convergence: response.convergence,
    scores: aggregateScores(response.planScores, consensus),
    summary: response.summary,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `devbox run -- npx vitest run test/evaluate/scorer.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/evaluate/scorer.ts test/evaluate/scorer.test.ts
git commit -m "feat: add evaluation response parser and score aggregation"
```

---

### Task 4: Evaluate entry point

**Files:**
- Create: `src/evaluate/index.ts`
- Test: `test/evaluate/evaluate.test.ts`

- [ ] **Step 1: Write tests for evaluate function**

```typescript
// test/evaluate/evaluate.test.ts
import { describe, it, expect, vi } from "vitest";
import { buildEvalResult } from "../../src/evaluate/scorer.js";
import type { EvalResult, PlanScore } from "../../src/types/evaluation.js";
import type { EvaluateOptions } from "../../src/evaluate/index.js";

// Unit test for buildEvalResult integration (evaluate() itself needs SDK mock)
describe("buildEvalResult", () => {
  it("combines response with aggregation", () => {
    const response = {
      planScores: [
        {
          variantName: "a",
          dimensions: [{ dimension: "Approach", pass: true, critique: "ok" }],
        },
      ] as readonly PlanScore[],
      gaps: [],
      convergence: 0.7,
      summary: "good",
    };
    const result = buildEvalResult(response, "median");
    expect(result.planScores).toHaveLength(1);
    expect(result.scores).toHaveLength(1);
    expect(result.convergence).toBe(0.7);
    expect(result.summary).toBe("good");
  });
});

describe("EvaluateOptions", () => {
  it("type has expected shape", () => {
    const opts: EvaluateOptions = {
      model: "haiku",
      signal: new AbortController().signal,
    };
    expect(opts.model).toBe("haiku");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `devbox run -- npx vitest run test/evaluate/evaluate.test.ts`
Expected: FAIL — module doesn't exist

- [ ] **Step 3: Implement evaluate entry point**

```typescript
// src/evaluate/index.ts
import { query } from "@anthropic-ai/claude-agent-sdk";
import { buildEvalPrompt } from "./prompt-builder.js";
import { parseEvalResponse, buildEvalResult } from "./scorer.js";
import { NdjsonLogger } from "../pipeline/logger.js";
import type { PlanSet } from "../types/plan.js";
import type { MergeConfig } from "../types/config.js";
import type { EvalResult } from "../types/evaluation.js";

export interface EvaluateOptions {
  readonly model?: string;
  readonly signal?: AbortSignal;
}

export async function evaluate(
  planSet: PlanSet,
  config: MergeConfig,
  options: EvaluateOptions = {},
): Promise<EvalResult> {
  const model = options.model ?? "claude-haiku-4-5-20251001";
  const prompt = buildEvalPrompt(planSet.plans, config);

  const logPath = `${planSet.runDir}/eval-session.ndjson`;
  const logger = new NdjsonLogger(logPath);

  const abortController = new AbortController();
  if (options.signal) {
    options.signal.addEventListener("abort", () => abortController.abort());
  }

  try {
    let responseText = "";

    for await (const msg of query({
      prompt,
      options: {
        model,
        maxTurns: 3,
        tools: [],
        permissionMode: "bypassPermissions" as const,
        allowDangerouslySkipPermissions: true,
        settingSources: [],
        persistSession: false,
        abortController,
        env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16000" },
      },
    })) {
      await logger.write(msg);

      if (msg.type === "assistant" && "content" in msg) {
        for (const block of msg.content as readonly { type: string; text?: string }[]) {
          if (block.type === "text" && block.text) {
            responseText += block.text;
          }
        }
      }
    }

    const rawResult = parseEvalResponse(responseText);
    return buildEvalResult(rawResult, config.evalConsensus);
  } finally {
    await logger.close();
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `devbox run -- npx vitest run test/evaluate/evaluate.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/evaluate/index.ts test/evaluate/evaluate.test.ts
git commit -m "feat: add evaluate entry point with SDK session"
```

---

### Task 5: Evaluation I/O + pipeline integration

**Files:**
- Modify: `src/pipeline/io.ts`
- Modify: `src/pipeline/run.ts`
- Test: `test/pipeline/io.test.ts` (extend existing)

- [ ] **Step 1: Write tests for writeEvalResult and readEvalResult**

Add to `test/pipeline/io.test.ts`:

```typescript
// Add these imports at top:
import type { EvalResult } from "../../src/types/evaluation.js";

// Add this describe block:
describe("writeEvalResult / readEvalResult", () => {
  it("writes evaluation.json to the run directory", async () => {
    const dir = path.join(tmpDir, "eval-test");
    await fs.mkdir(dir, { recursive: true });

    const evalResult: EvalResult = {
      planScores: [
        {
          variantName: "baseline",
          dimensions: [{ dimension: "Approach", pass: true, critique: "ok" }],
        },
      ],
      gaps: [{ dimension: "Risk", description: "Not covered" }],
      convergence: 0.7,
      scores: [{ dimension: "Approach", pass: true, critique: "ok" }],
      summary: "Solid evaluation",
    };

    await writeEvalResult(evalResult, dir);

    const written = await fs.readFile(path.join(dir, "evaluation.json"), "utf8");
    const parsed = JSON.parse(written);
    expect(parsed.planScores).toHaveLength(1);
    expect(parsed.gaps).toHaveLength(1);
    expect(parsed.convergence).toBe(0.7);
  });

  it("readEvalResult returns undefined if file doesn't exist", async () => {
    const result = await readEvalResult("/nonexistent/path");
    expect(result).toBeUndefined();
  });

  it("readEvalResult loads existing evaluation.json", async () => {
    const dir = path.join(tmpDir, "eval-read-test");
    await fs.mkdir(dir, { recursive: true });

    const evalResult: EvalResult = {
      planScores: [],
      gaps: [],
      convergence: 0.5,
      scores: [],
      summary: "test",
    };
    await fs.writeFile(
      path.join(dir, "evaluation.json"),
      JSON.stringify(evalResult),
    );

    const result = await readEvalResult(dir);
    expect(result).toBeDefined();
    expect(result!.convergence).toBe(0.5);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `devbox run -- npx vitest run test/pipeline/io.test.ts`
Expected: FAIL — writeEvalResult/readEvalResult don't exist

- [ ] **Step 3: Add writeEvalResult and readEvalResult to io.ts**

Add to `src/pipeline/io.ts`:

```typescript
import type { EvalResult } from "../types/evaluation.js";

export async function writeEvalResult(
  result: EvalResult,
  dir: string,
): Promise<void> {
  await fs.writeFile(
    path.join(dir, "evaluation.json"),
    JSON.stringify(result, null, 2),
  );
}

export async function readEvalResult(
  dir: string,
): Promise<EvalResult | undefined> {
  try {
    const content = await fs.readFile(
      path.join(dir, "evaluation.json"),
      "utf8",
    );
    return JSON.parse(content) as EvalResult;
  } catch {
    return undefined;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `devbox run -- npx vitest run test/pipeline/io.test.ts`
Expected: PASS

- [ ] **Step 5: Update pipeline run.ts to include evaluate**

Modify `src/pipeline/run.ts`:

```typescript
import { generate } from "../generate/index.js";
import type { GenerateOptions } from "../generate/index.js";
import { evaluate } from "../evaluate/index.js";
import type { EvaluateOptions } from "../evaluate/index.js";
import { merge } from "../merge/index.js";
import { writePlanSet, writeMergeResult, writeEvalResult } from "./io.js";
import type { GenerateConfig, MergeConfig } from "../types/config.js";
import type { PipelineResult } from "../types/pipeline.js";

export interface RunOptions {
  readonly generateOptions: GenerateOptions;
  readonly evaluateOptions?: EvaluateOptions;
  readonly skipEval?: boolean;
  readonly signal?: AbortSignal;
}

/**
 * Run the full pipeline: generate → evaluate → merge.
 * Verify phase will be added in a follow-up.
 */
export async function runPipeline(
  genConfig: GenerateConfig,
  mergeConfig: MergeConfig,
  options: RunOptions,
): Promise<PipelineResult> {
  const planSet = await generate(genConfig, {
    ...options.generateOptions,
    signal: options.signal,
  });

  await writePlanSet(planSet, planSet.runDir);

  // Evaluate plans (optional, skipped with --skip-eval)
  let evalResult;
  if (!options.skipEval) {
    evalResult = await evaluate(planSet, mergeConfig, {
      ...options.evaluateOptions,
      signal: options.signal,
    });
    await writeEvalResult(evalResult, planSet.runDir);
  }

  const mergeResult = await merge(planSet, mergeConfig, evalResult);
  await writeMergeResult(mergeResult, planSet.runDir);

  return { planSet, mergeResult, evalResult };
}
```

- [ ] **Step 6: Update PipelineResult type to include evalResult**

In `src/types/pipeline.ts`, add:

```typescript
import type { EvalResult } from "./evaluation.js";

export interface PipelineResult {
  readonly planSet: PlanSet;
  readonly mergeResult: MergeResult;
  readonly evalResult?: EvalResult;
}
```

- [ ] **Step 7: Run full test suite**

Run: `make -f dev.mk check`
Expected: PASS (build + lint + all tests)

- [ ] **Step 8: Commit**

```bash
git add src/pipeline/io.ts src/pipeline/run.ts src/types/pipeline.ts test/pipeline/io.test.ts
git commit -m "feat: integrate evaluate into pipeline with I/O support"
```

---

## Chunk 2: Verification Module

### Task 6: Verification prompt builder

**Files:**
- Create: `src/verify/prompt-builder.ts`
- Test: `test/verify/prompt-builder.test.ts`

- [ ] **Step 1: Write tests for verification prompt builder**

```typescript
// test/verify/prompt-builder.test.ts
import { describe, it, expect } from "vitest";
import { buildVerifyPrompt } from "../../src/verify/prompt-builder.js";

describe("buildVerifyPrompt", () => {
  const mergedPlan = "# Merged Plan\n## Architecture\nUse microservices.\n## Risk\nNo risks.";
  const sourcePlans = [
    { name: "baseline", content: "# Baseline\n## Risk\nDatabase failure risk." },
    { name: "depth", content: "# Depth\n## Risk\nScaling risk." },
  ];

  it("includes merged plan content", () => {
    const prompt = buildVerifyPrompt(mergedPlan, sourcePlans);
    expect(prompt).toContain("# Merged Plan");
    expect(prompt).toContain("Use microservices");
  });

  it("includes all source plans for completeness checking", () => {
    const prompt = buildVerifyPrompt(mergedPlan, sourcePlans);
    expect(prompt).toContain("# Baseline");
    expect(prompt).toContain("# Depth");
  });

  it("defines all 3 quality gates", () => {
    const prompt = buildVerifyPrompt(mergedPlan, sourcePlans);
    expect(prompt).toContain("CONSISTENCY");
    expect(prompt).toContain("COMPLETENESS");
    expect(prompt).toContain("ACTIONABILITY");
  });

  it("requests JSON output format", () => {
    const prompt = buildVerifyPrompt(mergedPlan, sourcePlans);
    expect(prompt).toContain("JSON");
    expect(prompt).toContain("gates");
    expect(prompt).toContain("pass");
    expect(prompt).toContain("findings");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `devbox run -- npx vitest run test/verify/prompt-builder.test.ts`
Expected: FAIL — module doesn't exist

- [ ] **Step 3: Implement verification prompt builder**

```typescript
// src/verify/prompt-builder.ts

export interface SourcePlanRef {
  readonly name: string;
  readonly content: string;
}

export function buildVerifyPrompt(
  mergedPlan: string,
  sourcePlans: readonly SourcePlanRef[],
): string {
  const sourcePlanBlocks = sourcePlans
    .map(
      (p) =>
        `<source_plan name="${p.name}">\n${p.content}\n</source_plan>`,
    )
    .join("\n\n");

  return `You are an expert plan reviewer. Verify the merged plan against 3 quality gates.

## Merged plan to verify

<merged_plan>
${mergedPlan}
</merged_plan>

## Source plans (for completeness checking)

${sourcePlanBlocks}

## Quality Gates

### Gate 1: CONSISTENCY
Check for internal contradictions within the merged plan:
- Does any section contradict another section?
- Are there conflicting recommendations, timelines, or priorities?
- Are technology choices consistent throughout?

### Gate 2: COMPLETENESS
Check for content lost from source plans:
- For each source plan, are its key insights preserved in the merged plan?
- Are risks identified in any source plan present in the merged plan?
- Are unique approaches from individual plans acknowledged (included or explicitly excluded)?

### Gate 3: ACTIONABILITY
Check that each section is executable:
- Does every section have concrete next steps (not just aspirational statements)?
- Are responsibilities and timelines clear?
- Can an engineer read this and know what to do first?

## Output

Respond with ONLY valid JSON (no markdown fences, no explanation):

{
  "gates": [
    {
      "gate": "consistency",
      "pass": true/false,
      "findings": ["specific issue 1", "specific issue 2"]
    },
    {
      "gate": "completeness",
      "pass": true/false,
      "findings": ["specific issue 1"]
    },
    {
      "gate": "actionability",
      "pass": true/false,
      "findings": ["specific issue 1"]
    }
  ],
  "report": "2-3 sentence overall assessment"
}`;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `devbox run -- npx vitest run test/verify/prompt-builder.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/verify/prompt-builder.ts test/verify/prompt-builder.test.ts
git commit -m "feat: add verification prompt builder with 3 quality gates"
```

---

### Task 7: Verification response parser

**Files:**
- Create: `src/verify/gates.ts`
- Test: `test/verify/gates.test.ts`

- [ ] **Step 1: Write tests for gate parser**

```typescript
// test/verify/gates.test.ts
import { describe, it, expect } from "vitest";
import { parseVerifyResponse } from "../../src/verify/gates.js";

describe("parseVerifyResponse", () => {
  it("parses valid verification JSON", () => {
    const json = JSON.stringify({
      gates: [
        { gate: "consistency", pass: true, findings: [] },
        { gate: "completeness", pass: false, findings: ["Lost risk section"] },
        { gate: "actionability", pass: true, findings: [] },
      ],
      report: "Mostly good but missing risk content",
    });
    const result = parseVerifyResponse(json);
    expect(result.pass).toBe(false); // overall fails if any gate fails
    expect(result.gates).toHaveLength(3);
    expect(result.gates[1].pass).toBe(false);
    expect(result.report).toContain("risk");
  });

  it("overall pass is true when all gates pass", () => {
    const json = JSON.stringify({
      gates: [
        { gate: "consistency", pass: true, findings: [] },
        { gate: "completeness", pass: true, findings: [] },
        { gate: "actionability", pass: true, findings: [] },
      ],
      report: "All gates pass",
    });
    const result = parseVerifyResponse(json);
    expect(result.pass).toBe(true);
  });

  it("extracts JSON from markdown fences", () => {
    const wrapped = '```json\n{"gates":[{"gate":"consistency","pass":true,"findings":[]}],"report":"ok"}\n```';
    const result = parseVerifyResponse(wrapped);
    expect(result.gates).toHaveLength(1);
  });

  it("throws on invalid JSON", () => {
    expect(() => parseVerifyResponse("garbage")).toThrow();
  });

  it("throws on missing required fields", () => {
    expect(() => parseVerifyResponse('{"gates":[]}')).toThrow();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `devbox run -- npx vitest run test/verify/gates.test.ts`
Expected: FAIL — module doesn't exist

- [ ] **Step 3: Implement gate parser**

```typescript
// src/verify/gates.ts
import type { VerifyGateResult, VerifyResult } from "../types/evaluation.js";

function extractJson(text: string): string {
  const fenceMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  if (fenceMatch) return fenceMatch[1].trim();
  const braceMatch = text.match(/\{[\s\S]*\}/);
  if (braceMatch) return braceMatch[0];
  return text.trim();
}

interface RawVerifyResponse {
  readonly gates: readonly VerifyGateResult[];
  readonly report: string;
}

export function parseVerifyResponse(text: string): VerifyResult {
  const jsonStr = extractJson(text);
  const parsed: unknown = JSON.parse(jsonStr);

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("gates" in parsed) ||
    !("report" in parsed)
  ) {
    throw new Error(
      "Invalid verify response: missing required fields (gates, report)",
    );
  }

  const raw = parsed as RawVerifyResponse;
  const pass = raw.gates.every((g) => g.pass);

  return {
    gates: raw.gates,
    pass,
    report: raw.report,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `devbox run -- npx vitest run test/verify/gates.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/verify/gates.ts test/verify/gates.test.ts
git commit -m "feat: add verification gate response parser"
```

---

### Task 8: Verify entry point + I/O

**Files:**
- Create: `src/verify/index.ts`
- Modify: `src/pipeline/io.ts` (add writeVerifyResult)
- Test: `test/verify/verify.test.ts`
- Test: `test/pipeline/io.test.ts` (extend)

- [ ] **Step 1: Write tests for verify options type and writeVerifyResult**

```typescript
// test/verify/verify.test.ts
import { describe, it, expect } from "vitest";
import type { VerifyOptions } from "../../src/verify/index.js";

describe("VerifyOptions", () => {
  it("type has expected shape", () => {
    const opts: VerifyOptions = {
      model: "sonnet",
      signal: new AbortController().signal,
    };
    expect(opts.model).toBe("sonnet");
  });
});
```

Add to `test/pipeline/io.test.ts`:

```typescript
import type { VerifyResult } from "../../src/types/evaluation.js";

describe("writeVerifyResult", () => {
  it("writes verification-report.json to the run directory", async () => {
    const dir = path.join(tmpDir, "verify-test");
    await fs.mkdir(dir, { recursive: true });

    const verifyResult: VerifyResult = {
      gates: [
        { gate: "consistency", pass: true, findings: [] },
        { gate: "completeness", pass: true, findings: [] },
        { gate: "actionability", pass: false, findings: ["No next steps in section 3"] },
      ],
      pass: false,
      report: "Actionability gate failed",
    };

    await writeVerifyResult(verifyResult, dir);

    const written = await fs.readFile(path.join(dir, "verification-report.json"), "utf8");
    const parsed = JSON.parse(written);
    expect(parsed.pass).toBe(false);
    expect(parsed.gates).toHaveLength(3);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `devbox run -- npx vitest run test/verify/verify.test.ts test/pipeline/io.test.ts`
Expected: FAIL — verify module and writeVerifyResult don't exist

- [ ] **Step 3: Implement verify entry point**

```typescript
// src/verify/index.ts
import { query } from "@anthropic-ai/claude-agent-sdk";
import { buildVerifyPrompt } from "./prompt-builder.js";
import type { SourcePlanRef } from "./prompt-builder.js";
import { parseVerifyResponse } from "./gates.js";
import { NdjsonLogger } from "../pipeline/logger.js";
import type { PlanSet } from "../types/plan.js";
import type { MergeResult } from "../types/merge-result.js";
import type { VerifyResult } from "../types/evaluation.js";

export interface VerifyOptions {
  readonly model?: string;
  readonly signal?: AbortSignal;
}

export async function verify(
  mergeResult: MergeResult,
  planSet: PlanSet,
  options: VerifyOptions = {},
): Promise<VerifyResult> {
  const model = options.model ?? "claude-sonnet-4-6";

  const sourcePlans: readonly SourcePlanRef[] = planSet.plans.map((p) => ({
    name: p.variant.name,
    content: p.content,
  }));

  const prompt = buildVerifyPrompt(mergeResult.content, sourcePlans);

  const logPath = `${planSet.runDir}/verify-session.ndjson`;
  const logger = new NdjsonLogger(logPath);

  const abortController = new AbortController();
  if (options.signal) {
    options.signal.addEventListener("abort", () => abortController.abort());
  }

  try {
    let responseText = "";

    for await (const msg of query({
      prompt,
      options: {
        model,
        maxTurns: 3,
        tools: [],
        permissionMode: "bypassPermissions" as const,
        allowDangerouslySkipPermissions: true,
        settingSources: [],
        persistSession: false,
        abortController,
        env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16000" },
      },
    })) {
      await logger.write(msg);

      if (msg.type === "assistant" && "content" in msg) {
        for (const block of msg.content as readonly { type: string; text?: string }[]) {
          if (block.type === "text" && block.text) {
            responseText += block.text;
          }
        }
      }
    }

    return parseVerifyResponse(responseText);
  } finally {
    await logger.close();
  }
}
```

- [ ] **Step 4: Add writeVerifyResult to io.ts**

```typescript
import type { VerifyResult } from "../types/evaluation.js";

export async function writeVerifyResult(
  result: VerifyResult,
  dir: string,
): Promise<void> {
  await fs.writeFile(
    path.join(dir, "verification-report.json"),
    JSON.stringify(result, null, 2),
  );
}
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `devbox run -- npx vitest run test/verify/verify.test.ts test/pipeline/io.test.ts`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/verify/index.ts src/verify/prompt-builder.ts src/verify/gates.ts src/pipeline/io.ts test/verify/ test/pipeline/io.test.ts
git commit -m "feat: add verify entry point with SDK session and I/O"
```

---

## Chunk 3: CLI + Public API + Final Integration

### Task 9: CLI integration

**Files:**
- Modify: `src/cli/index.ts`
- Modify: `src/pipeline/run.ts` (add verify to pipeline)
- Modify: `src/types/pipeline.ts` (add verifyResult)

- [ ] **Step 1: Add evaluate subcommand to CLI**

In `src/cli/index.ts`, add an `evaluate` subcommand:

```typescript
program
  .command("evaluate <plans-dir>")
  .description("Evaluate generated plans before merging")
  .option("--config <file>", "Merge config file path")
  .option("--model <name>", "Model for evaluation (default: haiku)")
  .action(async (plansDir: string, opts: { config?: string; model?: string }) => {
    try {
      const mergeConfig = await resolveMergeConfig({
        cliConfigPath: opts.config,
      });
      const planSet = await readPlanSet(path.resolve(plansDir));

      const evalResult = await evaluate(planSet, mergeConfig, {
        model: opts.model,
        signal: abortController.signal,
      });

      await writeEvalResult(evalResult, planSet.runDir);

      // Print summary to stderr
      console.error(`\nEvaluation complete:`);
      console.error(`  Convergence: ${evalResult.convergence.toFixed(2)}`);
      console.error(`  Gaps: ${evalResult.gaps.length}`);
      for (const gap of evalResult.gaps) {
        console.error(`    - ${gap.dimension}: ${gap.description}`);
      }
      console.error(`  Summary: ${evalResult.summary}`);
    } catch (err) {
      // standard error handling
    }
  });
```

- [ ] **Step 2: Add verify subcommand to CLI**

```typescript
program
  .command("verify <plans-dir>")
  .description("Verify merged plan quality")
  .option("--config <file>", "Merge config file path")
  .option("--model <name>", "Model for verification (default: sonnet)")
  .action(async (plansDir: string, opts: { config?: string; model?: string }) => {
    try {
      const resolvedDir = path.resolve(plansDir);
      const planSet = await readPlanSet(resolvedDir);
      const mergeContent = await fs.readFile(
        path.join(resolvedDir, "merged-plan.md"),
        "utf8",
      );

      const mergeResult: MergeResult = {
        content: mergeContent,
        comparison: [],
        strategy: "simple",
        metadata: EMPTY_MERGE_METADATA,
      };

      const verifyResult = await verify(mergeResult, planSet, {
        model: opts.model,
        signal: abortController.signal,
      });

      await writeVerifyResult(verifyResult, resolvedDir);

      console.error(`\nVerification ${verifyResult.pass ? "PASSED" : "FAILED"}:`);
      for (const gate of verifyResult.gates) {
        const icon = gate.pass ? "PASS" : "FAIL";
        console.error(`  ${icon} ${gate.gate}`);
        for (const finding of gate.findings) {
          console.error(`       - ${finding}`);
        }
      }
    } catch (err) {
      // standard error handling
    }
  });
```

- [ ] **Step 3: Add --skip-eval and --verify flags to run subcommand**

Add to existing `run` subcommand options:

```typescript
.option("--skip-eval", "Skip pre-merge evaluation")
.option("--verify", "Run post-merge verification")
```

- [ ] **Step 4: Update run.ts to include verify in pipeline**

```typescript
// In runPipeline, after merge:
let verifyResult;
if (options.verify) {
  verifyResult = await verify(mergeResult, planSet, {
    model: options.verifyModel,
    signal: options.signal,
  });
  await writeVerifyResult(verifyResult, planSet.runDir);
}

return { planSet, mergeResult, evalResult, verifyResult };
```

- [ ] **Step 5: Update PipelineResult to include verifyResult**

```typescript
export interface PipelineResult {
  readonly planSet: PlanSet;
  readonly mergeResult: MergeResult;
  readonly evalResult?: EvalResult;
  readonly verifyResult?: VerifyResult;
}
```

- [ ] **Step 6: Run full test suite**

Run: `make -f dev.mk check`
Expected: PASS

- [ ] **Step 7: Commit**

```bash
git add src/cli/index.ts src/pipeline/run.ts src/types/pipeline.ts
git commit -m "feat: add evaluate/verify CLI subcommands and pipeline integration"
```

---

### Task 10: Public API exports

**Files:**
- Modify: `src/index.ts`

- [ ] **Step 1: Add evaluate and verify exports to barrel**

```typescript
// Evaluate
export { evaluate } from "./evaluate/index.js";
export type { EvaluateOptions } from "./evaluate/index.js";

// Verify
export { verify } from "./verify/index.js";
export type { VerifyOptions } from "./verify/index.js";

// Extended types (already exported: DimensionScore, EvalResult, Gap)
export type { PlanScore, VerifyGateResult, VerifyResult } from "./types/evaluation.js";

// I/O
export { writeEvalResult, readEvalResult, writeVerifyResult } from "./pipeline/io.js";
```

- [ ] **Step 2: Run full CI**

Run: `make -f dev.mk check`
Expected: PASS (build + lint + all tests including new ones)

- [ ] **Step 3: Commit**

```bash
git add src/index.ts
git commit -m "feat: export evaluate and verify from public API"
```

---

### Task 11: Update AGENTS.md and config examples (PR 2 remainder)

**Files:**
- Modify: `AGENTS.md`

- [ ] **Step 1: Update pipeline section to reflect full pipeline**

Change the Pipeline section:

```markdown
## Pipeline

1. **Generate** → parallel `query()` sessions per variant → `PlanSet`
2. **Evaluate** → scores plans per-dimension, detects gaps → `EvalResult`
3. **Merge** → dispatches to strategy (simple/subagent-debate/agent-teams), eval-informed → `MergeResult`
4. **Verify** → 3 quality gates (consistency/completeness/actionability) → `VerifyResult`
```

- [ ] **Step 2: Update implementation status**

```markdown
## Implementation Status

- **Phase B complete**: generate + merge (all committed)
- **Phase C complete**: evaluate + verify (all committed)
- CLI: `cpc generate|evaluate|merge|verify|run` with signal handling
```

- [ ] **Step 3: Commit**

```bash
git add AGENTS.md
git commit -m "docs: update AGENTS.md with full evaluate+verify pipeline"
```

---

## File Structure Summary

```
src/
  evaluate/
    index.ts           — evaluate() entry point, SDK session
    prompt-builder.ts  — evaluation prompt construction
    scorer.ts          — JSON response parser, score aggregation
  verify/
    index.ts           — verify() entry point, SDK session
    prompt-builder.ts  — 3-gate verification prompt
    gates.ts           — gate response parser
  types/
    evaluation.ts      — PlanScore, VerifyGateResult, VerifyResult (extended)
  pipeline/
    run.ts             — generate → evaluate → merge → verify
    io.ts              — writeEvalResult, readEvalResult, writeVerifyResult
  cli/
    index.ts           — evaluate/verify subcommands, --skip-eval, --verify flags
  index.ts             — export evaluate, verify, new types

test/
  types/
    evaluation.test.ts — type validation tests
  evaluate/
    prompt-builder.test.ts
    scorer.test.ts
    evaluate.test.ts
  verify/
    prompt-builder.test.ts
    gates.test.ts
    verify.test.ts
  pipeline/
    io.test.ts         — extended with eval/verify I/O tests
```

## Dependency Graph

```
Task 1 (types)
  ├→ Task 2 (eval prompt builder)
  ├→ Task 3 (eval scorer)
  │    └→ Task 4 (evaluate entry point)
  │         └→ Task 5 (eval I/O + pipeline)
  ├→ Task 6 (verify prompt builder)
  ├→ Task 7 (verify gates)
  │    └→ Task 8 (verify entry point + I/O)
  └────────→ Task 9 (CLI integration) ← depends on Tasks 5, 8
              └→ Task 10 (public API exports)
                  └→ Task 11 (docs)
```

Tasks 2-3 and 6-7 can be parallelized (eval and verify have no dependency on each other).
