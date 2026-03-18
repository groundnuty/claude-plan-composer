import * as fs from "node:fs/promises";
import { describe, it, expect, afterAll, beforeAll } from "vitest";

// Both merge tests (1-stage and 2-stage) run concurrently — they share
// planSet from beforeAll but perform independent merge operations.
import { generate } from "../../src/generate/index.js";
import { merge } from "../../src/merge/index.js";
import { measureDiversity } from "../../src/evaluate/diversity.js";
import { writePlanSet, writeDiversityResult } from "../../src/pipeline/io.js";
import { computePairwiseJaccard } from "../../src/evaluate/jaccard.js";
import {
  getEvalMode,
  loadGenerateConfig,
  loadMergeConfig,
  loadMergeConfig2Stage,
  hasClaudeAuth,
  makeTempOutputDir,
} from "./helpers/runner.js";
import {
  extractDimensionNames,
  checkDimensionCoverage,
  computeRetentionScore,
} from "./helpers/metrics.js";
import {
  saveBaseline,
  compareBaseline,
  getCommitSha,
  type Baseline,
} from "./helpers/baseline.js";
import type { GenerateConfig, MergeConfig } from "../../src/types/config.js";
import type { PlanSet } from "../../src/types/plan.js";

const outputDir = makeTempOutputDir("coverage");

afterAll(async () => {
  try {
    await fs.rm(outputDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
});

const suite = (await hasClaudeAuth()) ? describe : describe.skip;

suite("metamorphic: dimension coverage", () => {
  // Shared state: generate once, merge twice (1-stage and 2-stage)
  let genConfig: GenerateConfig;
  let planSet: PlanSet;

  beforeAll(async () => {
    const mode = getEvalMode();
    genConfig = await loadGenerateConfig(mode);

    console.log(
      `[coverage] Generating plans (model=${genConfig.model}, ` +
        `${genConfig.variants.length} variants)`,
    );

    planSet = await generate(genConfig, { outputDir });
    await writePlanSet(planSet, planSet.runDir);

    const diversityResult = measureDiversity(
      planSet.plans,
      genConfig.diversityThreshold,
    );
    await writeDiversityResult(diversityResult, planSet.runDir);

    console.log(
      `[coverage] Plans generated (${planSet.plans.length} variants, ` +
        `runDir=${planSet.runDir})`,
    );
  }, 600_000);

  it.concurrent(
    "merged plan covers all configured dimensions",
    async () => {
      const mode = getEvalMode();
      const mergeConfig = await loadMergeConfig(mode);

      console.log(
        `[coverage] Merging (strategy=${mergeConfig.strategy}, stages=1)`,
      );

      const mergeResult = await merge(planSet, mergeConfig);

      const mergedContent = mergeResult.content;
      const dimensionNames = extractDimensionNames(mergeConfig.dimensions);
      const coverage = checkDimensionCoverage(mergedContent, dimensionNames);

      // Log results
      console.log("[coverage] Dimension coverage:");
      for (const [dim, found] of Object.entries(coverage)) {
        console.log(`  ${found ? "FOUND" : "MISSING"}: ${dim}`);
      }

      // Assert all dimensions covered
      for (const dim of dimensionNames) {
        expect(
          coverage[dim],
          `Merged plan missing dimension: ${dim}`,
        ).toBe(true);
      }

      // Compute Jaccard for baseline storage
      const jaccard = computePairwiseJaccard(planSet.plans);
      const jaccardDistance = 1 - jaccard.mean;
      console.log(`[coverage] Jaccard distance: ${jaccardDistance.toFixed(4)}`);

      // Compute content retention
      const retention = computeRetentionScore(
        planSet.plans.map((p) => ({ name: p.variant.name, content: p.content })),
        mergedContent,
      );

      console.log(`[coverage] Retention — overall: ${retention.overall.toFixed(4)}`);
      for (const [variant, score] of Object.entries(retention.perVariant)) {
        console.log(`  ${variant}: ${score.toFixed(4)}`);
      }
      console.log(`[coverage] Lost words: ${retention.lost.length}, Retained: ${retention.retained.length}`);

      // Baseline save/compare (opt-in via env vars)
      const saveBaselineName = process.env["EVAL_SAVE_BASELINE"];
      const compareBaselineName = process.env["EVAL_COMPARE_BASELINE"];

      if (saveBaselineName) {
        const baseline: Baseline = {
          name: saveBaselineName,
          mode,
          timestamp: new Date().toISOString(),
          commitSha: getCommitSha(),
          model: genConfig.model,
          jaccardMean: jaccard.mean,
          jaccardDistance,
          jaccardPairs: jaccard.pairs,
          dimensionCoverage: coverage,
          retentionScore: retention,
          configPaths: {
            generate: `${mode === "quick" ? "test/fixtures/eval" : "eval/configs/full"}/config.yaml`,
            merge: `${mode === "quick" ? "test/fixtures/eval" : "eval/configs/full"}/merge-config.yaml`,
          },
        };

        const planContents = new Map(
          planSet.plans.map((p) => [p.variant.name, p.content]),
        );

        const dir = await saveBaseline(
          baseline,
          planContents,
          mergedContent,
        );
        console.log(`[coverage] Baseline saved to ${dir}`);
      }

      if (compareBaselineName) {
        const table = await compareBaseline(compareBaselineName, {
          jaccardDistance,
          dimensionCoverage: coverage,
          model: genConfig.model,
          retentionScore: retention.overall,
        });
        console.log(`\n${table}`);
      }
    },
    600_000,
  );

  it.concurrent(
    "merged plan covers all dimensions (two-stage merge)",
    async () => {
      const mode = getEvalMode();
      const mergeConfig = await loadMergeConfig2Stage(mode);

      console.log(
        `[coverage-2stage] Merging (strategy=${mergeConfig.strategy}, stages=${mergeConfig.mergeStages})`,
      );

      const mergeResult = await merge(planSet, mergeConfig);

      const mergedContent = mergeResult.content;
      const dimensionNames = extractDimensionNames(mergeConfig.dimensions);
      const coverage = checkDimensionCoverage(mergedContent, dimensionNames);

      // Log results
      console.log("[coverage-2stage] Dimension coverage:");
      for (const [dim, found] of Object.entries(coverage)) {
        console.log(`  ${found ? "FOUND" : "MISSING"}: ${dim}`);
      }

      // Assert all dimensions covered
      for (const dim of dimensionNames) {
        expect(
          coverage[dim],
          `Merged plan missing dimension: ${dim}`,
        ).toBe(true);
      }

      // Compute Jaccard for baseline storage
      const jaccard = computePairwiseJaccard(planSet.plans);
      const jaccardDistance = 1 - jaccard.mean;
      console.log(`[coverage-2stage] Jaccard distance: ${jaccardDistance.toFixed(4)}`);

      // Compute content retention
      const retention = computeRetentionScore(
        planSet.plans.map((p) => ({ name: p.variant.name, content: p.content })),
        mergedContent,
      );

      console.log(`[coverage-2stage] Retention — overall: ${retention.overall.toFixed(4)}`);
      for (const [variant, score] of Object.entries(retention.perVariant)) {
        console.log(`  ${variant}: ${score.toFixed(4)}`);
      }
      console.log(`[coverage-2stage] Lost words: ${retention.lost.length}, Retained: ${retention.retained.length}`);

      // Log two-stage specific metadata
      if (mergeResult.stageMetadata) {
        const [stage1, stage2] = mergeResult.stageMetadata;
        console.log(
          `[coverage-2stage] Stage 1 cost: $${stage1.costUsd.toFixed(4)}, ` +
            `Stage 2 cost: $${stage2.costUsd.toFixed(4)}`,
        );
      }

      // Baseline save/compare (opt-in via env vars)
      const saveBaselineName = process.env["EVAL_SAVE_BASELINE"];
      const compareBaselineName = process.env["EVAL_COMPARE_BASELINE"];

      if (saveBaselineName) {
        const baseline: Baseline = {
          name: `${saveBaselineName}-2stage`,
          mode,
          timestamp: new Date().toISOString(),
          commitSha: getCommitSha(),
          model: genConfig.model,
          jaccardMean: jaccard.mean,
          jaccardDistance,
          jaccardPairs: jaccard.pairs,
          dimensionCoverage: coverage,
          retentionScore: retention,
          configPaths: {
            generate: `${mode === "quick" ? "test/fixtures/eval" : "eval/configs/full"}/config.yaml`,
            merge: `${mode === "quick" ? "test/fixtures/eval" : "eval/configs/full"}/merge-config-2stage.yaml`,
          },
        };

        const planContents = new Map(
          planSet.plans.map((p) => [p.variant.name, p.content]),
        );

        const dir = await saveBaseline(
          baseline,
          planContents,
          mergedContent,
        );
        console.log(`[coverage-2stage] Baseline saved to ${dir}`);
      }

      if (compareBaselineName) {
        const table = await compareBaseline(`${compareBaselineName}-2stage`, {
          jaccardDistance,
          dimensionCoverage: coverage,
          model: genConfig.model,
          retentionScore: retention.overall,
        });
        console.log(`\n${table}`);
      }
    },
    900_000, // two-stage needs more time: analysis + judgment sessions
  );
});
