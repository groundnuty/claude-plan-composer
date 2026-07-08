import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { PlanSet } from "../types/plan.js";
import type { GenerateConfig } from "../types/config.js";
import type { OnStatusMessage } from "../monitor/types.js";
import {
  IncompatibleFlagsError,
  MissingBasePromptError,
  CpcError,
} from "../types/errors.js";
import { buildPrompts } from "./prompt-builder.js";
import type { VariantPrompt } from "./prompt-builder.js";
import { generateLenses } from "./auto-lenses.js";
import {
  runParallelSessions,
  runSequentialSessions,
  runGatedSequentialSessions,
} from "./session-runner.js";
import { validateBlocklist } from "./blocklist.js";
import { measureDiversity } from "../evaluate/diversity.js";
import { writeDiversityResult } from "../pipeline/io.js";
import type { Plan, PlanMetadata, Variant } from "../types/plan.js";

export interface GenerateOptions {
  /** Override output directory base */
  readonly outputDir?: string;
  /** Debug mode: single variant, cheaper model */
  readonly debug?: boolean | string;
  /** Parent abort signal for graceful shutdown */
  readonly signal?: AbortSignal;
  /** Callback for status message forwarding */
  readonly onStatusMessage?: OnStatusMessage;
  /**
   * Resume into an existing run dir instead of creating a new one, skipping
   * lenses whose plan is already present and valid. `true` auto-detects the
   * most recently modified run dir under the output base; a string is an
   * explicit run-dir path. Pairs with sequential generation to continue a
   * run that was stopped at a gate or interrupted by token exhaustion.
   */
  readonly resume?: boolean | string;
}

/** Zero metadata for plans reconstructed from disk on resume. */
const ZERO_METADATA: PlanMetadata = {
  model: "unknown",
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
};

/**
 * Load a variant's already-generated plan from a run dir, if present and big
 * enough to count (>= minOutputBytes). Returns null when it should be
 * (re)generated. Metadata comes from the sibling .meta.json when available,
 * else zeroed (the cost was spent in the prior run; we don't recount it).
 */
export async function loadExistingPlan(
  runDir: string,
  variant: Variant,
  minOutputBytes: number,
): Promise<Plan | null> {
  const planPath = path.join(runDir, `plan-${variant.name}.md`);
  let content: string;
  try {
    content = await fs.readFile(planPath, "utf-8");
  } catch {
    return null;
  }
  if (Buffer.byteLength(content, "utf-8") < minOutputBytes) return null;

  let metadata: PlanMetadata = ZERO_METADATA;
  try {
    const raw = await fs.readFile(
      path.join(runDir, `plan-${variant.name}.meta.json`),
      "utf-8",
    );
    metadata = JSON.parse(raw) as PlanMetadata;
  } catch {
    /* optional */
  }
  return { variant, content, metadata };
}

/** Find the most-recently-modified run dir (contains plan-*.md) under baseDir. */
export async function findLatestRunDir(baseDir: string): Promise<string | undefined> {
  let best: { dir: string; mtime: number } | undefined;
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 3) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const hasPlan = entries.some(
      (e) => e.isFile() && e.name.startsWith("plan-") && e.name.endsWith(".md"),
    );
    if (hasPlan) {
      const { mtimeMs } = await fs.stat(dir);
      if (!best || mtimeMs > best.mtime) best = { dir, mtime: mtimeMs };
    }
    for (const e of entries) {
      if (e.isDirectory()) await walk(path.join(dir, e.name), depth + 1);
    }
  }
  await walk(baseDir, 0);
  return best?.dir;
}

export interface MaterializedConfig {
  readonly basePrompt: string | undefined;
  readonly context: string | undefined;
  readonly variantPromptContents: ReadonlyMap<string, string>;
}

/** Create a timestamped run directory */
function createRunDirName(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    "-",
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("");
}

/** Read all file-based config fields into memory, validate flag combinations */
export async function materializeConfig(
  config: GenerateConfig,
): Promise<MaterializedConfig> {
  const hasPromptFileVariants = config.variants.some((v) => v.promptFile);

  if (hasPromptFileVariants && config.autoLenses) {
    throw new IncompatibleFlagsError(
      "auto-lenses is incompatible with per-variant prompt_file",
    );
  }
  if (hasPromptFileVariants && config.sequentialDiversity) {
    throw new IncompatibleFlagsError(
      "sequential diversity is incompatible with per-variant prompt_file",
    );
  }

  const allVariantsHavePromptFile = config.variants.every((v) => v.promptFile);
  if (!allVariantsHavePromptFile && !config.prompt) {
    throw new MissingBasePromptError();
  }

  const basePrompt = config.prompt
    ? await fs.readFile(config.prompt, "utf-8")
    : undefined;

  const context = config.context
    ? await fs.readFile(config.context, "utf-8")
    : undefined;

  const entries: [string, string][] = [];
  for (const variant of config.variants) {
    if (variant.promptFile) {
      const content = await fs.readFile(variant.promptFile, "utf-8");
      entries.push([variant.name, content]);
    }
  }

  return {
    basePrompt,
    context,
    variantPromptContents: new Map(entries),
  };
}

/** Apply debug mode overrides */
function applyDebugOverrides(
  config: GenerateConfig,
  debugVariant?: string,
): GenerateConfig {
  const variant = debugVariant
    ? (config.variants.find((v) => v.name === debugVariant) ?? {
        name: debugVariant,
        guidance: "",
      })
    : (config.variants[0] ?? { name: "baseline", guidance: "" });

  return {
    ...config,
    model: "sonnet",
    maxTurns: 20,
    timeoutMs: 600_000,
    minOutputBytes: 500,
    variants: [variant],
  };
}

/** Main generate function */
export async function generate(
  config: GenerateConfig,
  options: GenerateOptions,
): Promise<PlanSet> {
  const resolvedConfig = options.debug
    ? applyDebugOverrides(
        config,
        typeof options.debug === "string" ? options.debug : undefined,
      )
    : config;

  // Warn if using default lenses without customization
  const DEFAULT_LENS_NAMES = ["security", "maintainability", "performance", "critical-review"];
  const variantNames = resolvedConfig.variants.map((v) => v.name);
  const isDefaultLenses =
    variantNames.length === DEFAULT_LENS_NAMES.length &&
    variantNames.every((n) => DEFAULT_LENS_NAMES.includes(n)) &&
    !resolvedConfig.autoLenses;
  if (isDefaultLenses) {
    console.error(
      "[INFO] Using default ISO 25010 lenses. For best results, select lenses\n" +
        "       matching your task's primary quality tensions. See the lens catalog\n" +
        "       in src/generate/lens-catalog.ts for all 12 available lenses.",
    );
  }

  const materialized = await materializeConfig(resolvedConfig);

  // Choose the run dir: resume into an existing one, or create a fresh
  // timestamped dir. Resume reuses the dir so already-generated plans are
  // found and skipped.
  let runDir: string;
  if (options.resume) {
    if (typeof options.resume === "string") {
      runDir = path.resolve(options.resume);
    } else {
      const searchBase = options.outputDir ?? "generated-plans";
      const latest = await findLatestRunDir(searchBase);
      if (!latest) {
        throw new CpcError(
          `--resume: no prior run dir with plan-*.md found under ${searchBase}`,
          "RESUME_NO_RUN_DIR",
        );
      }
      runDir = latest;
    }
    console.error(`[resume] continuing run dir: ${runDir}`);
  } else {
    const hasPromptFiles = resolvedConfig.variants.some((v) => v.promptFile);
    const promptName = hasPromptFiles
      ? `multi-${createRunDirName().slice(-6)}`
      : "plan";
    const baseDir =
      options.outputDir ?? path.join("generated-plans", promptName);
    runDir = path.join(baseDir, createRunDirName());
  }
  await fs.mkdir(runDir, { recursive: true });

  let variantPrompts: VariantPrompt[];

  if (resolvedConfig.autoLenses) {
    const variants = await generateLenses(
      materialized.basePrompt!,
      resolvedConfig,
      runDir,
    );
    variantPrompts = buildPrompts(
      materialized.basePrompt,
      materialized.context,
      variants,
      new Map(),
      resolvedConfig,
      runDir,
    );
  } else {
    variantPrompts = buildPrompts(
      materialized.basePrompt,
      materialized.context,
      resolvedConfig.variants,
      materialized.variantPromptContents,
      resolvedConfig,
      runDir,
    );
  }

  // On resume, load already-generated plans and drop those lenses from the
  // to-generate list. (No-op for a fresh run: nothing on disk yet.)
  const existingPlans: Plan[] = [];
  if (options.resume) {
    for (const vp of variantPrompts) {
      const existing = await loadExistingPlan(
        runDir,
        vp.variant,
        resolvedConfig.minOutputBytes,
      );
      if (existing) existingPlans.push(existing);
    }
    const done = new Set(existingPlans.map((p) => p.variant.name));
    const skipped = variantPrompts.filter((vp) => done.has(vp.variant.name));
    variantPrompts = variantPrompts.filter((vp) => !done.has(vp.variant.name));
    if (skipped.length > 0) {
      console.error(
        `[resume] skipping ${skipped.length} completed lens(es): ` +
          skipped.map((vp) => vp.variant.name).join(", "),
      );
    }
    if (variantPrompts.length === 0) {
      console.error("[resume] all lenses already generated — nothing to do.");
    }
  }

  // Select the runner. Sequential = one-at-a-time with a gate (token pacing,
  // resumable); sequentialDiversity = two-wave skeleton chaining; default =
  // parallel fan-out. Sequential/resume tolerate a partial result (completed
  // plans are on disk); the parallel path keeps its all-failed guard.
  let generatedPlans: Plan[] = [];
  if (variantPrompts.length > 0) {
    if (resolvedConfig.sequential) {
      // Roster-aware gate counters: on resume, already-done lenses count
      // toward the [n/N] display (e.g. "[2/4]" when 1 was done, 3 remain).
      const rosterOffset = existingPlans.length;
      const rosterTotal = existingPlans.length + variantPrompts.length;
      const result = await runGatedSequentialSessions(
        variantPrompts,
        resolvedConfig,
        options.signal,
        options.onStatusMessage,
        undefined, // use the default TTY gate
        rosterOffset,
        rosterTotal,
      );
      generatedPlans = result.plans;
    } else if (resolvedConfig.sequentialDiversity) {
      generatedPlans = await runSequentialSessions(
        variantPrompts,
        resolvedConfig,
        options.signal,
        options.onStatusMessage,
      );
    } else {
      generatedPlans = await runParallelSessions(
        variantPrompts,
        resolvedConfig,
        options.signal,
        options.onStatusMessage,
      );
    }
  }

  // Combine resumed + freshly generated plans, ordered by the config's variant
  // list so downstream output is deterministic regardless of run order.
  const byName = new Map<string, Plan>();
  for (const p of [...existingPlans, ...generatedPlans]) {
    byName.set(p.variant.name, p);
  }
  const order = new Map(
    resolvedConfig.variants.map((v, i) => [v.name, i] as const),
  );
  const plans = [...byName.values()].sort(
    (a, b) =>
      (order.get(a.variant.name) ?? 0) - (order.get(b.variant.name) ?? 0),
  );

  const planSet: PlanSet = {
    plans,
    timestamp: new Date().toISOString(),
    runDir,
  };

  const violations = validateBlocklist(planSet, resolvedConfig.blocklist);
  if (violations.length > 0) {
    console.error("\n[WARN] Blocklist violations detected:");
    for (const v of violations) {
      console.error(
        `  plan-${v.plan}.md: "${v.pattern}" found ${v.count} time(s) — ${v.reason}`,
      );
    }
    console.error("");
    await fs.writeFile(
      path.join(runDir, "blocklist-violations.json"),
      JSON.stringify(violations, null, 2),
    );
  }

  // Compute and save diversity score when multiple plans exist
  if (planSet.plans.length >= 2) {
    const diversityResult = measureDiversity(
      planSet.plans,
      resolvedConfig.diversityThreshold,
    );
    await writeDiversityResult(diversityResult, runDir);

    console.error(
      `[diversity] Composite score: ${diversityResult.compositeScore.toFixed(2)}` +
        ` (jaccard: ${diversityResult.jaccardDistance.toFixed(2)},` +
        ` entropy: ${diversityResult.normalizedEntropy.toFixed(2)})`,
    );

    if (diversityResult.warning) {
      console.warn(`\n[WARN] ${diversityResult.warning}\n`);
    }
  }

  return planSet;
}
