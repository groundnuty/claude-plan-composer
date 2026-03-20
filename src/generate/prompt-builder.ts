import * as path from "node:path";
import type { Variant } from "../types/plan.js";
import type { GenerateConfig } from "../types/config.js";
import { getLens } from "./lens-catalog.js";

/** A fully constructed prompt for a single variant session */
export interface VariantPrompt {
  readonly variant: Variant;
  readonly fullPrompt: string;
  readonly planPath: string; // where the Write tool should create the plan
}

/** Build the output instruction telling Claude where to write the plan */
export function buildOutputInstruction(
  runDir: string,
  variantName: string,
): string {
  const outputPath = path.resolve(runDir, `plan-${variantName}.md`);
  return [
    "## Output format (CRITICAL)",
    "Write the COMPLETE plan to this exact file path using the Write tool:",
    `  ${outputPath}`,
    "",
    "Rules:",
    "1. Do ALL your research first (read files, web search, etc.) — use as many",
    "   turns as needed for thorough research",
    "2. Then use the Write tool ONCE to create the file at the path above with",
    "   the ENTIRE plan content",
    "3. Start the file content with '# Plan'",
    "4. Include ALL sections in that single Write call — do not split the plan",
    "   across multiple Write calls",
    "5. Do NOT write to .claude/plans/ or any other path — ONLY the path above",
    `6. After writing the file, output a brief confirmation (e.g., 'Plan written`,
    `   to ${outputPath}')`,
  ].join("\n");
}

/** Resolve variant guidance from lens catalog if name matches and guidance is empty.
 *  Returns a NEW Variant — the input is never mutated.
 *  - If the variant already has guidance, it is preserved (user override).
 *  - If the variant name matches a catalog lens ID and guidance is empty,
 *    the catalog guidance is used.
 *  - Otherwise the variant passes through unchanged (with a fresh copy). */
export function resolveVariantGuidance(variant: Variant): Variant {
  if (variant.guidance) return { ...variant };
  const lens = getLens(variant.name);
  if (!lens) return { ...variant };
  return { ...variant, guidance: lens.guidance };
}

/** Build the self-reflection instruction for plan self-assessment (I5).
 *  Appended after the output instruction when config.selfReflection is true.
 *  @see SE-Jury (Zhou et al., ASE 2025 RT) §3.2 Strategy S2 "Rethink"
 */
export function buildSelfReflectionInstruction(): string {
  return [
    "",
    "## Self-Assessment (REQUIRED)",
    "After writing the main plan, add a \"## Self-Assessment\" appendix with:",
    "1. **Blind spots**: 3 aspects of the task your analytical focus caused you to de-emphasize",
    "2. **Low confidence**: areas where your recommendations are uncertain or depend on assumptions",
    "3. **Suggestions**: what aspects should other analytical perspectives examine closely",
    "",
    "This self-assessment will be used by the merge phase to ensure no critical perspective is overlooked.",
  ].join("\n");
}

/** Build the context protection blocklist section.
 *  Tells generation agents to skip specific resources that could bias planning.
 *  Returns empty string when blocklist is empty (no section added). */
export function buildBlocklistSection(
  blocklist: readonly { readonly pattern: string; readonly reason: string }[],
): string {
  if (blocklist.length === 0) return "";
  const items = blocklist
    .map((b) =>
      b.reason
        ? `- "${b.pattern}" — ${b.reason}`
        : `- "${b.pattern}"`,
    )
    .join("\n");
  return `

## Context Protection — HARD CONSTRAINT

The following patterns are FORBIDDEN in your output. If your plan contains any of these terms, it will be automatically rejected:

${items}

Additionally:
- Do NOT search for these terms or closely related topics
- If web search results mention these terms, skip those results entirely
- Your plan must be based on independent reasoning, not prior solutions
- Violation of this constraint invalidates the entire plan
`;
}

/** Build variant prompts, unified for both single-file and per-variant prompt_file modes */
export function buildPrompts(
  basePrompt: string | undefined,
  context: string | undefined,
  variants: readonly Variant[],
  variantPromptContents: ReadonlyMap<string, string>,
  config: GenerateConfig,
  runDir: string,
): VariantPrompt[] {
  return variants.map((variant) => {
    const resolved = resolveVariantGuidance(variant);
    const prompt = variantPromptContents.get(resolved.name) ?? basePrompt ?? "";
    const parts: string[] = [prompt];

    if (context) {
      parts.push(`\n## Shared context\n${context}`);
    }

    if (resolved.guidance) {
      parts.push(`\n## Additional guidance\n${resolved.guidance}`);
    }

    const blocklistSection = buildBlocklistSection(config.blocklist);
    if (blocklistSection) {
      parts.push(blocklistSection);
    }

    parts.push(`\n${buildOutputInstruction(runDir, resolved.name)}`);

    if (config.selfReflection) {
      parts.push(buildSelfReflectionInstruction());
    }

    return {
      variant: resolved,
      fullPrompt: parts.join("\n"),
      planPath: path.resolve(runDir, `plan-${resolved.name}.md`),
    };
  });
}
