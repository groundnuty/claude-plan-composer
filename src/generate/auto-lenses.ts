import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as yaml from "js-yaml";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Variant } from "../types/plan.js";
import type { GenerateConfig } from "../types/config.js";
import { LensGenerationError } from "../types/errors.js";
import { SessionProgress } from "../pipeline/progress.js";
import {
  LENS_CATALOG,
  getLens,
} from "./lens-catalog.js";
import type { LensDefinition } from "./lens-catalog.js";

/** Build the prompt that asks the model to select K lenses from the catalog */
export function buildLensSelectionPrompt(
  taskDescription: string,
  lensCount: number,
): string {
  const lensSummaries = LENS_CATALOG.map(
    (lens) =>
      `- **${lens.id}** (${lens.name}) [${lens.category}]: ${lens.guidance.split(".")[0]}.`,
  ).join("\n");

  return [
    `Given this SE planning task, select the ${lensCount} most relevant analytical lenses`,
    `from the catalog below. Consider which quality dimensions are most critical`,
    `for this specific task.`,
    ``,
    `## Task`,
    taskDescription,
    ``,
    `## Available Lenses`,
    lensSummaries,
    ``,
    `## Selection Rules`,
    `- Select exactly ${lensCount} lenses`,
    `- At least 1 must be from the "supplementary" or "atam" category`,
    `- Selected lenses should cover at least 3 distinct quality areas`,
    ``,
    `Output ONLY valid YAML:`,
    `selected:`,
    `  - id: ...`,
    `    reason: ...`,
  ].join("\n");
}

/** Sanitize lens name: lowercase, non-alphanumeric -> dashes, collapse consecutive */
export function sanitizeLensName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "");
}

/** Parse YAML response into Variant[] by looking up selected lens IDs in the catalog */
export function parseLensSelectionResponse(yamlText: string): Variant[] {
  // Strip markdown code fences if present
  const cleaned = yamlText
    .replace(/^```(?:ya?ml)?\s*\n/m, "")
    .replace(/\n```\s*$/m, "")
    .trim();

  const parsed = yaml.load(cleaned) as {
    selected?: Array<{ id: string; reason?: string }>;
  };

  if (!parsed?.selected || !Array.isArray(parsed.selected)) {
    throw new LensGenerationError(
      "Response did not contain 'selected' array",
    );
  }

  const seen = new Set<string>();
  const variants: Variant[] = [];

  for (const entry of parsed.selected) {
    if (!entry.id) continue;

    const id = sanitizeLensName(entry.id);
    if (!id) continue;

    if (seen.has(id)) {
      console.warn(`Warning: duplicate lens ID '${id}' — skipping`);
      continue;
    }
    seen.add(id);

    const lens = getLens(id);
    if (!lens) {
      console.warn(`Warning: unknown lens ID '${id}' — skipping`);
      continue;
    }

    variants.push({
      name: lens.id,
      guidance: lens.guidance,
    });
  }

  return variants;
}

/**
 * Apply selection constraints to ensure diversity:
 * - At least 1 lens with category "supplementary" or "atam"
 * - At least 3 distinct category values among selected lenses
 *
 * If constraints are not met, swap lowest-ranked (last) selections
 * with catalog defaults to satisfy.
 */
export function applySelectionConstraints(
  selected: readonly Variant[],
  allLenses: readonly LensDefinition[],
): Variant[] {
  // Work on a mutable copy
  let result = [...selected];

  const getCategoriesForVariants = (
    variants: readonly Variant[],
  ): Set<string> => {
    const categories = new Set<string>();
    for (const v of variants) {
      const lens = getLens(v.name);
      if (lens) categories.add(lens.category);
    }
    return categories;
  };

  const hasAdversarial = (variants: readonly Variant[]): boolean => {
    for (const v of variants) {
      const lens = getLens(v.name);
      if (lens && (lens.category === "supplementary" || lens.category === "atam")) {
        return true;
      }
    }
    return false;
  };

  const selectedIds = () => new Set(result.map((v) => v.name));

  // Constraint 1: at least 1 supplementary or atam lens
  if (!hasAdversarial(result)) {
    // Find best supplementary/atam lens not already selected
    const replacement = allLenses.find(
      (l) =>
        (l.category === "supplementary" || l.category === "atam") &&
        !selectedIds().has(l.id),
    );
    if (replacement && result.length > 0) {
      // Replace last (lowest-ranked) entry
      result = [
        ...result.slice(0, -1),
        { name: replacement.id, guidance: replacement.guidance },
      ];
    }
  }

  // Constraint 2: at least 3 distinct categories
  const categories = getCategoriesForVariants(result);
  if (categories.size < 3 && result.length >= 3) {
    // Find lenses from missing categories
    const allCategories = new Set(allLenses.map((l) => l.category));
    const missingCategories = [...allCategories].filter(
      (c) => !categories.has(c),
    );

    for (const missingCat of missingCategories) {
      if (getCategoriesForVariants(result).size >= 3) break;

      const replacement = allLenses.find(
        (l) => l.category === missingCat && !selectedIds().has(l.id),
      );
      if (replacement && result.length > 0) {
        // Replace last entry that shares a category with another entry
        // (i.e., contributes least to diversity)
        const indexToReplace = findLeastDiverseIndex(result);
        result = [
          ...result.slice(0, indexToReplace),
          { name: replacement.id, guidance: replacement.guidance },
          ...result.slice(indexToReplace + 1),
        ];
      }
    }
  }

  return result;
}

/** Find the index of the variant whose category is most duplicated (least unique contribution) */
function findLeastDiverseIndex(variants: readonly Variant[]): number {
  // Count how many variants share each category
  const categoryCounts = new Map<string, number>();
  for (const v of variants) {
    const lens = getLens(v.name);
    if (lens) {
      categoryCounts.set(
        lens.category,
        (categoryCounts.get(lens.category) ?? 0) + 1,
      );
    }
  }

  // Find the last variant (lowest-ranked) whose category has the most duplicates.
  // Scanning forward with >= prefers later indices when counts are tied,
  // preserving higher-ranked (earlier) selections.
  let bestIndex = variants.length - 1;
  let bestCount = 0;

  for (let i = 0; i < variants.length; i++) {
    const lens = getLens(variants[i]!.name);
    if (lens) {
      const count = categoryCounts.get(lens.category) ?? 0;
      if (count >= bestCount) {
        bestCount = count;
        bestIndex = i;
      }
    }
  }

  return bestIndex;
}

/** Select task-specific variant lenses from the catalog via LLM */
export async function generateLenses(
  prompt: string,
  config: GenerateConfig,
  runDir: string,
): Promise<Variant[]> {
  const lensPrompt = buildLensSelectionPrompt(prompt, config.lensCount);

  const abortController = new AbortController();
  const timeout = setTimeout(
    () => abortController.abort(),
    config.lensTimeoutMs,
  );

  const progress = new SessionProgress("generate:auto-lenses");

  try {
    let responseText = "";

    for await (const msg of query({
      prompt: lensPrompt,
      options: {
        model: config.lensModel,
        maxTurns: 3,
        tools: [], // lens selection doesn't need tools
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        settingSources: [],
        abortController,
        env: {
          ...process.env,
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4000",
          CLAUDECODE: "",
        },
      },
    })) {
      progress.onMessage(msg);
      if (msg.type === "assistant" && "message" in msg) {
        const textBlocks = (msg.message as any).content
          ?.filter((b: any) => b.type === "text")
          .map((b: any) => b.text)
          .join("\n");
        if (textBlocks) {
          responseText += textBlocks;
        }
      }
    }

    const variants = parseLensSelectionResponse(responseText);

    if (variants.length === 0) {
      console.warn(
        "Warning: no valid lenses selected — falling back to config variants",
      );
      return [...config.variants];
    }

    const constrained = applySelectionConstraints(variants, LENS_CATALOG);

    // Save lenses for reproducibility
    await fs.writeFile(
      path.join(runDir, "auto-lenses.yaml"),
      yaml.dump({
        selected: constrained.map((v) => ({
          id: v.name,
          guidance: v.guidance,
        })),
      }),
    );

    return constrained;
  } catch (err) {
    if (err instanceof LensGenerationError) throw err;
    throw new LensGenerationError(
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    clearTimeout(timeout);
  }
}
