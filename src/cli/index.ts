#!/usr/bin/env node

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import {
  VERSION,
  GIT_COMMIT,
  GIT_DESCRIBE,
  GIT_DIRTY,
} from "../generated/version.js";

import {
  resolveGenerateConfig,
  resolveMergeConfig,
} from "../pipeline/config-resolver.js";
import {
  writePlanSet,
  readPlanSet,
  writeMergeResult,
  writeEvalResult,
  writeVerifyResult,
  writePreMortemResult,
} from "../pipeline/io.js";
import { generate } from "../generate/index.js";
import type { GenerateOptions } from "../generate/index.js";
import { merge } from "../merge/index.js";
import { evaluate } from "../evaluate/index.js";
import type { EvaluateOptions } from "../evaluate/index.js";
import { verify } from "../verify/index.js";
import type { VerifyOptions } from "../verify/index.js";
import { runPreMortem } from "../verify/pre-mortem.js";
import type { PreMortemOptions } from "../verify/pre-mortem.js";
import { CpcError } from "../types/errors.js";
import type { PipelineResult } from "../types/pipeline.js";
import { StatusCollector } from "../monitor/status-collector.js";
import { StatusServer } from "../monitor/status-server.js";
import { monitorCommand } from "./monitor.js";

// ---------------------------------------------------------------------------
// Signal handling
// ---------------------------------------------------------------------------

const controller = new AbortController();
process.on("SIGINT", () => controller.abort());
process.on("SIGTERM", () => controller.abort());

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const coerceInt = (v: string): number => parseInt(v, 10);
const coerceFloat = (v: string): number => parseFloat(v);

/**
 * Validate a plans directory argument early with a useful error.
 * Returns the absolute path on success, throws CpcError on failure.
 *
 * Catches common mistakes:
 *  - empty string (e.g., `RUN_DIR=$(readlink ...)` returned empty)
 *  - non-existent path
 *  - path is a file, not a directory
 *  - directory exists but contains no plan-*.md files
 *
 * On any failure, suggests the most recent run directories under the CWD
 * to help the user pick the right path.
 */
async function validatePlansDir(plansDir: string): Promise<string> {
  if (!plansDir || plansDir.trim() === "") {
    const suggestion = await suggestRecentRuns();
    throw new CpcError(
      `Plans directory argument is empty. ` +
        `Did your shell variable resolve to ""? Check with \`echo "$VAR"\` before invoking.${suggestion}`,
      "INVALID_PLANS_DIR",
    );
  }

  const absDir = path.resolve(plansDir);
  let stat;
  try {
    stat = await fs.stat(absDir);
  } catch {
    const suggestion = await suggestRecentRuns();
    throw new CpcError(
      `Plans directory does not exist: ${absDir}${suggestion}`,
      "INVALID_PLANS_DIR",
    );
  }

  if (!stat.isDirectory()) {
    throw new CpcError(
      `Path is not a directory: ${absDir}`,
      "INVALID_PLANS_DIR",
    );
  }

  const entries = await fs.readdir(absDir);
  const planFiles = entries.filter(
    (f) => f.startsWith("plan-") && f.endsWith(".md"),
  );
  if (planFiles.length === 0) {
    const suggestion = await suggestRecentRuns();
    throw new CpcError(
      `No plan-*.md files found in ${absDir}. ` +
        `Found ${entries.length} other entries: ${entries.slice(0, 5).join(", ")}${entries.length > 5 ? "..." : ""}${suggestion}`,
      "NO_PLAN_FILES",
    );
  }

  return absDir;
}

/**
 * Walk `generated-plans/` under CWD and find directories containing plan-*.md
 * files. Returns up to 3 most recent as a multiline suggestion string.
 */
async function suggestRecentRuns(): Promise<string> {
  try {
    const root = path.join(process.cwd(), "generated-plans");
    const candidates: { dir: string; mtime: number }[] = [];

    async function walk(dir: string, depth: number): Promise<void> {
      if (depth > 3) return;
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const hasPlans = entries.some(
        (e) =>
          e.isFile() && e.name.startsWith("plan-") && e.name.endsWith(".md"),
      );
      if (hasPlans) {
        const stat = await fs.stat(dir);
        candidates.push({ dir, mtime: stat.mtime.getTime() });
        return;
      }
      for (const e of entries) {
        if (e.isDirectory()) {
          await walk(path.join(dir, e.name), depth + 1);
        }
      }
    }

    await walk(root, 0);
    if (candidates.length === 0) {
      return `\n  (No prior runs found under ${root})`;
    }

    candidates.sort((a, b) => b.mtime - a.mtime);
    const top = candidates.slice(0, 3);
    return (
      `\n\n  Recent runs found under ${root} (most recent first):\n` +
      top.map((c) => `    ${c.dir}`).join("\n")
    );
  } catch {
    return "";
  }
}

/** Print a generate summary to stderr. */
function printGenerateSummary(
  runDir: string,
  planCount: number,
  variantNames: readonly string[],
): void {
  console.error(`Run directory: ${runDir}`);
  console.error(`Plans generated: ${planCount}`);
  console.error(`Variants: ${variantNames.join(", ")}`);
}

/** Print a merge summary to stderr. */
function printMergeSummary(dir: string, strategy: string): void {
  console.error(`Merge complete: ${dir}`);
  console.error(`Strategy: ${strategy}`);
}

/** Print an eval summary to stderr. */
function printEvalSummary(
  convergence: number,
  gaps: readonly { dimension: string; description: string }[],
  summary: string,
): void {
  console.error(`Convergence: ${(convergence * 100).toFixed(1)}%`);
  console.error(`Gaps: ${gaps.length}`);
  for (const gap of gaps) {
    console.error(`  [${gap.dimension}] ${gap.description}`);
  }
  console.error(`Summary: ${summary}`);
}

/** Print verify gate results to stderr. */
function printVerifySummary(
  gates: readonly {
    gate: string;
    pass: boolean;
    findings: readonly string[];
  }[],
  pass: boolean,
): void {
  console.error(`Verification: ${pass ? "PASS" : "FAIL"}`);
  for (const gate of gates) {
    const status = gate.pass ? "PASS" : "FAIL";
    console.error(`  [${gate.gate.toUpperCase()}] ${status}`);
    for (const finding of gate.findings) {
      console.error(`    - ${finding}`);
    }
  }
}

// ---------------------------------------------------------------------------
// CLI definition
// ---------------------------------------------------------------------------

const versionString = (() => {
  const cleanDescribe = GIT_DESCRIBE.replace(/-dirty$/, "");
  const dirtySuffix = GIT_DIRTY ? "-dirty" : "";
  // On a clean tagged commit matching package.json: just "0.2.0"
  if (cleanDescribe === `v${VERSION}`) {
    return `${VERSION}${dirtySuffix}`;
  }
  // Otherwise show package.json version + short commit
  return `${VERSION}+${GIT_COMMIT}${dirtySuffix}`;
})();

const program = new Command()
  .name("cpc")
  .description("Claude Plan Composer — multi-variant plan generation and merge")
  .version(versionString);

// ---------------------------------------------------------------------------
// generate
// ---------------------------------------------------------------------------

program
  .command("generate")
  .description("Generate plans from config")
  .option("--config <file>", "Config file path")
  .option("--prompt <file>", "Override base prompt file path")
  .option("--debug [variant]", "Debug mode: sonnet, 20 turns, single variant")
  .option("--dry-run", "Show resolved config and exit")
  .option("--auto-lenses", "Generate task-specific variants via LLM")
  .option("--sequential-diversity", "Two-wave generation")
  .option(
    "--sequential",
    "Generate lenses one at a time (token pacing) with a y/n/a gate after each",
  )
  .option(
    "--resume [run-dir]",
    "Resume into an existing run dir, skipping lenses already generated " +
      "(defaults to the most recent run dir)",
  )
  .option("--model <name>", "Override model")
  .option("--max-turns <n>", "Override max turns", coerceInt)
  .option("--timeout <ms>", "Override timeout in milliseconds", coerceInt)
  .option("--budget <usd>", "Override budget cap in USD", coerceFloat)
  .action(async (opts) => {
    try {
      const overrides: Record<string, unknown> = {};
      if (opts.model !== undefined) overrides.model = opts.model;
      if (opts.maxTurns !== undefined) overrides.maxTurns = opts.maxTurns;
      if (opts.timeout !== undefined) overrides.timeoutMs = opts.timeout;
      if (opts.budget !== undefined) overrides.budgetUsd = opts.budget;
      if (opts.autoLenses) overrides.autoLenses = true;
      if (opts.sequentialDiversity) overrides.sequentialDiversity = true;
      if (opts.sequential) overrides.sequential = true;
      if (opts.prompt !== undefined) overrides.prompt = opts.prompt;

      const config = await resolveGenerateConfig({
        cliConfigPath: opts.config,
        cliOverrides: overrides,
      });

      if (opts.dryRun) {
        console.log(JSON.stringify(config, null, 2));
        return;
      }

      // Set up status server for live monitoring
      const collector = new StatusCollector({
        pid: process.pid,
        command: "generate",
        configPath: opts.config ?? "",
        outputDir: "",
      });
      const statusServer = new StatusServer(collector);
      const socketPath = `${os.tmpdir()}/cpc-${process.pid}.sock`;
      await statusServer.start(socketPath);

      controller.signal.addEventListener(
        "abort",
        () => {
          statusServer.stop();
        },
        { once: true },
      );

      const onStatusMessage = collector.createCallback();
      collector.setStage("generating");

      try {
        const generateOpts: GenerateOptions = {
          debug: opts.debug ?? false,
          signal: controller.signal,
          onStatusMessage,
          // --resume with no value → true (auto-detect latest run dir);
          // --resume <dir> → that dir. Commander gives `true` for a bare flag.
          resume: opts.resume,
        };

        const result = await generate(config, generateOpts);
        await writePlanSet(result, result.runDir);
        collector.setOutputDir(result.runDir);

        const variantNames = result.plans.map((p) => p.variant.name);
        printGenerateSummary(result.runDir, result.plans.length, variantNames);

        collector.setStage("done");
      } finally {
        await statusServer.stop();
      }
    } catch (err) {
      if (err instanceof CpcError) {
        console.error(`Error [${err.code}]: ${err.message}`);
      } else {
        console.error(err);
      }
      process.exitCode = 1;
    }
  });

// ---------------------------------------------------------------------------
// merge
// ---------------------------------------------------------------------------

program
  .command("merge")
  .description("Merge generated plans from a directory")
  .argument("<plans-dir>", "Directory containing plan-*.md files")
  .option("--config <file>", "Merge config file path")
  .option(
    "--strategy <name>",
    "Merge strategy: simple, agent-teams, subagent-debate, preserve",
  )
  .option("--comparison <method>", "Comparison method: holistic, pairwise")
  .option("--model <name>", "Override model")
  .option("--dry-run", "Show resolved config and exit")
  .option("--interactive", "Launch interactive merge with Agent Teams")
  .option(
    "--resume-session <id>",
    "Interactive only: resume this Claude Code session and run the merge " +
      "inside it (inherits its context + persona; stays open afterwards). " +
      "Drops the agent-teams system-prompt override so the session keeps its own.",
  )
  .option(
    "--teammate-mode <mode>",
    "Interactive only: teammate display — auto (split panes in tmux/iTerm2, " +
      "else in-process), tmux, iterm2, or in-process. Default: auto.",
  )
  .option(
    "--dangerously-skip-permissions",
    "DANGEROUS: skip all permission prompts in interactive mode " +
      "(allows arbitrary tool use; only for trusted sessions)",
  )
  .action(async (plansDir: string, opts) => {
    try {
      // Validate plans-dir up front with a useful diagnostic
      plansDir = await validatePlansDir(plansDir);

      const overrides: Record<string, unknown> = {};
      if (opts.model !== undefined) overrides.model = opts.model;
      if (opts.strategy !== undefined) overrides.strategy = opts.strategy;
      if (opts.comparison !== undefined)
        overrides.comparisonMethod = opts.comparison;

      const config = await resolveMergeConfig({
        cliConfigPath: opts.config,
        cliOverrides: overrides,
      });

      // Interactive mode: write prompt and launch claude CLI
      if (opts.interactive) {
        const { isInsideClaudeCode } = await import("../doctor/index.js");
        if (isInsideClaudeCode()) {
          console.error(
            "Error: --interactive cannot run inside a Claude Code session. " +
              "Run this command from a regular terminal.",
          );
          process.exitCode = 1;
          return;
        }

        if (opts.strategy && opts.strategy !== "agent-teams") {
          console.error(
            "Warning: --interactive implies agent-teams strategy, ignoring --strategy",
          );
        }

        const plans = await readPlanSet(plansDir);

        if (opts.dryRun) {
          console.log(
            JSON.stringify(
              {
                mode: "interactive",
                strategy: "agent-teams",
                model: config.model,
                plansDir,
                plans: plans.plans.map((p) => `plan-${p.variant.name}.md`),
                promptPath: `${plansDir}/merge-prompt.md`,
                outputPath: `${plansDir}/merged-plan.md`,
              },
              null,
              2,
            ),
          );
          return;
        }

        const { launchInteractiveMerge } =
          await import("../merge/interactive.js");
        launchInteractiveMerge(plans, config, plansDir, {
          dangerouslySkipPermissions: opts.dangerouslySkipPermissions ?? false,
          resumeSessionId: opts.resumeSession,
          teammateMode: opts.teammateMode,
        });
      } else if (opts.resumeSession) {
        console.error(
          "Warning: --resume-session only applies with --interactive; ignoring.",
        );
      }

      if (opts.dryRun) {
        console.log(JSON.stringify(config, null, 2));
        return;
      }

      // Set up status server for live monitoring
      const collector = new StatusCollector({
        pid: process.pid,
        command: "merge",
        configPath: opts.config ?? "",
        outputDir: plansDir,
      });
      const statusServer = new StatusServer(collector);
      const socketPath = `${os.tmpdir()}/cpc-${process.pid}.sock`;
      await statusServer.start(socketPath);

      controller.signal.addEventListener(
        "abort",
        () => {
          statusServer.stop();
        },
        { once: true },
      );

      const onStatusMessage = collector.createCallback();
      collector.setStage("merging");

      try {
        const plans = await readPlanSet(plansDir);
        const result = await merge(plans, config, { onStatusMessage });
        await writeMergeResult(result, plansDir);

        printMergeSummary(plansDir, result.strategy);

        collector.setStage("done");
      } finally {
        await statusServer.stop();
      }
    } catch (err) {
      if (err instanceof CpcError) {
        console.error(`Error [${err.code}]: ${err.message}`);
      } else {
        console.error(err);
      }
      process.exitCode = 1;
    }
  });

// ---------------------------------------------------------------------------
// evaluate
// ---------------------------------------------------------------------------

program
  .command("evaluate")
  .description("Evaluate generated plans from a directory")
  .argument("<plans-dir>", "Directory containing plan-*.md files")
  .option("--config <file>", "Merge config file path")
  .option("--model <name>", "Model for evaluation (default: haiku)")
  .action(async (plansDir: string, opts) => {
    try {
      const resolvedDir = await validatePlansDir(plansDir);

      const config = await resolveMergeConfig({
        cliConfigPath: opts.config,
        cliOverrides: {},
      });

      const planSet = await readPlanSet(resolvedDir);

      // Set up status server for live monitoring
      const collector = new StatusCollector({
        pid: process.pid,
        command: "evaluate",
        configPath: opts.config ?? "",
        outputDir: resolvedDir,
      });
      const statusServer = new StatusServer(collector);
      const socketPath = `${os.tmpdir()}/cpc-${process.pid}.sock`;
      await statusServer.start(socketPath);

      controller.signal.addEventListener(
        "abort",
        () => {
          statusServer.stop();
        },
        { once: true },
      );

      const onStatusMessage = collector.createCallback();
      collector.setStage("evaluating");

      try {
        const evalOpts: EvaluateOptions = {
          model: opts.model,
          effort: config.evalEffort,
          signal: controller.signal,
          onStatusMessage,
        };

        const evalResult = await evaluate(planSet, config, evalOpts);
        await writeEvalResult(evalResult, planSet.runDir);

        printEvalSummary(
          evalResult.convergence,
          evalResult.gaps,
          evalResult.summary,
        );

        collector.setStage("done");
      } finally {
        await statusServer.stop();
      }
    } catch (err) {
      if (err instanceof CpcError) {
        console.error(`Error [${err.code}]: ${err.message}`);
      } else {
        console.error(err);
      }
      process.exitCode = 1;
    }
  });

// ---------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------

program
  .command("verify")
  .description("Verify a merged plan against its source plans")
  .argument(
    "<plans-dir>",
    "Directory containing merged-plan.md and plan-*.md files",
  )
  .option("--config <file>", "Merge config file path")
  .option("--model <name>", "Model for verification (default: sonnet)")
  .option("--pre-mortem", "Run pre-mortem failure analysis after verification")
  .action(async (plansDir: string, opts) => {
    try {
      const resolvedDir = await validatePlansDir(plansDir);

      const planSet = await readPlanSet(resolvedDir);

      // Resolve merge config so the verifyEffort default flows from
      // user YAML through to the verify session.
      const config = await resolveMergeConfig({
        cliConfigPath: opts.config,
      });

      const mergedContent = await fs.readFile(
        path.join(resolvedDir, "merged-plan.md"),
        "utf-8",
      );

      // Set up status server for live monitoring
      const collector = new StatusCollector({
        pid: process.pid,
        command: "verify",
        configPath: opts.config ?? "",
        outputDir: resolvedDir,
      });
      const statusServer = new StatusServer(collector);
      const socketPath = `${os.tmpdir()}/cpc-${process.pid}.sock`;
      await statusServer.start(socketPath);

      controller.signal.addEventListener(
        "abort",
        () => {
          statusServer.stop();
        },
        { once: true },
      );

      const onStatusMessage = collector.createCallback();
      collector.setStage("verifying");

      try {
        // Archive any prior verify/pre-mortem outputs before this run
        // overwrites them. No-op on first run.
        const { archivePriorVerifyOutputs } =
          await import("../verify/archive.js");
        const archived = await archivePriorVerifyOutputs(resolvedDir);
        if (archived !== null) {
          console.error(`Archived prior verify outputs to: ${archived}`);
        }

        const minimalMergeResult = {
          content: mergedContent,
          comparison: [] as const,
          strategy: "simple" as const,
          metadata: {
            model: opts.model ?? "unknown",
            turns: 0,
            durationMs: 0,
            durationApiMs: 0,
            tokenUsage: {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              costUsd: 0,
            },
            costUsd: 0,
            stopReason: null,
            sessionId: "",
            sourcePlans: planSet.plans.length,
            totalCostUsd: 0,
          },
        };

        const verifyOpts: VerifyOptions = {
          model: opts.model,
          effort: config.verifyEffort,
          signal: controller.signal,
          onStatusMessage,
        };

        const verifyResult = await verify(
          minimalMergeResult,
          planSet,
          verifyOpts,
        );
        await writeVerifyResult(verifyResult, resolvedDir);

        printVerifySummary(verifyResult.gates, verifyResult.pass);

        if (opts.preMortem) {
          collector.setStage("pre-mortem");
          const pmOpts: PreMortemOptions = {
            model: opts.model,
            effort: config.verifyEffort,
            signal: controller.signal,
            onStatusMessage,
          };
          const pmResult = await runPreMortem(
            mergedContent,
            resolvedDir,
            pmOpts,
          );
          await writePreMortemResult(pmResult, resolvedDir);
          console.error(
            `Pre-mortem: ${pmResult.scenarios.length} failure scenarios → ${resolvedDir}/pre-mortem.md`,
          );
        }

        collector.setStage("done");
      } finally {
        await statusServer.stop();
      }
    } catch (err) {
      if (err instanceof CpcError) {
        console.error(`Error [${err.code}]: ${err.message}`);
      } else {
        console.error(err);
      }
      process.exitCode = 1;
    }
  });

// ---------------------------------------------------------------------------
// run (generate + merge)
// ---------------------------------------------------------------------------

program
  .command("run")
  .description("Generate plans then merge (full pipeline)")
  // generate flags
  .option("--config <file>", "Generate config file path")
  .option("--prompt <file>", "Override base prompt file path")
  .option("--debug [variant]", "Debug mode: sonnet, 20 turns, single variant")
  .option("--dry-run", "Show resolved configs and exit")
  .option("--auto-lenses", "Generate task-specific variants via LLM")
  .option("--sequential-diversity", "Two-wave generation")
  .option(
    "--sequential",
    "Generate lenses one at a time (token pacing) with a y/n/a gate after each",
  )
  .option("--model <name>", "Override model (both generate and merge)")
  .option("--max-turns <n>", "Override max turns", coerceInt)
  .option("--timeout <ms>", "Override timeout in milliseconds", coerceInt)
  .option("--budget <usd>", "Override budget cap in USD", coerceFloat)
  // merge flags
  .option("--merge-config <file>", "Merge config file path")
  .option(
    "--strategy <name>",
    "Merge strategy: simple, agent-teams, subagent-debate, preserve",
  )
  .option("--comparison <method>", "Comparison method: holistic, pairwise")
  // pipeline flags
  .option("--skip-eval", "Skip pre-merge evaluation")
  .option("--verify", "Run post-merge verification")
  .option("--verify-model <name>", "Model for verification (default: sonnet)")
  .option("--pre-mortem", "Run pre-mortem failure analysis after verification")
  .action(async (opts) => {
    try {
      // Resolve generate config
      const genOverrides: Record<string, unknown> = {};
      if (opts.model !== undefined) genOverrides.model = opts.model;
      if (opts.maxTurns !== undefined) genOverrides.maxTurns = opts.maxTurns;
      if (opts.timeout !== undefined) genOverrides.timeoutMs = opts.timeout;
      if (opts.budget !== undefined) genOverrides.budgetUsd = opts.budget;
      if (opts.autoLenses) genOverrides.autoLenses = true;
      if (opts.sequentialDiversity) genOverrides.sequentialDiversity = true;
      if (opts.sequential) genOverrides.sequential = true;
      if (opts.prompt !== undefined) genOverrides.prompt = opts.prompt;

      const genConfig = await resolveGenerateConfig({
        cliConfigPath: opts.config,
        cliOverrides: genOverrides,
      });

      // Resolve merge config
      const mergeOverrides: Record<string, unknown> = {};
      if (opts.model !== undefined) mergeOverrides.model = opts.model;
      if (opts.strategy !== undefined) mergeOverrides.strategy = opts.strategy;
      if (opts.comparison !== undefined)
        mergeOverrides.comparisonMethod = opts.comparison;

      const mergeConfig = await resolveMergeConfig({
        cliConfigPath: opts.mergeConfig,
        cliOverrides: mergeOverrides,
      });

      if (opts.dryRun) {
        console.log(
          JSON.stringify({ generate: genConfig, merge: mergeConfig }, null, 2),
        );
        return;
      }

      // Set up status server for live monitoring
      const collector = new StatusCollector({
        pid: process.pid,
        command: "run",
        configPath: opts.config ?? opts.mergeConfig ?? "",
        outputDir: "",
      });
      const statusServer = new StatusServer(collector);
      const socketPath = `${os.tmpdir()}/cpc-${process.pid}.sock`;
      await statusServer.start(socketPath);

      controller.signal.addEventListener(
        "abort",
        () => {
          statusServer.stop();
        },
        { once: true },
      );

      const onStatusMessage = collector.createCallback();

      try {
        // 1. Generate
        collector.setStage("generating");
        const generateOpts: GenerateOptions = {
          debug: opts.debug ?? false,
          signal: controller.signal,
          onStatusMessage,
        };

        const planSet = await generate(genConfig, generateOpts);
        await writePlanSet(planSet, planSet.runDir);
        collector.setOutputDir(planSet.runDir);

        const variantNames = planSet.plans.map((p) => p.variant.name);
        printGenerateSummary(
          planSet.runDir,
          planSet.plans.length,
          variantNames,
        );

        // If sequential generation was stopped before every lens finished,
        // don't proceed to merge on a partial set. Exit cleanly with the
        // resume path; the user continues generation, then re-runs merge.
        if (
          genConfig.sequential &&
          !genConfig.autoLenses &&
          planSet.plans.length < genConfig.variants.length
        ) {
          console.error(
            `\nGeneration incomplete (${planSet.plans.length}/${genConfig.variants.length} lenses). ` +
              "Not merging a partial set. Resume with:\n" +
              `  cpc generate --config ${opts.config ?? "<config>"} --resume ${planSet.runDir}\n` +
              `then merge with:\n  cpc merge ${planSet.runDir} --config ${opts.mergeConfig ?? "<merge-config>"}`,
          );
          collector.setStage("done");
          return;
        }

        // 2. Evaluate (optional — skipped when --skip-eval is set)
        let evalResult = undefined;
        if (!opts.skipEval) {
          collector.setStage("evaluating");
          evalResult = await evaluate(planSet, mergeConfig, {
            effort: mergeConfig.evalEffort,
            signal: controller.signal,
            onStatusMessage,
          });
          await writeEvalResult(evalResult, planSet.runDir);
          printEvalSummary(
            evalResult.convergence,
            evalResult.gaps,
            evalResult.summary,
          );
        }

        // 3. Merge
        collector.setStage("merging");
        const mergeResult = await merge(planSet, mergeConfig, {
          evalResult,
          onStatusMessage,
        });
        await writeMergeResult(mergeResult, planSet.runDir);

        printMergeSummary(planSet.runDir, mergeResult.strategy);

        // 4. Verify (optional — enabled when --verify is set)
        let verifyResult = undefined;
        if (opts.verify) {
          collector.setStage("verifying");
          // Archive prior verify/pre-mortem outputs (no-op on first run)
          const { archivePriorVerifyOutputs } =
            await import("../verify/archive.js");
          const archived = await archivePriorVerifyOutputs(planSet.runDir);
          if (archived !== null) {
            console.error(`Archived prior verify outputs to: ${archived}`);
          }

          const verifyOpts: VerifyOptions = {
            model: opts.verifyModel,
            effort: mergeConfig.verifyEffort,
            signal: controller.signal,
            onStatusMessage,
          };
          verifyResult = await verify(mergeResult, planSet, verifyOpts);
          await writeVerifyResult(verifyResult, planSet.runDir);
          printVerifySummary(verifyResult.gates, verifyResult.pass);

          if (opts.preMortem) {
            collector.setStage("pre-mortem");
            const pmOpts: PreMortemOptions = {
              model: opts.verifyModel,
              effort: mergeConfig.verifyEffort,
              signal: controller.signal,
              onStatusMessage,
            };
            const pmResult = await runPreMortem(
              mergeResult.content,
              planSet.runDir,
              pmOpts,
            );
            await writePreMortemResult(pmResult, planSet.runDir);
            console.error(
              `Pre-mortem: ${pmResult.scenarios.length} failure scenarios → ${planSet.runDir}/pre-mortem.md`,
            );
          }
        }

        collector.setStage("done");

        const pipelineResult: PipelineResult = {
          planSet,
          mergeResult,
          evalResult,
          verifyResult,
        };

        // Print final pipeline summary to stderr
        console.error("---");
        console.error(`Pipeline complete: ${planSet.runDir}`);
        console.error(`Plans: ${pipelineResult.planSet.plans.length}`);
        console.error(`Merge strategy: ${pipelineResult.mergeResult.strategy}`);
      } finally {
        await statusServer.stop();
      }
    } catch (err) {
      if (err instanceof CpcError) {
        console.error(`Error [${err.code}]: ${err.message}`);
      } else {
        console.error(err);
      }
      process.exitCode = 1;
    }
  });

// ---------------------------------------------------------------------------
// selection-ceiling
// ---------------------------------------------------------------------------

program
  .command("selection-ceiling")
  .description(
    "Compute disagreement distribution (selection ceiling) from merge rationale files",
  )
  .argument(
    "<run-dirs...>",
    "One or more run directories containing merge-rationale.json",
  )
  .action(async (runDirs: string[]) => {
    try {
      const {
        computeRunDistribution,
        aggregateDistributions,
        formatDistributionTable,
        loadRationaleFromDir,
      } = await import("../evaluate/selection-ceiling.js");

      const runs: import("../evaluate/selection-ceiling.js").RunDistribution[] =
        [];

      for (const dir of runDirs) {
        const resolvedDir = path.resolve(dir);
        const taskName = path.basename(resolvedDir);
        const rationale = await loadRationaleFromDir(resolvedDir);
        if (!rationale) {
          console.error(
            `Warning: no valid merge-rationale.json in ${resolvedDir}, skipping`,
          );
          continue;
        }
        runs.push(computeRunDistribution(taskName, rationale));
      }

      if (runs.length === 0) {
        console.error("No valid merge rationale files found.");
        process.exitCode = 1;
        return;
      }

      const aggregate = aggregateDistributions(runs);
      const table = formatDistributionTable({ runs, aggregate });
      console.log(table);
    } catch (err) {
      if (err instanceof CpcError) {
        console.error(`Error [${err.code}]: ${err.message}`);
      } else {
        console.error(err);
      }
      process.exitCode = 1;
    }
  });

// ---------------------------------------------------------------------------
// monitor
// ---------------------------------------------------------------------------

program.addCommand(monitorCommand);

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

program
  .command("doctor")
  .description("Validate config files before running")
  .option("--config <file>", "Generate config file path")
  .option("--merge-config <file>", "Merge config file path")
  .option("--plans-dir <dir>", "Plans directory to validate")
  .option("--interactive", "Include interactive-mode checks")
  .option("--live", "Spawn minimal claude session to check actual capabilities")
  .option(
    "--diff",
    "Compare config intent vs live session (requires --config + --live)",
  )
  .option(
    "--settings",
    "Inspect merged Claude Code settings without spawning (SDK alpha)",
  )
  .option(
    "--usage",
    "Probe plan/credit usage: subscription vs metered API + rate-limit windows (SDK experimental)",
  )
  .action(async (opts) => {
    const {
      reportGenerateConfig,
      reportMergeConfig,
      reportPlansDir,
      reportInteractive,
      captureLiveSession,
      reportLiveSession,
      reportDiff,
      reportResolvedSettings,
      capturePlanUsage,
      reportPlanUsage,
      extractConfigIntent,
      isInsideClaudeCode,
      formatReport,
    } = await import("../doctor/index.js");

    if ((opts.live || opts.interactive || opts.usage) && isInsideClaudeCode()) {
      console.error(
        "Error: --live, --interactive, and --usage cannot run inside a Claude Code session. " +
          "Run this command from a regular terminal.",
      );
      process.exitCode = 1;
      return;
    }

    const sections: import("../doctor/index.js").DoctorSection[] = [];
    const expectedMcpTools: string[] = [];
    let genConfig: Awaited<ReturnType<typeof resolveGenerateConfig>> | null =
      null;

    if (opts.config) {
      try {
        genConfig = await resolveGenerateConfig({
          cliConfigPath: opts.config,
        });
        sections.push(reportGenerateConfig(genConfig));
        expectedMcpTools.push(
          ...genConfig.tools.filter((t: string) => t.startsWith("mcp__")),
        );
      } catch (err) {
        sections.push({
          title: "Generate config",
          lines: [
            {
              label: "ERROR",
              value: `failed to parse: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        });
      }
    }

    if (opts.mergeConfig) {
      try {
        const mergeConfig = await resolveMergeConfig({
          cliConfigPath: opts.mergeConfig,
        });
        sections.push(reportMergeConfig(mergeConfig));
      } catch (err) {
        sections.push({
          title: "Merge config",
          lines: [
            {
              label: "ERROR",
              value: `failed to parse: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        });
      }
    }

    if (opts.plansDir) {
      sections.push(reportPlansDir(opts.plansDir));
    }

    if (opts.interactive) {
      sections.push(reportInteractive());
    }

    if (opts.live) {
      const liveCwd = genConfig?.workDir || undefined;
      const liveSources =
        genConfig && genConfig.settingSources.length > 0
          ? genConfig.settingSources
          : undefined;
      console.error(
        `Running haiku SDK session for live check...` +
          (liveCwd ? ` (cwd: ${liveCwd})` : "") +
          (liveSources ? ` (setting-sources: ${liveSources.join(",")})` : ""),
      );
      const session = await captureLiveSession(liveCwd, liveSources);
      if (session) {
        sections.push(
          reportLiveSession(
            session,
            expectedMcpTools.length > 0 ? expectedMcpTools : undefined,
          ),
        );

        // Diff: compare config intent vs live reality
        if (opts.diff && genConfig) {
          const intent = extractConfigIntent(genConfig);
          sections.push(reportDiff(intent, session));
        }
      } else {
        sections.push({
          title: "Live session",
          lines: [
            { label: "ERROR", value: "failed to capture — is claude on PATH?" },
          ],
        });
      }
    }

    if (opts.diff && !opts.live) {
      console.error(
        "--diff requires --live (need live session data to compare against config)",
      );
      process.exitCode = 1;
      return;
    }

    if (opts.diff && !genConfig) {
      console.error("--diff requires --config (need config intent to compare)");
      process.exitCode = 1;
      return;
    }

    if (opts.settings) {
      const cwd = genConfig?.workDir || undefined;
      const section = await reportResolvedSettings(cwd);
      sections.push(section);
    }

    if (opts.usage) {
      const cwd = genConfig?.workDir || undefined;
      console.error("Probing plan usage (minimal haiku session)...");
      const usage = await capturePlanUsage(cwd);
      if (usage) {
        sections.push(reportPlanUsage(usage));
      } else {
        sections.push({
          title: "Plan usage",
          lines: [
            {
              label: "",
              value:
                "Unavailable — SDK build lacks the experimental usage method, " +
                "the session did not initialize, or no billing profile is attached.",
              color: "yellow",
            },
          ],
        });
      }
    }

    if (sections.length === 0) {
      console.error(
        "Nothing to report. Pass --config, --merge-config, --plans-dir, --interactive, --live, --settings, or --usage.",
      );
      process.exitCode = 1;
      return;
    }

    console.log(formatReport({ sections }));
  });

// ---------------------------------------------------------------------------
// Parse and run
// ---------------------------------------------------------------------------

program.parse();
