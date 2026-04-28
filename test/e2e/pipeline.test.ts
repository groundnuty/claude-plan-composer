import * as os from "node:os";
/**
 * E2E pipeline test: generate -> merge (simple/holistic)
 *
 * Makes REAL Claude API calls (costs ~$1).
 * Excluded from default `vitest run` via vitest.config.ts.
 * Run explicitly: `vitest run test/e2e/`
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { generate } from "../../src/generate/index.js";
import { merge } from "../../src/merge/index.js";
import type { GenerateConfig } from "../../src/types/config.js";
import type { MergeConfig } from "../../src/types/config.js";
import type { PlanSet } from "../../src/types/plan.js";
import {
  GenerateConfigSchema,
  MergeConfigSchema,
} from "../../src/types/config.js";

const TMPDIR = process.env["TMPDIR"] ?? os.tmpdir();
const outputDir = path.join(
  TMPDIR,
  `e2e-pipeline-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const promptFile = path.join(outputDir, "prompt.md");

// genConfig is created lazily after prompt file is written (see beforeAll)
let genConfig: GenerateConfig;

const mergeConfig: MergeConfig = MergeConfigSchema.parse({
  model: "haiku",
  maxTurns: 10,
  timeoutMs: 120_000,
  strategy: "simple",
  comparisonMethod: "holistic",
});

const twoStageMergeConfig: MergeConfig = MergeConfigSchema.parse({
  model: "haiku",
  maxTurns: 10,
  timeoutMs: 120_000,
  strategy: "simple",
  comparisonMethod: "holistic",
  mergeStages: 2,
});

const PROMPT =
  "Create a plan for a Python CLI calculator that supports add, subtract, multiply, divide. " +
  "Include project structure, key function signatures, error handling, and testing approach.";

// Skip unless Claude auth is available (API key or logged-in Claude Code CLI)
async function hasClaudeAuth(): Promise<boolean> {
  if (process.env["ANTHROPIC_API_KEY"]) return true;
  try {
    const { execFileSync } = await import("node:child_process");
    execFileSync("claude", ["--version"], { stdio: "ignore", timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

const suite = (await hasClaudeAuth()) ? describe : describe.skip;

suite("E2E: generate -> merge pipeline", () => {
  let planSet: PlanSet;
  let runDir: string;

  beforeAll(async () => {
    const t0 = Date.now();
    const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

    // Write prompt to temp file (generate reads config.prompt as a file path)
    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(promptFile, PROMPT);

    genConfig = GenerateConfigSchema.parse({
      model: "haiku",
      maxTurns: 10,
      timeoutMs: 120_000,
      minOutputBytes: 500,
      prompt: promptFile,
      variants: [
        { name: "concise", guidance: "Be concise and minimal." },
        { name: "detailed", guidance: "Be detailed and thorough." },
      ],
    });

    console.log(
      `[${elapsed()}] Starting generate phase (2 variants, model=${genConfig.model})...`,
    );
    planSet = await generate(genConfig, {
      outputDir,
    });

    runDir = planSet.runDir;
    console.log(
      `[${elapsed()}] Generate complete → ${planSet.plans.length} plans`,
    );
  }, 300_000);

  afterAll(async () => {
    try {
      await fs.rm(outputDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  });

  it("full pipeline: generate 2 variants then merge", async () => {
    const t0 = Date.now();
    const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

    // --- Validate generate output ---
    expect(planSet.plans).toHaveLength(2);

    // Each plan has content > 500 bytes
    for (const plan of planSet.plans) {
      const sizeBytes = Buffer.byteLength(plan.content, "utf-8");
      console.log(
        `  ${plan.variant.name}: ${sizeBytes} bytes, ${plan.metadata.durationMs}ms, $${plan.metadata.costUsd.toFixed(4)}`,
      );
      expect(sizeBytes).toBeGreaterThan(500);
    }

    // Plan files were written to disk by the session runner
    const concisePath = path.join(runDir, "plan-concise.md");
    const detailedPath = path.join(runDir, "plan-detailed.md");
    const conciseExists = await fs.stat(concisePath).then(
      () => true,
      () => false,
    );
    const detailedExists = await fs.stat(detailedPath).then(
      () => true,
      () => false,
    );
    expect(conciseExists).toBe(true);
    expect(detailedExists).toBe(true);

    // NDJSON log files exist in the run directory
    const conciseLogPath = path.join(runDir, "plan-concise.log");
    const detailedLogPath = path.join(runDir, "plan-detailed.log");
    const conciseLogExists = await fs.stat(conciseLogPath).then(
      () => true,
      () => false,
    );
    const detailedLogExists = await fs.stat(detailedLogPath).then(
      () => true,
      () => false,
    );
    expect(conciseLogExists).toBe(true);
    expect(detailedLogExists).toBe(true);

    // --- Merge phase ---
    console.log(
      `[${elapsed()}] Starting merge phase (strategy=${mergeConfig.strategy}, model=${mergeConfig.model})...`,
    );
    const mergeResult = await merge(planSet, mergeConfig);

    // MergeResult has content > 500 bytes
    const mergeSizeBytes = Buffer.byteLength(mergeResult.content, "utf-8");
    console.log(
      `[${elapsed()}] Merge complete → ${mergeSizeBytes} bytes, $${mergeResult.metadata.totalCostUsd.toFixed(4)}`,
    );
    expect(mergeSizeBytes).toBeGreaterThan(500);

    // merged-plan.md was written to disk by the merge strategy
    const mergedPlanPath = path.join(runDir, "merged-plan.md");
    const mergedPlanExists = await fs.stat(mergedPlanPath).then(
      () => true,
      () => false,
    );
    expect(mergedPlanExists).toBe(true);

    const mergedContent = await fs.readFile(mergedPlanPath, "utf-8");
    expect(Buffer.byteLength(mergedContent, "utf-8")).toBeGreaterThan(500);

    console.log(`[${elapsed()}] All assertions passed`);
  }, 600_000);

  it("NDJSON log files contain valid JSON with expected message types", async () => {
    // This test depends on runDir being set by beforeAll.
    // If beforeAll failed, planSet will be undefined.
    if (!runDir) {
      expect.fail("runDir not set -- beforeAll likely failed");
    }

    const entries = await fs.readdir(runDir);
    const logFiles = entries.filter((f) => f.endsWith(".log"));

    expect(logFiles.length).toBeGreaterThanOrEqual(2);

    let foundAssistantOrResult = false;

    for (const logFile of logFiles) {
      const logContent = await fs.readFile(path.join(runDir, logFile), "utf-8");

      const lines = logContent.trimEnd().split("\n");
      expect(lines.length).toBeGreaterThan(0);

      for (const line of lines) {
        // Each line must be valid JSON
        const parsed = JSON.parse(line);
        expect(parsed).toBeDefined();
        expect(typeof parsed).toBe("object");

        if (parsed.type === "assistant" || parsed.type === "result") {
          foundAssistantOrResult = true;
        }
      }
    }

    expect(foundAssistantOrResult).toBe(true);
  }, 180_000);

  it("two-stage merge: analysis then judgment (mergeStages=2)", async () => {
    if (!planSet) {
      expect.fail("planSet not set -- beforeAll likely failed");
    }

    const t0 = Date.now();
    const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

    // Use a separate run directory so two-stage artifacts don't collide
    // with the single-stage test's merged-plan.md / merged-plan.log.
    const twoStageRunDir = path.join(outputDir, "two-stage");
    await fs.mkdir(twoStageRunDir, { recursive: true });

    const twoStagePlanSet: PlanSet = {
      ...planSet,
      runDir: twoStageRunDir,
    };

    console.log(
      `[${elapsed()}] Starting two-stage merge (mergeStages=2, model=${twoStageMergeConfig.model})...`,
    );
    const mergeResult = await merge(twoStagePlanSet, twoStageMergeConfig);
    console.log(
      `[${elapsed()}] Two-stage merge complete → ${Buffer.byteLength(mergeResult.content, "utf-8")} bytes, $${mergeResult.metadata.totalCostUsd.toFixed(4)}`,
    );

    // --- Merged plan exists and is > 500 bytes ---
    const mergedPlanPath = path.join(twoStageRunDir, "merged-plan.md");
    const mergedContent = await fs.readFile(mergedPlanPath, "utf-8");
    expect(Buffer.byteLength(mergedContent, "utf-8")).toBeGreaterThan(500);

    // --- comparison-tables.json exists and is valid JSON ---
    const comparisonTablesPath = path.join(twoStageRunDir, "comparison-tables.json");
    const comparisonTablesRaw = await fs.readFile(comparisonTablesPath, "utf-8");
    expect(comparisonTablesRaw.length).toBeGreaterThan(0);
    const comparisonTablesParsed = JSON.parse(comparisonTablesRaw);
    expect(comparisonTablesParsed).toBeDefined();
    expect(typeof comparisonTablesParsed).toBe("object");

    // --- merged-plan.log exists (judgment session log) ---
    const judgmentLogPath = path.join(twoStageRunDir, "merged-plan.log");
    const judgmentLogExists = await fs.stat(judgmentLogPath).then(
      () => true,
      () => false,
    );
    expect(judgmentLogExists).toBe(true);

    // --- comparison-tables.log exists (analysis session log) ---
    const analysisLogPath = path.join(twoStageRunDir, "comparison-tables.log");
    const analysisLogExists = await fs.stat(analysisLogPath).then(
      () => true,
      () => false,
    );
    expect(analysisLogExists).toBe(true);

    // --- MergeResult has comparisonTables defined ---
    expect(mergeResult.comparisonTables).toBeDefined();

    // --- MergeResult has stageMetadata with length 2 ---
    expect(mergeResult.stageMetadata).toBeDefined();
    expect(mergeResult.stageMetadata).toHaveLength(2);

    console.log(`[${elapsed()}] Two-stage merge assertions passed`);
  }, 600_000);
});
